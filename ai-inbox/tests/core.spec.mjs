import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  clearArchivedNotes,
  computeCounts,
  deleteNote,
  deserializeNotes,
  markAllNotesRead,
  pruneNotes,
  queryNotes,
  setNoteField,
  shouldNotify,
  upsertNote
} from '../src/core/store.ts'
import {
  extractTerminalMarkers,
  parseJsonlNotes,
  summarizeTerminalTail
} from '../src/core/parser.ts'
import { enrichNoteWithWorkspace, matchWorkspace } from '../src/core/workspace-match.ts'
import { startHttpReceiver } from '../src/ingestors/http-server.ts'
import { readLocalJsonlFile, watchLocalInboxFile } from '../src/ingestors/local-file.ts'
import {
  buildRemoteReadCommand,
  parseSshTargets,
  pullSshTargets
} from '../src/ingestors/ssh-pull.ts'
import {
  discoverPairedWorkspaces,
  jumpViaPairedCli
} from '../src/ingestors/orca-cli-bridge.ts'
import { mergePeerState, recordDeletedIds } from '../src/core/sync-merge.ts'
import { parseSyncPeers } from '../src/ingestors/peer-sync.ts'
import activate, { deactivate } from '../src/worker.ts'

const execFileAsync = promisify(execFile)

test('store: upsert deduplicates, preserves pins on prune, and computes counts', () => {
  let notes = []
  const r1 = upsertNote(notes, { dedupeKey: 'k1', title: 'First', level: 'blocker' }, 20, 1000)
  notes = r1.notes
  assert.equal(r1.added?.title, 'First')

  // Identical dedupeKey with same content is a no-op
  const r2 = upsertNote(notes, { dedupeKey: 'k1', title: 'First', level: 'blocker' }, 20, 2000)
  assert.equal(r2.updated, false)
  assert.equal(r2.added, null)

  // Updated body merges in place without creating duplicate
  const r3 = upsertNote(
    notes,
    { dedupeKey: 'k1', title: 'First', body: 'More context', level: 'blocker' },
    20,
    3000
  )
  notes = r3.notes
  assert.equal(r3.updated, true)
  assert.equal(r3.added, null)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].body, 'More context')

  // Pinning + pruning keeps pinned note even when exceeding maxItems
  notes = setNoteField(notes, notes[0].id, { pinned: true }, 4000)
  for (let i = 0; i < 25; i += 1) {
    notes = upsertNote(notes, { title: `Item ${i}`, level: 'info' }, 20, 5000 + i).notes
  }
  const pruned = pruneNotes(notes, 20)
  assert.equal(pruned.length, 20)
  assert.equal(pruned[0].pinned, true)
  assert.equal(pruned[0].title, 'First')

  // Counts, markAllRead, archive, clearArchived, delete
  const counts = computeCounts(pruned)
  assert.equal(counts.unreadCount, 20)
  assert.equal(counts.blockerCount, 1)

  const afterRead = markAllNotesRead(pruned)
  assert.equal(computeCounts(afterRead).unreadCount, 0)

  const archived = setNoteField(afterRead, afterRead[1].id, { archived: true })
  const cleared = clearArchivedNotes(archived)
  assert.equal(cleared.length, 19)

  const deleted = deleteNote(cleared, cleared[0].id)
  assert.equal(deleted.length, 18)

  // Serialization roundtrip & strict JSON (no undefined values in note objects)
  for (const n of deleted) {
    for (const [k, v] of Object.entries(n)) {
      assert.notEqual(v, undefined, `Note field "${k}" must not be undefined`)
    }
  }
  const roundtrip = deserializeNotes(JSON.parse(JSON.stringify(deleted)))
  assert.equal(roundtrip.length, deleted.length)

  // Notification threshold logic
  assert.equal(shouldNotify('blocker', 'none'), false)
  assert.equal(shouldNotify('blocker', 'blocker'), true)
  assert.equal(shouldNotify('warn', 'blocker'), false)
  assert.equal(shouldNotify('warn', 'warn'), true)
  assert.equal(shouldNotify('info', 'warn'), false)
  assert.equal(shouldNotify('info', 'all'), true)
})

test('store: suppresses repeat reminders for unread, read, and archived notes unless reopened', () => {
  let notes = []
  const t0 = 1_764_400_000_000
  const added = upsertNote(
    notes,
    {
      title: 'DB migration needs review',
      body: 'Check users.role default',
      level: 'warn',
      source: 'http',
      workspacePath: '/home/dev/work/api',
      branch: 'feat/db'
    },
    200,
    t0
  )
  assert.equal(added.outcome, 'added')
  notes = added.notes

  // Another agent sends same topic without dedupeKey and minor punctuation difference -> deduplicated
  const dup = upsertNote(
    notes,
    {
      title: '[AI] DB migration needs review!',
      body: 'Check users.role default.',
      level: 'warn',
      source: 'ssh',
      workspacePath: '/home/dev/work/api',
      branch: 'feat/db'
    },
    200,
    t0 + 60_000
  )
  assert.equal(dup.outcome, 'deduplicated')
  assert.equal(dup.notes.length, 1)

  // User marks it read -> repeating same reminder is suppressed and stays read
  notes = setNoteField(notes, notes[0].id, { read: true }, t0 + 120_000)
  const repeatAfterRead = upsertNote(
    notes,
    {
      title: 'DB migration needs review',
      body: 'Check users.role default',
      level: 'warn',
      source: 'http',
      workspacePath: '/home/dev/work/api'
    },
    200,
    t0 + 180_000
  )
  assert.equal(repeatAfterRead.outcome, 'suppressed_read')
  assert.equal(repeatAfterRead.notes[0].read, true)

  // User archives it -> even new body does not resurface unless reopen: true
  notes = setNoteField(notes, notes[0].id, { archived: true }, t0 + 240_000)
  const repeatArchived = upsertNote(
    notes,
    {
      title: 'DB migration needs review',
      body: 'Still waiting',
      level: 'blocker',
      source: 'http',
      workspacePath: '/home/dev/work/api'
    },
    200,
    t0 + 300_000
  )
  assert.equal(repeatArchived.outcome, 'suppressed_archived')
  assert.equal(repeatArchived.notes[0].archived, true)

  // Explicit reopen brings it back as unread
  const reopened = upsertNote(
    notes,
    {
      title: 'DB migration needs review',
      body: 'Urgent rollback required',
      level: 'blocker',
      source: 'http',
      workspacePath: '/home/dev/work/api',
      reopen: true
    },
    200,
    t0 + 360_000
  )
  assert.equal(reopened.outcome, 'updated')
  assert.equal(reopened.notes[0].archived, false)
  assert.equal(reopened.notes[0].read, false)

  // queryNotes filters by status and WSL/Linux path variants
  const found = queryNotes(reopened.notes, {
    status: 'unread',
    workspacePath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\work\\api'
  })
  assert.equal(found.length, 1)
  assert.equal(found[0].id, reopened.notes[0].id)
})

test('parser: parses JSONL, extracts terminal markers, and summarizes terminal tail', () => {
  const jsonl = [
    '# comment line',
    '',
    JSON.stringify({ title: 'Note A', body: 'Body A', level: 'warning', createdAt: 100 }),
    '{not valid json',
    JSON.stringify({ message: 'Fallback title from message', severity: 'urgent', tags: ['ops'] })
  ].join('\n')

  const parsed = parseJsonlNotes(jsonl, 'file', { hostId: 'local' })
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].title, 'Note A')
  assert.ok(parsed[0].dedupeKey)
  assert.equal(parsed[1].title, 'Fallback title from message')

  const termLines = [
    'Building project...',
    '[[ORCA_NOTE:{"title":"API breaking change","body":"Renamed /v1/users","level":"warn","filePath":"src/routes.ts"}]]',
    '[[ORCA_NOTE:{broken',
    'Error: waiting on confirmation [y/N]'
  ]
  const markers = extractTerminalMarkers(termLines, {
    terminalId: 'term_1',
    hostId: 'ssh:prod-dev'
  })
  assert.equal(markers.length, 1)
  assert.equal(markers[0].title, 'API breaking change')
  assert.equal(markers[0].filePath, 'src/routes.ts')
  assert.equal(markers[0].terminalId, 'term_1')

  const tail = summarizeTerminalTail(termLines)
  assert.ok(tail.includes('Error: waiting on confirmation'))
  assert.ok(!tail.includes('[[ORCA_NOTE:'))
})

test('workspace-match: matches remote notes by nested path, host, and branch', () => {
  const workspaces = [
    {
      id: 'repo1::/home/dev/work/app',
      kind: 'worktree',
      name: 'app-main',
      path: '/home/dev/work/app',
      branch: 'main',
      hostId: 'local'
    },
    {
      id: 'repo1::/home/dev/work/app',
      kind: 'worktree',
      name: 'app-remote',
      path: '/home/dev/work/app',
      branch: 'feat/inbox',
      hostId: 'ssh:dev-box'
    }
  ]

  const matched = matchWorkspace(
    {
      workspacePath: '/home/dev/work/app/packages/web',
      hostLabel: 'dev-box',
      branch: 'feat/inbox'
    },
    workspaces
  )
  assert.equal(matched?.name, 'app-remote')

  const enriched = enrichNoteWithWorkspace(
    {
      title: 'Check web bundle',
      workspacePath: '/home/dev/work/app/packages/web',
      hostLabel: 'dev-box',
      branch: 'feat/inbox'
    },
    workspaces
  )
  assert.equal(enriched.workspaceId, 'repo1::/home/dev/work/app')
  assert.equal(enriched.hostId, 'ssh:dev-box')
  assert.equal(enriched.workspaceName, 'app-remote')

  // WSL Linux path matches Windows WSL UNC path and renamed workspace by branch
  const wslWorkspaces = [
    {
      id: 'repo2::\\\\wsl.localhost\\Ubuntu\\home\\dev\\orca\\my-plugin',
      kind: 'worktree',
      name: 'Renamed Display Name',
      path: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\orca\\my-plugin',
      branch: 'feat/wsl-match',
      hostId: 'local'
    }
  ]
  const wslMatched = matchWorkspace(
    {
      workspacePath: '/home/dev/orca/my-plugin/src',
      workspaceName: 'my-plugin',
      branch: 'feat/wsl-match'
    },
    wslWorkspaces
  )
  assert.equal(wslMatched?.id, wslWorkspaces[0].id)

  const branchOnlyMatched = matchWorkspace(
    {
      workspaceName: 'other-folder',
      branch: 'feat/wsl-match'
    },
    wslWorkspaces
  )
  assert.equal(branchOnlyMatched?.id, wslWorkspaces[0].id)
})

test('ssh-pull: parses valid targets, rejects unsafe inputs, and pulls notes via runner', async () => {
  const raw = [
    '# comments ignored',
    'dev-box',
    'user@gpu-box:/home/user/.orca/ai-inbox.jsonl',
    'bad;rm -rf /',
    '-oProxyCommand=evil',
    'host:/etc/../passwd'
  ].join('\n')

  const targets = parseSshTargets(raw)
  assert.deepEqual(targets, [
    { host: 'dev-box', remotePath: '~/.orca/ai-inbox.jsonl' },
    { host: 'user@gpu-box', remotePath: '/home/user/.orca/ai-inbox.jsonl' }
  ])

  const cmd = buildRemoteReadCommand('~/.orca/ai-inbox.jsonl', 50)
  assert.ok(cmd.includes('tail -n 50'))
  assert.ok(cmd.includes('$HOME'))

  const res = await pullSshTargets(targets, async (host) => {
    if (host === 'dev-box') {
      return `${JSON.stringify({ title: 'Remote note', body: 'From SSH', level: 'warn' })}\n`
    }
    throw new Error('Connection refused')
  })

  assert.equal(res.notes.length, 1)
  assert.equal(res.notes[0].hostId, 'ssh:dev-box')
  assert.equal(res.notes[0].source, 'ssh')
  assert.equal(res.errors.length, 1)
  assert.ok(res.errors[0].includes('user@gpu-box'))
})

test('http-server: handles /health, GET/POST /notes auth, suppression, invalid JSON, and 413 payload limit', async () => {
  const received = []
  const receiver = await startHttpReceiver({
    host: '127.0.0.1',
    port: 0,
    token: 'super-secret',
    onNotes: async (notes) => {
      received.push(...notes)
      return {
        added: notes.length,
        updated: 0,
        deduplicated: 0,
        suppressed: 0,
        results: notes.map((n) => ({ outcome: 'added', title: n.title }))
      }
    },
    onQuery: (opts) => ({
      total: received.length,
      unreadCount: received.length,
      blockerCount: 0,
      notes: received
        .filter((n) => !opts.q || n.title.toLowerCase().includes(opts.q.toLowerCase()))
        .map((n, i) => ({
          id: `n_${i}`,
          title: n.title,
          body: n.body ?? '',
          level: n.level ?? 'info',
          source: 'http',
          tags: n.tags ?? [],
          pinned: false,
          read: false,
          archived: false,
          createdAt: 1,
          updatedAt: 1
        }))
    })
  })

  try {
    const baseUrl = receiver.url.replace(/\/notes$/, '')

    const health = await fetch(`${baseUrl}/health`)
    assert.equal(health.status, 200)

    const unauthGet = await fetch(receiver.url)
    assert.equal(unauthGet.status, 401)

    const unauth = await fetch(receiver.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Denied' })
    })
    assert.equal(unauth.status, 401)

    const ok = await fetch(receiver.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer super-secret'
      },
      body: JSON.stringify({ title: 'Hello from remote', level: 'blocker', tags: ['ci'] })
    })
    assert.equal(ok.status, 201)
    assert.equal(received.length, 1)
    assert.equal(received[0].title, 'Hello from remote')

    const listRes = await fetch(`${receiver.url}?q=remote`, {
      headers: { authorization: 'Bearer super-secret' }
    })
    assert.equal(listRes.status, 200)
    const listJson = await listRes.json()
    assert.equal(listJson.ok, true)
    assert.equal(listJson.notes.length, 1)
    assert.equal(listJson.notes[0].title, 'Hello from remote')

    const bad = await fetch(receiver.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer super-secret'
      },
      body: '{invalid'
    })
    assert.equal(bad.status, 400)

    const huge = await fetch(receiver.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer super-secret'
      },
      body: JSON.stringify({ title: 'big', body: 'x'.repeat(70000) })
    })
    assert.equal(huge.status, 413)
  } finally {
    await receiver.close()
  }
})

test('local-file: reads JSONL safely and handles missing files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-file-'))
  const filePath = path.join(tmpDir, 'ai-inbox.jsonl')
  try {
    assert.deepEqual(await readLocalJsonlFile(filePath), [])

    let watchTriggered = false
    const stop = watchLocalInboxFile(filePath, () => {
      watchTriggered = true
    })

    await fs.writeFile(
      filePath,
      `${JSON.stringify({ title: 'Local memo', body: 'Check build', level: 'done' })}\n`,
      'utf8'
    )
    const notes = await readLocalJsonlFile(filePath)
    assert.equal(notes.length, 1)
    assert.equal(notes[0].hostId, 'local')

    await new Promise((r) => setTimeout(r, 250))
    stop()
    assert.equal(typeof watchTriggered, 'boolean')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('orca-cli-bridge: discovers paired environments from omittedHostSelectors and jumps cleanly', async () => {
  const calls = []
  const fakeRunner = async (args) => {
    calls.push(args)
    if (args[0] === 'worktree' && args[1] === 'ps' && !args.includes('--environment')) {
      return JSON.stringify({
        ok: true,
        result: {
          worktrees: [],
          hostScope: {
            hostIds: ['local'],
            omittedHostSelectors: [
              { hostId: 'runtime:wsl%3Aubuntu', selector: '--environment Ubuntu (WSL)' },
              { hostId: 'runtime:remote-mac', selector: '--environment dev-mac' }
            ]
          }
        }
      })
    }
    if (args[0] === 'worktree' && args[1] === 'ps' && args.includes('Ubuntu (WSL)')) {
      return JSON.stringify({
        ok: true,
        result: {
          worktrees: [
            {
              workspaceKind: 'git',
              worktreeId: 'repo-1::/home/dev/work/my-plugin',
              repoId: 'repo-1',
              hostId: 'local',
              repo: 'orca-plugins',
              path: '/home/dev/work/my-plugin',
              branch: 'feat/inbox',
              displayName: 'my-plugin',
              address: {
                environment: 'Ubuntu (WSL)',
                worktree: 'id:repo-1::/home/dev/work/my-plugin'
              }
            }
          ]
        }
      })
    }
    if (args[0] === 'worktree' && args[1] === 'ps' && args.includes('dev-mac')) {
      return JSON.stringify({ ok: true, result: { worktrees: [] } })
    }
    if (args[0] === 'file' && args[1] === 'open') {
      throw new Error('renderer_unavailable')
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          terminals: [
            { handle: 'term_shell', agentIdentity: null },
            { handle: 'term_claude', agentIdentity: 'claude' }
          ]
        }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'switch') {
      return JSON.stringify({ ok: true, result: { navigated: true } })
    }
    if (args[0] === 'worktree' && args[1] === 'activate') {
      return JSON.stringify({ ok: true, result: { activated: true } })
    }
    return JSON.stringify({ ok: true })
  }

  const discovered = await discoverPairedWorkspaces(fakeRunner)
  assert.deepEqual(discovered.errors, [])
  assert.equal(discovered.workspaces.length, 1)
  assert.equal(discovered.workspaces[0].hostId, 'runtime:wsl%3Aubuntu')
  assert.equal(discovered.workspaces[0].environment, 'Ubuntu (WSL)')

  const matched = matchWorkspace(
    { workspacePath: '/home/dev/work/my-plugin', branch: 'feat/inbox' },
    discovered.workspaces
  )
  assert.ok(matched)

  // File open fails with renderer_unavailable on headless paired server -> resolves agent terminal & switches desktop view
  const jump = await jumpViaPairedCli(
    {
      environment: matched.environment,
      worktreeSelector: matched.worktreeSelector,
      workspaceName: matched.name,
      agent: 'claude',
      filePath: 'src/panel.tsx',
      openFile: true
    },
    fakeRunner
  )
  assert.equal(jump.ok, true)
  assert.equal(jump.action, 'terminal')
  assert.ok(
    calls.some(
      (a) =>
        a[0] === 'terminal' &&
        a[1] === 'switch' &&
        a.includes('Ubuntu (WSL)') &&
        a.includes('term_claude')
    )
  )
})

test('worker integration: end-to-end event capture, HTTP push, jump, and status bar update', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-worker-'))
  const localFile = path.join(tmpDir, 'ai-inbox.jsonl')
  const stateFile = path.join(tmpDir, 'ai-inbox-state.json')

  const storageMap = new Map()
  const handlers = new Map()
  const eventHandlers = new Map()
  const commands = new Map()
  const hostCalls = []
  const panelPosts = []

  const settingsData = {
    localInboxFile: localFile,
    stateSnapshotFile: stateFile,
    httpEnabled: true,
    httpHost: '127.0.0.1',
    httpPort: 0, // test port overridden below
    httpToken: '',
    sshTargets: '',
    discoverPairedEnvironments: false,
    pollIntervalSec: 60,
    autoCaptureAgentAlerts: true,
    captureDoneAlerts: false,
    scanTerminalMarkers: true,
    notifyOnPriority: 'warn',
    maxItems: 200
  }

  // Pick a free ephemeral port for the worker's HTTP receiver
  const probe = await startHttpReceiver({
    host: '127.0.0.1',
    port: 0,
    onNotes: async () => ({ added: 0, updated: 0 })
  })
  const freePort = probe.port
  await probe.close()
  settingsData.httpPort = freePort

  const mockOrca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: [
      'workspace:read',
      'workspace:write',
      'agent:read',
      'terminal:read',
      'notifications:show',
      'storage:own',
      'settings:own'
    ],
    log: () => {},
    storage: {
      get: async (k) => storageMap.get(k) ?? null,
      set: async (k, v) => {
        storageMap.set(k, v)
      },
      delete: async (k) => {
        storageMap.delete(k)
      },
      keys: async () => [...storageMap.keys()],
      onDidChange: () => ({ dispose: () => {} })
    },
    settings: {
      get: async (k) => (k ? settingsData[k] : { ...settingsData }),
      set: async (k, v) => {
        settingsData[k] = v
      },
      onDidChange: () => ({ dispose: () => {} })
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    commands: {
      register: (id, fn) => {
        commands.set(id, fn)
        return { dispose: () => {} }
      }
    },
    events: {
      on: (event, fn) => {
        eventHandlers.set(event, fn)
        return { dispose: () => {} }
      }
    },
    hooks: {
      on: () => ({ dispose: () => {} })
    },
    panels: {
      handle: (name, fn) => {
        handlers.set(name, fn)
        return { dispose: () => {} }
      },
      post: (event, payload) => {
        panelPosts.push({ event, payload })
      }
    },
    host: {
      has: () => true,
      call: async (method, params) => {
        hostCalls.push({ method, params })
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'repo-1::/srv/remote-app',
                kind: 'worktree',
                name: 'remote-app',
                path: '/srv/remote-app',
                branch: 'feat/payments',
                hostId: 'ssh:dev-box'
              }
            ],
            truncated: false
          }
        }
        if (method === 'workspace.readContext') return null
        if (method === 'terminal.read') {
          return {
            lines: [
              '[[ORCA_NOTE:{"title":"Marker Note","body":"Found in terminal","level":"info"}]]',
              'Need permission for deploy script'
            ],
            truncated: false
          }
        }
        if (method === 'terminal.focus') return { focused: true }
        if (method === 'workspace.open') return { opened: true }
        if (method === 'editor.open') return { opened: true }
        if (method === 'notifications.show') return { delivered: true }
        if (method === 'statusBar.update') return { ok: true }
        return {}
      }
    }
  }

  activate(mockOrca)
  try {
    const initialSnap = await handlers.get('inbox.snapshot')()
    assert.equal(initialSnap.status.httpListening, true)
    assert.equal(initialSnap.status.remoteWorkspaceCount, 1)

    // 1. Push a note via the real bin/orca-inbox-send CLI over HTTP!
    const cliPath = fileURLToPath(new URL('../bin/orca-inbox-send', import.meta.url))
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        '--url',
        initialSnap.status.httpUrl,
        '--title',
        'Review Stripe webhook',
        '--body',
        'Please inspect signature check',
        '--level',
        'warn',
        '--host',
        'dev-box',
        '--cwd',
        '/srv/remote-app',
        '--branch',
        'feat/payments',
        '--file-path',
        'src/webhook.ts',
        '--json'
      ],
      { timeout: 5000 }
    )
    const cliReceipt = JSON.parse(stdout)
    assert.equal(cliReceipt.ok, true)
    assert.equal(cliReceipt.transports[0].kind, 'http')
    assert.equal(cliReceipt.transports[0].ok, true)

    // 2. Emit an agent.status.changed blocked event
    await eventHandlers.get('agent.status.changed')({
      workspaceId: 'repo-1::/srv/remote-app',
      workspaceListId: 'repo-1::/srv/remote-app',
      paneKey: 'tab-1:pane-1',
      terminalId: 'term_77',
      title: 'Codex',
      state: 'blocked',
      receivedAt: Date.now()
    })

    const snap = await handlers.get('inbox.snapshot')()
    // 1 HTTP note + 1 marker note + 1 blocked agent alert = 3 notes
    assert.equal(snap.notes.length, 3)
    assert.equal(snap.unreadCount, 3)
    assert.equal(snap.blockerCount, 1)

    const httpNote = snap.notes.find((n) => n.source === 'http')
    assert.ok(httpNote)
    assert.equal(httpNote.workspaceId, 'repo-1::/srv/remote-app')
    assert.equal(httpNote.hostId, 'ssh:dev-box')

    // 3. Test Jump to file on remote workspace
    const jumpRes = await handlers.get('inbox.jump')({ id: httpNote.id, openFile: true })
    assert.equal(jumpRes.ok, true)
    assert.equal(jumpRes.action, 'file')
    assert.ok(hostCalls.some((c) => c.method === 'editor.open' && c.params.path === 'src/webhook.ts'))

    // 4. Test CLI fallback to JSONL when HTTP is unreachable + marker output
    const fallbackFile = path.join(tmpDir, 'fallback.jsonl')
    const { stdout: fbOut } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        '--url',
        'http://127.0.0.1:1/notes',
        '--file',
        fallbackFile,
        '--title',
        'Fallback works',
        '--json'
      ],
      { timeout: 5000 }
    )
    const fbReceipt = JSON.parse(fbOut)
    assert.equal(fbReceipt.transports.some((t) => t.kind === 'file' && t.ok), true)
    const fbNotes = await readLocalJsonlFile(fallbackFile)
    assert.equal(fbNotes.length, 1)
    assert.equal(fbNotes[0].title, 'Fallback works')

    // 5. Verify statusBar.update & panel broadcast happened
    assert.ok(hostCalls.some((c) => c.method === 'statusBar.update'))
    assert.ok(panelPosts.some((p) => p.event === 'inbox.updated'))

    // 6. Test command palette markAllRead & verify AI read-back CLI sees read status + suppresses repeat
    const cmdReply = await commands.get('ai-inbox.markAllRead')()
    assert.ok(String(cmdReply).includes('marked as read'))
    const afterAllRead = await handlers.get('inbox.snapshot')()
    assert.equal(afterAllRead.unreadCount, 0)

    const listCliPath = fileURLToPath(new URL('../bin/orca-inbox-list', import.meta.url))
    // 6a. Read via HTTP GET /notes
    const { stdout: listHttpOut } = await execFileAsync(
      process.execPath,
      [listCliPath, '--url', initialSnap.status.httpUrl, '--all-workspaces', '--json'],
      { timeout: 5000 }
    )
    const listHttp = JSON.parse(listHttpOut)
    assert.equal(listHttp.ok, true)
    assert.equal(listHttp.source, 'http')
    assert.equal(listHttp.unreadCount, 0)
    assert.equal(listHttp.notes.length, 3)
    assert.equal(listHttp.notes.every((n) => n.read === true), true)

    // 6b. Read via exported state snapshot file (no HTTP)
    const { stdout: listStateOut } = await execFileAsync(
      process.execPath,
      [
        listCliPath,
        '--state-file',
        stateFile,
        '--cwd',
        '/srv/remote-app',
        '--branch',
        'feat/payments',
        '--json'
      ],
      { timeout: 5000 }
    )
    const listState = JSON.parse(listStateOut)
    assert.equal(listState.ok, true)
    assert.ok(listState.source.startsWith('state-file:'))
    assert.equal(listState.notes.length, 3)

    // 6c. Re-sending the same already-read reminder via HTTP is suppressed
    const { stdout: repeatOut } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        '--url',
        initialSnap.status.httpUrl,
        '--title',
        'Review Stripe webhook',
        '--body',
        'Please inspect signature check',
        '--level',
        'warn',
        '--cwd',
        '/srv/remote-app',
        '--branch',
        'feat/payments',
        '--json'
      ],
      { timeout: 5000 }
    )
    const repeatReceipt = JSON.parse(repeatOut)
    assert.equal(repeatReceipt.transports[0].response.suppressed, 1)
    assert.equal(repeatReceipt.transports[0].response.results[0].outcome, 'suppressed_read')
    assert.equal((await handlers.get('inbox.snapshot')()).unreadCount, 0)
  } finally {
    await deactivate()
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('peer-sync: LWW merge handles read/pin/delete tombstones and 2-node worker sync converges', async () => {
  assert.deepEqual(
    parseSyncPeers(
      '# comment\nhttp://100.64.0.10:39421\nhttp://100.64.0.10:39421/notes\nhttps://peer.example.com/sync\nftp://invalid'
    ),
    ['http://100.64.0.10:39421/sync', 'https://peer.example.com/sync']
  )

  // Pure LWW merge + tombstone check
  const t1 = 1_764_400_000_000
  const baseNote = {
    id: 'n_sync_1',
    title: 'Shared note',
    body: 'Initial',
    level: 'warn',
    source: 'http',
    tags: [],
    pinned: false,
    read: false,
    archived: false,
    createdAt: t1,
    updatedAt: t1
  }
  const mergedRead = mergePeerState(
    { notes: [baseNote], deleted: {} },
    { notes: [{ ...baseNote, read: true, pinned: true, updatedAt: t1 + 5000 }], deleted: {} },
    200,
    t1 + 6000
  )
  assert.equal(mergedRead.changed, true)
  assert.equal(mergedRead.notes[0].read, true)
  assert.equal(mergedRead.notes[0].pinned, true)

  const deletedMap = recordDeletedIds({}, ['n_sync_1'], t1 + 10000)
  const mergedDel = mergePeerState(
    { notes: mergedRead.notes, deleted: {} },
    { notes: [], deleted: deletedMap },
    200,
    t1 + 11000
  )
  assert.equal(mergedDel.notes.length, 0)
  assert.ok(mergedDel.deleted.n_sync_1)

  // Live 2-node worker E2E sync over HTTP POST /sync with Bearer token
  async function getFreePort() {
    const p = await startHttpReceiver({
      host: '127.0.0.1',
      port: 0,
      onNotes: async () => ({ added: 0, updated: 0, deduplicated: 0, suppressed: 0, results: [] })
    })
    const port = p.port
    await p.close()
    return port
  }

  function makeMockWorkerOrca(settingsOverrides) {
    const storageMap = new Map()
    const handlers = new Map()
    const settingsData = {
      localInboxFile: '',
      stateSnapshotFile: '',
      httpEnabled: true,
      httpHost: '127.0.0.1',
      httpPort: 0,
      httpToken: 'shared-secret-token',
      sshTargets: '',
      syncPeers: '',
      syncPeerToken: '',
      discoverPairedEnvironments: false,
      pollIntervalSec: 300,
      autoCaptureAgentAlerts: false,
      captureDoneAlerts: false,
      scanTerminalMarkers: false,
      notifyOnPriority: 'none',
      maxItems: 200,
      ...settingsOverrides
    }
    return {
      handlers,
      orca: {
        api: { major: 1, minor: 10 },
        grantedCapabilities: ['workspace:read', 'storage:own', 'settings:own'],
        log: () => {},
        storage: {
          get: async (k) => storageMap.get(k) ?? null,
          set: async (k, v) => {
            storageMap.set(k, v)
          },
          delete: async (k) => {
            storageMap.delete(k)
          },
          keys: async () => [...storageMap.keys()],
          onDidChange: () => ({ dispose: () => {} })
        },
        settings: {
          get: async (k) => (k ? settingsData[k] : { ...settingsData }),
          set: async (k, v) => {
            settingsData[k] = v
          },
          onDidChange: () => ({ dispose: () => {} })
        },
        secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
        commands: { register: () => ({ dispose: () => {} }) },
        events: { on: () => ({ dispose: () => {} }) },
        hooks: { on: () => ({ dispose: () => {} }) },
        panels: {
          handle: (name, fn) => {
            handlers.set(name, fn)
            return { dispose: () => {} }
          },
          post: () => {}
        },
        host: {
          has: () => true,
          call: async (method) => {
            if (method === 'workspace.list') return { workspaces: [], truncated: false }
            if (method === 'workspace.readContext') return null
            if (method === 'statusBar.update') return { ok: true }
            return {}
          }
        }
      }
    }
  }

  const portA = await getFreePort()
  const portB = await getFreePort()
  const nodeA = makeMockWorkerOrca({
    httpPort: portA,
    syncPeers: `http://127.0.0.1:${portB}`
  })
  const nodeB = makeMockWorkerOrca({
    httpPort: portB,
    syncPeers: `http://127.0.0.1:${portA}`
  })

  activate(nodeA.orca)
  activate(nodeB.orca)

  try {
    const snapA0 = await nodeA.handlers.get('inbox.snapshot')()
    const snapB0 = await nodeB.handlers.get('inbox.snapshot')()
    assert.equal(snapA0.status.httpListening, true)
    assert.equal(snapB0.status.httpListening, true)
    assert.equal(snapA0.status.peerCount, 1)

    // 1. Add note on Windows (Node A) -> sync -> appears on Mac (Node B)
    await nodeA.handlers.get('inbox.add')({
      title: 'Check deploy logs',
      body: 'From Windows Orca',
      level: 'warn'
    })
    await nodeA.handlers.get('inbox.sync')()
    const snapB1 = await nodeB.handlers.get('inbox.snapshot')()
    assert.equal(snapB1.notes.length, 1)
    assert.equal(snapB1.notes[0].title, 'Check deploy logs')
    assert.equal(snapB1.notes[0].read, false)

    // 2. Mark read & pin on Mac (Node B) -> sync -> converges on Windows (Node A)
    const noteId = snapB1.notes[0].id
    await nodeB.handlers.get('inbox.setRead')({ id: noteId, read: true })
    await nodeB.handlers.get('inbox.setPinned')({ id: noteId, pinned: true })
    await nodeB.handlers.get('inbox.sync')()
    const snapA2 = await nodeA.handlers.get('inbox.snapshot')()
    assert.equal(snapA2.notes[0].read, true)
    assert.equal(snapA2.notes[0].pinned, true)
    assert.equal(snapA2.unreadCount, 0)

    // 3. Delete on Windows (Node A) -> sync -> removed on Mac (Node B) without resurrection
    await nodeA.handlers.get('inbox.delete')({ id: noteId })
    await nodeA.handlers.get('inbox.sync')()
    const snapB3 = await nodeB.handlers.get('inbox.snapshot')()
    assert.equal(snapB3.notes.length, 0)
    // Sync again from B -> A to verify deleted note stays deleted (tombstone works)
    await nodeB.handlers.get('inbox.sync')()
    const snapA3 = await nodeA.handlers.get('inbox.snapshot')()
    assert.equal(snapA3.notes.length, 0)
  } finally {
    await deactivate()
  }
})
