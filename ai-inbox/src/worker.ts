import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_SETTINGS,
  STORAGE_KEY_DELETED,
  STORAGE_KEY_GONE,
  STORAGE_KEY_NOTES,
  type ApprovePullRequestResult,
  type CopyResult,
  type InboxNote,
  type InboxSnapshot,
  type IngestItemResult,
  type IngestSummary,
  type JumpResult,
  type NewNoteInput,
  type NewReplyInput,
  type NoteReply,
  type PluginSettings,
  type PullRequestTarget,
  type ReplyIngestResult,
  type ReplyResult,
  type ReplyTarget,
  type SyncStatus
} from './protocol.ts'
import { isSeen } from './protocol.ts'
import {
  clearArchivedNotes,
  closeDoneNotes,
  computeCounts,
  deleteNote,
  deserializeNotes,
  markAllNotesSeen,
  asOpened,
  markNoteOpened,
  type SeenVersion,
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
import { deserializeGone, fitNotes, isLineOfGoneNote, lineMarks, rememberGone } from './core/storage-budget.ts'
import { agentKindOf, describeAlert, readAgentScreen, type AgentKind, type AgentNeed } from './core/agent-alert.ts'
import { extractTerminalRecords, type ParsedRecords } from './core/parser.ts'
import {
  enrichNoteWithWorkspace,
  formatHostLabel,
  matchWorkspace,
  type WorkspaceEntry
} from './core/workspace-match.ts'
import { startHttpReceiver, type HttpReceiverHandle } from './ingestors/http-server.ts'
import { readLocalInboxRecords, watchLocalInboxFile } from './ingestors/local-file.ts'
import { parseSshTargets, pullSshTargets } from './ingestors/ssh-pull.ts'
import {
  discoverPairedWorkspaces,
  jumpViaPairedCli,
  listPairedTerminals,
  sendViaPairedCli,
  showPairedTerminal
} from './ingestors/orca-cli-bridge.ts'
import {
  appendReply,
  applyAiReply,
  cleanSingleLine,
  createReplyId,
  describeReplyTarget,
  nextThreadAt,
  formatReplyMessage,
  isValidTerminalHandle,
  resolveReplyRoute,
  sanitizeReplyText,
  suggestReplyTerminal,
  type ReplyRoute,
  type TerminalCandidate
} from './core/reply.ts'
import { findOnlyPullRequest, refKey, senderLastSaidAt, type PullRequestRef } from './core/pull-request.ts'
import { labelNotes, linkedPullRequest, parseLabelGroups } from './core/pull-request-labels.ts'
import { approvePullRequest, lookUpLabels, lookUpPullRequest } from './ingestors/github-cli.ts'
import { writeClipboard } from './ingestors/clipboard.ts'
import { writeStateSnapshot } from './ingestors/state-snapshot.ts'
import { parseSyncPeers, syncWithPeer } from './ingestors/peer-sync.ts'

interface RuntimeState {
  dispose: () => Promise<void>
}

const activeRuntimes = new Set<RuntimeState>()

/** What decides where a note's reply goes; a note that changed any of it must be checked again. */
function replyRouteKey(note: InboxNote): string {
  return JSON.stringify([
    note.terminalId,
    note.terminalTitle,
    note.workspaceId,
    note.workspacePath,
    note.workspaceName,
    note.branch,
    note.hostId,
    note.hostLabel
  ])
}

function withReplyTerminal(note: InboxNote, terminalId: string, terminalTitle: string | undefined): InboxNote {
  const { terminalTitle: _old, movedFrom: _from, ...rest } = note
  const movedFrom = terminalId === note.terminalId ? note.movedFrom : (note.movedFrom ?? note.terminalId)
  return { ...rest, terminalId, ...(terminalTitle ? { terminalTitle } : {}), ...(movedFrom ? { movedFrom } : {}) }
}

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
    replyEnabled:
      typeof s.replyEnabled === 'boolean' ? s.replyEnabled : DEFAULT_SETTINGS.replyEnabled,
    approvePullRequests:
      typeof s.approvePullRequests === 'boolean' ? s.approvePullRequests : DEFAULT_SETTINGS.approvePullRequests,
    pullRequestLabels:
      typeof s.pullRequestLabels === 'string' ? s.pullRequestLabels : DEFAULT_SETTINGS.pullRequestLabels,
    replyAuthorLabel:
      typeof s.replyAuthorLabel === 'string'
        ? s.replyAuthorLabel.slice(0, 60)
        : DEFAULT_SETTINGS.replyAuthorLabel,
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

/** How long an agent may look busy or signing in, while Orca says it waits, before its screen is read again. */
const AGENT_RECHECK_MS = 45_000
/** The same request seen again this soon is the state going back and forth, not a new request. */
const AGENT_FLAP_MS = 2 * 60 * 1000
const LABELS_FRESH_MS = 5 * 60 * 1000

export default function activate(orca: OrcaWorkerApi): void {
  let notes: InboxNote[] = []
  let deleted: Record<string, number> = {}
  /** Notes that left the inbox, so that their old lines, read again, do not bring them back. */
  let gone: Record<string, number> = {}
  /** The lines each note was made of, by note id; every sync reads them all again. */
  const linesOf = new Map<string, Map<string, number>>()
  /** The notes as last saved (or read), to see which ones have left. */
  let savedNotes: readonly InboxNote[] = []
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

  /** One stay of an agent in one state, with what was already told about it. */
  interface AgentRun {
    state: string
    told?: string
    recheck?: ReturnType<typeof setTimeout>
  }
  const agentRuns = new Map<string, AgentRun>()
  /** What the newest alert of each dedupeKey was asked about, where its words alone do not tell. */
  const agentAsked = new Map<string, string | undefined>()
  let lastPairedDiscoveryError: string | null = null
  const labelsOf = new Map<string, { names: readonly string[]; askedAt: number; answered: boolean }>()
  let askingLabels = false
  let lastLabelsError: string | null = null

  function buildSnapshot(): InboxSnapshot {
    const { unreadCount, blockerCount } = computeCounts(notes)
    return {
      notes,
      unreadCount,
      blockerCount,
      replyEnabled: settings.replyEnabled,
      labels: labelNotes(notes, parseLabelGroups(settings.pullRequestLabels), (key) => labelsOf.get(key)?.names),
      status: { ...syncStatus }
    }
  }

  async function refreshLabels(): Promise<void> {
    if (disposed || askingLabels || parseLabelGroups(settings.pullRequestLabels).length === 0) return
    const now = Date.now()
    const wanted = new Map<string, PullRequestRef>()
    for (const note of notes) {
      const ref = linkedPullRequest(note)
      if (!ref) continue
      const known = labelsOf.get(refKey(ref))
      const mayChange = !known?.answered || (!note.read && !note.archived)
      if (!known || (mayChange && now - known.askedAt >= LABELS_FRESH_MS)) wanted.set(refKey(ref), ref)
    }
    if (wanted.size === 0) return

    askingLabels = true
    let found: Map<string, string[]> | null = null
    try {
      found = await lookUpLabels([...wanted.values()])
      lastLabelsError = null
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      if (detail !== lastLabelsError) orca.log(`Could not read pull request labels: ${detail}`)
      lastLabelsError = detail
    } finally {
      askingLabels = false
    }
    let changed = false
    for (const key of wanted.keys()) {
      const before = labelsOf.get(key)
      const names = found?.get(key) ?? before?.names ?? []
      if (names.join('\n') !== (before?.names ?? []).join('\n')) changed = true
      labelsOf.set(key, { names, askedAt: now, answered: found?.has(key) === true })
    }
    if (changed && !disposed) orca.panels.post('inbox.updated', buildSnapshot())
    void refreshLabels()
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
    options: {
      pushPeers?: boolean
      notifyReplies?: readonly { note: InboxNote; reply: NoteReply }[]
      removedNotes?: readonly InboxNote[]
    } = {}
  ): Promise<InboxSnapshot> {
    const fitted = fitNotes(notes)
    if (fitted.length < notes.length) {
      orca.log(`Removed ${notes.length - fitted.length} old note(s): the inbox was close to Orca's storage limit.`)
    }
    const nextGone = rememberGone(
      gone,
      [...savedNotes, ...notes, ...notifyNewNotes, ...(options.removedNotes ?? [])],
      fitted,
      linesOf
    )
    const goneChanged = nextGone !== gone
    gone = nextGone
    notes = fitted
    savedNotes = fitted
    const present = new Set(fitted.map((n) => n.id))
    for (const id of linesOf.keys()) if (!present.has(id)) linesOf.delete(id)
    // Both start before anything else can run, so the notes saved are the ones that were made to fit.
    await Promise.all([
      goneChanged ? orca.storage.set(STORAGE_KEY_GONE, gone) : undefined,
      orca.storage.set(STORAGE_KEY_NOTES, notes as unknown as Parameters<typeof orca.storage.set>[1])
    ])
    await orca.storage.set(
      STORAGE_KEY_DELETED,
      deleted as unknown as Parameters<typeof orca.storage.set>[1]
    )
    await exportStateSnapshot()
    await updateStatusBar()
    void refreshLabels()
    const snapshot = buildSnapshot()
    orca.panels.post('inbox.updated', snapshot)

    for (const item of notifyNewNotes) {
      // A note there was no room for, such as an old one a peer still holds, is not announced.
      if (!present.has(item.id)) continue
      if (item.read || isSeen(item) || !shouldNotify(item.level, settings.notifyOnPriority)) continue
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

    // An agent answering in a thread is answering the user, so the note's level does not gate it;
    // only turning notifications off does.
    if (settings.notifyOnPriority !== 'none') {
      for (const { note, reply } of options.notifyReplies ?? []) {
        try {
          const prefix = note.hostLabel && note.hostLabel !== 'local' ? `[${note.hostLabel}] ` : ''
          const text = reply.text.replace(/\s+/g, ' ')
          await orca.host.call('notifications.show', {
            title: `${prefix}Reply: ${note.title}`,
            body: text.length > 200 ? `${text.slice(0, 199)}…` : text
          })
        } catch {
          // Ignore notification errors in headless/restricted environments
        }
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
            const merged = mergePeerState({ notes, deleted }, remote, settings.maxItems, Date.now(), gone)
            if (merged.changed) {
              notes = merged.notes
              deleted = merged.deleted
              await persistAndBroadcast(merged.addedNotes, {
                pushPeers: false,
                notifyReplies: merged.addedReplies,
                removedNotes: merged.removedNotes
              })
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
    let bookkept = false
    const newlyAdded: InboxNote[] = []
    const results: IngestItemResult[] = []

    for (const raw of inputs) {
      const enriched = enrichNoteWithWorkspace(raw, workspaces)
      if (isLineOfGoneNote(enriched, notes, gone)) {
        suppressedCount += 1
        results.push({ outcome: 'suppressed_archived', title: raw.title })
        continue
      }
      const res = upsertNote(notes, enriched, settings.maxItems)
      notes = res.notes
      const noteId = res.added?.id ?? res.existingId
      if (noteId !== undefined) {
        const lines = linesOf.get(noteId) ?? new Map<string, number>()
        for (const [mark, sentAt] of lineMarks(enriched)) lines.set(mark, Math.max(lines.get(mark) ?? 0, sentAt))
        if (lines.size > 0) linesOf.set(noteId, lines)
      }
      if (res.updated) bookkept = true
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
        // An agent's alert reuses its note, so a new stop is announced from the note it reopened.
        if (enriched.source === 'agent-event' && enriched.reopen) {
          const next = notes.find((n) => n.id === res.existingId)
          if (next) newlyAdded.push(next)
        }
      } else if (res.outcome === 'deduplicated') {
        deduplicatedCount += 1
      } else if (res.outcome === 'suppressed_read' || res.outcome === 'suppressed_archived') {
        suppressedCount += 1
      }
    }

    if (addedCount > 0 || updatedCount > 0 || bookkept) {
      // A later line in the same batch may have marked a new note read; notify on its final state.
      const finalAdded = newlyAdded.map((n) => notes.find((x) => x.id === n.id) ?? n)
      await persistAndBroadcast(finalAdded)
    }
    return {
      added: addedCount,
      updated: updatedCount,
      deduplicated: deduplicatedCount,
      suppressed: suppressedCount,
      results
    }
  }

  async function ingestReplies(inputs: readonly NewReplyInput[]): Promise<ReplyIngestResult[]> {
    const results: ReplyIngestResult[] = []
    const added: { note: InboxNote; reply: NoteReply }[] = []
    for (const input of inputs) {
      const applied = applyAiReply(notes, input)
      results.push(applied.result)
      if (!applied.added) continue
      notes = applied.notes
      added.push(applied.added)
    }
    if (added.length > 0) {
      // A later reply in the same batch may have replaced the note object; notify with the final one.
      const final = added.map(({ note, reply }) => ({ note: notes.find((n) => n.id === note.id) ?? note, reply }))
      await persistAndBroadcast([], { notifyReplies: final })
    }
    return results
  }

  async function scanTerminalForMarkers(
    terminalId: string,
    workspace?: WorkspaceEntry | null
  ): Promise<ParsedRecords> {
    if (!settings.scanTerminalMarkers) return { notes: [], replies: [] }
    try {
      const res = (await orca.host.call('terminal.read', {
        terminalId,
        maxLines: 120
      })) as { lines?: string[] }
      const lines = Array.isArray(res?.lines) ? res.lines : []
      return extractTerminalRecords(lines, {
        terminalId,
        workspaceId: workspace?.id,
        workspaceName: workspace?.name,
        workspacePath: workspace?.path,
        branch: workspace?.branch ?? undefined,
        hostId: workspace?.hostId ?? undefined,
        hostLabel: formatHostLabel(workspace?.hostId)
      })
    } catch {
      return { notes: [], replies: [] }
    }
  }

  async function runSingleSyncPass(): Promise<InboxSnapshot> {
    const errors: string[] = []
    const collected: NewNoteInput[] = []
    const collectedReplies: NewReplyInput[] = []

    await refreshWorkspaces()

    if (settings.localInboxFile.trim()) {
      try {
        const local = await readLocalInboxRecords(settings.localInboxFile)
        collected.push(...local.notes)
        collectedReplies.push(...local.replies)
      } catch (err) {
        errors.push(`local file: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const sshTargets = parseSshTargets(settings.sshTargets)
    syncStatus.sshTargetCount = sshTargets.length
    if (sshTargets.length > 0) {
      const pulled = await pullSshTargets(sshTargets)
      collected.push(...pulled.notes)
      collectedReplies.push(...pulled.replies)
      errors.push(...pulled.errors)
    }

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
          collected.push(...markers.notes)
          collectedReplies.push(...markers.replies)
        }
      } catch {
        // Ignore when no workspace is focused
      }
    }

    const peerErrors = await syncPeersOnce()
    errors.push(...peerErrors)

    syncStatus.lastSyncAt = Date.now()
    syncStatus.lastError = errors.length > 0 ? errors.join(' | ') : null

    // Notes first, so a reply to a note that arrives in the same pass finds it.
    if (collected.length > 0) await ingestNotes(collected)
    if (collectedReplies.length > 0) await ingestReplies(collectedReplies)
    void refreshLabels()
    if (collected.length === 0) {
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
          onReply: async (reply) => {
            await readyPromise
            return (await ingestReplies([reply]))[0] ?? { outcome: 'invalid' }
          },
          onSync: async (remote) => {
            await readyPromise
            const merged = mergePeerState({ notes, deleted }, remote, settings.maxItems, Date.now(), gone)
            if (merged.changed) {
              notes = merged.notes
              deleted = merged.deleted
              await persistAndBroadcast(merged.addedNotes, {
                pushPeers: false,
                notifyReplies: merged.addedReplies,
                removedNotes: merged.removedNotes
              })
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

  type AgentStatusEvent = Parameters<Parameters<typeof orca.events.on<'agent.status.changed'>>[1]>[0]

  function matchEventWorkspace(event: AgentStatusEvent): { wsId?: string; matchedWs: WorkspaceEntry | null } {
    const wsId = event.workspaceListId ?? event.workspaceId ?? undefined
    return { wsId, matchedWs: wsId ? (workspaces.find((w) => w.id === wsId) ?? null) : null }
  }

  /** The newest lines of the agent's terminal, or null when they cannot be read. */
  async function readAgentTerminal(terminalId: string | undefined): Promise<string[] | null> {
    if (!terminalId) return null
    try {
      const res = (await orca.host.call('terminal.read', { terminalId, maxLines: 120 })) as { lines?: string[] }
      return Array.isArray(res?.lines) ? res.lines : null
    } catch {
      // Terminal read may be unavailable or denied
      return null
    }
  }

  async function findAgentKind(
    terminalId: string | undefined,
    workspaceId: string | undefined,
    lines: readonly string[]
  ): Promise<AgentKind | undefined> {
    if (terminalId && workspaceId) {
      try {
        const res = (await orca.host.call('agents.list', { workspaceId })) as {
          agents?: { terminalId: string | null; agent?: string | null }[]
        }
        const listed = agentKindOf(res?.agents?.find((a) => a.terminalId === terminalId)?.agent)
        if (listed) return listed
      } catch {
        // The screen may still tell which agent it is.
      }
    }
    return agentKindOf(null, lines)
  }

  async function raiseAgentAlert(
    event: AgentStatusEvent,
    run: AgentRun,
    need: AgentNeed | { kind: 'login' } | { kind: 'done' },
    lines: readonly string[]
  ): Promise<void> {
    if (event.state === 'working') return
    const key = event.terminalId ?? event.paneKey
    const { wsId, matchedWs } = matchEventWorkspace(event)
    const agent = await findAgentKind(event.terminalId, wsId, lines)
    // The agent went on while its screen was read: nobody has to answer any more.
    if (need.kind !== 'done' && agentRuns.get(key) !== run) return

    const text = describeAlert(need, { title: event.title, workspaceName: matchedWs?.name, agent }, event.state)
    // One stay in a state is told once, however often Orca reports it or the screen is read again.
    const asked = 'asked' in need ? need.asked : undefined
    const told = `${text.title}\n${text.body}\n${asked ?? ''}`
    if (run.told === told) return
    run.told = told

    const now = Date.now()
    const dedupeKey = `agent:${key}:${event.state}`
    const prev = notes.find((n) => n.dedupeKey === dedupeKey)
    // Nothing tells two requests apart when the screen cannot be read: one a person has dealt with is over.
    const unseen = need.kind === 'choice' && asked === undefined
    const flapped =
      need.kind !== 'done' &&
      prev !== undefined &&
      agentAsked.get(dedupeKey) === asked &&
      !(unseen && (prev.read || prev.archived || isSeen(prev))) &&
      prev.title === text.title &&
      prev.body === text.body &&
      // Not `updatedAt`: reading or archiving the note moves that one.
      now - prev.createdAt < AGENT_FLAP_MS
    agentAsked.set(dedupeKey, asked)
    await ingestNotes([
      {
        ...text,
        dedupeKey,
        reopen: !flapped,
        source: 'agent-event',
        hostId: matchedWs?.hostId ?? undefined,
        hostLabel: formatHostLabel(matchedWs?.hostId),
        workspaceId: matchedWs?.id ?? wsId,
        workspaceName: matchedWs?.name,
        workspacePath: matchedWs?.path,
        branch: matchedWs?.branch ?? undefined,
        terminalId: event.terminalId,
        agent: event.title?.trim() || agent || 'Agent',
        tags: [event.state],
        createdAt: now
      }
    ])
  }

  async function alertFromScreen(event: AgentStatusEvent, run: AgentRun, lines: string[] | null, again: boolean): Promise<void> {
    const key = event.terminalId ?? event.paneKey
    if (disposed || !settings.autoCaptureAgentAlerts || agentRuns.get(key) !== run) return
    // Without a screen nothing can be told apart, and a stopped agent must not go unnoticed.
    const reading = lines ? readAgentScreen(lines) : ({ kind: 'choice' } as const)
    if (reading.kind === 'working' || reading.kind === 'unknown' || reading.kind === 'signing-in') {
      if (again) {
        if (reading.kind === 'signing-in') await raiseAgentAlert(event, run, { kind: 'login' }, lines ?? [])
        return
      }
      // Signing in usually passes by itself, and a question can be drawn after its event: look once more.
      // Repeated events must not push the second look back.
      if (run.recheck) return
      run.recheck = setTimeout(() => {
        run.recheck = undefined
        void (async () => {
          const later = await readAgentTerminal(event.terminalId)
          if (later) await alertFromScreen(event, run, later, true)
        })().catch((err) => orca.log(`Agent alert failed: ${err instanceof Error ? err.message : String(err)}`))
      }, AGENT_RECHECK_MS)
      return
    }
    clearTimeout(run.recheck)
    run.recheck = undefined
    await raiseAgentAlert(event, run, reading, lines ?? [])
  }

  orca.events.on('agent.status.changed', async (event) => {
    const key = event.terminalId ?? event.paneKey
    let run = agentRuns.get(key)
    const entered = run?.state !== event.state
    if (!run || entered) {
      clearTimeout(run?.recheck)
      run = { state: event.state }
      agentRuns.set(key, run)
    }
    // An event can start the worker; the stored notes must be there before one is added or reopened.
    await readyPromise
    if (event.state === 'working') return

    if (workspaces.length === 0) await refreshWorkspaces()
    const { wsId, matchedWs } = matchEventWorkspace(event)
    const lines = await readAgentTerminal(event.terminalId)
    if (lines && settings.scanTerminalMarkers) {
      const markers = extractTerminalRecords(lines, {
        terminalId: event.terminalId,
        workspaceId: matchedWs?.id ?? wsId,
        workspaceName: matchedWs?.name,
        workspacePath: matchedWs?.path,
        branch: matchedWs?.branch ?? undefined,
        hostId: matchedWs?.hostId ?? undefined,
        hostLabel: formatHostLabel(matchedWs?.hostId)
      })
      if (markers.notes.length > 0) await ingestNotes(markers.notes)
      if (markers.replies.length > 0) await ingestReplies(markers.replies)
    }

    if (event.state === 'done') {
      if (settings.captureDoneAlerts && entered) await raiseAgentAlert(event, run, { kind: 'done' }, lines ?? [])
      return
    }
    await alertFromScreen(event, run, lines, false)
  })

  orca.events.on('workspace.changed', async () => {
    await refreshWorkspaces()
    orca.panels.post('inbox.updated', buildSnapshot())
  })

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

  orca.panels.handle('inbox.opened', async (input) => {
    await readyPromise
    const next = markNoteOpened(notes, input as SeenVersion)
    if (next === notes) return buildSnapshot()
    notes = next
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
    notes = setNoteField(notes, id, { archived, read: archived })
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
    notes = markAllNotesSeen(notes, hostId)
    return persistAndBroadcast()
  })

  orca.panels.handle('inbox.closeDone', async (input) => {
    await readyPromise
    const { ids } = input as { ids: string[] }
    notes = closeDoneNotes(notes, ids)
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

  async function resolveRouteFor(note: InboxNote): Promise<ReplyRoute> {
    let route = resolveReplyRoute(note, workspaces)
    if (route.ok && route.route === 'local' && !route.workspaceId) {
      await refreshWorkspaces()
      route = resolveReplyRoute(note, workspaces)
    }
    return route
  }

  async function verifyReplyTarget(note: InboxNote, route: ReplyRoute & { ok: true }): Promise<ReplyTarget> {
    const base = {
      route: route.route,
      terminalId: route.terminalId,
      environment: route.route === 'paired' ? route.environment : undefined,
      workspaceName: route.workspaceName
    }

    if (route.route === 'paired') {
      const info = await showPairedTerminal({
        environment: route.environment,
        terminalId: route.terminalId
      })
      if (!info.found) {
        if (!info.gone) return { ok: false, ...base, message: info.message }
        if (!route.worktreeSelector) return { ok: false, ...base, message: info.message }
        const listed = await listPairedTerminals({ environment: route.environment, worktreeSelector: route.worktreeSelector })
        return replaceClosedTerminal(note, base, info.message, listed)
      }
      if (info.writable === false) {
        return { ok: false, ...base, message: `Terminal ${route.terminalId} does not accept input.` }
      }
      const target = { ...base, terminalTitle: info.title }
      return { ok: true, ...target, verified: true, message: describeReplyTarget(target) }
    }

    if (route.workspaceId) {
      try {
        const res = (await orca.host.call('terminal.list', { workspaceId: route.workspaceId })) as {
          terminals?: { id: string; title?: string }[]
          truncated?: boolean
        }
        const terminals = Array.isArray(res?.terminals) ? res.terminals : []
        const found = terminals.find((t) => t.id === route.terminalId)
        if (found) {
          const target = { ...base, terminalTitle: found.title?.trim() || undefined }
          return { ok: true, ...target, verified: true, message: describeReplyTarget(target) }
        }
        if (!res?.truncated) {
          return replaceClosedTerminal(
            note,
            base,
            `Terminal ${route.terminalId} is no longer open in ${route.workspaceName ?? route.workspaceId}.`,
            { ok: true, terminals: await markAgentTerminals(route.workspaceId, terminals) }
          )
        }
      } catch (err) {
        orca.log(`terminal.list failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { ok: true, ...base, verified: false, message: describeReplyTarget(base) }
  }

  async function markAgentTerminals(
    workspaceId: string,
    terminals: readonly { id: string; title?: string }[]
  ): Promise<TerminalCandidate[]> {
    // Without the agent list no terminal counts as an agent, and the person chooses.
    const agentTerminals = new Set<string>()
    try {
      const res = (await orca.host.call('agents.list', { workspaceId })) as {
        agents?: { terminalId: string | null }[]
      }
      for (const a of res?.agents ?? []) if (a.terminalId) agentTerminals.add(a.terminalId)
    } catch (err) {
      orca.log(`agents.list failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    return terminals.map((t) => ({
      terminalId: t.id,
      ...(t.title?.trim() ? { title: t.title.trim() } : {}),
      agent: agentTerminals.has(t.id)
    }))
  }

  /**
   * The note's terminal is gone: the terminals open in its workspace, for the person to pick one. The
   * one the rule suggests (same title, else the only agent terminal) comes first and is marked, but
   * nothing is sent until the person picks a terminal.
   */
  function replaceClosedTerminal(
    note: InboxNote,
    base: Omit<ReplyTarget, 'ok' | 'message'>,
    gone: string,
    listed: { ok: true; terminals: TerminalCandidate[] } | { ok: false; message: string }
  ): ReplyTarget {
    if (!listed.ok) return { ok: false, ...base, message: `${gone} ${listed.message}` }
    const open = listed.terminals.filter((t) => t.terminalId !== note.terminalId && isValidTerminalHandle(t.terminalId))
    if (open.length === 0) {
      return { ok: false, ...base, message: `${gone} No other terminal is open there to reply to.` }
    }
    const suggested = suggestReplyTerminal(note.terminalTitle, open)
    const ordered = suggested ? [suggested, ...open.filter((t) => t !== suggested)] : open
    const where = [base.workspaceName ?? 'unknown workspace', base.environment ?? 'local'].join(' · ')
    return {
      ok: false,
      ...base,
      message: `${gone} Choose the terminal in ${where} to reply to:`,
      choices: ordered.map((t) => ({ terminalId: t.terminalId, ...(t.title ? { title: t.title } : {}) })),
      ...(suggested ? { suggested: suggested.terminalId } : {})
    }
  }

  /** Answers without undefined fields: Orca refuses a panel answer that is not plain JSON. */
  function plainJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
  }

  const repliesInFlight = new Set<string>()

  orca.panels.handle('inbox.replyTarget', async (input): Promise<ReplyTarget> => {
    await readyPromise
    if (!settings.replyEnabled) return { ok: false, message: 'Replies are turned off in settings.' }
    const { id } = input as { id: string }
    const note = notes.find((n) => n.id === id)
    if (!note) return { ok: false, message: 'Note not found.' }
    const route = await resolveRouteFor(note)
    if (!route.ok) return { ok: false, message: route.reason }
    return plainJson(await verifyReplyTarget(note, route))
  })

  orca.panels.handle('inbox.reply', async (input): Promise<ReplyResult> => plainJson(await sendReply(input)))

  async function sendReply(input: unknown): Promise<ReplyResult> {
    await readyPromise
    if (!settings.replyEnabled) return { ok: false, message: 'Replies are turned off in settings.' }
    const { id, text, terminalId, environment, chosen: picked } = input as {
      id: string
      text: unknown
      terminalId?: unknown
      environment?: unknown
      chosen?: unknown
    }
    const note = notes.find((n) => n.id === id)
    if (!note) return { ok: false, message: 'Note not found.' }
    const sanitized = sanitizeReplyText(text)
    if (!sanitized.ok) return { ok: false, message: sanitized.reason }
    if (repliesInFlight.has(note.id)) {
      return { ok: false, message: 'A reply to this note is still being sent.' }
    }

    repliesInFlight.add(note.id)
    try {
      const route = await resolveRouteFor(note)
      if (!route.ok) return { ok: false, message: route.reason }
      // The note can be re-ingested or merged from a peer between preview and send, so the
      // terminal the person confirmed must still be the note's destination.
      const currentEnvironment = route.route === 'paired' ? route.environment : undefined
      const changed = {
        ok: false,
        message: 'The destination of this note changed since you opened it. Close the note and open it again to see the new destination.'
      }
      if (!isValidTerminalHandle(terminalId) || currentEnvironment !== (environment ?? undefined)) return changed
      // The note's own terminal, or, once it has closed, one the person picked from those open in its
      // workspace now.
      const verified = await verifyReplyTarget(note, route)
      const chosen =
        verified.ok || picked !== true ? undefined : verified.choices?.find((c) => c.terminalId === terminalId)
      if (verified.ok ? verified.terminalId !== terminalId : !chosen) {
        return verified.ok ? changed : { ok: false, message: verified.message }
      }
      // The note may have been re-pointed while it was checked; then the check no longer holds.
      const current = notes.find((n) => n.id === note.id)
      if (!current || replyRouteKey(current) !== replyRouteKey(note)) return changed
      const terminalTitle = verified.ok ? verified.terminalTitle : chosen?.title
      const message = formatReplyMessage(note, sanitized.text)
      let sent: { ok: boolean; message: string }
      if (route.route === 'paired') {
        sent = await sendViaPairedCli({
          environment: route.environment,
          terminalId,
          text: message
        })
      } else {
        try {
          const res = (await orca.host.call('terminal.sendText', {
            terminalId,
            text: message,
            enter: true
          })) as { accepted?: boolean }
          sent =
            res?.accepted === true
              ? { ok: true, message: `Sent to ${terminalId}` }
              : { ok: false, message: `Terminal ${terminalId} did not accept the reply.` }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          const code = (err as { code?: string } | null)?.code
          sent = {
            ok: false,
            message:
              code === 'timeout' || code === 'cancelled'
                ? `Could not confirm delivery to ${terminalId} (${detail}). Check the terminal before sending again.`
                : `Could not send to ${terminalId}: ${detail}`
          }
        }
      }
      if (!sent.ok) {
        orca.log(`Reply to note ${note.id} failed: ${sent.message}`)
        return sent
      }

      const now = Date.now()
      // Later replies go straight to the terminal that took the place of a closed one, and the
      // title lets a later replacement be found too.
      // A newer line from the sender may have named another terminal while the text was delivered;
      // that one stays.
      if (terminalId !== note.terminalId || (terminalTitle && !note.terminalTitle)) {
        notes = notes.map((n) =>
          n.id === note.id && replyRouteKey(n) === replyRouteKey(note) ? withReplyTerminal(n, terminalId, terminalTitle) : n
        )
      }
      // The note may have gained answers while the text was being delivered.
      const thread = notes.find((n) => n.id === note.id)?.replies
      const shown = new Set((note.replies ?? []).map((r) => r.id))
      const answeredDuringSend = thread?.some((r) => r.from === 'ai' && !shown.has(r.id))
      notes = appendReply(notes, note.id, {
        id: createReplyId(now),
        from: 'user',
        at: nextThreadAt(thread, now),
        text: sanitized.text,
        terminalId,
        target: describeReplyTarget({
          workspaceName: route.workspaceName,
          terminalId,
          environment: route.route === 'paired' ? route.environment : undefined
        }),
        by: settings.replyAuthorLabel.trim() || 'Orca Desktop'
      }, now)
      if (!answeredDuringSend) notes = notes.map((n) => (n.id === note.id ? asOpened(n, now) : n))
      try {
        const snapshot = await persistAndBroadcast()
        return { ok: true, message: sent.message, snapshot }
      } catch (err) {
        // The text is already in the agent's terminal. Reported as a failure, it would stay in the
        // box and invite a second send.
        const detail = err instanceof Error ? err.message : String(err)
        orca.log(`Reply to note ${note.id} was sent but not saved: ${detail}`)
        return {
          ok: true,
          message: sent.message,
          warning: `The reply was sent, but the inbox could not save it (${detail}). Do not send it again.`,
          snapshot: buildSnapshot()
        }
      }
    } finally {
      repliesInFlight.delete(note.id)
    }
  }

  async function pullRequestOf(id: string): Promise<{ target: PullRequestTarget; id?: string }> {
    const note = notes.find((n) => n.id === id)
    const ref = note && settings.approvePullRequests && settings.replyEnabled ? findOnlyPullRequest(note) : null
    if (!note || !ref) return { target: { state: 'none' } }
    return lookUpPullRequest(ref, senderLastSaidAt(note))
  }

  orca.panels.handle('inbox.pullRequest', async (input): Promise<PullRequestTarget> => {
    await readyPromise
    return (await pullRequestOf((input as { id: string }).id)).target
  })

  orca.panels.handle('inbox.approvePullRequest', async (input): Promise<ApprovePullRequestResult> => {
    await readyPromise
    const { id, label, head } = input as { id: string; label: string; head: string }
    const { target, id: pullRequestId } = await pullRequestOf(id)
    if (target.state === 'unavailable') return { ok: false, message: `Nothing was approved or sent: ${target.message}.`, target }
    const asShown = target.state !== 'none' && target.label === label && target.head === head
    if (target.state === 'approved' && asShown) return { ok: true, message: `${target.label} is approved.`, target }
    if (target.state !== 'ready' || !asShown || !pullRequestId) {
      return { ok: false, message: 'Nothing was approved or sent: the pull request changed since you opened this note.', target }
    }
    try {
      await approvePullRequest(pullRequestId, head)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      orca.log(`Approving ${target.label} failed: ${detail}`)
      return { ok: false, message: `Could not confirm the approval of ${target.label}, and nothing was sent to the agent: ${detail}`, target }
    }
    return { ok: true, message: `${target.label} is approved.`, target: { ...target, state: 'approved' } }
  })

  orca.panels.handle('inbox.copy', async (input): Promise<CopyResult> => {
    await readyPromise
    const { id, field } = input as { id: string; field: 'id' | 'dedupeKey' }
    const note = notes.find((n) => n.id === id)
    if (!note) return { ok: false, message: 'Note not found.' }
    const value = cleanSingleLine(field === 'dedupeKey' ? (note.dedupeKey ?? '') : note.id)
    if (!value) return { ok: false, message: 'This note has no key.' }
    try {
      await writeClipboard(value)
      return { ok: true, message: `Copied ${field === 'dedupeKey' ? 'key' : 'ID'}: ${value}` }
    } catch (err) {
      return {
        ok: false,
        message: `Could not copy (${err instanceof Error ? err.message : String(err)}). Value: ${value}`
      }
    }
  })

  orca.commands.register('ai-inbox.syncNow', async () => {
    const snap = await syncAll()
    return `AI Inbox synced: ${snap.unreadCount} unread (${snap.notes.length} total).`
  })

  orca.commands.register('ai-inbox.markAllRead', async () => {
    notes = markAllNotesSeen(notes)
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

  const settingsSub = orca.settings.onDidChange(async () => {
    const all = (await orca.settings.get()) as Record<string, unknown>
    settings = coerceSettings(all)
    await configureIngestors()
    await syncAll()
    if (!disposed) orca.panels.post('inbox.updated', buildSnapshot())
  })

  const storageSub = orca.storage.onDidChange(async ({ key }) => {
    if (key === STORAGE_KEY_NOTES) {
      const stored = await orca.storage.get(STORAGE_KEY_NOTES)
      notes = deserializeNotes(stored)
      // What another writer left out did not leave by a choice made here, so it is not remembered as gone.
      savedNotes = notes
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
      for (const run of agentRuns.values()) clearTimeout(run.recheck)
      if (httpReceiver) await httpReceiver.close()
    }
  }
  activeRuntimes.add(runtime)

  void (async () => {
    try {
      const [storedNotes, storedDeleted, storedGone, storedSettings] = await Promise.all([
        orca.storage.get(STORAGE_KEY_NOTES),
        orca.storage.get(STORAGE_KEY_DELETED),
        orca.storage.get(STORAGE_KEY_GONE),
        orca.settings.get()
      ])
      notes = deserializeNotes(storedNotes)
      savedNotes = notes
      deleted = deserializeDeleted(storedDeleted)
      gone = deserializeGone(storedGone)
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
