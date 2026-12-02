import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_SETTINGS,
  STORAGE_KEY_DELETED,
  STORAGE_KEY_NOTES,
  type InboxNote,
  type InboxSnapshot,
  type IngestItemResult,
  type IngestSummary,
  type JumpResult,
  type NewNoteInput,
  type PluginSettings,
  type SyncStatus
} from './protocol.ts'
import {
  clearArchivedNotes,
  computeCounts,
  deleteNote,
  deserializeNotes,
  markAllNotesRead,
  queryNotes,
  setNoteField,
  shouldNotify,
  upsertNote
} from './core/store.ts'
import {
  deserializeDeleted,
  mergePeerState,
  recordDeletedIds
} from './core/sync-merge.ts'
import { extractTerminalMarkers, summarizeTerminalTail } from './core/parser.ts'
import {
  enrichNoteWithWorkspace,
  formatHostLabel,
  matchWorkspace,
  type WorkspaceEntry
} from './core/workspace-match.ts'
import { startHttpReceiver, type HttpReceiverHandle } from './ingestors/http-server.ts'
import { readLocalJsonlFile, watchLocalInboxFile } from './ingestors/local-file.ts'
import { parseSshTargets, pullSshTargets } from './ingestors/ssh-pull.ts'
import { discoverPairedWorkspaces, jumpViaPairedCli } from './ingestors/orca-cli-bridge.ts'
import { writeStateSnapshot } from './ingestors/state-snapshot.ts'
import { parseSyncPeers, syncWithPeer } from './ingestors/peer-sync.ts'

interface RuntimeState {
  dispose: () => Promise<void>
}

const activeRuntimes = new Set<RuntimeState>()

function coerceSettings(raw: Record<string, unknown> | undefined): PluginSettings {
  const s = raw ?? {}
  const notify = s.notifyOnPriority
  return {
    localInboxFile:
      typeof s.localInboxFile === 'string' ? s.localInboxFile : DEFAULT_SETTINGS.localInboxFile,
    stateSnapshotFile:
      typeof s.stateSnapshotFile === 'string'
        ? s.stateSnapshotFile
        : DEFAULT_SETTINGS.stateSnapshotFile,
    httpEnabled: typeof s.httpEnabled === 'boolean' ? s.httpEnabled : DEFAULT_SETTINGS.httpEnabled,
    httpHost:
      typeof s.httpHost === 'string' && s.httpHost.trim()
        ? s.httpHost.trim()
        : DEFAULT_SETTINGS.httpHost,
    httpPort:
      typeof s.httpPort === 'number' && s.httpPort >= 1024 && s.httpPort <= 65535
        ? Math.floor(s.httpPort)
        : DEFAULT_SETTINGS.httpPort,
    httpToken: typeof s.httpToken === 'string' ? s.httpToken : DEFAULT_SETTINGS.httpToken,
    sshTargets: typeof s.sshTargets === 'string' ? s.sshTargets : DEFAULT_SETTINGS.sshTargets,
    syncPeers: typeof s.syncPeers === 'string' ? s.syncPeers : DEFAULT_SETTINGS.syncPeers,
    syncPeerToken:
      typeof s.syncPeerToken === 'string' ? s.syncPeerToken : DEFAULT_SETTINGS.syncPeerToken,
    discoverPairedEnvironments:
      typeof s.discoverPairedEnvironments === 'boolean'
        ? s.discoverPairedEnvironments
        : DEFAULT_SETTINGS.discoverPairedEnvironments,
    pollIntervalSec:
      typeof s.pollIntervalSec === 'number' && s.pollIntervalSec >= 5 && s.pollIntervalSec <= 300
        ? Math.floor(s.pollIntervalSec)
        : DEFAULT_SETTINGS.pollIntervalSec,
    autoCaptureAgentAlerts:
      typeof s.autoCaptureAgentAlerts === 'boolean'
        ? s.autoCaptureAgentAlerts
        : DEFAULT_SETTINGS.autoCaptureAgentAlerts,
    captureDoneAlerts:
      typeof s.captureDoneAlerts === 'boolean'
        ? s.captureDoneAlerts
        : DEFAULT_SETTINGS.captureDoneAlerts,
    scanTerminalMarkers:
      typeof s.scanTerminalMarkers === 'boolean'
        ? s.scanTerminalMarkers
        : DEFAULT_SETTINGS.scanTerminalMarkers,
    notifyOnPriority:
      notify === 'none' || notify === 'blocker' || notify === 'warn' || notify === 'all'
        ? notify
        : DEFAULT_SETTINGS.notifyOnPriority,
    maxItems:
      typeof s.maxItems === 'number' && s.maxItems >= 20 && s.maxItems <= 1000
        ? Math.floor(s.maxItems)
        : DEFAULT_SETTINGS.maxItems
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let notes: InboxNote[] = []
  let deleted: Record<string, number> = {}
  let settings: PluginSettings = { ...DEFAULT_SETTINGS }
  let workspaces: WorkspaceEntry[] = []
  let httpReceiver: HttpReceiverHandle | null = null
  let stopFileWatcher: (() => void) | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let peerPushTimer: ReturnType<typeof setTimeout> | null = null
  let syncInFlight: Promise<InboxSnapshot> | null = null
  let syncQueued = false
  let peerSyncInFlight: Promise<string[]> | null = null
  let peerSyncQueued = false
  let disposed = false

  const syncStatus: SyncStatus = {
    httpListening: false,
    httpUrl: null,
    httpError: null,
    sshTargetCount: 0,
    peerCount: 0,
    lastSyncAt: null,
    lastError: null,
    remoteWorkspaceCount: 0,
    localWorkspaceCount: 0
  }

  // Track last captured state per terminal/pane so repeated identical events don't spam
  const lastAgentState = new Map<string, string>()
  let lastPairedDiscoveryError: string | null = null

  function buildSnapshot(): InboxSnapshot {
    const { unreadCount, blockerCount } = computeCounts(notes)
    return {
      notes,
      unreadCount,
      blockerCount,
      status: { ...syncStatus }
    }
  }

  async function updateStatusBar(): Promise<void> {
    const { unreadCount, blockerCount } = computeCounts(notes)
    const text =
      unreadCount === 0
        ? 'AI Inbox'
        : blockerCount > 0
          ? `AI Inbox (${unreadCount} · ${blockerCount}!)`
          : `AI Inbox (${unreadCount})`
    const tone = blockerCount > 0 ? 'danger' : unreadCount > 0 ? 'warning' : 'neutral'
    const tooltip =
      unreadCount === 0
        ? 'AI Inbox: no unread notes (click to sync)'
        : `AI Inbox: ${unreadCount} unread (${blockerCount} blocker) — click to sync`

    try {
      await orca.host.call('statusBar.update', {
        id: 'unread-badge',
        text,
        icon: 'bell',
        tone,
        tooltip
      })
    } catch {
      // statusBar.update is desktop-only; ignore when unavailable
    }
  }

  async function exportStateSnapshot(): Promise<void> {
    if (!settings.stateSnapshotFile.trim()) return
    try {
      await writeStateSnapshot(settings.stateSnapshotFile, notes, computeCounts(notes))
    } catch (err) {
      orca.log(`State snapshot export failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function schedulePeerPush(): void {
    if (disposed || parseSyncPeers(settings.syncPeers).length === 0) return
    if (peerPushTimer) clearTimeout(peerPushTimer)
    peerPushTimer = setTimeout(() => {
      peerPushTimer = null
      void syncPeersOnce()
    }, 250)
  }

  async function persistAndBroadcast(
    notifyNewNotes: readonly InboxNote[] = [],
    options: { pushPeers?: boolean } = {}
  ): Promise<InboxSnapshot> {
    await orca.storage.set(
      STORAGE_KEY_NOTES,
      notes as unknown as Parameters<typeof orca.storage.set>[1]
    )
    await orca.storage.set(
      STORAGE_KEY_DELETED,
      deleted as unknown as Parameters<typeof orca.storage.set>[1]
    )
    await exportStateSnapshot()
    await updateStatusBar()
    const snapshot = buildSnapshot()
    orca.panels.post('inbox.updated', snapshot)

    for (const item of notifyNewNotes) {
      if (!shouldNotify(item.level, settings.notifyOnPriority)) continue
      try {
        const prefix = item.hostLabel && item.hostLabel !== 'local' ? `[${item.hostLabel}] ` : ''
        await orca.host.call('notifications.show', {
          title: `${prefix}${item.title}`,
          body: item.body || item.workspaceName || 'New AI Inbox note'
        })
      } catch {
        // Ignore notification errors in headless/restricted environments
      }
    }

    if (options.pushPeers !== false) {
      schedulePeerPush()
    }

    return snapshot
  }

  async function syncPeersOnce(): Promise<string[]> {
    const peers = parseSyncPeers(settings.syncPeers)
    syncStatus.peerCount = peers.length
    if (peers.length === 0 || disposed) return []

    if (peerSyncInFlight) {
      peerSyncQueued = true
      await peerSyncInFlight
      return peerSyncInFlight ? await peerSyncInFlight : []
    }

    const run = async (): Promise<string[]> => {
      const errors: string[] = []
      const selfSyncUrl = syncStatus.httpUrl ? syncStatus.httpUrl.replace(/\/notes$/, '/sync') : null
      const token = settings.syncPeerToken.trim() || settings.httpToken.trim()

      do {
        peerSyncQueued = false
        errors.length = 0
        const currentPeers = parseSyncPeers(settings.syncPeers)
        syncStatus.peerCount = currentPeers.length
        for (const peerUrl of currentPeers) {
          if (disposed) break
          if (selfSyncUrl && peerUrl === selfSyncUrl) continue
          try {
            const remote = await syncWithPeer(peerUrl, { notes, deleted }, token)
            const merged = mergePeerState({ notes, deleted }, remote, settings.maxItems)
            if (merged.changed) {
              notes = merged.notes
              deleted = merged.deleted
              await persistAndBroadcast(merged.addedNotes, { pushPeers: false })
            }
          } catch (err) {
            errors.push(`peer ${peerUrl}: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      } while (peerSyncQueued && !disposed)

      return errors
    }

    peerSyncInFlight = run().finally(() => {
      peerSyncInFlight = null
    })
    return peerSyncInFlight
  }

  async function refreshWorkspaces(): Promise<void> {
    const merged: WorkspaceEntry[] = []
    const seen = new Set<string>()

    try {
      const res = (await orca.host.call('workspace.list', { includeStatus: true })) as {
        workspaces?: WorkspaceEntry[]
      }
      for (const ws of Array.isArray(res?.workspaces) ? res.workspaces : []) {
        const key = `${ws.hostId ?? 'local'}::${ws.id}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(ws)
      }
    } catch (err) {
      orca.log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    if (settings.discoverPairedEnvironments) {
      const paired = await discoverPairedWorkspaces()
      for (const ws of paired.workspaces) {
        const key = `${ws.hostId ?? ws.environment ?? 'paired'}::${ws.id}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(ws)
      }
      if (paired.errors.length > 0) {
        const joined = paired.errors.join(' | ')
        if (joined !== lastPairedDiscoveryError) {
          lastPairedDiscoveryError = joined
          orca.log(`Paired workspace discovery: ${joined}`)
        }
      } else {
        lastPairedDiscoveryError = null
      }
    }

    workspaces = merged
    let remoteCount = 0
    let localCount = 0
    for (const ws of workspaces) {
      if ((ws.hostId && ws.hostId !== 'local') || (ws.environment && ws.environment !== 'local')) {
        remoteCount += 1
      } else {
        localCount += 1
      }
    }
    syncStatus.remoteWorkspaceCount = remoteCount
    syncStatus.localWorkspaceCount = localCount
  }

  async function ingestNotes(inputs: readonly NewNoteInput[]): Promise<IngestSummary> {
    if (inputs.length === 0) {
      return { added: 0, updated: 0, deduplicated: 0, suppressed: 0, results: [] }
    }
    if (workspaces.length === 0) await refreshWorkspaces()

    let addedCount = 0
    let updatedCount = 0
    let deduplicatedCount = 0
    let suppressedCount = 0
    const newlyAdded: InboxNote[] = []
    const results: IngestItemResult[] = []

    for (const raw of inputs) {
      const enriched = enrichNoteWithWorkspace(raw, workspaces)
      const res = upsertNote(notes, enriched, settings.maxItems)
      notes = res.notes
      results.push({
        outcome: res.outcome,
        id: res.added?.id,
        existingId: res.existingId,
        title: res.added?.title ?? raw.title
      })
      if (res.outcome === 'added' && res.added) {
        addedCount += 1
        newlyAdded.push(res.added)
      } else if (res.outcome === 'updated') {
        updatedCount += 1
      } else if (res.outcome === 'deduplicated') {
        deduplicatedCount += 1
      } else if (res.outcome === 'suppressed_read' || res.outcome === 'suppressed_archived') {
        suppressedCount += 1
      }
    }

    if (addedCount > 0 || updatedCount > 0) {
      await persistAndBroadcast(newlyAdded)
    }
    return {
      added: addedCount,
      updated: updatedCount,
      deduplicated: deduplicatedCount,
      suppressed: suppressedCount,
      results
    }
  }

  async function scanTerminalForMarkers(
    terminalId: string,
    workspace?: WorkspaceEntry | null
  ): Promise<NewNoteInput[]> {
    if (!settings.scanTerminalMarkers) return []
    try {
      const res = (await orca.host.call('terminal.read', {
        terminalId,
        maxLines: 120
      })) as { lines?: string[] }
      const lines = Array.isArray(res?.lines) ? res.lines : []
      return extractTerminalMarkers(lines, {
        terminalId,
        workspaceId: workspace?.id,
        workspaceName: workspace?.name,
        workspacePath: workspace?.path,
        branch: workspace?.branch ?? undefined,
        hostId: workspace?.hostId ?? undefined,
        hostLabel: formatHostLabel(workspace?.hostId)
      })
    } catch {
      return []
    }
  }

  async function runSingleSyncPass(): Promise<InboxSnapshot> {
    const errors: string[] = []
    const collected: NewNoteInput[] = []

    await refreshWorkspaces()

    // 1. Local JSONL file
    if (settings.localInboxFile.trim()) {
      try {
        const localNotes = await readLocalJsonlFile(settings.localInboxFile)
        collected.push(...localNotes)
      } catch (err) {
        errors.push(`local file: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // 2. Remote SSH Pull targets
    const sshTargets = parseSshTargets(settings.sshTargets)
    syncStatus.sshTargetCount = sshTargets.length
    if (sshTargets.length > 0) {
      const pulled = await pullSshTargets(sshTargets)
      collected.push(...pulled.notes)
      errors.push(...pulled.errors)
    }

    // 3. Focused workspace terminal marker scan (fast, low-overhead)
    if (settings.scanTerminalMarkers) {
      try {
        const ctx = (await orca.host.call('workspace.readContext', {})) as {
          workspaceId?: string
          terminals?: { id: string; title?: string }[]
        } | null
        const activeWs = ctx?.workspaceId
          ? workspaces.find((w) => w.id === ctx.workspaceId) ?? null
          : null
        for (const term of ctx?.terminals ?? []) {
          const markers = await scanTerminalForMarkers(term.id, activeWs)
          collected.push(...markers)
        }
      } catch {
        // Ignore when no workspace is focused
      }
    }

    // 4. Bidirectional sync with configured Orca Desktop peers
    const peerErrors = await syncPeersOnce()
    errors.push(...peerErrors)

    syncStatus.lastSyncAt = Date.now()
    syncStatus.lastError = errors.length > 0 ? errors.join(' | ') : null

    if (collected.length > 0) {
      await ingestNotes(collected)
    } else {
      await updateStatusBar()
      orca.panels.post('inbox.updated', buildSnapshot())
    }

    return buildSnapshot()
  }

  async function syncAll(): Promise<InboxSnapshot> {
    if (disposed) return buildSnapshot()
    if (syncInFlight) {
      syncQueued = true
      await syncInFlight
      return syncInFlight ? await syncInFlight : buildSnapshot()
    }

    const run = async (): Promise<InboxSnapshot> => {
      let snap = buildSnapshot()
      do {
        syncQueued = false
        snap = await runSingleSyncPass()
      } while (syncQueued && !disposed)
      return snap
    }

    syncInFlight = run().finally(() => {
      syncInFlight = null
    })
    return syncInFlight
  }

  async function configureIngestors(): Promise<void> {
    if (httpReceiver) {
      await httpReceiver.close()
      httpReceiver = null
    }
    syncStatus.httpListening = false
    syncStatus.httpUrl = null
    syncStatus.httpError = null

    if (settings.httpEnabled && !disposed) {
      try {
        httpReceiver = await startHttpReceiver({
          host: settings.httpHost,
          port: settings.httpPort,
          token: settings.httpToken,
          onNotes: (incoming) => ingestNotes(incoming),
          onQuery: (query) => {
            const counts = computeCounts(notes)
            return {
              total: notes.length,
              unreadCount: counts.unreadCount,
              blockerCount: counts.blockerCount,
              notes: queryNotes(notes, query)
            }
          },
          onSync: async (remote) => {
            await readyPromise
            const merged = mergePeerState({ notes, deleted }, remote, settings.maxItems)
            if (merged.changed) {
              notes = merged.notes
              deleted = merged.deleted
              await persistAndBroadcast(merged.addedNotes, { pushPeers: false })
            }
            return { notes, deleted }
          },
          onLog: (msg) => orca.log(msg)
        })
        syncStatus.httpListening = true
        syncStatus.httpUrl = httpReceiver.url
        orca.log(`HTTP receiver listening on ${httpReceiver.url}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        syncStatus.httpError = msg
        orca.log(`Failed to start HTTP receiver: ${msg}`)
      }
    }

    if (stopFileWatcher) {
      stopFileWatcher()
      stopFileWatcher = null
    }
    if (settings.localInboxFile.trim() && !disposed) {
      stopFileWatcher = watchLocalInboxFile(
        settings.localInboxFile,
        () => {
          void syncAll()
        },
        (msg) => orca.log(msg)
      )
    }

    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (!disposed) {
      const intervalMs = Math.max(5, settings.pollIntervalSec) * 1000
      pollTimer = setInterval(() => {
        void syncAll()
      }, intervalMs)
    }

    syncStatus.sshTargetCount = parseSshTargets(settings.sshTargets).length
    syncStatus.peerCount = parseSyncPeers(settings.syncPeers).length
  }

  // --- Event Subscriptions ---

  orca.events.on('agent.status.changed', async (event) => {
    const key = event.terminalId ?? event.paneKey
    const prevState = lastAgentState.get(key)
    lastAgentState.set(key, event.state)

    if (workspaces.length === 0) await refreshWorkspaces()
    const wsId = event.workspaceListId ?? event.workspaceId ?? undefined
    const matchedWs = wsId ? workspaces.find((w) => w.id === wsId) ?? null : null

    // Always scan for [[ORCA_NOTE:...]] markers when an agent pauses or finishes
    let tailSnippet = ''
    if (event.terminalId && (event.state === 'blocked' || event.state === 'waiting' || event.state === 'done')) {
      try {
        const res = (await orca.host.call('terminal.read', {
          terminalId: event.terminalId,
          maxLines: 120
        })) as { lines?: string[] }
        const lines = Array.isArray(res?.lines) ? res.lines : []
        if (settings.scanTerminalMarkers) {
          const markers = extractTerminalMarkers(lines, {
            terminalId: event.terminalId,
            workspaceId: matchedWs?.id ?? wsId,
            workspaceName: matchedWs?.name,
            workspacePath: matchedWs?.path,
            branch: matchedWs?.branch ?? undefined,
            hostId: matchedWs?.hostId ?? undefined,
            hostLabel: formatHostLabel(matchedWs?.hostId)
          })
          if (markers.length > 0) await ingestNotes(markers)
        }
        tailSnippet = summarizeTerminalTail(lines)
      } catch {
        // Terminal read may be unavailable or denied
      }
    }

    const shouldCaptureBlocked =
      settings.autoCaptureAgentAlerts && (event.state === 'blocked' || event.state === 'waiting')
    const shouldCaptureDone = settings.captureDoneAlerts && event.state === 'done'

    if ((!shouldCaptureBlocked && !shouldCaptureDone) || prevState === event.state) {
      return
    }

    const agentName = event.title?.trim() || 'Agent'
    const wsLabel = matchedWs?.name ?? wsId ?? 'workspace'
    const level = event.state === 'blocked' ? 'blocker' : event.state === 'waiting' ? 'warn' : 'done'
    const stateLabel =
      event.state === 'blocked'
        ? 'Approval / input required'
        : event.state === 'waiting'
          ? 'Waiting for you'
          : 'Task finished'

    await ingestNotes([
      {
        dedupeKey: `agent:${key}:${event.state}:${event.receivedAt}`,
        title: `${agentName}: ${stateLabel}`,
        body: tailSnippet || `Agent transitioned to "${event.state}" in ${wsLabel}.`,
        level,
        source: 'agent-event',
        hostId: matchedWs?.hostId ?? undefined,
        hostLabel: formatHostLabel(matchedWs?.hostId),
        workspaceId: matchedWs?.id ?? wsId,
        workspaceName: matchedWs?.name,
        workspacePath: matchedWs?.path,
        branch: matchedWs?.branch ?? undefined,
        terminalId: event.terminalId,
        agent: agentName,
        tags: [event.state],
        createdAt: event.receivedAt || Date.now()
      }
    ])
  })

  orca.events.on('workspace.changed', async () => {
    await refreshWorkspaces()
    orca.panels.post('inbox.updated', buildSnapshot())
  })

  // --- Panel Request Handlers ---

  let readyResolve!: () => void
  const readyPromise = new Promise<void>((resolve) => {
    readyResolve = resolve
  })

  orca.panels.handle('inbox.snapshot', async () => {
    await readyPromise
    return buildSnapshot()
  })

  orca.panels.handle('inbox.sync', async () => {
    await readyPromise
    return syncAll()
  })

  orca.panels.handle('inbox.add', async (input) => {
    await readyPromise
    const manualInput: NewNoteInput = {
      ...(input as NewNoteInput),
      source: (input as NewNoteInput)?.source ?? 'manual'
    }
    await ingestNotes([manualInput])
    return buildSnapshot()
  })

  orca.panels.handle('inbox.setRead', async (input) => {
    await readyPromise
    const { id, read } = input as { id: string; read: boolean }
    notes = setNoteField(notes, id, { read })
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.setPinned', async (input) => {
    await readyPromise
    const { id, pinned } = input as { id: string; pinned: boolean }
    notes = setNoteField(notes, id, { pinned })
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.setArchived', async (input) => {
    await readyPromise
    const { id, archived } = input as { id: string; archived: boolean }
    notes = setNoteField(notes, id, archived ? { archived: true, read: true } : { archived: false })
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.delete', async (input) => {
    await readyPromise
    const { id } = input as { id: string }
    notes = deleteNote(notes, id)
    deleted = recordDeletedIds(deleted, [id])
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.markAllRead', async (input) => {
    await readyPromise
    const hostId = (input as { hostId?: string } | undefined)?.hostId
    notes = markAllNotesRead(notes, hostId)
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.clearArchived', async () => {
    await readyPromise
    const archivedIds = notes.filter((n) => n.archived).map((n) => n.id)
    notes = clearArchivedNotes(notes)
    deleted = recordDeletedIds(deleted, archivedIds)
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.jump', async (input): Promise<JumpResult> => {
    await readyPromise
    const { id, openFile } = input as { id: string; openFile?: boolean }
    const note = notes.find((n) => n.id === id)
    if (!note) return { ok: false, action: 'none', message: 'Note not found.' }

    // Resolve workspace (including paired environments)
    let matchedWs = matchWorkspace(note, workspaces)
    if (!matchedWs) {
      await refreshWorkspaces()
      matchedWs = matchWorkspace(note, workspaces)
    }

    const workspaceId = note.workspaceId ?? matchedWs?.id
    const terminalId = note.terminalId ?? matchedWs?.defaultTerminalId
    if (workspaceId && !note.workspaceId) {
      notes = notes.map((n) => (n.id === id ? { ...n, workspaceId } : n))
    }

    const isPaired = Boolean(matchedWs?.environment && matchedWs.environment !== 'local')

    if (openFile && note.filePath) {
      // 1. Try desktop Host API editor.open first (fastest and works whenever the desktop renderer knows the workspace)
      if (workspaceId) {
        try {
          if (!isPaired) {
            await orca.host.call('workspace.open', { workspaceId })
          }
          await orca.host.call('editor.open', { workspaceId, path: note.filePath })
          return { ok: true, action: 'file', message: `Opened ${note.filePath}` }
        } catch (err) {
          orca.log(
            `editor.open failed (${workspaceId}): ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      // 2. For paired environments, try CLI file open; if headless server refuses, jump to workspace & explain clearly
      if (isPaired && matchedWs?.environment) {
        const pairedRes = await jumpViaPairedCli({
          environment: matchedWs.environment,
          worktreeSelector: matchedWs.worktreeSelector ?? `id:${matchedWs.id}`,
          workspaceName: matchedWs.name,
          terminalId,
          agent: note.agent,
          filePath: note.filePath,
          openFile: true
        })
        if (pairedRes.ok && pairedRes.action === 'file') return pairedRes
        return {
          ok: false,
          action: pairedRes.action,
          message: `Open File is not supported on paired remote host (${matchedWs.environment}): ${note.filePath}`
        }
      }

      return {
        ok: false,
        action: 'none',
        message: `Could not open file: ${note.filePath}`
      }
    }

    // Fast path: Host API terminal.focus (avoids spawning orca.exe when desktop already knows the handle)
    if (terminalId) {
      try {
        const res = (await orca.host.call('terminal.focus', {
          terminalId
        })) as { focused?: boolean }
        if (res?.focused === true) {
          return { ok: true, action: 'terminal', message: 'Focused terminal' }
        }
      } catch {
        // Fall through to paired CLI or workspace.open
      }
    }

    // Paired environment path: switch Orca Desktop view via CLI
    if (isPaired && matchedWs?.environment) {
      const pairedRes = await jumpViaPairedCli({
        environment: matchedWs.environment,
        worktreeSelector: matchedWs.worktreeSelector ?? `id:${matchedWs.id}`,
        workspaceName: matchedWs.name,
        terminalId,
        agent: note.agent,
        openFile: false
      })
      if (pairedRes.ok) return pairedRes
      orca.log(`Paired jump failed (${matchedWs.environment}): ${pairedRes.message}`)
    }

    if (!workspaceId && !terminalId) {
      orca.log(
        `Jump miss for note ${id}: path=${note.workspacePath ?? ''} branch=${note.branch ?? ''} name=${note.workspaceName ?? ''} (known workspaces=${workspaces.length})`
      )
    }

    if (workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        return { ok: true, action: 'workspace', message: `Opened ${note.workspaceName ?? workspaceId}` }
      } catch (err) {
        return {
          ok: false,
          action: 'none',
          message: `Could not open workspace: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }

    return { ok: false, action: 'none', message: 'No matching workspace or terminal found.' }
  })

  // --- Commands ---

  orca.commands.register('ai-inbox.syncNow', async () => {
    const snap = await syncAll()
    return `AI Inbox synced: ${snap.unreadCount} unread (${snap.notes.length} total).`
  })

  orca.commands.register('ai-inbox.markAllRead', async () => {
    notes = markAllNotesRead(notes)
    await persistAndBroadcast()
    return 'All AI Inbox notes marked as read.'
  })

  orca.commands.register('ai-inbox.clearArchived', async () => {
    await readyPromise
    const archivedIds = notes.filter((n) => n.archived).map((n) => n.id)
    notes = clearArchivedNotes(notes)
    deleted = recordDeletedIds(deleted, archivedIds)
    await persistAndBroadcast()
    return `Removed ${archivedIds.length} archived notes.`
  })

  // --- Settings & Storage Reactivity ---

  const settingsSub = orca.settings.onDidChange(async () => {
    const all = (await orca.settings.get()) as Record<string, unknown>
    settings = coerceSettings(all)
    await configureIngestors()
    await syncAll()
  })

  const storageSub = orca.storage.onDidChange(async ({ key }) => {
    if (key === STORAGE_KEY_NOTES) {
      const stored = await orca.storage.get(STORAGE_KEY_NOTES)
      notes = deserializeNotes(stored)
      await updateStatusBar()
    } else if (key === STORAGE_KEY_DELETED) {
      const storedDeleted = await orca.storage.get(STORAGE_KEY_DELETED)
      deleted = deserializeDeleted(storedDeleted)
    }
  })

  const runtime: RuntimeState = {
    dispose: async () => {
      disposed = true
      settingsSub.dispose()
      storageSub.dispose()
      if (stopFileWatcher) stopFileWatcher()
      if (pollTimer) clearInterval(pollTimer)
      if (peerPushTimer) clearTimeout(peerPushTimer)
      if (httpReceiver) await httpReceiver.close()
    }
  }
  activeRuntimes.add(runtime)

  // --- Bootstrap ---
  void (async () => {
    try {
      const [storedNotes, storedDeleted, storedSettings] = await Promise.all([
        orca.storage.get(STORAGE_KEY_NOTES),
        orca.storage.get(STORAGE_KEY_DELETED),
        orca.settings.get()
      ])
      notes = deserializeNotes(storedNotes)
      deleted = deserializeDeleted(storedDeleted)
      settings = coerceSettings(storedSettings as Record<string, unknown>)
      await exportStateSnapshot()
      await updateStatusBar()
      await refreshWorkspaces()
      await configureIngestors()
      readyResolve()
      void syncAll()
    } catch (err) {
      readyResolve()
      orca.log(`Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
}

export async function deactivate(): Promise<void> {
  const runtimes = [...activeRuntimes]
  activeRuntimes.clear()
  await Promise.all(runtimes.map((r) => r.dispose()))
}
