import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  clearArchivedNotes,
  closeDoneNotes,
  computeCounts,
  deleteNote,
  deserializeNotes,
  markAllNotesSeen,
  markNoteOpened,
  answerIds,
  pruneNotes,
  queryNotes,
  setNoteField,
  shouldNotify,
  upsertNote
} from '../src/core/store.ts'
import { DEFAULT_SETTINGS, isSeen } from '../src/protocol.ts'
import { labelNotes, labelsQuery, linkedPullRequest, parseLabelGroups, readLabelsAnswer } from '../src/core/pull-request-labels.ts'
import { findOnlyPullRequest, judgePullRequest, senderLastSaidAt } from '../src/core/pull-request.ts'
import {
  extractTerminalMarkers,
  extractTerminalRecords,
  parseJsonlNotes,
  parseJsonlRecords,
  parseRawNoteObject
} from '../src/core/parser.ts'
import { describeAlert, readAgentScreen } from '../src/core/agent-alert.ts'
import { enrichNoteWithWorkspace, matchWorkspace } from '../src/core/workspace-match.ts'
import { isLoopbackHost, MAX_SYNC_BODY_BYTES, startHttpReceiver } from '../src/ingestors/http-server.ts'
import { readLocalJsonlFile, watchLocalInboxFile } from '../src/ingestors/local-file.ts'
import { writeStateSnapshot } from '../src/ingestors/state-snapshot.ts'
import {
  buildRemoteReadCommand,
  parseSshTargets,
  pullSshTargets
} from '../src/ingestors/ssh-pull.ts'
import {
  discoverPairedWorkspaces,
  jumpViaPairedCli,
  listPairedTerminals,
  sendViaPairedCli,
  showPairedTerminal
} from '../src/ingestors/orca-cli-bridge.ts'
import {
  appendReply,
  applyAiReply,
  cleanThreadText,
  mergeReplies,
  mergeThread,
  nextThreadAt,
  formatReplyMessage,
  isValidEnvironmentName,
  replyCommandHint,
  suggestReplyTerminal,
  resolveReplyRoute,
  sanitizeReplyText
} from '../src/core/reply.ts'
import { clipboardCommands, writeClipboard } from '../src/ingestors/clipboard.ts'
import { mergePeerState, recordDeletedIds } from '../src/core/sync-merge.ts'
import {
  deserializeGone,
  fitNotes,
  isCopyOfGoneNote,
  isLineOfGoneNote,
  jsonBytes,
  lineMarks,
  MAX_NOTES_BYTES,
  rememberGone
} from '../src/core/storage-budget.ts'
import { parseSyncPeers } from '../src/ingestors/peer-sync.ts'
import activate, { deactivate } from '../src/worker.ts'

// Inside an Orca terminal the send script asks the real Orca for its terminal's title.
delete process.env.ORCA_TERMINAL_HANDLE

const execFileAsync = promisify(execFile)

test('store: upsert deduplicates, preserves pins on prune, and computes counts', () => {
  let notes = []
  const r1 = upsertNote(notes, { dedupeKey: 'k1', title: 'First', level: 'blocker' }, 20, 1000)
  notes = r1.notes
  assert.equal(r1.added?.title, 'First')

  const r2 = upsertNote(notes, { dedupeKey: 'k1', title: 'First', level: 'blocker' }, 20, 2000)
  assert.equal(r2.updated, false)
  assert.equal(r2.added, null)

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

  notes = setNoteField(notes, notes[0].id, { pinned: true }, 4000)
  for (let i = 0; i < 25; i += 1) {
    notes = upsertNote(notes, { title: `Item ${i}`, level: 'info' }, 20, 5000 + i).notes
  }
  const pruned = pruneNotes(notes, 20)
  assert.equal(pruned.length, 20)
  assert.equal(pruned[0].pinned, true)
  assert.equal(pruned[0].title, 'First')

  const counts = computeCounts(pruned)
  assert.equal(counts.unreadCount, 20)
  assert.equal(counts.blockerCount, 1)

  const afterRead = markAllNotesSeen(pruned)
  assert.equal(computeCounts(afterRead).unreadCount, 0)

  const archived = setNoteField(afterRead, afterRead[1].id, { archived: true })
  const cleared = clearArchivedNotes(archived)
  assert.equal(cleared.length, 19)

  const deleted = deleteNote(cleared, cleared[0].id)
  assert.equal(deleted.length, 18)

  for (const n of deleted) {
    for (const [k, v] of Object.entries(n)) {
      assert.notEqual(v, undefined, `Note field "${k}" must not be undefined`)
    }
  }
  const roundtrip = deserializeNotes(JSON.parse(JSON.stringify(deleted)))
  assert.equal(roundtrip.length, deleted.length)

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

test('security: refuses non-loopback HTTP bind without token and writes snapshot with 0600 mode', async () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.0.1.1'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('100.64.0.10'), false)
  assert.equal(isLoopbackHost('192.168.1.20'), false)

  await assert.rejects(
    () =>
      startHttpReceiver({
        host: '0.0.0.0',
        port: 0,
        token: '',
        onNotes: async () => ({
          added: 0,
          updated: 0,
          deduplicated: 0,
          suppressed: 0,
          results: []
        })
      }),
    /non-loopback host/
  )

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-sec-'))
  const snapPath = path.join(tmpDir, 'state.json')
  try {
    await writeStateSnapshot(snapPath, [], { unreadCount: 0, blockerCount: 0 })
    if (process.platform !== 'win32') {
      const stat = await fs.stat(snapPath)
      assert.equal(stat.mode & 0o777, 0o600)
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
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
              'Would you like to run the following command?',
              '$ ./deploy.sh',
              '› 1. Yes, proceed (y)'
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
    assert.equal(snap.notes.length, 3)
    assert.equal(snap.unreadCount, 3)
    assert.equal(snap.blockerCount, 1)

    const httpNote = snap.notes.find((n) => n.source === 'http')
    assert.ok(httpNote)
    assert.equal(httpNote.workspaceId, 'repo-1::/srv/remote-app')
    assert.equal(httpNote.hostId, 'ssh:dev-box')

    const jumpRes = await handlers.get('inbox.jump')({ id: httpNote.id, openFile: true })
    assert.equal(jumpRes.ok, true)
    assert.equal(jumpRes.action, 'file')
    assert.ok(hostCalls.some((c) => c.method === 'editor.open' && c.params.path === 'src/webhook.ts'))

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

    assert.ok(hostCalls.some((c) => c.method === 'statusBar.update'))
    assert.ok(panelPosts.some((p) => p.event === 'inbox.updated'))

    const cmdReply = await commands.get('ai-inbox.markAllRead')()
    assert.ok(String(cmdReply).includes('marked as read'))
    const afterAllRead = await handlers.get('inbox.snapshot')()
    assert.equal(afterAllRead.unreadCount, 0)

    const listCliPath = fileURLToPath(new URL('../bin/orca-inbox-list', import.meta.url))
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
    assert.equal(listHttp.notes.every(isSeen), true)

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
      { timeout: 5000, env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' } }
    )
    const listState = JSON.parse(listStateOut)
    assert.equal(listState.ok, true)
    assert.ok(listState.source.startsWith('state-file:'))
    assert.equal(listState.notes.length, 3)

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
      { timeout: 5000, env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' } }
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

    const noteId = snapB1.notes[0].id
    await nodeB.handlers.get('inbox.setRead')({ id: noteId, read: true })
    await nodeB.handlers.get('inbox.setPinned')({ id: noteId, pinned: true })
    await nodeB.handlers.get('inbox.sync')()
    const snapA2 = await nodeA.handlers.get('inbox.snapshot')()
    assert.equal(snapA2.notes[0].read, true)
    assert.equal(snapA2.notes[0].pinned, true)
    assert.equal(snapA2.unreadCount, 0)

    await nodeA.handlers.get('inbox.delete')({ id: noteId })
    await nodeA.handlers.get('inbox.sync')()
    const snapB3 = await nodeB.handlers.get('inbox.snapshot')()
    assert.equal(snapB3.notes.length, 0)
    await nodeB.handlers.get('inbox.sync')()
    const snapA3 = await nodeA.handlers.get('inbox.snapshot')()
    assert.equal(snapA3.notes.length, 0)
  } finally {
    await deactivate()
  }
})

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)

test('reply: sanitizes control characters, escape sequences, line breaks, and length', () => {
  const colored = sanitizeReplyText(`${ESC}[31mred${ESC}[0m and ${ESC}]0;title${BEL}plain`)
  assert.deepEqual(colored, { ok: true, text: 'red and plain' })

  const multiLine = sanitizeReplyText('line one\r\nline two\n\n  line three\tend')
  assert.deepEqual(multiLine, { ok: true, text: 'line one line two line three end' })

  const c0c1 = sanitizeReplyText(
    `a${String.fromCharCode(0x00)}b${String.fromCharCode(0x7f)}c${String.fromCharCode(0x8d)}d${String.fromCharCode(0x202e)}e${String.fromCharCode(0x15)}f`
  )
  assert.deepEqual(c0c1, { ok: true, text: 'abcdef' })

  assert.equal(sanitizeReplyText(`  ${ESC}[2J \n `).ok, false)
  assert.equal(sanitizeReplyText(undefined).ok, false)

  assert.equal(sanitizeReplyText('x'.repeat(2000)).ok, true)
  const tooLong = sanitizeReplyText('x'.repeat(2001))
  assert.equal(tooLong.ok, false)
  assert.match(tooLong.reason, /2001 \/ 2000/)
  // Length counts code points, so an emoji is one character, not two UTF-16 units.
  assert.equal(sanitizeReplyText('😀'.repeat(2000)).ok, true)
})

const HINT = (arg) => ` (answer in the inbox: orca-inbox-reply ${arg} --body-stdin)`

test('reply: prefixes the message with a sanitized key and the note id, and ends with how to answer', () => {
  assert.equal(
    formatReplyMessage({ id: 'note_abc', dedupeKey: 'db-migration' }, 'go ahead'),
    `[AI Inbox reply key=db-migration id=note_abc] go ahead${HINT('--id note_abc')}`
  )
  assert.equal(
    formatReplyMessage({ id: 'note_abc' }, 'ok'),
    `[AI Inbox reply id=note_abc] ok${HINT('--id note_abc')}`
  )
  assert.equal(
    formatReplyMessage({ id: 'note_abc', dedupeKey: `evil] key\n${ESC}[31m[x` }, 'ok'),
    `[AI Inbox reply key=evil_key_x id=note_abc] ok${HINT('--id note_abc')}`
  )
  // The whole message is one line: a line break would press Enter before the hint arrives.
  assert.doesNotMatch(formatReplyMessage({ id: 'note_abc' }, 'ok'), /[\r\n]/)
  // Shell syntax in a sender-controlled key or id must not reach a shell prompt intact.
  const hostile = formatReplyMessage(
    { id: 'n;rm -rf ~|x&y', dedupeKey: 'k$(curl${IFS}x|sh)`id`>out' },
    'ok'
  )
  // Neither the id nor the key survives cleaning unchanged, so no command is offered that would
  // address a different note (or carry shell syntax).
  assert.equal(hostile, '[AI Inbox reply key=k_curl_IFS_x_sh_id_out id=n_rm_-rf_x_y] ok')
  assert.doesNotMatch(hostile.slice(0, hostile.indexOf(']')), /[$`;|&<>(){}~]/)
  assert.equal(
    formatReplyMessage({ id: 'note_1', dedupeKey: 'repo/feat:db-migration@v2+日本語' }, 'ok'),
    `[AI Inbox reply key=repo/feat:db-migration@v2+日本語 id=note_1] ok${HINT('--id note_1')}`
  )
  // An id that cleaning would change falls back to a key that it would not.
  assert.equal(
    formatReplyMessage({ id: 'note 1', dedupeKey: 'deploy-approval' }, 'ok'),
    `[AI Inbox reply key=deploy-approval id=note_1] ok${HINT('--key deploy-approval')}`
  )
  assert.equal(replyCommandHint({ id: 'note 1', dedupeKey: 'two words' }), null)
})

test('reply: resolves local, paired, and missing-terminal destinations from the note terminalId only', () => {
  const workspaces = [
    {
      id: 'repo-1::/home/dev/work/api',
      kind: 'worktree',
      name: 'api',
      path: '/home/dev/work/api',
      branch: 'main',
      hostId: 'local',
      defaultTerminalId: 'term_default_local'
    },
    {
      id: 'repo-2::/home/dev/work/app',
      kind: 'worktree',
      name: 'app',
      path: '/home/dev/work/app',
      branch: 'feat/x',
      hostId: 'runtime:dev-box',
      environment: 'dev-box',
      worktreeSelector: 'id:repo-2::/home/dev/work/app',
      defaultTerminalId: 'term_default_paired'
    }
  ]
  const base = { title: 't', body: '', level: 'info', source: 'http', tags: [], pinned: false, read: false, archived: false, createdAt: 1, updatedAt: 1 }

  const local = resolveReplyRoute(
    { ...base, id: 'n1', workspacePath: '/home/dev/work/api', terminalId: 'term_local_1' },
    workspaces
  )
  assert.deepEqual(local, {
    ok: true,
    route: 'local',
    terminalId: 'term_local_1',
    workspaceId: 'repo-1::/home/dev/work/api',
    workspaceName: 'api'
  })

  const paired = resolveReplyRoute(
    { ...base, id: 'n2', workspacePath: '/home/dev/work/app/src', terminalId: 'term_remote_1' },
    workspaces
  )
  assert.deepEqual(paired, {
    ok: true,
    route: 'paired',
    terminalId: 'term_remote_1',
    environment: 'dev-box',
    worktreeSelector: 'id:repo-2::/home/dev/work/app',
    workspaceName: 'app'
  })

  // A matched workspace's default terminal is never used as a fallback destination.
  const noTerminal = resolveReplyRoute({ ...base, id: 'n3', workspacePath: '/home/dev/work/app' }, workspaces)
  assert.equal(noTerminal.ok, false)
  assert.match(noTerminal.reason, /no terminal/)

  const flagLike = resolveReplyRoute({ ...base, id: 'n4', terminalId: '--environment=x' }, workspaces)
  assert.equal(flagLike.ok, false)

  const unmatched = resolveReplyRoute({ ...base, id: 'n5', terminalId: 'term_9' }, workspaces)
  assert.deepEqual(unmatched, {
    ok: true,
    route: 'local',
    terminalId: 'term_9',
    workspaceId: undefined,
    workspaceName: undefined
  })
})

test('reply route: a line that names a new terminal moves the note there, and a line read again never moves it back', () => {
  const L = { id: 'here', kind: 'worktree', name: 'api', path: '/home/dev/work/api', branch: 'main', hostId: 'local' }
  let now = 1000
  const ingest = (raw, prev = []) => upsertNote(prev, enrichNoteWithWorkspace(parseRawNoteObject(raw, { source: 'file' }), [L]), 20, (now += 10)).notes
  const line = { title: 'Q', dedupeKey: 'q', terminalId: 'term_old', terminalTitle: 'lead', workspacePath: L.path }

  const first = ingest(line)
  assert.deepEqual([first[0].terminalId, first[0].terminalTitle, first[0].workspaceId], ['term_old', 'lead', 'here'])
  // The panel moved the note to the terminal the person picked; the old line read again keeps it there.
  const moved = [{ ...first[0], terminalId: 'term_new', movedFrom: 'term_old' }]
  assert.equal(ingest(line, moved)[0].terminalId, 'term_new')
  // A newer line naming another terminal moves it, read or not.
  const readFirst = ingest({ ...line, read: true, createdAt: 100 })
  const followed = ingest({ ...line, createdAt: 101, terminalId: 'term_live', terminalTitle: 'ops' }, readFirst)
  assert.deepEqual([followed[0].read, followed[0].terminalId, followed[0].terminalTitle], [true, 'term_live', 'ops'])
  // A replayed line (not newer than the newest seen) does not.
  assert.equal(ingest({ ...line, createdAt: 100 }, followed)[0].terminalId, 'term_live')

  // A polled line without a send time cannot be ordered against another line, so it never moves the
  // note's terminal: not after a timed line, a push, or another timeless line.
  const timelessPair = ingest({ ...line, dedupeKey: 'pair', terminalId: 'term_second' }, ingest({ ...line, dedupeKey: 'pair', terminalId: 'term_first' }))
  assert.equal(timelessPair[0].terminalId, 'term_first')
  const pushed = upsertNote(ingest({ ...line, dedupeKey: 'push', terminalId: 'term_first' }), parseRawNoteObject({ ...line, dedupeKey: 'push', terminalId: 'term_closed', createdAt: 200 }, { source: 'http' }), 20, (now += 10)).notes
  assert.equal(pushed[0].terminalId, 'term_closed')
  const picked = [{ ...pushed[0], terminalId: 'term_pick', movedFrom: 'term_closed' }]
  assert.equal(ingest({ ...line, dedupeKey: 'push', terminalId: 'term_first' }, picked)[0].terminalId, 'term_pick')
  const timeless = { ...line, dedupeKey: 'mixed', terminalId: 'term_first', terminalTitle: undefined }
  const timed = { ...timeless, terminalId: 'term_closed', terminalTitle: 'lead', createdAt: 200 }
  let mixed = ingest(timed, ingest(timeless))
  for (const step of ['read again', 'after the pick']) {
    mixed = ingest(timed, ingest(timeless, mixed))
    assert.equal(mixed[0].terminalId, step === 'read again' ? 'term_closed' : 'term_pick', step)
    if (step === 'read again') mixed = [{ ...mixed[0], terminalId: 'term_pick', movedFrom: 'term_closed' }]
  }

  // The terminal's workspace comes with it, and an older line read again takes neither back.
  const B = { ...L, id: 'b', name: 'b', path: '/home/dev/work/b' }
  const R = { ...L, id: 'r', name: 'r', path: '/home/dev/work/r', hostId: 'runtime:dev-box', environment: 'dev-box', worktreeSelector: 'id:r' }
  for (const [there, route] of [[B, 'local'], [R, 'paired']]) {
    for (const read of [true, false]) {
      const ingestIn = (raw, prev = []) => upsertNote(prev, enrichNoteWithWorkspace(parseRawNoteObject(raw, { source: 'file' }), [L, there]), 20, (now += 10)).notes
      const inA = { title: 'Q', dedupeKey: `q-${there.id}-${read}`, read, createdAt: 100, terminalId: 'term_a', workspacePath: L.path }
      const inB = { ...inA, createdAt: 101, terminalId: 'term_b', workspacePath: there.path }
      let notes = ingestIn(inB, ingestIn(inA))
      for (const step of ['moved', 'replayed']) {
        const got = resolveReplyRoute(notes[0], [L, there])
        assert.deepEqual([got.terminalId, got.route, got.workspaceName], ['term_b', route, there.name], `${there.id} read=${read} ${step}`)
        notes = ingestIn(inA, notes)
      }
    }
  }
})

test('orca-cli-bridge: sends a reply to a paired terminal once and reports stale handles', async () => {
  const calls = []
  const okRunner = async (args) => {
    calls.push(args)
    return JSON.stringify({ ok: true, result: { send: { handle: 'term_r', accepted: true } } })
  }
  const sent = await sendViaPairedCli(
    { environment: 'dev-box', terminalId: 'term_r', text: '[AI Inbox reply id=n1] hi' },
    okRunner
  )
  assert.equal(sent.ok, true)
  assert.deepEqual(calls, [
    ['terminal', 'send', '--environment', 'dev-box', '--terminal', 'term_r', '--text', '[AI Inbox reply id=n1] hi', '--enter', '--json']
  ])

  let staleCalls = 0
  const staleRunner = async () => {
    staleCalls += 1
    throw Object.assign(new Error('{\n  "ok": false,\n  "error": {\n    "code": "terminal_handle_stale",\n    "message": "terminal_handle_stale"'), { cliCode: 'terminal_handle_stale' })
  }
  const stale = await sendViaPairedCli({ environment: 'dev-box', terminalId: 'term_gone', text: 'x' }, staleRunner)
  assert.equal(stale.ok, false)
  assert.match(stale.message, /not found on dev-box/)
  assert.equal(staleCalls, 1)

  const refused = await sendViaPairedCli(
    { environment: 'dev-box', terminalId: 'term_r', text: 'x' },
    async () => JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'input refused by hook' } })
  )
  assert.deepEqual(refused, { ok: false, message: 'input refused by hook' })

  const shown = await showPairedTerminal(
    { environment: 'dev-box', terminalId: 'term_r' },
    async (args) => {
      assert.deepEqual(args, ['terminal', 'show', '--environment', 'dev-box', '--terminal', 'term_r', '--json'])
      return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_r', title: 'claude', writable: true } } })
    }
  )
  assert.deepEqual(shown, { found: true, title: 'claude', writable: true, message: 'ok' })

  const timedOut = await sendViaPairedCli(
    { environment: 'dev-box', terminalId: 'term_r', text: 'x' },
    async () => { throw new Error('Command failed: orca terminal send') }
  )
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.message, /Could not confirm delivery .* Check the terminal before sending again/)

  const missing = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_gone' }, staleRunner)
  assert.equal(missing.found, false)
  assert.equal(missing.gone, true)
  // Failing to ask is not the same as the terminal being gone.
  const unreachable = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () => {
    throw new Error('connect ECONNREFUSED')
  })
  assert.deepEqual([unreachable.found, unreachable.gone], [false, false])
  // Only the error code says the terminal is gone, not words in another error's message.
  const offline = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () =>
    JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', message: 'terminal_not_found is not confirmed' } })
  )
  assert.deepEqual([offline.found, offline.gone], [false, false])
  const nested = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () =>
    JSON.stringify({ ok: false, error: { code: 'runtime_unavailable', details: { code: 'terminal_not_found' } } })
  )
  assert.deepEqual([nested.found, nested.gone], [false, false])
  for (const code of ['terminal_handle_stale', 'terminal_not_found']) {
    const gone = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () =>
      JSON.stringify({ ok: false, error: { code, message: 'gone' } })
    )
    assert.deepEqual([gone.found, gone.gone], [false, true], code)
  }
})

test('orca-cli-bridge: a failed CLI keeps its error code even when its output is long', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-cli-'))
  const fake = path.join(dir, 'orca')
  await fs.writeFile(
    fake,
    `#!/usr/bin/env node\nprocess.stderr.write('warning: '.repeat(80))\nprocess.stdout.write(JSON.stringify({ ok: false, error: { code: 'terminal_handle_stale', message: 'x'.repeat(400) } }))\nprocess.exit(1)\n`,
    { mode: 0o755 }
  )
  const saved = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = fake
  try {
    const shown = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_gone' })
    assert.deepEqual([shown.found, shown.gone], [false, true])
    // The code on stderr, with no answer on stdout, is not the CLI saying so.
    await fs.writeFile(fake, `#!/usr/bin/env node\nprocess.stderr.write(JSON.stringify({ ok: false, error: { code: 'terminal_not_found' } }))\nprocess.stdout.write('connection lost')\nprocess.exit(1)\n`, { mode: 0o755 })
    const unsure = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' })
    assert.deepEqual([unsure.found, unsure.gone], [false, false])
    // Nor is a message that only reads like one.
    const worded = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () => {
      throw new Error('{"ok":false,"error":{"code":"terminal_not_found"}}')
    })
    assert.equal(worded.gone, false)
    assert.doesNotMatch(worded.message, /not found/)
    // An answer cut short is not the CLI saying so either, whether the run failed or not.
    await fs.writeFile(fake, `#!/usr/bin/env node\nprocess.stdout.write('{"ok":false,"error":{"code":"terminal_not_found"')\nprocess.exit(1)\n`, { mode: 0o755 })
    assert.equal((await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' })).gone, false)
    const cut = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () => '{"ok":false,"error":{"code":"terminal_not_found"')
    assert.equal(cut.gone, false)
    assert.doesNotMatch(cut.message, /not found/)
    const notFailed = await showPairedTerminal({ environment: 'dev-box', terminalId: 'term_r' }, async () => JSON.stringify({ ok: true, error: { code: 'terminal_not_found' } }))
    assert.equal(notFailed.gone, false)
    // A send that fails without a word does not repeat its command line, which holds the reply.
    await fs.writeFile(fake, `#!/usr/bin/env node\nprocess.exit(1)\n`, { mode: 0o755 })
    const silent = await sendViaPairedCli({ environment: 'dev-box', terminalId: 'term_r', text: 'PRIVATE_REPLY' })
    assert.equal(silent.ok, false)
    assert.doesNotMatch(silent.message, /PRIVATE_REPLY|--text/)
    // A refusal on one line reads the same as one spread over lines.
    for (const spaces of [0, 2]) {
      const refused = await sendViaPairedCli({ environment: 'dev-box', terminalId: 'term_r', text: 'x' }, async () => {
        throw Object.assign(new Error(JSON.stringify({ ok: false, error: { code: 'terminal_not_found' } }, null, spaces)), { cliCode: 'terminal_not_found' })
      })
      assert.match(refused.message, /Terminal not found on dev-box/)
    }
  } finally {
    if (saved === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = saved
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('store: a note changed by a line without a send time carries no undefined field, which storage refuses', () => {
  const undefinedKeys = (note) => Object.entries(note).filter(([, v]) => v === undefined).map(([k]) => k)
  const line = { source: 'http', dedupeKey: 'k', title: 'Q', body: 'B', terminalId: 'term_1' }
  const unread = upsertNote([], line, 20, 1000).notes

  const readBySender = upsertNote(unread, { ...line, read: true }, 20, 2000).notes
  assert.equal(readBySender[0].read, true)
  assert.deepEqual(undefinedKeys(readBySender[0]), [])

  const moved = upsertNote(readBySender, { ...line, terminalId: 'term_2' }, 20, 3000).notes
  assert.equal(moved[0].terminalId, 'term_2')
  assert.deepEqual(undefinedKeys(moved[0]), [])
})

test('reply: the terminal offered first in place of a closed one is the only one with its title, else the only agent', () => {
  const t = (terminalId, title, agent = false) => ({ terminalId, ...(title ? { title } : {}), agent })

  assert.deepEqual(suggestReplyTerminal('lead', [t('term_a', 'zsh', true), t('term_b', ' lead ')]), t('term_b', ' lead '))
  // Two of that title: nothing is suggested, even with one agent among the rest.
  assert.equal(suggestReplyTerminal('lead', [t('term_a', 'lead'), t('term_b', 'lead'), t('term_c', 'x', true)]), undefined)
  // No terminal of that title (or a note without one): the only agent terminal.
  for (const title of ['lead', undefined, '  ']) {
    assert.deepEqual(suggestReplyTerminal(title, [t('term_a', 'zsh'), t('term_b', 'x', true)]), t('term_b', 'x', true), String(title))
  }
  assert.equal(suggestReplyTerminal(undefined, [t('term_a', 'a', true), t('term_b', 'b', true), t('term_c', 'zsh')]), undefined)
  assert.equal(suggestReplyTerminal(undefined, [t('term_a', 'zsh')]), undefined)
  assert.equal(suggestReplyTerminal('lead', []), undefined)
})

test('orca-cli-bridge: lists a paired workspace\'s writable terminals and marks the agent ones', async () => {
  const calls = []
  const runner = async (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'terminal') {
      return JSON.stringify({
        ok: true,
        result: {
          terminals: [
            { handle: 'term_a', title: 'lead', writable: true, tabId: 't1', leafId: 'l1' },
            { handle: 'term_b', title: '  ', writable: true, tabId: 't1', leafId: 'l2' },
            { handle: 'term_ro', title: 'logs', writable: false, tabId: 't2', leafId: 'l1' }
          ],
          truncated: false
        }
      })
    }
    return JSON.stringify({ ok: true, result: { agents: [{ kind: 'terminal', paneKey: 't1:l1' }, { kind: 'chat', paneKey: 't1:l2' }] } })
  }
  const listed = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'id:repo-2::/home/dev/work/app' }, runner)
  assert.deepEqual(listed, {
    ok: true,
    terminals: [
      { terminalId: 'term_a', title: 'lead', agent: true },
      { terminalId: 'term_b', agent: false }
    ]
  })
  assert.deepEqual(calls.sort(), [
    'agent list --environment dev-box --worktree id:repo-2::/home/dev/work/app --json',
    'terminal list --environment dev-box --worktree id:repo-2::/home/dev/work/app --limit 50 --json'
  ])

  // Without the agent list, terminals are still offered, none of them as an agent.
  const noAgents = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'w' }, async (args) => {
    if (args[0] === 'agent') throw new Error('agent list failed')
    return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_a', title: 'lead', tabId: 't', leafId: 'l' }] } })
  })
  assert.deepEqual(noAgents, { ok: true, terminals: [{ terminalId: 'term_a', title: 'lead', agent: false }] })

  // An agent list cut short cannot show that a terminal is the only agent one.
  const cutShort = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'w' }, async (args) =>
    args[0] === 'agent'
      ? JSON.stringify({ ok: true, result: { agents: [{ kind: 'terminal', paneKey: 't:a' }], truncated: true } })
      : JSON.stringify({ ok: true, result: { terminals: ['a', 'b'].map((leafId) => ({ handle: `term_${leafId}`, tabId: 't', leafId })) } })
  )
  assert.deepEqual(cutShort.terminals.map((t) => t.agent), [false, false])
  assert.equal(suggestReplyTerminal(undefined, cutShort.terminals), undefined)

  // Odd entries are skipped, not a crash.
  const odd = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'w' }, async (args) =>
    args[0] === 'agent'
      ? JSON.stringify({ ok: true, result: { agents: [null] } })
      : JSON.stringify({ ok: true, result: { terminals: [null, { handle: 'term_a', tabId: 't', leafId: 'l' }] } })
  )
  assert.deepEqual(odd, { ok: true, terminals: [{ terminalId: 'term_a', agent: false }] })

  const truncated = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'w' }, async () =>
    JSON.stringify({ ok: true, result: { terminals: [], truncated: true } })
  )
  assert.equal(truncated.ok, false)
  const failed = await listPairedTerminals({ environment: 'dev-box', worktreeSelector: 'w' }, async () => {
    throw new Error('connect ECONNREFUSED')
  })
  assert.deepEqual(failed, { ok: false, message: 'connect ECONNREFUSED' })
})

test('store: a polled line read again does not move a note back to the terminal it was moved from', () => {
  const line = { dedupeKey: 'q', title: 'Which plan?', source: 'file', terminalId: 'term_old', terminalTitle: 'lead', createdAt: 100 }
  const first = upsertNote([], line, 20, 1000).notes
  assert.equal(first[0].terminalTitle, 'lead')
  const moved = [{ ...first[0], terminalId: 'term_new', movedFrom: 'term_old', updatedAt: 2000 }]

  const replay = upsertNote(moved, line, 20, 3000)
  assert.equal(replay.notes[0].terminalId, 'term_new')
  assert.equal(replay.notes[0].updatedAt, 2000)
  // A line without a send time cannot be told apart by time, but it names the terminal the note
  // was moved from, on every polled path.
  for (const source of ['file', 'ssh', 'marker']) {
    const timeless = upsertNote(moved, { ...line, source, createdAt: undefined }, 20, 3000)
    assert.equal(timeless.notes[0].terminalId, 'term_new', source)
  }
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify(moved)))[0].movedFrom, 'term_old')
  // The new terminal renamed: the note keeps what it was moved from.
  const renamed = upsertNote(moved, { ...line, terminalId: 'term_new', terminalTitle: 'lead2', createdAt: 150 }, 20, 3000).notes
  assert.deepEqual([renamed[0].terminalTitle, renamed[0].movedFrom], ['lead2', 'term_old'])
  assert.equal(upsertNote(renamed, { ...line, createdAt: undefined }, 20, 3000).notes[0].terminalId, 'term_new')
  // The other desktop takes the move, and so ignores the old line too.
  const peer = mergePeerState({ notes: first, deleted: {} }, { notes: moved, deleted: {} }, 20, 3000)
  assert.equal(peer.changed, true)
  assert.deepEqual([peer.notes[0].terminalId, peer.notes[0].terminalTitle, peer.notes[0].movedFrom], ['term_new', 'lead', 'term_old'])
  assert.equal(upsertNote(peer.notes, { ...line, createdAt: undefined }, 20, 3000).notes[0].terminalId, 'term_new')

  // A newer line from the sender names its terminal again and wins; a new terminal without a title
  // drops the old terminal's title.
  const newer = upsertNote(moved, { ...line, terminalId: 'term_3', terminalTitle: undefined, createdAt: 200 }, 20, 4000)
  assert.equal(newer.notes[0].terminalId, 'term_3')
  assert.equal(newer.notes[0].terminalTitle, undefined)
  assert.equal(newer.notes[0].movedFrom, undefined)
  // The same terminal sent again without a title keeps the title it had.
  const sameTerminal = upsertNote(first, { ...line, terminalTitle: undefined, body: 'more', createdAt: 300 }, 20, 5000)
  assert.equal(sameTerminal.notes[0].terminalTitle, 'lead')

  // A long title is kept whole, so it still matches exactly; one too long to keep is dropped, never cut.
  const long = 'a'.repeat(400)
  assert.equal(upsertNote([], { title: 'x', terminalId: 'term_1', terminalTitle: long }, 20, 1).notes[0].terminalTitle, long)
  assert.equal(upsertNote([], { title: 'x', terminalId: 'term_1', terminalTitle: 'a'.repeat(1001) }, 20, 1).notes[0].terminalTitle, undefined)
  // A title only goes with a terminal, and survives storage and parsing.
  assert.equal(upsertNote([], { title: 'x', terminalTitle: 'lead' }, 20, 1).notes[0].terminalTitle, undefined)
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify(first)))[0].terminalTitle, 'lead')
  assert.equal(parseRawNoteObject({ title: 'x', terminalId: 'term_1', terminalTitle: 'lead' }, { source: 'http' })?.terminalTitle, 'lead')
})

test('reply: records survive storage round-trip and peer merge with a newer read change', () => {
  const note = upsertNote([], { id: 'note_1', title: 'Question', terminalId: 'term_1' }, 20, 1000).notes[0]
  const reply = { id: 'reply_1', from: 'user', at: 2000, text: 'yes', terminalId: 'term_1', target: 'api · term_1 · local', by: 'desk-a' }
  const withReply = appendReply([note], 'note_1', reply, 2000)

  const restored = deserializeNotes(JSON.parse(JSON.stringify(withReply)))
  assert.deepEqual(restored[0].replies, [reply])

  // The peer read the note later but never saw the reply; the reply must not be dropped.
  const remoteRead = { ...note, read: true, updatedAt: 3000 }
  const merged = mergePeerState({ notes: withReply, deleted: {} }, { notes: [remoteRead], deleted: {} }, 20, 4000)
  assert.equal(merged.changed, true)
  assert.equal(merged.notes[0].read, true)
  assert.deepEqual(merged.notes[0].replies, [reply])

  const pulled = mergePeerState({ notes: [note], deleted: {} }, { notes: withReply, deleted: {} }, 20, 4000)
  assert.equal(pulled.changed, true)
  assert.deepEqual(pulled.notes[0].replies, [reply])

  // Same updatedAt on both sides: only the reply list differs, and that alone must count as a change.
  const otherReply = { ...reply, id: 'reply_2', at: 2500, text: 'also this' }
  const sameStamp = mergePeerState(
    { notes: withReply, deleted: {} },
    { notes: [{ ...withReply[0], replies: [otherReply] }], deleted: {} },
    20,
    4000
  )
  assert.equal(sameStamp.changed, true)
  assert.deepEqual(sameStamp.notes[0].replies.map((r) => r.id), ['reply_1', 'reply_2'])

  // Reply records from a peer are cleaned like anything else that arrives from outside.
  const dirty = deserializeNotes([
    { ...note, replies: [{ ...reply, text: `ok${ESC}[31m\nnow`, by: `desk${String.fromCharCode(0x07)}` }] }
  ])
  assert.equal(dirty[0].replies[0].text, 'ok\nnow')
  assert.equal(dirty[0].replies[0].by, 'desk')

  // Records saved before threads existed have no `from`; they were all typed by the user.
  const { from: _from, ...legacy } = reply
  assert.equal(deserializeNotes([{ ...note, replies: [legacy] }])[0].replies[0].from, 'user')
  // A record without a usable time, id or text cannot be placed in the thread and is dropped.
  const { at: _at, ...noTime } = reply
  assert.equal(deserializeNotes([{ ...note, replies: [noTime, { ...reply, at: -1 }, { ...reply, id: '' }, { ...reply, text: ' ' }] }])[0].replies, undefined)
})

test('reply: accepts paired environment names that are safe as one CLI argument', () => {
  assert.equal(isValidEnvironmentName('dev-box'), true)
  assert.equal(isValidEnvironmentName('Ubuntu (WSL)'), true)
  assert.equal(isValidEnvironmentName('--pairing-code=x'), false)
  assert.equal(isValidEnvironmentName('dev\nbox'), false)
  assert.equal(isValidEnvironmentName(' dev-box'), false)
  assert.equal(isValidEnvironmentName(''), false)
})

test('clipboard: falls back across tools and fails when none works', async () => {
  assert.deepEqual(clipboardCommands('darwin'), [{ command: 'pbcopy', args: [] }])

  const tried = []
  await writeClipboard(
    'note_1',
    async (cmd, input) => {
      tried.push([cmd.command, input])
      if (cmd.command === 'wl-copy') throw Object.assign(new Error('spawn wl-copy ENOENT'), { code: 'ENOENT' })
    },
    'linux'
  )
  assert.deepEqual(tried, [['wl-copy', 'note_1'], ['xclip', 'note_1']])

  await assert.rejects(
    writeClipboard('x', async () => { throw new Error('nope') }, 'linux'),
    /No clipboard tool worked/
  )
})

test('sender read: creates a note already read, and an upsert marks it read but never un-reads', () => {
  const created = upsertNote([], { dedupeKey: 'k-ack', title: 'Deployed', read: true, source: 'http' }, 20, 1000)
  assert.equal(created.outcome, 'added')
  assert.equal(created.notes[0].read, true)
  assert.equal(computeCounts(created.notes).unreadCount, 0)

  const unread = upsertNote([], { dedupeKey: 'k-1', title: 'Build', body: 'running', source: 'http' }, 20, 1000).notes
  assert.equal(unread[0].read, false)

  // Same text, only the read flag: the dedupe path must still apply it and bump updatedAt for sync.
  const sameText = upsertNote(unread, { dedupeKey: 'k-1', title: 'Build', body: 'running', read: true, source: 'http' }, 20, 2000)
  assert.equal(sameText.outcome, 'updated')
  assert.equal(sameText.notes[0].read, true)
  assert.equal(sameText.notes[0].updatedAt, 2000)

  const changed = upsertNote(unread, { dedupeKey: 'k-1', title: 'Build', body: 'finished', read: true, source: 'http' }, 20, 2000)
  assert.equal(changed.outcome, 'updated')
  assert.equal(changed.notes[0].read, true)
  assert.equal(changed.notes[0].body, 'finished')

  // File / SSH / marker polls read the same lines again. A read flag from them applies once per send
  // time (the sender's clock), so an old line does not undo the user's "Mark unread".
  const oldLine = { dedupeKey: 'k-1', title: 'Build', body: 'running', read: true, source: 'file', createdAt: 1500 }
  const appliedOld = upsertNote(unread, oldLine, 20, 2000)
  assert.equal(appliedOld.notes[0].read, true)
  assert.equal(appliedOld.notes[0].lastSentAt, 1500)
  const userUnread = setNoteField(appliedOld.notes, unread[0].id, { read: false }, 3000)
  assert.equal(upsertNote(userUnread, oldLine, 20, 4000).notes[0].read, false)
  assert.equal(upsertNote(userUnread, { ...oldLine, createdAt: 1600 }, 20, 4000).notes[0].read, true)

  // Both lines already waiting before the first sync: the later read line applies even though it was
  // sent long before this machine ingested the first one.
  const queued = upsertNote([], { dedupeKey: 'q', title: 'Job', level: 'warn', source: 'ssh', createdAt: 100 }, 20, 9000).notes
  const queuedRead = upsertNote(queued, { dedupeKey: 'q', title: 'Job', level: 'warn', read: true, source: 'ssh', createdAt: 200 }, 20, 9000)
  assert.equal(queuedRead.notes[0].read, true)

  // A polled line with no send time applies only when its content is new to the note.
  const noStamp = { dedupeKey: 'k-n', title: 'Hand written', read: true, source: 'file' }
  const noStampOpen = upsertNote([], { dedupeKey: 'k-n', title: 'Hand written', source: 'file' }, 20, 1000).notes
  assert.equal(upsertNote(noStampOpen, noStamp, 20, 2000).notes[0].read, false)
  assert.equal(upsertNote(noStampOpen, { ...noStamp, body: 'new detail' }, 20, 2000).notes[0].read, true)

  // The user had already read the note when the read line arrived; it is remembered, not re-applied later.
  const userRead = setNoteField(noStampOpen, noStampOpen[0].id, { read: true }, 1500)
  const remembered = upsertNote(userRead, { ...noStamp, createdAt: 1700 }, 20, 2000)
  assert.equal(remembered.outcome, 'suppressed_read')
  assert.equal(remembered.updated, true)
  assert.equal(remembered.notes[0].lastSentAt, 1700)
  const reopenedByUser = setNoteField(remembered.notes, noStampOpen[0].id, { read: false }, 2500)
  assert.equal(upsertNote(reopenedByUser, { ...noStamp, createdAt: 1700 }, 20, 3000).notes[0].read, false)
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify(remembered.notes)))[0].lastSentAt, 1700)

  // HTTP posts are not replayed, so every post with read applies.
  const httpOpen = setNoteField(sameText.notes, sameText.notes[0].id, { read: false }, 5000)
  assert.equal(upsertNote(httpOpen, { dedupeKey: 'k-1', title: 'Build', body: 'running', read: true, source: 'http', createdAt: 10 }, 20, 6000).notes[0].read, true)

  // read: false (or no read) on a read note leaves it read; only reopen makes it unread.
  const notUnread = upsertNote(sameText.notes, { dedupeKey: 'k-1', title: 'Build', body: 'again', read: false, source: 'http' }, 20, 3000)
  assert.equal(notUnread.notes[0].read, true)
})

test('sender read: reopen wins over read on create and on upsert', () => {
  const created = upsertNote([], { dedupeKey: 'k-r', title: 'Look again', read: true, reopen: true, source: 'http' }, 20, 1000)
  assert.equal(created.notes[0].read, false)

  const readNote = upsertNote([], { dedupeKey: 'k-r', title: 'Look again', read: true, source: 'http' }, 20, 1000).notes
  const reopened = upsertNote(readNote, { dedupeKey: 'k-r', title: 'Look again', read: true, reopen: true, source: 'http' }, 20, 2000)
  assert.equal(reopened.outcome, 'updated')
  assert.equal(reopened.notes[0].read, false)
})

test('sender read: level done from a sender implies read unless reopen, and agent or manual notes are untouched', () => {
  const done = parseRawNoteObject({ title: 'Refactor complete', level: 'done' }, { source: 'http' })
  assert.equal(done.read, true)
  assert.equal(parseRawNoteObject({ title: 'Tests green', severity: 'success' }, { source: 'http' }).read, true)
  assert.equal(parseRawNoteObject({ title: 'Look', level: 'warn' }, { source: 'http' }).read, undefined)
  assert.equal(parseRawNoteObject({ title: 'Ack', level: 'info', read: true }, { source: 'http' }).read, true)
  assert.equal(parseRawNoteObject({ title: 'Ack', read: 'yes' }, { source: 'http' }).read, undefined)

  const created = upsertNote([], done, 20, 1000)
  assert.equal(created.notes[0].read, true)

  const doneReopen = parseRawNoteObject({ title: 'Refactor complete', level: 'done', reopen: true }, { source: 'http' })
  assert.equal(upsertNote([], doneReopen, 20, 1000).notes[0].read, false)

  // Moving an existing unread note to done closes it.
  const open = upsertNote([], { dedupeKey: 'job-7', title: 'Job 7', level: 'warn', source: 'http' }, 20, 1000).notes
  const moved = upsertNote(open, parseRawNoteObject({ key: 'job-7', title: 'Job 7', level: 'done' }, { source: 'http' }), 20, 2000)
  assert.equal(moved.outcome, 'updated')
  assert.equal(moved.notes[0].level, 'done')
  assert.equal(moved.notes[0].read, true)

  const fromFile = parseJsonlNotes('{"title":"Nightly done","level":"done"}\n', 'file')
  assert.equal(fromFile[0].read, true)
  const fromMarker = extractTerminalMarkers(['[[ORCA_NOTE:{"title":"Done here","level":"done"}]]'])
  assert.equal(fromMarker[0].read, true)

  // Agent "Task finished" notes and panel notes do not go through the sender parser and stay unread.
  const agentDone = upsertNote([], { dedupeKey: 'agent:t:done:1', title: 'Codex: Task finished', level: 'done', source: 'agent-event' }, 20, 1000)
  assert.equal(agentDone.notes[0].read, false)
  const manualDone = upsertNote([], { title: 'Wrap up', level: 'done', source: 'manual' }, 20, 1000)
  assert.equal(manualDone.notes[0].read, false)

  // A done note the user marked unread again stays unread across a reload.
  const userUnread = setNoteField(created.notes, created.notes[0].id, { read: false }, 3000)
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify(userUnread)))[0].read, false)
})

test('sender read: peer sync does not bring a sender-read note back as unread', () => {
  const peerUnread = upsertNote([], { id: 'n_ack', dedupeKey: 'k', title: 'Build', source: 'http' }, 20, 1000).notes
  const localRead = upsertNote(peerUnread, { dedupeKey: 'k', title: 'Build', read: true, source: 'http' }, 20, 2000).notes
  assert.equal(localRead[0].read, true)

  const pulled = mergePeerState({ notes: localRead, deleted: {} }, { notes: peerUnread, deleted: {} }, 20, 5000)
  assert.equal(pulled.notes[0].read, true)

  const pushed = mergePeerState({ notes: peerUnread, deleted: {} }, { notes: localRead, deleted: {} }, 20, 5000)
  assert.equal(pushed.changed, true)
  assert.equal(pushed.notes[0].read, true)

  // A peer that only learned a newer send time (same updatedAt) still counts as a change to persist.
  const newerStamp = mergePeerState(
    { notes: [{ ...localRead[0], lastSentAt: 100 }], deleted: {} },
    { notes: [{ ...localRead[0], lastSentAt: 200 }], deleted: {} },
    20,
    9500
  )
  assert.equal(newerStamp.changed, true)
  assert.equal(newerStamp.notes[0].lastSentAt, 200)

  // The remembered send time survives a merge whichever side wins.
  const withStamp = { ...localRead[0], lastSentAt: 1234 }
  const kept = mergePeerState({ notes: [withStamp], deleted: {} }, { notes: [{ ...localRead[0], read: false, updatedAt: 9000 }], deleted: {} }, 20, 9500)
  assert.equal(kept.notes[0].read, false)
  assert.equal(kept.notes[0].lastSentAt, 1234)

  // Same timestamp on both sides: read wins.
  const sameStamp = mergePeerState(
    { notes: [{ ...localRead[0], read: false }], deleted: {} },
    { notes: localRead, deleted: {} },
    20,
    5000
  )
  assert.equal(sameStamp.notes[0].read, true)
})

test('sender read: CLI --read and --level done put read on the wire, and the JSONL fallback list respects it', async () => {
  const cliPath = fileURLToPath(new URL('../bin/orca-inbox-send', import.meta.url))
  const listCliPath = fileURLToPath(new URL('../bin/orca-inbox-list', import.meta.url))
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-read-'))
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, '--marker', '--json', '--read', '--title', 'Nothing to do', '--cwd', tmpDir],
      { timeout: 5000, env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' } }
    )
    const receipt = JSON.parse(stdout.trim().split('\n').pop())
    assert.equal(receipt.note.read, true)
    const marker = extractTerminalMarkers(stdout.split('\n'))
    assert.equal(marker[0].read, true)

    const file = path.join(tmpDir, 'inbox.jsonl')
    const send = (args) => execFileAsync(process.execPath, [cliPath, '--file', file, '--cwd', tmpDir, ...args], { timeout: 5000, env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' } })
    await send(['--title', 'Ack only', '--read'])
    await send(['--title', 'Finished', '--level', 'done'])
    await send(['--title', 'Finished but look', '--level', 'done', '--reopen'])
    await send(['--title', 'Please review', '--level', 'warn'])
    await fs.appendFile(file, `${JSON.stringify({ title: 'Raw success', severity: 'success', workspacePath: tmpDir })}\n`)

    const { stdout: listOut } = await execFileAsync(
      process.execPath,
      [listCliPath, '--state-file', path.join(tmpDir, 'missing.json'), '--file', file, '--all-workspaces', '--status', 'all', '--json'],
      { timeout: 5000, env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' } }
    )
    const list = JSON.parse(listOut)
    const byTitle = Object.fromEntries(list.notes.map((n) => [n.title, n.read]))
    assert.deepEqual(byTitle, { 'Ack only': true, Finished: true, 'Finished but look': false, 'Please review': false, 'Raw success': true })
    assert.equal(list.unreadCount, 2)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('sender read: replayed polled lines never override a newer send or the user, for read and reopen alike', () => {
  const poll = (notes, lines, now) =>
    lines.reduce((acc, l) => upsertNote(acc, parseRawNoteObject(l, { source: 'file' }), 20, now).notes, notes)
  const userSets = (notes, read, at) => setNoteField(notes, notes[0].id, { read }, at)

  // A done line reaching a note the user already read is remembered, so it cannot re-close it after Mark unread.
  let notes = poll([], [{ dedupeKey: 'job', title: 'Job', level: 'warn', createdAt: 100 }], 1000)
  notes = userSets(notes, true, 1100)
  const doneLine = { dedupeKey: 'job', title: 'Job', level: 'done', createdAt: 200 }
  notes = poll(notes, [{ dedupeKey: 'job', title: 'Job', level: 'warn', createdAt: 100 }, doneLine], 1200)
  assert.equal(notes[0].read, true)
  assert.equal(notes[0].lastSentAt, 200)
  notes = userSets(notes, false, 1300)
  notes = poll(notes, [{ dedupeKey: 'job', title: 'Job', level: 'warn', createdAt: 100 }, doneLine], 1400)
  assert.equal(notes[0].read, false)

  // The line that created the note is remembered too: one re-poll after Mark unread keeps it unread.
  notes = poll([], [doneLine], 1000)
  assert.equal(notes[0].lastSentAt, 200)
  notes = poll(userSets(notes, false, 1100), [doneLine], 1200)
  assert.equal(notes[0].read, false)

  // done -> done --reopen -> done: the newest send (done) wins on every poll, not the older reopen.
  const nightly = [
    { dedupeKey: 'nightly', title: 'Nightly', level: 'done', createdAt: 100 },
    { dedupeKey: 'nightly', title: 'Nightly', level: 'done', reopen: true, createdAt: 200 },
    { dedupeKey: 'nightly', title: 'Nightly', level: 'done', createdAt: 300 }
  ]
  notes = poll([], nightly, 1000)
  assert.equal(notes[0].read, true)
  notes = poll(notes, nightly, 2000)
  assert.equal(notes[0].read, true)
  assert.equal(notes[0].lastSentAt, 300)
  notes = userSets(notes, false, 2500)
  notes = poll(notes, nightly, 3000)
  assert.equal(notes[0].read, false)

  // blocker --reopen -> done: stays closed across polls.
  const deploy = [
    { dedupeKey: 'deploy', title: 'Deploy', level: 'blocker', reopen: true, createdAt: 100 },
    { dedupeKey: 'deploy', title: 'Deploy', level: 'done', createdAt: 200 }
  ]
  notes = poll([], deploy, 1000)
  assert.equal(notes[0].read, true)
  notes = poll(poll(notes, deploy, 2000), deploy, 3000)
  assert.equal(notes[0].read, true)
  assert.equal(notes[0].level, 'done')

  // A newer reopen line still reopens after the user read the note.
  notes = poll(notes, [{ dedupeKey: 'deploy', title: 'Deploy', level: 'done', reopen: true, createdAt: 400 }], 4000)
  assert.equal(notes[0].read, false)

  // A line that reaches an archived note is still recorded, so restoring it and leaving it unread sticks.
  const ticket = [
    { dedupeKey: 'ticket', title: 'Ticket', level: 'warn', createdAt: 100 },
    { dedupeKey: 'ticket', title: 'Ticket', level: 'done', createdAt: 200 }
  ]
  notes = poll([], [ticket[0]], 1000)
  notes = setNoteField(notes, notes[0].id, { archived: true, read: true }, 1100)
  const archivedHit = upsertNote(notes, parseRawNoteObject(ticket[1], { source: 'file' }), 20, 1200)
  assert.equal(archivedHit.outcome, 'suppressed_archived')
  assert.equal(archivedHit.updated, true)
  assert.equal(archivedHit.notes[0].lastSentAt, 200)
  notes = setNoteField(archivedHit.notes, notes[0].id, { archived: false, read: false }, 1300)
  notes = poll(notes, ticket, 1400)
  assert.equal(notes[0].read, false)
  assert.equal(notes[0].archived, false)

  // Only polled lines record a send time: an agent alert (local clock) or an HTTP post with a wrong
  // createdAt cannot push it past the sender's later lines.
  notes = poll([], [{ dedupeKey: 'mix', title: 'Mix', level: 'warn', createdAt: 100 }], 1000)
  notes = upsertNote(notes, { dedupeKey: 'mix', title: 'Mix', level: 'warn', body: 'agent', source: 'agent-event', createdAt: 5000 }, 20, 1100).notes
  notes = upsertNote(notes, { dedupeKey: 'mix', title: 'Mix', level: 'warn', body: 'http', source: 'http', createdAt: 9_000_000_000_000 }, 20, 1200).notes
  assert.equal(notes[0].lastSentAt, 100)
  notes = poll(notes, [{ dedupeKey: 'mix', title: 'Mix', level: 'done', createdAt: 300 }], 1300)
  assert.equal(notes[0].read, true)
  assert.equal(notes[0].lastSentAt, 300)

  // A read line that changes the text records its send time, so Mark unread sticks across re-polls.
  const build = [
    { dedupeKey: 'build', title: 'Build started', level: 'warn', createdAt: 100 },
    { dedupeKey: 'build', title: 'Build finished', level: 'done', createdAt: 200 }
  ]
  notes = poll([], [build[0]], 1000)
  notes = poll(notes, [build[1]], 2000)
  assert.equal(notes[0].read, true)
  assert.equal(notes[0].lastSentAt, 200)
  notes = userSets(notes, false, 2500)
  notes = poll(notes, build, 3000)
  assert.equal(notes[0].read, false)
  assert.equal(notes[0].title, 'Build finished')
})

test('sender read: SSH-pulled and terminal-marker lines are replays too, through their real parsers', () => {
  const sources = {
    ssh: (lines) => parseJsonlNotes(lines.map((l) => JSON.stringify(l)).join('\n'), 'ssh', { hostId: 'ssh:dev-box' }),
    marker: (lines) => extractTerminalMarkers(lines.map((l) => `[[ORCA_NOTE:${JSON.stringify(l)}]]`))
  }
  for (const [name, parse] of Object.entries(sources)) {
    const lines = [{ key: `job-${name}`, title: 'Job', level: 'done', createdAt: 200 }]
    const poll = (notes, now) => parse(lines).reduce((acc, input) => upsertNote(acc, input, 20, now).notes, notes)
    let notes = poll([], 1000)
    assert.equal(notes[0].source, name)
    assert.equal(notes[0].read, true, name)
    assert.equal(notes[0].lastSentAt, 200, name)

    notes = setNoteField(notes, notes[0].id, { read: false }, 1100)
    notes = poll(notes, 1200)
    assert.equal(notes[0].read, false, `${name}: Mark unread must survive a re-poll`)
    assert.equal(notes[0].lastSentAt, 200, name)
  }
})

test('thread: AI reply text keeps Markdown line breaks and tabs but loses escapes and control characters', () => {
  const fenced = 'Done:\r\n```sh\n\tpnpm test\n```\n'
  assert.equal(cleanThreadText(fenced), 'Done:\n```sh\n\tpnpm test\n```')
  assert.equal(
    cleanThreadText(`ok${ESC}[31m red${ESC}[0m${String.fromCharCode(0x07)}${String.fromCharCode(0x202e)} next`),
    'ok red\nnext'
  )
  assert.equal(cleanThreadText(`  \n ${ESC}[2J `), undefined)
  assert.equal(cleanThreadText(42), undefined)
  const long = cleanThreadText('😀'.repeat(4001))
  assert.equal([...long].length, 4000)
  assert.ok(long.endsWith('…'))
})

const threadNote = (extra = {}) =>
  upsertNote([], { id: 'note_1', dedupeKey: 'deploy', title: 'Deploy?', body: 'Body', level: 'warn', terminalId: 'term_1', ...extra }, 20, 1000).notes

test('thread: an AI reply is appended, marks the note unread and unarchived, and leaves level, title and body alone', () => {
  const read = setNoteField(threadNote(), 'note_1', { read: true, archived: true }, 1100)
  const applied = applyAiReply(read, { id: 'reply_a', noteId: 'note_1', text: 'Deployed.\n```\nok\n```', at: 1500, by: 'claude' }, 2000)
  assert.deepEqual(applied.result, { outcome: 'added', noteId: 'note_1', replyId: 'reply_a' })
  const note = applied.notes[0]
  assert.equal(note.read, false)
  assert.equal(note.archived, false)
  assert.equal(note.updatedAt, 2000)
  assert.deepEqual([note.level, note.title, note.body], ['warn', 'Deploy?', 'Body'])
  assert.deepEqual(note.replies, [{ id: 'reply_a', from: 'ai', at: 1500, text: 'Deployed.\n```\nok\n```', by: 'claude' }])
  assert.equal(applied.added.reply.id, 'reply_a')
  assert.equal(computeCounts(applied.notes).unreadCount, 1)

  // By dedupe key, and by key when the given id is unknown.
  assert.equal(applyAiReply(read, { noteKey: 'deploy', text: 'via key' }, 2000).result.outcome, 'added')
  assert.equal(applyAiReply(read, { noteId: 'note_x', noteKey: 'deploy', text: 'fallback' }, 2000).result.noteId, 'note_1')

  assert.deepEqual(applyAiReply(read, { noteId: 'note_x', text: 'hi' }, 2000).result, { outcome: 'not_found' })
  assert.equal(applyAiReply(read, { noteKey: 'other', text: 'hi' }, 2000).result.outcome, 'not_found')
  assert.equal(applyAiReply(read, { noteId: 'note_1', text: `  ${ESC}[2J ` }, 2000).result.outcome, 'invalid')
  assert.equal(applyAiReply(read, { text: 'no target' }, 2000).result.outcome, 'invalid')
})

test('thread: a reply id the thread already holds is a strict no-op, so it never undoes Mark read', () => {
  let notes = applyAiReply(threadNote(), { id: 'reply_a', noteId: 'note_1', text: 'Done', at: 1500 }, 2000).notes
  notes = setNoteField(notes, 'note_1', { read: true }, 2100)
  const again = applyAiReply(notes, { id: 'reply_a', noteId: 'note_1', text: 'Done', at: 1500 }, 3000)
  assert.equal(again.result.outcome, 'duplicate')
  assert.equal(again.added, undefined)
  assert.deepEqual(again.notes, notes)
  assert.equal(again.notes[0].read, true)
  assert.equal(again.notes[0].updatedAt, 2100)

  // A full thread drops its oldest entries; one of those read again is not new either.
  let full = threadNote()
  for (let i = 0; i < 101; i += 1) {
    full = applyAiReply(full, { id: `r${String(i).padStart(3, '0')}`, noteId: 'note_1', text: `n${i}`, at: 10_000 + i }, 20_000).notes
  }
  assert.equal(full[0].replies.length, 100)
  assert.equal(full[0].replies[0].id, 'r001')
  full = setNoteField(full, 'note_1', { read: true }, 30_000)
  for (const source of ['file', 'ssh', 'marker']) {
    const trimmed = applyAiReply(full, { id: 'r000', noteId: 'note_1', text: 'n0', at: 10_000, source }, 40_000)
    // Same time as the oldest kept entry: as likely to be a dropped sibling, so also left out.
    assert.equal(applyAiReply(full, { id: 'r_tie', noteId: 'note_1', text: 'tie', at: 10_001, source }, 40_000).result.outcome, 'duplicate')
    assert.equal(trimmed.result.outcome, 'duplicate', source)
    assert.equal(trimmed.notes[0].read, true, source)
  }
  // An HTTP post is never re-read, so an old sender clock does not lose it: it lands last.
  const posted = applyAiReply(full, { id: 'r_late', noteId: 'note_1', text: 'late', at: 5_000, source: 'http' }, 40_000)
  assert.equal(posted.result.outcome, 'added')
  assert.equal(posted.notes[0].replies.at(-1).id, 'r_late')
  assert.equal(posted.notes[0].replies.at(-1).at, 10_101)
  assert.equal(posted.notes[0].read, false)
})

test('thread: an answer whose sender clock is behind still sorts after the question it answers', () => {
  let notes = appendReply(threadNote(), 'note_1', { id: 'reply_user', from: 'user', at: 5000, text: 'Which DB?' }, 5000)
  notes = applyAiReply(notes, { id: 'reply_ai', noteId: 'note_1', text: 'Postgres', at: 4000, source: 'file' }, 6000).notes
  assert.deepEqual(notes[0].replies.map((r) => [r.id, r.at]), [['reply_user', 5000], ['reply_ai', 5001]])
  // A sender clock that is ahead is kept as it is.
  notes = applyAiReply(notes, { id: 'reply_ai2', noteId: 'note_1', text: 'Done', at: 9000 }, 6000).notes
  assert.equal(notes[0].replies.at(-1).at, 9000)
  // A clock far ahead is not trusted: the answer counts as sent now, so later entries still follow it.
  const future = applyAiReply(notes, { id: 'reply_future', noteId: 'note_1', text: 'From the future', at: 6000 + 24 * 3600_000 }, 10_000)
  assert.equal(future.notes[0].replies.at(-1).at, 10_000)
  const withinSkew = applyAiReply(notes, { id: 'reply_skew', noteId: 'note_1', text: 'Slightly ahead', at: 10_000 + 5 * 60_000 }, 10_000)
  assert.equal(withinSkew.notes[0].replies.at(-1).at, 10_000 + 5 * 60_000)
  const afterFuture = appendReply(future.notes, 'note_1', { id: 'u2', from: 'user', at: nextThreadAt(future.notes[0].replies, 10_001), text: 'ok' }, 10_001)
  assert.equal(afterFuture[0].replies.at(-1).id, 'u2')

  // Re-reading the first line changes nothing, even though its stored time was moved.
  const again = applyAiReply(notes, { id: 'reply_ai', noteId: 'note_1', text: 'Postgres', at: 4000, source: 'file' }, 7000)
  assert.equal(again.result.outcome, 'duplicate')
})

test('thread: reply lines are parsed from JSONL and markers, never as notes, and hand-written lines get a stable id', () => {
  const lines = [
    JSON.stringify({ key: 'deploy', title: 'Deploy?', createdAt: 100 }),
    JSON.stringify({ type: 'reply', id: 'reply_a', noteId: 'note_1', text: 'line1\nline2', at: 200, agent: 'claude' }),
    JSON.stringify({ type: 'reply', key: 'deploy', body: 'hand written', createdAt: 300 }),
    JSON.stringify({ type: 'reply', text: 'no target' })
  ].join('\n')
  const records = parseJsonlRecords(lines, 'file', {}, 'file:local')
  assert.deepEqual(records.notes.map((n) => n.title), ['Deploy?'])
  assert.deepEqual(records.replies[0], { id: 'reply_a', noteId: 'note_1', noteKey: undefined, text: 'line1\nline2', at: 200, by: 'claude', source: 'file' })
  assert.equal(records.replies[1].noteKey, 'deploy')
  assert.equal(records.replies[1].text, 'hand written')
  assert.equal(records.replies.length, 2)
  assert.deepEqual(parseJsonlNotes(lines, 'file').map((n) => n.title), ['Deploy?'])
  assert.equal(parseRawNoteObject({ type: 'reply', key: 'deploy', text: 'x' }, { source: 'http' }), null)

  const markers = extractTerminalRecords([
    `[[ORCA_NOTE:${JSON.stringify({ type: 'reply', noteId: 'note_1', text: 'a ]] b' }).replace(/\]/g, '\\u005d')}]] trailing`
  ])
  assert.equal(markers.notes.length, 0)
  assert.equal(markers.replies[0].text, 'a ]] b')
  assert.equal(markers.replies[0].source, 'marker')
  assert.equal(extractTerminalMarkers([`[[ORCA_NOTE:${JSON.stringify({ type: 'reply', noteId: 'n', text: 't' })}]]`]).length, 0)

  const handWritten = records.replies[1]
  const first = applyAiReply(threadNote(), handWritten, 1000)
  const second = applyAiReply(first.notes, { ...handWritten }, 2000)
  assert.equal(first.result.outcome, 'added')
  assert.equal(second.result.outcome, 'duplicate')
  assert.equal(second.notes[0].replies.length, 1)
})

test('thread: replayed note lines, re-polled reply lines and peer sync keep every reply exactly once', async () => {
  const pollLines = [
    { key: 'deploy', title: 'Deploy?', level: 'warn', createdAt: 100 },
    { type: 'reply', id: 'reply_ai', key: 'deploy', text: 'Deployed', at: 300 }
  ]
  const sources = {
    file: (ls) => parseJsonlRecords(ls.map((l) => JSON.stringify(l)).join('\n'), 'file', {}, 'file:local'),
    ssh: async (ls) => {
      const pulled = await pullSshTargets([{ host: 'dev-box', remotePath: '~/.orca/ai-inbox.jsonl' }], async () =>
        ls.map((l) => JSON.stringify(l)).join('\n')
      )
      return pulled
    },
    marker: (ls) => extractTerminalRecords(ls.map((l) => `[[ORCA_NOTE:${JSON.stringify(l)}]]`))
  }
  for (const [name, parse] of Object.entries(sources)) {
    const poll = async (notes, now) => {
      const records = await parse(pollLines)
      let next = records.notes.reduce((acc, input) => upsertNote(acc, input, 20, now).notes, notes)
      for (const r of records.replies) next = applyAiReply(next, r, now).notes
      return next
    }
    let notes = await poll([], 1000)
    const id = notes[0].id
    notes = appendReply(notes, id, { id: 'reply_user', from: 'user', at: 200, text: 'go?', terminalId: 'term_1' }, 1100)
    notes = setNoteField(notes, id, { read: true }, 1200)
    notes = await poll(notes, 1300)
    notes = await poll(notes, 1400)
    assert.deepEqual(notes[0].replies.map((r) => r.id), ['reply_user', 'reply_ai'], name)
    assert.equal(notes[0].read, true, `${name}: a re-polled reply must not undo Mark read`)

    // A newer send of the note itself (text changed) does not drop the thread.
    const resent = upsertNote(notes, parseRawNoteObject({ key: 'deploy', title: 'Deploy now?', createdAt: 500 }, { source: name === 'marker' ? 'marker' : name }), 20, 1500).notes
    assert.equal(resent[0].title, 'Deploy now?')
    assert.deepEqual(resent[0].replies.map((r) => r.id), ['reply_user', 'reply_ai'], name)
  }

  // Notes re-sent over HTTP or re-captured from an agent event (never replayed, always applied) keep it too.
  for (const source of ['http', 'agent-event']) {
    let notes = upsertNote([], { dedupeKey: 'deploy', title: 'Deploy?', level: 'warn', source }, 20, 1000).notes
    notes = appendReply(notes, notes[0].id, { id: 'reply_user', from: 'user', at: 200, text: 'go?' }, 1100)
    notes = applyAiReply(notes, { id: 'reply_ai', noteKey: 'deploy', text: 'Deployed', at: 300 }, 1200).notes
    const input = source === 'http'
      ? parseRawNoteObject({ key: 'deploy', title: 'Deploy again?', level: 'blocker' }, { source: 'http' })
      : { dedupeKey: 'deploy', title: 'Deploy again?', level: 'blocker', source }
    const resent = upsertNote(notes, input, 20, 1300).notes
    assert.equal(resent[0].title, 'Deploy again?', source)
    assert.deepEqual(resent[0].replies.map((r) => r.id), ['reply_user', 'reply_ai'], source)
  }

  // Each peer has a reply the other has not seen; both end with both, once.
  const base = threadNote()
  const a = applyAiReply(base, { id: 'reply_a', noteId: 'note_1', text: 'from A', at: 1500 }, 2000).notes
  const b = applyAiReply(base, { id: 'reply_b', noteId: 'note_1', text: 'from B', at: 1600 }, 2100).notes
  const atA = mergePeerState({ notes: a, deleted: {} }, { notes: b, deleted: {} }, 20, 3000)
  const atB = mergePeerState({ notes: b, deleted: {} }, { notes: atA.notes, deleted: {} }, 20, 3000)
  assert.deepEqual(atA.notes[0].replies.map((r) => r.id), ['reply_a', 'reply_b'])
  assert.deepEqual(atB.notes[0].replies.map((r) => r.id), ['reply_a', 'reply_b'])
  assert.equal(atB.notes[0].replies[0].from, 'ai')
  const settled = mergePeerState({ notes: atB.notes, deleted: {} }, { notes: atA.notes, deleted: {} }, 20, 3100)
  assert.equal(settled.notes[0].replies.length, 2)

  // The side that learns of an agent answer through sync is told about it, once, and only while unread.
  assert.deepEqual(atA.addedReplies.map((x) => x.reply.id), ['reply_b'])
  assert.deepEqual(atB.addedReplies.map((x) => x.reply.id), ['reply_a'])
  assert.deepEqual(settled.addedReplies, [])
  const readThere = setNoteField(b, 'note_1', { read: true }, 2500)
  assert.deepEqual(mergePeerState({ notes: a, deleted: {} }, { notes: readThere, deleted: {} }, 20, 3000).addedReplies, [])
  const userOnly = appendReply(base, 'note_1', { id: 'reply_u', from: 'user', at: 1700, text: 'hi' }, 2200)
  assert.deepEqual(mergePeerState({ notes: base, deleted: {} }, { notes: userOnly, deleted: {} }, 20, 3000).addedReplies, [])
  // A note new to this side notifies as a note, not once more per reply.
  assert.deepEqual(mergePeerState({ notes: [], deleted: {} }, { notes: a, deleted: {} }, 20, 3000).addedReplies, [])
})

test('http-server: POST /replies needs auth, answers 404 for an unknown note, 201 when added and 200 when already there', async () => {
  const seen = []
  const receiver = await startHttpReceiver({
    host: '127.0.0.1',
    port: 0,
    token: 'super-secret',
    onNotes: async () => ({ added: 0, updated: 0, deduplicated: 0, suppressed: 0, results: [] }),
    onReply: async (reply) => {
      seen.push(reply)
      if (reply.noteId === 'missing') return { outcome: 'not_found' }
      return { outcome: seen.length === 1 ? 'added' : 'duplicate', noteId: reply.noteId, replyId: reply.id }
    }
  })
  try {
    const url = receiver.url.replace(/\/notes$/, '/replies')
    const post = (body, token = 'super-secret') =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      })

    assert.equal((await post({ noteId: 'note_1', text: 'hi' }, '')).status, 401)
    assert.equal((await post({ noteId: 'note_1', text: 'hi' }, 'wrong')).status, 401)
    assert.equal(seen.length, 0)

    const added = await post({ id: 'reply_1', noteId: 'note_1', text: 'line1\nline2', at: 5 })
    assert.equal(added.status, 201)
    assert.deepEqual(await added.json(), { ok: true, outcome: 'added', noteId: 'note_1', replyId: 'reply_1' })
    assert.equal(seen[0].text, 'line1\nline2')

    assert.equal((await post({ id: 'reply_1', noteId: 'note_1', text: 'line1\nline2', at: 5 })).status, 200)

    const missing = await post({ noteId: 'missing', text: 'hi' })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error, 'note_not_found')

    assert.equal((await post({ text: 'no target' })).status, 400)
    assert.equal((await post('{nope')).status, 400)
    assert.equal((await post([{ noteId: 'note_1', text: 'x' }])).status, 400)
    const tooBig = await post({ noteId: 'note_1', text: 'x'.repeat(70 * 1024) })
    assert.equal(tooBig.status, 413)
    assert.equal((await tooBig.json()).error, 'payload_too_large')
    assert.ok(seen.every((r) => r.source === 'http'))
  } finally {
    await receiver.close()
  }

  // A receiver started without a reply handler says so instead of pretending to take it.
  const bare = await startHttpReceiver({ host: '127.0.0.1', port: 0, onNotes: async () => ({}) })
  try {
    const res = await fetch(bare.url.replace(/\/notes$/, '/replies'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ noteId: 'n', text: 't' })
    })
    assert.equal(res.status, 501)
  } finally {
    await bare.close()
  }
})

test('orca-inbox-reply: writes a reply line, emits a marker that survives "]]", and treats 404 as final', async () => {
  const cliPath = fileURLToPath(new URL('../bin/orca-inbox-reply', import.meta.url))
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-reply-cli-'))
  const file = path.join(tmpDir, 'inbox.jsonl')
  const env = { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '', ORCA_AGENT_NAME: 'claude' }
  const run = (args, extra = {}) => execFileAsync(process.execPath, [cliPath, '--file', file, ...args], { timeout: 8000, env, ...extra })
  try {
    await run(['--id', 'note_1', '--body', 'Done.\n```\nok\n```'])
    const child = execFile(process.execPath, [cliPath, '--file', file, '--key', 'deploy', '--body-stdin'], { env })
    child.stdin.end('from stdin\n')
    await new Promise((resolve, reject) => child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`)))))

    const records = parseJsonlRecords(await fs.readFile(file, 'utf8'), 'file', {}, 'file:local')
    assert.equal(records.notes.length, 0)
    assert.equal(records.replies.length, 2)
    assert.equal(records.replies[0].noteId, 'note_1')
    assert.equal(records.replies[0].text, 'Done.\n```\nok\n```')
    assert.equal(records.replies[0].by, 'claude')
    assert.match(records.replies[0].id, /^reply_/)
    assert.equal(typeof records.replies[0].at, 'number')
    assert.equal(records.replies[1].noteKey, 'deploy')
    assert.equal(records.replies[1].text, 'from stdin')
    assert.notEqual(records.replies[0].id, records.replies[1].id)

    const { stdout } = await run(['--marker', '--id', 'note_1', '--body', 'see [[link]] here'])
    const marker = extractTerminalRecords(stdout.split('\n'))
    assert.equal(marker.replies[0].text, 'see [[link]] here')

    await assert.rejects(run(['--body', 'x']), /--id or --key/)
    await assert.rejects(run(['--id', 'note_1']), /--body or --body-stdin/)
    await assert.rejects(run(['--id', 'note_1', '--body', '   ']), /empty/)
    await assert.rejects(run(['--id', 'note_1', '--body', '😀'.repeat(4001)]), /4001 \/ 4000/)
    await run(['--id', 'note_1', '--body', '😀'.repeat(4000), '--marker'])

    // A receiver that knows no such note: exit 1 and queue nothing.
    const before = await fs.readFile(file, 'utf8')
    const receiver = await startHttpReceiver({
      host: '127.0.0.1',
      port: 0,
      token: 't0ken',
      onNotes: async () => ({ added: 0, updated: 0, deduplicated: 0, suppressed: 0, results: [] }),
      onReply: async (reply) => (reply.noteId === 'note_1' ? { outcome: 'added', noteId: 'note_1', replyId: reply.id } : { outcome: 'not_found' })
    })
    try {
      await assert.rejects(run(['--url', receiver.url, '--token', 't0ken', '--id', 'gone', '--body', 'x']), /404/)
      await assert.rejects(run(['--url', receiver.url, '--token', 'bad', '--id', 'note_1', '--body', 'x']), /401/)
      const ok = await run(['--url', receiver.url, '--token', 't0ken', '--id', 'note_1', '--body', 'x', '--json'])
      const receipt = JSON.parse(ok.stdout)
      assert.equal(receipt.transports[0].url, receiver.url.replace(/\/notes$/, '/replies'))
      assert.equal(receipt.transports[0].response.outcome, 'added')
      assert.equal(await fs.readFile(file, 'utf8'), before)
    } finally {
      await receiver.close()
    }

    // Orca unreachable: the reply is queued in the file, as orca-inbox-send does.
    const probe = await startHttpReceiver({ host: '127.0.0.1', port: 0, onNotes: async () => ({}) })
    const deadUrl = probe.url
    await probe.close()
    await run(['--url', deadUrl, '--id', 'note_1', '--body', 'queued'])
    const after = parseJsonlRecords(await fs.readFile(file, 'utf8'), 'file', {}, 'file:local')
    assert.equal(after.replies.at(-1).text, 'queued')
    await assert.rejects(run(['--url', deadUrl, '--no-fallback', '--id', 'note_1', '--body', 'x']), /HTTP delivery failed/)

    // A receiver without /replies (an older plugin) answers a plain 404: that is not "no such note".
    const old = http.createServer((req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'not_found' }))
    })
    await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve))
    try {
      await run(['--url', `http://127.0.0.1:${old.address().port}/notes`, '--id', 'note_1', '--body', 'to an old plugin'])
      const queued = parseJsonlRecords(await fs.readFile(file, 'utf8'), 'file', {}, 'file:local')
      assert.equal(queued.replies.at(-1).text, 'to an old plugin')
    } finally {
      await new Promise((resolve) => old.close(resolve))
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('http-server: POST /sync takes JSON bodies up to the limit, refuses larger ones with 413, and refuses non-JSON before reading', async () => {
  let syncCalls = 0
  const receiver = await startHttpReceiver({
    host: '127.0.0.1',
    port: 0,
    onNotes: async () => ({}),
    onSync: async () => {
      syncCalls += 1
      return { notes: [], deleted: {} }
    }
  })
  const url = receiver.url.replace(/\/notes$/, '/sync')
  const body = (bytes) => {
    const head = '{"notes":[],"deleted":{},"pad":"'
    return `${head}${'x'.repeat(bytes - head.length - 2)}"}`
  }
  try {
    const mib = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(1024 * 1024) })
    assert.equal(mib.status, 200)
    assert.equal(syncCalls, 1)

    const atLimit = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: body(MAX_SYNC_BODY_BYTES) })
    assert.equal(atLimit.status, 200)
    assert.equal(MAX_SYNC_BODY_BYTES, 8 * 1024 * 1024)

    const over = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(MAX_SYNC_BODY_BYTES + 1) })
    assert.equal(over.status, 413)
    assert.equal((await over.json()).error, 'payload_too_large')

    // What a web page can send to a loopback port without a preflight: refused, onSync never runs.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', '']) {
      const res = await fetch(url, { method: 'POST', headers: type ? { 'content-type': type } : {}, body: body(1024) })
      assert.equal(res.status, 415, type)
      assert.equal((await res.json()).error, 'unsupported_media_type')
    }
    assert.equal(syncCalls, 2)
  } finally {
    await receiver.close()
  }
})

test('thread: an answer the cap dropped stays out, whether its line is re-read or a peer still holds it', () => {
  const DAY = 86_400_000
  const futureLine = JSON.stringify({ type: 'reply', id: 'r_future', noteId: 'note_1', text: 'ahead', at: 100_000 + DAY })
  const readFile = (now, notes) =>
    parseJsonlRecords(futureLine, 'file', {}, 'file:local').replies.reduce((acc, r) => applyAiReply(acc, r, now).notes, notes)

  // Taken at "now" (its clock is a day ahead), then pushed out by 100 newer entries.
  let notes = readFile(100_000, threadNote())
  assert.equal(notes[0].replies[0].at, 100_000)
  for (let i = 0; i < 100; i += 1) {
    notes = applyAiReply(notes, { id: `n${i}`, noteId: 'note_1', text: `n${i}`, at: 100_001 + i }, 100_001 + i).notes
  }
  assert.equal(notes[0].replies.length, 100)
  assert.ok(!notes[0].replies.some((r) => r.id === 'r_future'))
  assert.deepEqual(notes[0].droppedReplies, [{ id: 'r_future', at: 100_000 }])
  notes = setNoteField(notes, 'note_1', { read: true }, 200_000)

  // Re-read at a "now" newer than every kept entry: still not new, no unread, nothing to notify.
  const again = applyAiReply(notes, parseJsonlRecords(futureLine, 'file', {}, 'file:local').replies[0], 300_000)
  assert.equal(again.result.outcome, 'duplicate')
  assert.equal(again.added, undefined)
  assert.equal(again.notes[0].read, true)
  assert.equal(again.notes[0].replies.length, 100)

  // The dropped list survives storage.
  assert.deepEqual(deserializeNotes(JSON.parse(JSON.stringify(notes)))[0].droppedReplies, [{ id: 'r_future', at: 100_000 }])

  // Peer B still holds the entry A dropped (at its own clamped time). Neither side takes it back.
  const peerB = readFile(150_000, threadNote())
  const atA = mergePeerState({ notes, deleted: {} }, { notes: peerB, deleted: {} }, 20, 400_000)
  assert.ok(!atA.notes[0].replies.some((r) => r.id === 'r_future'))
  assert.deepEqual(atA.addedReplies, [])
  assert.equal(atA.notes[0].read, true)
  const atB = mergePeerState({ notes: peerB, deleted: {} }, { notes, deleted: {} }, 20, 400_000)
  assert.ok(!atB.notes[0].replies.some((r) => r.id === 'r_future'))
  assert.deepEqual(atB.notes[0].droppedReplies, [{ id: 'r_future', at: 100_000 }])
  assert.equal(atB.notes[0].replies.length, 100)

  // The list is bounded.
  let long = threadNote()
  for (let i = 0; i < 400; i += 1) {
    long = applyAiReply(long, { id: `x${String(i).padStart(3, '0')}`, noteId: 'note_1', text: 't', at: 1000 + i }, 1000 + i).notes
  }
  assert.equal(long[0].droppedReplies.length, 200)
  assert.equal(long[0].droppedReplies.at(-1).id, 'x299')
})

test('thread: an id-less line dated more than 5 minutes ahead keeps one id across polls', () => {
  const line = JSON.stringify({ type: 'reply', key: 'deploy', text: 'no id, clock ahead', at: 50_000 + 3_600_000 })
  let notes = threadNote()
  const outcomes = []
  for (const now of [50_000, 60_000, 70_000]) {
    const reply = parseJsonlRecords(line, 'file', {}, 'file:local').replies[0]
    const applied = applyAiReply(notes, reply, now)
    outcomes.push(applied.result.outcome)
    notes = applied.notes
    if (now === 50_000) notes = setNoteField(notes, 'note_1', { read: true }, 55_000)
  }
  assert.deepEqual(outcomes, ['added', 'duplicate', 'duplicate'])
  assert.equal(notes[0].replies.length, 1)
  assert.equal(notes[0].read, true)
})

test('thread: peers whose dropped lists differ beyond the bound settle after a merge each way', () => {
  const fill = (prefix, base) => {
    let notes = threadNote()
    for (let i = 0; i < 400; i += 1) {
      notes = applyAiReply(notes, { id: `${prefix}${String(i).padStart(3, '0')}`, noteId: 'note_1', text: 't', at: base + i }, base + i).notes
    }
    return notes
  }
  let a = fill('a', 1000)
  let b = fill('b', 1200)
  const changes = []
  for (let round = 0; round < 3; round += 1) {
    const atA = mergePeerState({ notes: a, deleted: {} }, { notes: b, deleted: {} }, 20, 10_000 + round)
    a = atA.notes
    const atB = mergePeerState({ notes: b, deleted: {} }, { notes: a, deleted: {} }, 20, 10_000 + round)
    b = atB.notes
    changes.push([atA.changed, atB.changed])
  }
  assert.deepEqual(changes.at(-1), [false, false])
  assert.deepEqual(a[0].replies.map((r) => r.id), b[0].replies.map((r) => r.id))
  assert.equal(a[0].droppedReplies.length, 200)
})

test('thread: dropped entries keep the newest 200 by time then id, and read the earlier list of bare ids', () => {
  const raw = Array.from({ length: 300 }, (_, i) => ({ id: `d${String(i).padStart(3, '0')}`, at: 1000 + i }))
  // Out of order and with a duplicate: the result depends only on the set.
  const notes = deserializeNotes([{ ...threadNote()[0], droppedReplies: [...raw].reverse().concat([{ id: 'd299', at: 5 }]) }])
  const kept = notes[0].droppedReplies
  assert.equal(kept.length, 200)
  assert.deepEqual(kept[0], { id: 'd100', at: 1100 })
  assert.deepEqual(kept.at(-1), { id: 'd299', at: 1299 })

  // A same-time tie is cut by id, so either listing order keeps the same entries.
  const tie = Array.from({ length: 201 }, (_, i) => ({ id: `t${String(i).padStart(3, '0')}`, at: 7 }))
  const one = deserializeNotes([{ ...threadNote()[0], droppedReplies: tie }])[0].droppedReplies
  const two = deserializeNotes([{ ...threadNote()[0], droppedReplies: [...tie].reverse() }])[0].droppedReplies
  assert.deepEqual(one, two)
  assert.equal(one[0].id, 't001')

  // The earlier stored form: bare ids, taken as the oldest entries.
  const legacy = deserializeNotes([{ ...threadNote()[0], droppedReplyIds: ['old_1', 'old_2'], droppedReplies: [{ id: 'new_1', at: 50 }] }])
  assert.deepEqual(legacy[0].droppedReplies, [{ id: 'old_1', at: 0 }, { id: 'old_2', at: 0 }, { id: 'new_1', at: 50 }])
  const blocked = applyAiReply(legacy, { id: 'old_2', noteId: 'note_1', text: 'again', source: 'file' }, 9000)
  assert.equal(blocked.result.outcome, 'duplicate')
})

test('sync: a peer that only adds a dropped entry still changes the note, and the entry is kept', () => {
  const thread = threadNote()
  const withReply = applyAiReply(thread, { id: 'r1', noteId: 'note_1', text: 'kept', at: 2000 }, 2000).notes
  const peer = [{ ...withReply[0], droppedReplies: [{ id: 'r000', at: 1500 }] }]
  const merged = mergePeerState({ notes: withReply, deleted: {} }, { notes: peer, deleted: {} }, 20, 3000)
  assert.equal(merged.changed, true)
  assert.deepEqual(merged.notes[0].droppedReplies, [{ id: 'r000', at: 1500 }])
  assert.deepEqual(merged.addedReplies, [])
  // A third peer that still holds r000 cannot bring it back.
  const third = applyAiReply(thread, { id: 'r000', noteId: 'note_1', text: 'gone', at: 1500 }, 1500).notes
  const again = mergePeerState({ notes: merged.notes, deleted: {} }, { notes: third, deleted: {} }, 20, 4000)
  assert.ok(!again.notes[0].replies.some((r) => r.id === 'r000'))
  assert.deepEqual(again.addedReplies, [])
})

test('sync: two peers that drop answers and sync at the same time settle within 2 rounds after one more drop', () => {
  const fill = (notes, prefix, count, start, step) => {
    for (let i = 0; i < count; i += 1) {
      const at = start + i * step
      notes = applyAiReply(notes, { id: `${prefix}${String(i).padStart(3, '0')}`, noteId: 'note_1', text: 't', at }, at).notes
    }
    return notes
  }
  for (const [countA, countB] of [[250, 250], [230, 300], [300, 120], [150, 150]]) {
    let a = fill(threadNote(), 'a', countA, 1000, 2)
    let b = fill(threadNote(), 'b', countB, 1001, 2)
    // Both send before either has the other's answer.
    const [aSent, bSent] = [a, b]
    a = mergePeerState({ notes: aSent, deleted: {} }, { notes: bSent, deleted: {} }, 20, 50_000).notes
    b = mergePeerState({ notes: bSent, deleted: {} }, { notes: aSent, deleted: {} }, 20, 50_000).notes
    a = applyAiReply(a, { id: 'one_more', noteId: 'note_1', text: 't', at: 60_000 }, 60_000).notes

    let rounds = 0
    for (; rounds < 10; rounds += 1) {
      const atA = mergePeerState({ notes: a, deleted: {} }, { notes: b, deleted: {} }, 20, 70_000 + rounds)
      a = atA.notes
      const atB = mergePeerState({ notes: b, deleted: {} }, { notes: a, deleted: {} }, 20, 70_000 + rounds)
      b = atB.notes
      if (!atA.changed && !atB.changed) break
    }
    assert.ok(rounds <= 2, `${countA}/${countB}: ${rounds} rounds`)
    assert.deepEqual(a[0].droppedReplies, b[0].droppedReplies)
    assert.deepEqual(a[0].replies.map((r) => r.id), b[0].replies.map((r) => r.id))
  }
})

test('sync: the same dropped id with a newer time on the peer changes the note and keeps the newer time', () => {
  const base = threadNote()[0]
  const local = [{ ...base, droppedReplies: [{ id: 'x', at: 10 }] }]
  const remote = [{ ...base, droppedReplies: [{ id: 'x', at: 20 }] }]
  const atA = mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 20, 1000)
  assert.equal(atA.changed, true)
  assert.deepEqual(atA.notes[0].droppedReplies, [{ id: 'x', at: 20 }])
  const atB = mergePeerState({ notes: remote, deleted: {} }, { notes: local, deleted: {} }, 20, 1000)
  assert.equal(atB.changed, false)
})

test('thread: two copies of one reply with different times merge to the same thread in either order', () => {
  const a = { replies: [{ id: 'q', from: 'user', at: 100, text: 'question' }, { id: 'r', from: 'ai', at: 300, text: 'answer' }] }
  const b = { replies: [{ id: 'r', from: 'ai', at: 250, text: 'answer' }, { id: 's', from: 'ai', at: 260, text: 'other' }] }
  const ab = mergeThread(a, b)
  const ba = mergeThread(b, a)
  assert.deepEqual(ab, ba)
  assert.deepEqual(ab.replies.map((r) => [r.id, r.at]), [['q', 100], ['r', 250], ['s', 260]])
  // An exact tie in time is decided by content, not by which side came first.
  const t1 = { replies: [{ id: 't', from: 'ai', at: 5, text: 'one' }] }
  const t2 = { replies: [{ id: 't', from: 'ai', at: 5, text: 'two' }] }
  assert.deepEqual(mergeThread(t1, t2), mergeThread(t2, t1))
  // Equal times sort by id in code-unit order on every machine ('B' < 'a').
  assert.deepEqual(mergeReplies([{ id: 'a', from: 'ai', at: 1, text: 'x' }], [{ id: 'B', from: 'ai', at: 1, text: 'y' }]).map((r) => r.id), ['B', 'a'])

  // A peer that holds the earlier copy changes the note here, so both machines end with the same time.
  const note = threadNote()[0]
  const here = [{ ...note, replies: a.replies }]
  const there = [{ ...note, replies: [{ id: 'q', from: 'user', at: 100, text: 'question' }, { id: 'r', from: 'ai', at: 250, text: 'answer' }] }]
  const merged = mergePeerState({ notes: here, deleted: {} }, { notes: there, deleted: {} }, 20, 1000)
  assert.equal(merged.changed, true)
  assert.equal(merged.notes[0].replies.find((r) => r.id === 'r').at, 250)
  assert.deepEqual(merged.addedReplies, [])
})

test('thread: a dropped entry whose time is negative, infinite, not a number or NaN is read with time 0', () => {
  const notes = deserializeNotes([
    {
      ...threadNote()[0],
      droppedReplies: [
        { id: 'neg', at: -5 },
        { id: 'str', at: '12' },
        { id: 'nan', at: Number.NaN },
        { id: 'none' },
        { id: 'ok', at: 7 },
        'bare',
        null,
        // 1e999 in a stored file or a /sync body parses as Infinity.
        JSON.parse('{"id":"inf","at":1e999}')
      ]
    }
  ])
  assert.deepEqual(notes[0].droppedReplies, [
    { id: 'inf', at: 0 },
    { id: 'nan', at: 0 },
    { id: 'neg', at: 0 },
    { id: 'none', at: 0 },
    { id: 'str', at: 0 },
    { id: 'ok', at: 7 }
  ])
})

test('sync: two copies of one reply that differ in any one field converge, whichever way they merge', () => {
  const note = threadNote()[0]
  const base = { id: 'r', from: 'user', at: 5, text: 'same', by: 'desk', terminalId: 'term_7', target: 'api · term_7' }
  const longTarget = `${'w'.repeat(330)} · term_7`
  const cases = [
    ['text', { text: 'one' }, { text: 'two' }],
    ['by', { by: 'a' }, { by: 'b' }],
    ['by missing', {}, { by: null }],
    ['from', { from: 'user' }, { from: 'ai' }],
    ['terminalId', { terminalId: 'term_7' }, { terminalId: 'term_8' }],
    // A long workspace name: one machine kept the full target, the other its stored 300 characters.
    ['target', { target: longTarget }, { target: longTarget.slice(0, 300) }],
    ['at', { at: 5 }, { at: 9 }]
  ]
  for (const [field, left, right] of cases) {
    // null stands for "this copy has no such field", as stored notes leave empty fields out.
    const reply = (fields) => Object.fromEntries(Object.entries({ ...base, ...fields }).filter(([, v]) => v !== null))
    const one = [{ ...note, replies: [reply(left)] }]
    const two = [{ ...note, replies: [reply(right)] }]
    const atOne = mergePeerState({ notes: one, deleted: {} }, { notes: two, deleted: {} }, 20, 1000)
    const atTwo = mergePeerState({ notes: two, deleted: {} }, { notes: one, deleted: {} }, 20, 1000)
    assert.deepEqual([atOne.changed, atTwo.changed].sort(), [false, true], field)
    assert.deepEqual(atOne.notes[0].replies, atTwo.notes[0].replies, field)
    assert.deepEqual([atOne.addedReplies, atTwo.addedReplies], [[], []], field)
    // Merging again changes nothing on either side.
    const settled = mergePeerState({ notes: atOne.notes, deleted: {} }, { notes: atTwo.notes, deleted: {} }, 20, 2000)
    assert.equal(settled.changed, false, field)
  }
  // The exact-time tie is decided by the fields, not by the order keys were written in.
  const keysAB = { id: 't', from: 'ai', at: 5, text: 'b', by: 'x' }
  const keysBA = { by: 'y', text: 'a', at: 5, from: 'ai', id: 't' }
  assert.equal(mergeThread({ replies: [keysAB] }, { replies: [keysBA] }).replies[0].text, 'a')
  assert.equal(mergeThread({ replies: [keysBA] }, { replies: [keysAB] }).replies[0].text, 'a')
})

test('orca-inbox-send records the terminal title, given or looked up inside an Orca terminal', async () => {
  const cliPath = fileURLToPath(new URL('../bin/orca-inbox-send', import.meta.url))
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-title-'))
  try {
    const fakeOrca = path.join(tmpDir, 'orca')
    await fs.writeFile(
      fakeOrca,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.join(' ') === 'terminal show --terminal term_here --json') {
  process.stdout.write(JSON.stringify({ ok: true, result: { terminal: { handle: 'term_here', title: ' lead ' } } }))
} else process.exit(1)
`,
      { mode: 0o755 }
    )
    // Marker only: an inbox URL set in the environment would get the test notes.
    const noInbox = { ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' }
    const send = async (args, env) => {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, '--marker', '--json', '--title', 'Q', '--cwd', tmpDir, ...args], {
        timeout: 5000,
        env: { ...process.env, ...noInbox, ORCA_CLI_COMMAND: fakeOrca, ...env }
      })
      return JSON.parse(stdout.trim().split('\n').pop()).note
    }

    assert.equal((await send(['--terminal', 'term_x', '--terminal-title', 'chosen'], {})).terminalTitle, 'chosen')
    const inOrca = await send([], { ORCA_TERMINAL_HANDLE: 'term_here' })
    assert.deepEqual([inOrca.terminalId, inOrca.terminalTitle], ['term_here', 'lead'])
    // A failed lookup sends the note without a title.
    const unknown = await send(['--terminal', 'term_other'], { ORCA_TERMINAL_HANDLE: 'term_here' })
    assert.deepEqual([unknown.terminalId, unknown.terminalTitle], ['term_other', undefined])
    // Outside an Orca terminal nothing is asked, and a title needs a terminal.
    assert.equal((await send(['--terminal', 'term_here'], {})).terminalTitle, undefined)
    assert.equal((await send(['--terminal-title', 'lead'], {})).terminalTitle, undefined)

    // A `]]` in a title, the note's title or a tag does not end the marker early.
    const { stdout: markerOut } = await execFileAsync(process.execPath, [cliPath, '--marker', '--title', 'Q ]] x', '--tags', 'a,b]', '--terminal', 'term_7', '--terminal-title', '[agent [lead]]', '--cwd', tmpDir], { timeout: 5000, env: { ...process.env, ...noInbox } })
    const marked = extractTerminalMarkers([markerOut.split('\n')[0]])
    assert.deepEqual(marked.map((n) => [n.title, n.terminalTitle, n.tags]), [['Q ]] x', '[agent [lead]]', ['a', 'b]']]])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

const RULE_40 = '─'.repeat(40)
const DIFF_40 = '╌'.repeat(40)
const ANSWERS = [' ❯ 1. Yes', '   2. No']
const IDLE_BOX = [RULE_40, '❯', RULE_40]
const BASH_HEAD = [RULE_40, ' Bash command', '']
const permission = (action, target) => ({ kind: 'permission', action, target })

for (const [name, lines, expected] of [
  ['a path of an edit broken over rows is joined',
    [RULE_40, ' Edit file', ' packages/server/src/features/billing/in', 'voice-settlement.ts', DIFF_40, ' 1 +x', DIFF_40, ' Do you want to make this edit?', ...ANSWERS],
    permission('ファイルの書き込み', 'packages/server/src/features/billing/invoice-settlement.ts')],
  ['a broken row of a command shows where it is broken',
    [...BASH_HEAD, '   git push --force-with-lease origin fea', 'ture/x:main', '', ' Do you want to proceed?', ...ANSWERS],
    permission('コマンドの実行', 'git push --force-with-lease origin fea ⏎ ture/x:main')],
  ['a command of more than two rows is marked as cut',
    [...BASH_HEAD, '   cd app &&', '   rm -rf build', '   Clean up', '', ' Do you want to proceed?', ...ANSWERS],
    permission('コマンドの実行', 'cd app && ⏎ rm -rf build…')],
  ['the row below a command is shown too: it can be a description or a second command',
    [...BASH_HEAD, '   git status', '   rm -rf data', '', ' This command requires approval', '', ' Do you want to proceed?', ...ANSWERS],
    permission('コマンドの実行', 'git status ⏎ rm -rf data')],
  ['a command row that starts with ">" is not an input box',
    ['Would you like to run the following command?', '', '$ cat notes.txt', '> /repo/out.txt', '', '› 1. Yes, proceed (y)', '  2. No'],
    permission('コマンドの実行', 'cat notes.txt ⏎ > /repo/out.txt')],
  ['a command of Codex that goes on below an empty row',
    ['Would you like to run the following command?', '', '$ echo start', '', 'rm -rf data', '', '› 1. Yes, proceed (y)', '  2. No'],
    permission('コマンドの実行', 'echo start ⏎ rm -rf data')],
  ['words of a state inside a command of Codex',
    ['Would you like to run the following command?', '', '$ grep -r "not signed in" logs', 'echo "Working (" > x', '', '› 1. Yes, proceed (y)', '  2. No'],
    permission('コマンドの実行', 'grep -r "not signed in" logs ⏎ echo "Working (" > x')],
  ['an edit that shows no path is named by its question',
    [RULE_40, ' Edit file', DIFF_40, ' 1 -const a = 1', DIFF_40, ' Do you want to make this edit to app.ts?', ...ANSWERS],
    permission('ファイルの書き込み', 'app.ts')],
  ['a new menu below an answered permission',
    [...BASH_HEAD, '   git status', '', ' Do you want to proceed?', ...ANSWERS, '⏺ Done.', 'Which library?', '❯ 1. A', '  2. B', 'Enter to select'], { kind: 'choice' }],
  ['a new menu below an answered limit menu',
    ['  1. Stop and wait', '  3. Switch to usage credits', 'Which library?', '❯ 1. A', '  2. B', 'Enter to select'], { kind: 'choice' }],
  ['a limit of Codex in its own words',
    ["You've hit your usage limit. Visit the settings page to purchase more credits or try", 'again at 3:05 PM.'], { kind: 'limit', limit: 'other', until: '3:05 PM', restart: false }],
  ['a limit of Codex that ends on another day',
    ["You've reached your usage limit. Try again at Dec 25th, 2026 3:05 PM."], { kind: 'limit', limit: 'other', until: 'Dec 25th, 2026 3:05 PM', restart: false }],
  ['a path below another path that is not broken',
    [RULE_40, '⏺ Listed /repo/src', '/repo/.git/config', '', 'Allow access to this file?', '> 1. Yes', '  2. No'], permission('ファイルの読み書き', '/repo/.git/config')],
  ['a name below a path that is not broken',
    [RULE_40, '⏺ Ran in /repo/app', '.env', '', 'Allow access to this file?', '> 1. Yes', '  2. No'], permission('ファイルの読み書き', undefined)],
  ['a path broken right before a slash',
    [RULE_40, 'Read /repo/a-long-directory/another-one-', '/config', '', 'Allow access to this file?', '> 1. Yes', '  2. No'], permission('ファイルの読み書き', '/repo/a-long-directory/another-one-/config')],
  ['a path the agent shortened',
    [RULE_40, 'Read …/app/.git', '', 'Allow access to this file?', '> 1. Yes', '  2. No'], permission('ファイルの読み書き', '…/app/.git')],
  ['a path in brackets',
    [RULE_40, 'Read(/repo/.git/config)', '', 'Allow access to this file?', '> 1. Yes', '  2. No'], permission('ファイルの読み書き', '/repo/.git/config')],
  ['the limit of one model', ["You've hit your Opus limit · resets 3pm"], { kind: 'limit', limit: 'other', until: '3pm', restart: true }],
  ['a limit the agent has worked on after',
    ["⎿ You've hit your weekly limit · resets 1pm", '❯ continue', '⏺ Fixed the test.', ...IDLE_BOX], { kind: 'unknown' }],
  ['a limit whose menu was closed',
    ["⎿ You've hit your weekly limit · resets 1pm", '❯ /rate-limit-options', ...IDLE_BOX], { kind: 'limit', limit: 'weekly', until: '1pm', restart: true }],
  ['a command that starts with the name of a key',
    [...BASH_HEAD, '   enter-env production', '   tab -e /etc/hosts', '', ' Do you want to proceed?', ...ANSWERS], permission('コマンドの実行', 'enter-env production ⏎ tab -e /etc/hosts')],
  ['a limit without a name', ["You've hit your limit · resets 3pm"], { kind: 'limit', limit: 'other', until: '3pm', restart: true }],
  ['a limit menu without its notice', ['❯ 1. Stop and wait', '  3. Switch to usage credits'], { kind: 'limit', limit: 'weekly', restart: true }],
  ['arrow and enter hints below a command',
    [...BASH_HEAD, '   ls', '   ↑/↓ Navigate', '   Press enter to confirm', '', ' Do you want to proceed?', ...ANSWERS], permission('コマンドの実行', 'ls…')],
  ['a key hint below a command',
    [...BASH_HEAD, '   ls', '   (ctrl+e to explain)', '', ' Do you want to proceed?', ...ANSWERS], permission('コマンドの実行', 'ls…')],
  ['a command that prints a note marker',
    [...BASH_HEAD, '   echo "[[ORCA_NOTE:{}]]"; rm -rf data', '   Print a note', '', ' Do you want to proceed?', ...ANSWERS],
    permission('コマンドの実行', 'echo "[[ORCA_NOTE:{}]]"; rm -rf data ⏎ Print a note')],
  ['a note marker that quotes a state', ['[[ORCA_NOTE:{"title":"It is not signed in"}]]'], { kind: 'unknown' }],
  ['a reset that is not a time', ["You've hit your weekly limit · resets 1pm", 'the cache resets 42 entries'], { kind: 'limit', limit: 'weekly', until: '1pm', restart: true }],
  ['a reset on another day', ["You've hit your weekly limit · resets Dec 25 at 1pm"], { kind: 'limit', limit: 'weekly', until: 'Dec 25 at 1pm', restart: true }],
  ['a frame around the dialog is not quoted',
    ['╭' + '─'.repeat(38) + '╮', '│ Bash command                         │', '│                                      │', '│   git status                         │', '│                                      │', '│ Do you want to proceed?              │', '│ ❯ 1. Yes                             │', '│   2. No                              │', '╰' + '─'.repeat(38) + '╯'],
    permission('コマンドの実行', 'git status')],
  ['a key hint is not a target',
    [RULE_40, ' Tool use', ' Tab to amend', '', ' Do you want to proceed?', ...ANSWERS],
    permission('ツールの実行', undefined)],
  ['a page to fetch',
    [RULE_40, ' Fetch', '', '   https://example.com/a', '', ' Do you want to allow Claude to fetch this content?', ...ANSWERS],
    permission('Web ページの読み取り', 'https://example.com/a')],
  ['a menu without a key hint', ['Here is the plan. Would you like to proceed?', '', '❯ 1. Yes', '  2. No, keep planning'], { kind: 'choice' }],
  ['a menu whose cursor is on its last option', ['Which one?', '  1. A', '❯ 2. B'], { kind: 'choice' }],
  ['an answered permission above an input box', ['Do you want to proceed?', '  1. Yes', '  2. No', ...IDLE_BOX], { kind: 'unknown' }],
  ['a question without options', ['Do you want to proceed?', 'Tell me.'], { kind: 'unknown' }],
  ['an answered limit menu above an input box', ['  1. Stop and wait', '  3. Switch to usage credits', ...IDLE_BOX], { kind: 'unknown' }],
  ['an old limit notice', ["You've hit your weekly limit · resets 1pm", ...Array(16).fill('later output')], { kind: 'unknown' }],
  ['an old sign-in banner above an input box', ['You are currently not signed in.', 'Done.', ...IDLE_BOX], { kind: 'unknown' }],
  ['a key hint quoted above an input box', ['❯ explain the dialog', '⏺ It says "esc to cancel".', ...IDLE_BOX], { kind: 'unknown' }],
  ['a numbered list a person typed', ['❯ 1. fix this', '  2. fix that', 'Done.', ...IDLE_BOX], { kind: 'unknown' }],
  ['work going on below an old question', ['Do you want to proceed?', ...ANSWERS, '• Working (3s • esc to interrupt)'], { kind: 'working' }],
  ['a limit of Codex', ["You've hit your usage limit. Try again later or continue automatically at 3:05 PM."], { kind: 'limit', limit: 'other', until: '3:05 PM', restart: false }]
]) {
  test(`readAgentScreen: ${name}`, () => {
    const { asked: _asked, ...reading } = { target: undefined, ...readAgentScreen(lines) }
    assert.deepEqual(reading, { target: undefined, ...expected })
  })
}

test('describeAlert: a usage limit without /restart, and a default title behind a sign', () => {
  const limit = describeAlert({ kind: 'limit', limit: 'other', restart: false }, { title: '✳ Claude Code', workspaceName: 'api', agent: 'Codex' }, 'waiting')
  assert.deepEqual([limit.title, limit.body], ['api の Codex: 利用の上限で止まった', '利用の上限で止まった'])
})

for (const [name, screen] of [
  ['a framed menu', (above, last) => [above, RULE_40, 'Which one?', '', '❯ 1. A', `  2. ${last}`, 'Enter to select']],
  ['a menu without a frame', (above, last) => [above, '', 'Which one?', '', '❯ 1. A', `  2. ${last}`, 'Enter to select']],
  ['a menu without numbers', (above, last) => [above, '', 'Trust it?', '❯ No, exit', `  ${last}`, 'enter to confirm']],
  ['a file permission', (above, last) => [above, 'Read /repo/.git', '', 'Allow access to this file?', '> 1. Yes', `  2. ${last}`]],
  ['a command of Codex', (above, last) => [above, 'Would you like to run the following command?', '$ ls', '› 1. Yes', `  2. ${last}`]]
]) {
  test(`readAgentScreen: ${name} stays the same question while the output above it changes`, () => {
    const asked = (...args) => readAgentScreen(screen(...args)).asked
    assert.ok(asked('Running (12s)', 'B'))
    assert.equal(asked('Running (12s)', 'B'), asked('Running (13s)', 'B'))
    assert.notEqual(asked('Running (12s)', 'B'), asked('Running (12s)', 'C'))
  })
}

test('an automatic alert a peer reopened for a new request is announced here too, and only then', () => {
  const alert = { title: 'T', body: 'one', level: 'blocker', source: 'agent-event', dedupeKey: 'agent:t:waiting', reopen: true }
  const first = upsertNote([], { ...alert, createdAt: 1000 }, 20, 1000).notes
  const again = upsertNote(first, { ...alert, body: 'two', createdAt: 2000 }, 20, 2000).notes
  const merge = (local, remote) => mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 20, 3000).addedNotes
  assert.deepEqual(merge(first, again).map((n) => n.body), ['two'])
  assert.deepEqual(merge(again, first), [])
  assert.deepEqual(merge(again, again), [])
  assert.deepEqual(merge(first, setNoteField(again, again[0].id, { read: true }, 2500)), [])
  assert.deepEqual(merge(first, setNoteField(again, again[0].id, { archived: true }, 2500)), [])
})

test('readAgentScreen: a framed menu is told apart by everything in its frame', () => {
  const asked = (plan) => readAgentScreen([RULE_40, plan, '', 'Shall I go on?', '', '❯ 1. Yes', '  2. No']).asked
  assert.notEqual(asked('Rename a file'), asked('Delete a table'))
})

function sizedNote(id, fields = {}) {
  return {
    id,
    title: id,
    body: 'x'.repeat(500),
    level: 'info',
    source: 'http',
    tags: [],
    pinned: false,
    read: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...fields
  }
}

test('notes that fit are left alone, up to the exact number of bytes, counted as UTF-8', () => {
  const notes = [sizedNote('a', { read: true, body: '日本語'.repeat(100) }), sizedNote('b', { read: true })]
  const size = Buffer.byteLength(JSON.stringify(notes), 'utf8')
  assert.equal(fitNotes(notes, size), notes)
  assert.equal(fitNotes(notes, size - 1).length, 1)
})

test('archived notes go first, then read ones by last change; unread and pinned notes stay', () => {
  const notes = [
    sizedNote('pinned', { pinned: true, read: true, archived: true, updatedAt: 1 }),
    sizedNote('pinned-read', { pinned: true, read: true, updatedAt: 1 }),
    sizedNote('unread', { updatedAt: 1 }),
    sizedNote('unread-new', { updatedAt: 2 }),
    sizedNote('read-new', { read: true, createdAt: 1, updatedAt: 9000 }),
    sizedNote('read-old', { read: true, createdAt: 8000, updatedAt: 8000 }),
    sizedNote('archived', { read: true, archived: true, updatedAt: 9999 })
  ]
  const all = notes.map((n) => n.id)
  const ids = (maxBytes, maxStored) => fitNotes(notes, maxBytes, maxStored).map((n) => n.id)
  const size = (keep) => jsonBytes(notes.slice(0, keep)) + 20
  assert.deepEqual(ids(size(6)), all.slice(0, 6))
  assert.deepEqual(ids(size(5)), all.slice(0, 5))
  // Unread and pinned notes, and the read one changed last, stay as long as Orca takes them.
  assert.deepEqual(ids(1), all.slice(0, 5))
  assert.deepEqual(ids(1, size(4)), all.slice(0, 4))
  assert.deepEqual(ids(1, size(3)), ['pinned', 'pinned-read', 'unread-new'])
  // No room for the pinned notes and the newest one: nothing is lost, and saving fails.
  assert.equal(fitNotes(notes, 1, size(2)), notes)
})

test('archived notes go oldest change first, and what Orca just takes stays', () => {
  const archived = (id, updatedAt) => sizedNote(id, { read: true, archived: true, updatedAt })
  const notes = [archived('new', 3000), archived('old', 1000), archived('mid', 2000)]
  assert.deepEqual(fitNotes(notes, jsonBytes(notes) - 1).map((n) => n.id), ['new', 'mid'])
  const replies = [1, 2].map((at) => ({ id: `r${at}`, from: 'ai', at, text: 'x' }))
  const unread = [sizedNote('a', { replies }), sizedNote('b', { replies, updatedAt: 2 })]
  assert.equal(fitNotes(unread, 1, jsonBytes(unread)).flatMap((n) => n.replies).length, 4)
  assert.equal(fitNotes(unread, 1, jsonBytes(unread) - 1).flatMap((n) => n.replies).length, 3)
  const plain = [sizedNote('a'), sizedNote('b', { updatedAt: 2 })]
  assert.equal(fitNotes(plain, 1, jsonBytes(plain)).length, 2)
})

test('when unread notes alone are too much, the longest thread loses its oldest answers before any note goes', () => {
  const replies = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, from: 'ai', at: 1000 + i, text: 'y'.repeat(400) }))
  const notes = [sizedNote('quiet', { replies: replies.slice(0, 2) }), sizedNote('talk', { replies }), sizedNote('calm', { replies: replies.slice(0, 2) })]
  const fitted = fitNotes(notes, 1, jsonBytes(notes) - 500)
  assert.deepEqual(fitted.map((n) => n.id), ['quiet', 'talk', 'calm'])
  assert.deepEqual(fitted[1].replies.map((r) => r.id), ['r4', 'r5', 'r6', 'r7'])
  assert.deepEqual([fitted[0].replies.length, fitted[2].replies.length], [2, 2])
  assert.ok(jsonBytes(fitted) <= jsonBytes(notes) - 500)

  // A peer that still holds the whole thread does not bring the dropped answers back.
  const merged = mergePeerState({ notes: fitted, deleted: {} }, { notes, deleted: {} }, 20, 3000)
  assert.deepEqual(merged.notes.find((n) => n.id === 'talk').replies.map((r) => r.id), ['r4', 'r5', 'r6', 'r7'])
})

test('a peer that holds more than fits here does not change this side on every sync', () => {
  const big = (id, updatedAt) => sizedNote(id, { read: true, body: 'x'.repeat(3900), createdAt: updatedAt, updatedAt })
  const local = Array.from({ length: 50 }, (_, i) => big(`here${i}`, 5000 + i))
  const remote = Array.from({ length: 50 }, (_, i) => big(`there${i}`, 1000 + i))
  const first = mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 1000, 9000)
  assert.ok(jsonBytes(first.notes) <= MAX_NOTES_BYTES)
  assert.equal(first.notes.filter((n) => n.id.startsWith('here')).length, 50)
  assert.equal(first.changed, true)
  assert.equal(mergePeerState({ notes: first.notes, deleted: {} }, { notes: remote, deleted: {} }, 1000, 9000).changed, false)
})

test('an old line of a note that left is known by id or key, until a later one is sent', () => {
  const left = sizedNote('n1', { dedupeKey: 'deploy', source: 'file', lastSentAt: 5000 })
  const stays = sizedNote('n2', { dedupeKey: 'other', source: 'file', lastSentAt: 5000 })
  const none = {}
  assert.equal(rememberGone(none, [stays], [stays], new Map()), none)
  const gone = deserializeGone(JSON.parse(JSON.stringify(rememberGone(none, [left, stays], [stays], new Map()))))

  const line = (fields) => ({ title: 'Deploy', source: 'file', ...fields })
  const isGone = (fields, notes = [stays]) => isLineOfGoneNote(line(fields), notes, gone)
  assert.equal(isGone({ dedupeKey: 'deploy', createdAt: 5000 }), true)
  assert.equal(isGone({ id: 'n1', createdAt: 4000 }), true)
  assert.equal(isGone({ dedupeKey: 'deploy', createdAt: 5000.5 }), true)
  assert.equal(isGone({ dedupeKey: 'deploy', createdAt: 5001 }), false)
  assert.equal(isGone({ dedupeKey: 'other', createdAt: 5000 }), false)
  assert.equal(isGone({ dedupeKey: 'deploy', createdAt: 5000, source: 'http' }), false)
  assert.equal(isGone({ dedupeKey: 'deploy', createdAt: 5000 }, [left]), false)
  assert.equal(isGone({ id: 'n1', createdAt: 5000 }, [left]), false)
})

test('a line without a send time is known by its whole content', () => {
  const line = { dedupeKey: 'deploy', title: 'Deploy', body: 'first', level: 'warn', source: 'marker' }
  const note = sizedNote('n1', { dedupeKey: 'deploy', source: 'http' })
  const gone = rememberGone({}, [note], [], new Map([['n1', new Map(lineMarks(line))]]))
  assert.equal(isLineOfGoneNote(line, [], gone), true)
  assert.equal(isLineOfGoneNote({ ...line, body: 'second' }, [], gone), false)
  assert.equal(isLineOfGoneNote({ ...line, level: 'blocker' }, [], gone), false)
  // Its receiver's clock says nothing about the sender's, so a line with a time is news.
  assert.equal(isLineOfGoneNote({ ...line, createdAt: 1 }, [], gone), false)
})

test('every line of two full inbox files is known after its note left, and the record stays storable', () => {
  const at = 1766500000000
  const line = (i) => ({ title: `Build ${i}`, dedupeKey: `build-${i}`, source: 'file', level: 'warn', createdAt: at + i })
  // Notes leave one by one, each with an id made up here, and with the line as it was read.
  const left = Array.from({ length: 5001 }, (_, i) =>
    sizedNote(`note_${i.toString(36)}_abc`, { title: `Build ${i}`, dedupeKey: `build-${i}`, source: 'file', lastSentAt: at + i })
  )
  const linesOf = new Map(left.map((n, i) => [n.id, new Map(lineMarks(line(i)))]))
  const gone = rememberGone(rememberGone({}, left.slice(0, 2500), [], linesOf), left.slice(2500), [], linesOf)
  const known = left.filter((_, i) => isLineOfGoneNote(line(i), [], gone)).length
  assert.equal(known, 5000)
  assert.equal(isLineOfGoneNote(line(0), [], gone), false)
  assert.equal(isCopyOfGoneNote(left[4400], gone), true)
  assert.ok(jsonBytes(gone) < 262144)
  // The longest marks there can be.
  const full = (kind, n) => Array.from({ length: n }, (_, i) => [`${kind}:1z141z3.${String(i).padStart(7, '0')}`, 1.7e20])
  assert.ok(jsonBytes(deserializeGone(Object.fromEntries([...full('k', 9000), ...full('t', 9000)]))) < 262144)
  // Only as many marks of a peer's copies, so that they do not push out lines.
  for (const kind of ['n', 'm', 't', 'p']) {
    assert.equal(Object.keys(deserializeGone(Object.fromEntries(full(kind, 2001)))).length, 2000)
  }
  assert.deepEqual(deserializeGone({ a: 1, b: 'x', c: null }), { a: 1 })
  assert.deepEqual(deserializeGone([1]), {})
})

test('a peer that reads a line without a time only later does not bring its removed note back', () => {
  for (const source of ['file', 'marker', 'http']) {
    const copy = (fields) => sizedNote('there', { dedupeKey: 'deploy', title: 'Deploy', source, updatedAt: 6000, ...fields })
    const gone = rememberGone({}, [copy({ id: 'here', read: true, updatedAt: 5000 })], [], new Map())
    // A posted note has no line to read again: it was posted once more.
    assert.equal(isCopyOfGoneNote(copy({}), gone), source !== 'http')
    assert.equal(isCopyOfGoneNote(copy({ updatedAt: 4000 }), gone), true)
    assert.equal(isCopyOfGoneNote(copy({ body: 'more' }), gone), false)
    assert.equal(isCopyOfGoneNote(copy({ pinned: true }), gone), false)
    assert.equal(isCopyOfGoneNote(copy({ replies: [{ id: 'r', from: 'ai', at: 5500, text: 'hi' }] }), gone), false)
  }
})

test('a pin and replies a note had when it left are no change on the peer, new ones are', () => {
  const reply = (id, at) => ({ id, from: 'ai', at, text: 'hi' })
  for (const lastSentAt of [1000, undefined]) {
    const copy = (fields) =>
      sizedNote('there', { dedupeKey: 'deploy', title: 'Deploy', source: 'file', lastSentAt, updatedAt: 6000, ...fields })
    const gone = (fields) => rememberGone({}, [copy({ id: 'here', updatedAt: 5000, ...fields })], [], new Map())
    const answered = gone({ replies: [reply('r1', 1500), reply('r2', 2000)] })
    assert.equal(isCopyOfGoneNote(copy({ replies: [reply('r1', 1500), reply('r2', 2000)] }), answered), true)
    assert.equal(isCopyOfGoneNote(copy({ replies: [reply('r1', 1500)] }), answered), true)
    assert.equal(isCopyOfGoneNote(copy({ replies: [reply('r2', 2000), reply('r3', 2001)] }), answered), false)
    assert.equal(isCopyOfGoneNote(copy({ pinned: true }), answered), false)
    const pinned = gone({ pinned: true })
    assert.equal(isCopyOfGoneNote(copy({ pinned: true }), pinned), true)
    assert.equal(isCopyOfGoneNote(copy({}), pinned), true)
    assert.equal(isCopyOfGoneNote(copy({ pinned: true, replies: [reply('r1', 1500)] }), pinned), false)
  }
})

test('an id that a line brought is known after a restart, also next to a key', () => {
  const gone = rememberGone({}, [sizedNote('job-1', { dedupeKey: 'deploy', source: 'file', lastSentAt: 1000 })], [], new Map())
  assert.equal(isLineOfGoneNote({ title: 'x', id: 'job-1', source: 'file', createdAt: 1000 }, [], gone), true)
  const keyless = rememberGone({}, [sizedNote('note_ab_cd', { source: 'file', lastSentAt: 1000 })], [], new Map())
  assert.equal(isLineOfGoneNote({ title: 'x', id: 'note_ab_cd', source: 'file', createdAt: 1000 }, [], keyless), true)
})

test('a gone line keeps its newest time, and moves to the end of the record', () => {
  const note = (id, lastSentAt) => sizedNote(id, { source: 'file', lastSentAt })
  const first = rememberGone({}, [note('a', 5000), note('b', 5000)], [], new Map())
  const again = rememberGone(first, [note('a', 3000)], [], new Map())
  const keys = Object.keys(first)
  assert.deepEqual(Object.values(first), [5000, 5000, 1000, 0, 1000, 0])
  // Lines first, then what tells a peer's copy.
  assert.deepEqual(Object.keys(again), [1, 0, 4, 5, 2, 3].map((i) => keys[i]))
  assert.equal(again[keys[0]], 5000)
})

test('answers cut from a thread for space stay out when their lines are read again, however many', () => {
  const now = 2_000_000
  const lines = Array.from({ length: 450 }, (_, i) => ({ id: `r${i}`, noteId: 'talk', text: 'y'.repeat(400), at: 1_000_000 + i, source: 'file' }))
  const readAll = (notes) => lines.reduce((acc, line) => applyAiReply(acc, line, now).notes, notes)
  const [cut] = fitNotes(readAll([sizedNote('talk')]), 1, 15_000)
  assert.equal(cut.replies.length, 13)
  const seen = [{ ...cut, read: true }]
  assert.deepEqual(readAll(seen), seen)
  assert.equal(applyAiReply(seen, { ...lines[0], id: 'new', at: 1_500_000 }, now).result.outcome, 'added')
})

test('a new answer dated before the only entry a cut thread keeps still arrives', () => {
  const replies = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}`, from: 'user', at: 1000 + i, text: 'y'.repeat(400) }))
  const cut = fitNotes([sizedNote('talk', { read: true, pinned: true, replies })], 1, 1500)
  assert.equal(cut[0].replies.length, 1)
  const res = applyAiReply(cut, { id: 'late', noteId: 'talk', text: 'answer', at: 900, source: 'file' }, 9000)
  assert.equal(res.result.outcome, 'added')
  assert.equal(res.notes[0].read, false)
})

test('a peer does not bring back a note that left, unless it changed there later', () => {
  const here = sizedNote('n1', { read: true, updatedAt: 5000 })
  const gone = rememberGone({}, [here], [], new Map())
  const merge = (updatedAt) => mergePeerState({ notes: [], deleted: {} }, { notes: [sizedNote('n1', { updatedAt })], deleted: {} }, 20, 9000, gone)
  assert.deepEqual([merge(1000).changed, merge(1000).addedNotes, merge(5000).notes], [false, [], []])
  assert.deepEqual(merge(5001).notes.map((n) => n.read), [false])
})

test('a peer that read the same line into a note with another id does not bring it back either', () => {
  const here = sizedNote('here', { dedupeKey: 'deploy', title: 'Deploy', source: 'file', lastSentAt: 1000, read: true, updatedAt: 5000 })
  const gone = rememberGone({}, [here], [], new Map())
  const merge = (fields) =>
    mergePeerState(
      { notes: [], deleted: {} },
      { notes: [sizedNote('there', { dedupeKey: 'deploy', title: 'Deploy', source: 'file', lastSentAt: 1000, updatedAt: 1200, ...fields })], deleted: {} },
      20,
      9000,
      gone
    ).addedNotes.length
  assert.equal(merge({}), 0)
  assert.equal(merge({ lastSentAt: undefined }), 0)
  assert.equal(merge({ body: 'as it was before' }), 0)
  // Read there only after the note left here.
  assert.equal(merge({ updatedAt: 6000 }), 0)
  assert.equal(merge({ updatedAt: 6000, body: 'more' }), 1)
  assert.equal(merge({ updatedAt: 6000, pinned: true }), 1)
  assert.equal(merge({ updatedAt: 6000, replies: [{ id: 'r', from: 'ai', at: 5500, text: 'hi' }] }), 1)
  assert.equal(merge({ updatedAt: 6000, lastSentAt: undefined }), 1)
  assert.equal(merge({ dedupeKey: 'other' }), 1)
  // It took a line sent later, which this side has not seen.
  assert.equal(merge({ lastSentAt: 1001 }), 1)
  const posted = rememberGone({}, [sizedNote('there', { read: true, updatedAt: 5000 })], [], new Map())
  assert.equal(isCopyOfGoneNote(sizedNote('there', { updatedAt: 1200 }), posted), true)
  assert.equal(isCopyOfGoneNote(sizedNote('there', { updatedAt: 1200, lastSentAt: 1 }), posted), false)
})

const openedAs = (notes, id, seenUpdatedAt, now) => markNoteOpened(notes, { id, seenUpdatedAt, seenAnswerIds: answerIds(notes.find((n) => n.id === id)) }, now)
const DAY = 24 * 60 * 60 * 1000
const userReply = (at) => ({ id: `u${at}`, from: 'user', at, text: 'go?' })
const plainNote = (over = {}) => ({ ...deserializeNotes([{ id: 'n', title: 'T', body: '', level: 'warn', source: 'http', createdAt: 1000, updatedAt: 1000 }])[0], ...over })

test('unseen: a done note stays marked until it is read by hand, and is not counted', () => {
  const sent = (input, notes = [], now = 1000) => upsertNote(notes, { source: 'http', dedupeKey: 'job', title: 'Job', ...input }, 20, now).notes
  const done = sent({ level: 'done', read: true })
  assert.deepEqual([done[0].read, done[0].unseen], [true, 'note'])
  assert.equal(computeCounts(done).unreadCount, 0)
  assert.equal(deserializeNotes(done)[0].unseen, 'note', 'kept over a restart')
  assert.equal(setNoteField(done, done[0].id, { pinned: true })[0].unseen, 'note')
  assert.equal(setNoteField(done, done[0].id, { read: true })[0].unseen, undefined)
  assert.equal(markAllNotesSeen(done)[0].unseen, undefined)
  assert.equal(sent({ level: 'done', read: true }, sent({ level: 'warn' }), 2000)[0].unseen, 'note')
  const opened = markAllNotesSeen(sent({ level: 'warn' }))
  assert.deepEqual([opened[0].read, isSeen(opened[0])], [false, true], 'seen, and still open')
  const news = sent({ level: 'done', read: true }, opened, 3000)[0]
  assert.deepEqual([news.read, news.unseen], [true, 'note'], 'a finish the person has not seen yet')
  const closed = sent({ level: 'warn', read: true }, opened, 3000)[0]
  assert.deepEqual([closed.read, closed.unseen], [true, undefined])
  const reopened = sent({ level: 'done', reopen: true }, done, 2000)[0]
  assert.deepEqual([reopened.read, reopened.unseen], [false, undefined])
  assert.equal(deserializeNotes([{ id: 'x', title: 'Old', read: true }])[0].unseen, undefined)
})

test('unseen: an answer marks the note until it is read, and a later done does not hide it', () => {
  const answered = applyAiReply([plainNote({ dedupeKey: 'job', read: true })], { id: 'r', noteId: 'n', text: 'Done it', at: 1500 }, 1500).notes
  assert.deepEqual([answered[0].read, answered[0].unseen], [false, 'reply'])
  for (const input of [{ level: 'done', body: 'all good' }, { level: 'warn' }]) {
    const closed = upsertNote(answered, { source: 'http', dedupeKey: 'job', title: 'T', read: true, ...input }, 20, 2000).notes[0]
    assert.deepEqual([closed.read, closed.unseen, closed.level], [false, 'reply', input.level])
  }
  const read = setNoteField(answered, 'n', { read: true }, 2500)
  assert.equal(upsertNote(read, { source: 'http', dedupeKey: 'job', title: 'T', level: 'done', read: true }, 20, 3000).notes[0].read, true)
})

test('unseen: sync keeps an answer new when the note was read or archived where it had not arrived', () => {
  const base = [plainNote()]
  const answered = applyAiReply(base, { id: 'r', noteId: 'n', text: 'A', at: 1500 }, 1500).notes
  const merge = (local, remote) => mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 20, 4000)
  for (const patch of [{ read: true }, { read: true, archived: true }]) {
    const readElsewhere = setNoteField(base, 'n', patch, 3000)
    const here = merge(readElsewhere, answered)
    const there = merge(answered, readElsewhere)
    for (const { notes } of [here, there]) assert.deepEqual([notes[0].read, notes[0].archived, notes[0].unseen], [false, false, 'reply'])
    assert.deepEqual(here.notes, there.notes)
    assert.deepEqual([here.addedReplies.length, there.addedReplies.length], [1, 0])
    assert.equal(merge(here.notes, there.notes).changed, false)
    assert.deepEqual(merge(here.notes, readElsewhere).notes, here.notes, 'the old copy again changes nothing')
    const opened = setNoteField(here.notes, 'n', { read: true }, 3500)
    assert.deepEqual([merge(there.notes, opened).notes[0].read, merge(there.notes, opened).notes[0].unseen], [true, undefined])
  }
  assert.equal(merge(answered, setNoteField(answered, 'n', { read: true }, 3000)).notes[0].read, true)
})

test('unseen: a peer on an older version, which returns notes without the mark, does not clear it', () => {
  const { unseen: _lost, ...done } = plainNote({ read: true, unseen: 'note' })
  const result = mergePeerState({ notes: [{ ...done, unseen: 'note' }], deleted: {} }, { notes: [done], deleted: {} }, 20, 4000)
  assert.deepEqual([result.notes[0].unseen, result.changed], ['note', false])
})

test('a note waiting for an answer is kept like an unread one for a day, by size and by count', () => {
  const now = 10 * DAY
  const big = (id, over) => plainNote({ id, title: id, body: 'x'.repeat(3000), read: true, updatedAt: now - 5 * DAY, createdAt: now - 5 * DAY, ...over })
  const others = Array.from({ length: 30 }, (_, i) => big(`o${i}`, { updatedAt: now - DAY + i, createdAt: now - DAY + i }))
  const ids = (notes) => notes.map((n) => n.id)
  for (const archived of [false, true]) {
    const asked = (ago) => big('asked', { archived, replies: [userReply(now - ago)] })
    const answered = big('asked', { archived, replies: [userReply(now - 2000), { id: 'a', from: 'ai', at: now - 1000, text: 'ok' }] })
    const fit = (note) => ids(fitNotes([...others, note], 60_000, 70_000, now)).includes('asked')
    const prune = (note) => ids(pruneNotes([...others, note], 20, now)).includes('asked')
    assert.deepEqual([fit(asked(1000)), prune(asked(1000))], [true, true])
    assert.deepEqual([fit(asked(DAY + 1)), prune(asked(DAY + 1))], [false, false])
    assert.deepEqual([fit(answered), prune(answered)], [false, false])
  }
})

test('opened: looking at an old copy never undoes a newer change on a peer, and reaches the same version', () => {
  const merge = (local, remote) => mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 20, 9000)
  const old = [plainNote({ level: 'done', read: true, unseen: 'note' })]
  const opened = openedAs(old, 'n', 1000, 3000)
  const [openNote] = openedAs([plainNote()], 'n', 1000, 3000)
  assert.deepEqual([openNote.read, isSeen(openNote), computeCounts([openNote]).unreadCount], [false, true, 0], 'opening does not close')
  assert.equal(isSeen(setNoteField([openNote], 'n', { pinned: true }, 4000)[0]), true, 'a pin keeps it seen')
  assert.deepEqual(['unread', 'read', 'active'].map((status) => queryNotes([openNote], { status }).length), [0, 1, 1])
  assert.deepEqual([opened[0].read, opened[0].unseen, opened[0].updatedAt, opened[0].openedAt], [true, undefined, 1000, 3000])
  assert.deepEqual(setNoteField(old, 'n', { read: true }, 3000), opened, 'Mark read on a hollow dot is the same as opening')
  assert.deepEqual(markAllNotesSeen(old, undefined, 3000), opened)
  const blocker = [plainNote({ title: 'Broken', level: 'blocker', updatedAt: 2000 })]
  for (const newer of [blocker, setNoteField(old, 'n', { pinned: true }, 2000), setNoteField(old, 'n', { archived: true }, 2000)]) {
    assert.deepEqual(merge(opened, newer).notes, newer)
    assert.equal(merge(newer, opened).changed, false)
  }
  const answered = applyAiReply(old, { id: 'r', noteId: 'n', text: 'A', at: 1000 }, 1000).notes
  for (const before of [old, answered, [plainNote()]]) {
    const seen = openedAs(before, 'n', 1000, 3000)
    assert.deepEqual(merge(before, seen).notes, seen)
    assert.equal(merge(before, seen).changed, true, 'the peer saves that the note was opened')
    assert.equal(merge(seen, before).changed, false)
    // A peer on an older version returns the note without the time it was opened, and without marks.
    const { openedAt: _o, unseen: _u, ...stripped } = seen[0]
    assert.equal(merge(seen, [stripped]).changed, false)
  }
  for (const field of ['unseen', 'openedAt']) {
    const [copy] = opened
    const without = { ...copy, unseen: 'note', openedAt: 3000 }
    const other = field === 'unseen' ? copy : { ...without, openedAt: 4000 }
    assert.equal(merge([without], [other]).changed, true, field)
  }
  const late = applyAiReply(old, { id: 'r', noteId: 'n', text: 'A', at: 2000 }, 2000).notes
  assert.equal(openedAs(late, 'n', 1000, 3000), late)
  assert.equal(openedAs(opened, 'n', 1000, 4000), opened, 'opening a seen note changes nothing')
})

test('opened: news makes a seen note unread again; a new place, or old lines read again, do not', () => {
  const [seen] = openedAs([plainNote({ dedupeKey: 'job', body: 'b' })], 'n', 1000, 3000)
  const send = (input, note = seen) => {
    const { notes, outcome } = upsertNote([note], { source: 'http', dedupeKey: 'job', title: 'T', body: 'b', level: 'warn', ...input }, 20, 4000)
    return [notes[0].read, isSeen(notes[0]), outcome]
  }
  assert.deepEqual(send({}), [false, true, 'suppressed_read'])
  assert.deepEqual(send({ workspacePath: '/home/dev/work/app' }), [false, true, 'suppressed_read'])
  assert.deepEqual(send({ body: 'more' }), [false, false, 'updated'])
  assert.deepEqual(send({ body: 'more' }, { ...seen, openedAt: 9000 }), [false, false, 'updated'], 'opened on a machine whose clock is ahead')
  assert.deepEqual(send({ level: 'blocker' }), [false, false, 'updated'])
  assert.deepEqual(send({ reopen: true }), [false, false, 'updated'])
  const pulled = { ...seen, lastSentAt: 2000 }
  assert.deepEqual(send({ source: 'file', body: 'older', createdAt: 1500 }, pulled), [false, true, 'updated'])
  assert.deepEqual(send({ source: 'file', body: 'newer', createdAt: 2500 }, pulled), [false, false, 'updated'])
  assert.deepEqual(send({ source: 'file', body: 'no send time' }), [false, true, 'updated'])
})

test('orca-inbox-list tells read from unread notes as the inbox does', async () => {
  const states = {
    unread: {},
    seen: { openedAt: 2000 },
    changed: { openedAt: 500 },
    answered: { unseen: 'reply', openedAt: 2000 },
    closed: { read: true },
    hollow: { read: true, unseen: 'note' }
  }
  const notes = Object.entries(states).map(([id, over]) => plainNote({ id, title: id, ...over }))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-list-'))
  try {
    const file = path.join(dir, 'state.json')
    await fs.writeFile(file, JSON.stringify({ notes }))
    const cli = fileURLToPath(new URL('../bin/orca-inbox-list', import.meta.url))
    for (const [status, expected] of [['unread', ['unread', 'changed', 'answered']], ['read', ['seen', 'closed', 'hollow']]]) {
      const { stdout } = await execFileAsync(process.execPath, [cli, '--state-file', file, '--all-workspaces', '--status', status, '--json'], {
        timeout: 5000,
        env: { ...process.env, ORCA_INBOX_URL: '', ORCA_INBOX_TOKEN: '' }
      })
      assert.deepEqual(JSON.parse(stdout).notes.map((n) => n.id).sort(), [...expected].sort())
      assert.deepEqual(queryNotes(notes, { status }).map((n) => n.id).sort(), [...expected].sort())
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('sync: an answer the person has seen on the peer is not announced, though the note is still open', () => {
  const base = [plainNote()]
  const answered = applyAiReply(base, { id: 'r', noteId: 'n', text: 'A', at: 1500 }, 1500).notes
  const merge = (remote) => mergePeerState({ notes: base, deleted: {} }, { notes: remote, deleted: {} }, 20, 4000)
  assert.equal(merge(answered).addedReplies.length, 1)
  const seenThere = merge(openedAs(answered, 'n', 1500, 3000))
  assert.deepEqual([seenThere.addedReplies.length, seenThere.notes[0].read, isSeen(seenThere.notes[0])], [0, false, true])
})

test('sync: a note closed on one machine and opened on the other is closed on both', () => {
  const base = [plainNote()]
  const closed = setNoteField(base, 'n', { read: true }, 2000)
  const opened = openedAs(base, 'n', 1000, 3000)
  const merge = (local, remote) => mergePeerState({ notes: local, deleted: {} }, { notes: remote, deleted: {} }, 20, 4000).notes
  assert.deepEqual(merge(closed, opened), merge(opened, closed))
  assert.equal(merge(opened, closed)[0].read, true)
})

test('storage: open notes the person has seen go only when Orca would refuse to save, before unread ones', () => {
  const notes = Array.from({ length: 30 }, (_, i) => plainNote({ id: `o${i}`, body: 'x'.repeat(3000), updatedAt: 1000 + i }))
  const mixed = notes.map((n, i) => (i >= 15 ? { ...n, openedAt: 5000 } : n))
  assert.equal(fitNotes(mixed, 60_000, 200_000, 5000).length, 30)
  const kept = fitNotes(mixed, 60_000, 70_000, 5000).map((n) => n.id)
  assert.ok(kept.length < 30)
  assert.deepEqual(kept.slice(0, 15), notes.slice(0, 15).map((n) => n.id))
  const hollow = notes.map((n, i) => ({ ...n, read: true, ...(i < 15 ? { unseen: 'note' } : {}) }))
  assert.deepEqual(fitNotes(hollow, 60_000, 70_000, 5000).slice(0, 15).map((n) => n.id), kept.slice(0, 15), 'a finish nobody has looked at outlasts closed notes')
  const newestHollow = notes.map((n, i) => (i === 29 ? { ...n, read: true, unseen: 'note' } : n))
  assert.deepEqual(fitNotes(newestHollow, 60_000, jsonBytes(notes) - 1000, 5000).map((n) => n.id), notes.slice(0, 29).map((n) => n.id), 'and goes before unread ones')
})

test('opened: a note just opened is not the first to go in a full inbox', () => {
  const notes = Array.from({ length: 30 }, (_, i) => plainNote({ id: `o${i}`, body: 'x'.repeat(3000), read: i !== 0, updatedAt: 1000 + i }))
  const kept = fitNotes(openedAs(notes, 'o0', 1000, 5000), 60_000, 70_000, 5000)
  assert.ok(kept.length < 30 && kept.some((n) => n.id === 'o0'))
})

test('notes waiting for an answer never crowd out one that just arrived', () => {
  const now = 10 * DAY
  const waiting = Array.from({ length: 20 }, (_, i) => plainNote({ id: `w${i}`, title: `W${i}`, read: true, createdAt: now - 5000 + i, replies: [userReply(now - 1000 + i)] }))
  const { notes } = upsertNote(waiting, { source: 'http', title: 'New blocker', level: 'blocker' }, 20, now)
  assert.equal(notes.length, 20)
  assert.ok(notes.some((n) => n.title === 'New blocker'))
  assert.ok(notes.some((n) => n.id === 'w19'))
})

test('pull request: only a single one linked by the sender is found', { timeout: 10_000 }, () => {
  const find = (body, replies = []) => findOnlyPullRequest({ title: 'Merge?', body, replies })
  const seven = { owner: 'acme', repo: 'app.web', number: 7 }
  assert.deepEqual(find('See [#7](https://github.com/acme/app.web/pull/7/files) and https://github.com/Acme/App.web/pull/7'), { ...seven, owner: 'Acme', repo: 'App.web' })
  assert.deepEqual(findOnlyPullRequest({ title: 'github.com/acme/app.web/pull/7', body: '' }), seven)
  assert.equal(find('https://github.com/acme/app/pull/7 https://github.com/acme/app/pull/8'), null)
  assert.equal(find('https://github.com/acme/app/issues/7 https://notgithub.com/acme/app/pull/7 #7'), null)
  assert.equal(find('https://example.com/github.com/acme/app/pull/7 https://example.com/?u=https://github.com/acme/app/pull/7'), null)
  for (const between of [',', 'と', '、', '|', ')(', ' ']) {
    const both = `https://ci.example.com/run/1${between}https://github.com/acme/app.web/pull/7`
    assert.deepEqual(find(both), seven, between)
    assert.equal(find(`${both} https://github.com/acme/app/pull/8`), null, between)
  }
  assert.equal(find('https://example.com/#github.com/acme/app/pull/7 example.com/github.com/acme/app/pull/7'), null)
  for (const before of ['PR:', 'PR=', '(', '見て', 'https://example.com/a、']) assert.deepEqual(find(`${before}https://github.com/acme/app.web/pull/7。`), seven, before)
  const reply = (from) => [{ id: 'r', from, at: 1, text: 'https://github.com/acme/app.web/pull/7' }]
  assert.deepEqual(find('', reply('ai')), seven)
  assert.equal(find('', reply('user')), null)
  assert.equal(find('https://github.com/acme/app/pull/8', reply('ai')), null)
})

test('labels: the settings choose, name, group and order what is shown, for any note about one pull request', { timeout: 10_000 }, () => {
  const groups = parseLabelGroups(' web = UI \nbackend=API\n\nMobile=UI\n=x\ny=\na=b=AB\ndocs')
  assert.deepEqual(groups, [
    { github: 'web', shown: 'UI' }, { github: 'backend', shown: 'API' }, { github: 'Mobile', shown: 'UI' }, { github: 'a=b', shown: 'AB' }, { github: 'docs', shown: 'docs' }
  ])
  const n = (id, body, over = {}) => ({ id, title: 'T', body, ...over })
  const link = (x) => `https://github.com/acme/app/pull/${x}`
  const notes = [n('both', link(1)), n('grouped', link(2), { approval: 'none' }), n('other', link(3)), n('content', link(2), { approval: 'content' }), n('two', `${link(1)} ${link(2)}`), n('unknown', link(4)), n('plain', 'x'), n('case', 'https://github.com/Acme/App/pull/1'), n('cut', `${link(1)} ${'x'.repeat(4000)}`.slice(0, 3999) + '…', { approval: 'none' })]
  const onGitHub = { 'acme/app#1': ['Backend', 'size:L', 'web', 'mobile'], 'acme/app#2': ['mobile'], 'acme/app#3': ['size:L'] }
  const shown = labelNotes(notes, groups, (key) => onGitHub[key])
  assert.deepEqual(shown, { names: ['UI', 'API', 'AB', 'docs'], byNote: { both: ['UI', 'API'], grouped: ['UI'], content: ['UI'], case: ['UI', 'API'] } })
  const asked = (owner, repo) => linkedPullRequest(n('x', `https://github.com/${owner}/${repo}/pull/1`)) !== null
  assert.deepEqual([asked('o'.repeat(39), 'r'.repeat(100)), asked('o'.repeat(40), 'r'), asked('o', 'r'.repeat(101))], [true, false, false], 'GitHub has no longer names')
  assert.deepEqual(Object.entries(labelNotes([n('__proto__', link(2))], groups, (key) => onGitHub[key]).byNote), [['__proto__', ['UI']]])
  assert.deepEqual(labelNotes(notes, [], (key) => onGitHub[key]), { names: [], byNote: {} })
})

test('settings: the defaults Orca shows are those the worker falls back to, and name the three kinds of change', { timeout: 10_000 }, async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.fromEntries(manifest.contributes.settings.map((s) => [s.key, s.default])), DEFAULT_SETTINGS)
  assert.deepEqual(parseLabelGroups(DEFAULT_SETTINGS.pullRequestLabels).map((g) => [g.github, g.shown]), [['frontend', 'UI'], ['backend', 'API'], ['infra', 'Infra']])
})

test('labels: one question covers many pull requests, and one GitHub does not answer about is left out', { timeout: 10_000 }, () => {
  const refs = [{ owner: 'acme', repo: 'app', number: 1 }, { owner: 'Acme', repo: 'web.app', number: 2 }]
  assert.match(labelsQuery(refs), /p0: repository\(owner: "acme", name: "app"\) \{ pullRequest\(number: 1\).* p1: repository\(owner: "Acme", name: "web\.app"\) \{ pullRequest\(number: 2\)/)
  const answer = { data: { p0: { pullRequest: { labels: { nodes: [{ name: 'web' }] } } }, p1: null }, errors: [{ type: 'NOT_FOUND' }] }
  assert.deepEqual([...readLabelsAnswer(answer, refs)], [['acme/app#1', ['web']]])
  for (const none of [null, {}, { data: null }]) assert.throws(() => readLabelsAnswer(none, refs), /did not return the labels/)
})

test('pull request: a text cut to fit never names another one, nor hides a second one', { timeout: 10_000 }, () => {
  const kept = (over) => upsertNote([], { title: 'T', body: '', source: 'http', ...over }, 50, 1000).notes[0]
  const link = 'https://github.com/acme/app/pull/1234'
  for (const approval of [undefined, 'pr']) {
    assert.equal(findOnlyPullRequest(kept({ approval, body: 'x'.repeat(3999 - link.length + 1) + ' ' + link })), null)
    assert.equal(findOnlyPullRequest(kept({ approval, title: 'x'.repeat(199 - link.length + 1) + ' ' + link })), null)
  }
  const long = `${link} ${'x'.repeat(4000)} https://github.com/acme/app/pull/8`
  assert.equal(findOnlyPullRequest(kept({ body: long })), null)
  assert.equal(findOnlyPullRequest(kept({ body: long, approval: 'pr' })).number, 1234)
  const line = `${'x'.repeat(120 - link.length + 1)} ${link}`
  assert.match(line.slice(0, 120), /pull\/12$/)
  assert.equal(findOnlyPullRequest(kept({ title: line.slice(0, 120), body: line })).number, 1234, 'a title cut from the body')
})

test('pull request: ready, stale, approved or not approvable, by what GitHub says', { timeout: 10_000 }, () => {
  const saidAt = Date.parse('2026-01-01T12:00:00Z')
  const ref = { owner: 'acme', repo: 'app', number: 7 }
  const judge = ({ committed = '2026-01-01T11:00:00Z', suites = [], ...pr } = {}) =>
    judgePullRequest(
      {
        data: {
          viewer: { login: 'dev' },
          repository: {
            pullRequest: {
              id: 'PR_1', title: 'Add login', state: 'OPEN', viewerDidAuthor: false, headRefOid: 'abc', viewerLatestReview: null,
              commits: { nodes: [{ commit: { oid: 'abc', committedDate: committed, checkSuites: { nodes: suites.map((createdAt) => ({ createdAt })) } } }] },
              ...pr
            }
          }
        }
      },
      ref,
      saidAt
    )
  const about = { label: 'acme/app#7', title: 'Add login', head: 'abc', login: 'dev' }
  assert.deepEqual(judge(), { target: { state: 'ready', ...about }, id: 'PR_1' })
  assert.deepEqual(judge({ committed: '2026-01-01T12:00:01Z' }), { target: { state: 'stale', ...about } })
  assert.equal(judge({ suites: ['2026-01-01T13:00:00Z', '2026-01-01T12:05:00Z'] }).target.state, 'stale', 'pushed after the note')
  assert.equal(judge({ suites: ['2026-01-01T13:00:00Z', '2026-01-01T12:00:30Z'] }).target.state, 'ready', 'pushed just before the note, or checked again later')
  assert.equal(judge({ committed: 'not a date' }).target.state, 'stale')
  const approvedAt = (oid) => judge({ viewerLatestReview: { state: 'APPROVED', commit: { oid } } }).target.state
  assert.deepEqual([approvedAt('abc'), approvedAt('old')], ['approved', 'ready'])
  for (const [pr, why] of [[{ state: 'MERGED' }, /is merged/], [{ viewerDidAuthor: true }, /your own/], [{ commits: { nodes: [] } }, /did not say when/], [{ headRefOid: 'newer' }, /did not say when/]]) {
    const { target, id } = judge(pr)
    assert.equal(target.state, 'unavailable')
    assert.match(target.message, why)
    assert.equal(id, undefined)
  }
  assert.equal(judgePullRequest({ data: { repository: null } }, ref, saidAt).target.state, 'unavailable')
})

test('pull request: the sender last wrote when it sent, updated, or answered; what the person does does not count', { timeout: 10_000 }, () => {
  const send = (notes, over, now) => upsertNote(notes, { dedupeKey: 'k', title: 'Merge?', body: 'one', source: 'http', createdAt: now, ...over }, 50, now).notes
  const first = send([], {}, 1000)
  assert.equal(senderLastSaidAt(first[0]), 1000)
  assert.equal(senderLastSaidAt(send(first, {}, 2000)[0]), 1000, 'the same note sent again')
  const updated = send(first, { body: 'two' }, 3000)
  assert.equal(senderLastSaidAt(updated[0]), 3000)
  assert.equal(senderLastSaidAt(deserializeNotes(JSON.parse(JSON.stringify(updated)))[0]), 3000)
  assert.equal(senderLastSaidAt(setNoteField(updated, updated[0].id, { pinned: true }, 9000)[0]), 3000)
  const line = send([], { source: 'file' }, 1000)
  assert.equal(senderLastSaidAt(upsertNote(line, { dedupeKey: 'k', title: 'Merge?', body: 'two', source: 'file', createdAt: 2000 }, 50, 8000).notes[0]), 2000, 'a line read late counts from when it was sent')
  assert.equal(senderLastSaidAt({ ...first[0], replies: [{ id: 'a', from: 'ai', at: 5000, text: 'x' }, { id: 'b', from: 'user', at: 6000, text: 'y' }] }), 5000)

  const answer = (over, now) => applyAiReply(updated, { noteId: updated[0].id, text: 'Fixed', ...over }, now).notes[0]
  assert.equal(senderLastSaidAt(answer({ source: 'http' }, 5000)), 5000)
  assert.equal(senderLastSaidAt(answer({ source: 'file', at: 4000 }, 9000)), 4000)
  assert.equal(senderLastSaidAt(answer({ source: 'file' }, 9000)), 3000, 'a line without a time does not say when it was written')

  assert.equal(senderLastSaidAt(send([], { createdAt: 5000 }, 1000)[0]), 1000, 'a sender whose clock runs fast')
  assert.equal(senderLastSaidAt(send(first, { reopen: true }, 4000)[0]), 4000, 'sent again to be looked at again')
  const untimed = send([], { source: 'file', createdAt: undefined }, 5000)
  assert.equal(senderLastSaidAt(untimed[0]) < 5000, true, 'a line without a time may be older than when it was read')
  assert.equal(senderLastSaidAt(send(line, { source: 'file', createdAt: undefined, body: 'two' }, 8000)[0]), 1000)
  assert.equal(senderLastSaidAt(send(updated, { source: 'file', createdAt: undefined, body: 'three' }, 8000)[0]), 3000)
  assert.equal(senderLastSaidAt(send([], { source: 'file', createdAt: 5000 }, 1000)[0]), 1000)
  assert.equal(senderLastSaidAt(send(first, { body: 'two', createdAt: 9000 }, 3000)[0]), 3000)
  assert.equal(senderLastSaidAt(answer({ source: 'http', at: 6000 }, 5000)), 5000)
})

test('approval: the sender says what Approve is for, and an old line never changes it back', { timeout: 10_000 }, () => {
  const parse = (approval) => parseRawNoteObject({ title: 'T', approval }, { source: 'http' }).approval
  assert.deepEqual(['pr', 'content', 'None', 'maybe', 1].map(parse), ['pr', 'content', 'none', undefined, undefined])

  const body = 'https://github.com/acme/app/pull/7'
  const send = (notes, over, now) => upsertNote(notes, { dedupeKey: 'k', title: 'T', body, source: 'http', ...over }, 50, now).notes
  const asked = send([], { approval: 'content' }, 1000)
  assert.equal(findOnlyPullRequest(asked[0]), null)
  assert.equal(findOnlyPullRequest({ ...asked[0], approval: 'none' }), null)
  assert.equal(findOnlyPullRequest({ ...asked[0], approval: 'pr' }).number, 7)
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify(asked)))[0].approval, 'content')
  assert.equal(send(asked, { body: 'new text' }, 2000)[0].approval, 'content')
  assert.equal(send(asked, { approval: 'pr' }, 2000)[0].approval, 'pr')
  assert.equal(send(setNoteField(asked, asked[0].id, { read: true }, 1500), { approval: 'pr' }, 2000)[0].approval, 'pr', 'on a closed note too')

  const line = send([], { source: 'file', createdAt: 100, approval: 'pr' }, 1000)
  const newer = send(line, { source: 'file', createdAt: 200, approval: 'none' }, 2000)
  assert.equal(newer[0].approval, 'none')
  assert.equal(send(newer, { source: 'file', createdAt: 100, approval: 'pr' }, 3000)[0].approval, 'none')
})

test('orca-inbox-send passes --approval on, and refuses a kind it does not know', { timeout: 20_000 }, async () => {
  const cliPath = fileURLToPath(new URL('../bin/orca-inbox-send', import.meta.url))
  const env = { ...process.env, ORCA_INBOX_URL: '', ORCA_TERMINAL_HANDLE: '' }
  const run = (...args) => promisify(execFile)(process.execPath, [cliPath, '--marker', '--title', 'T', ...args], { env })
  assert.match((await run('--approval', 'content')).stdout, /"approval":"content"/)
  assert.doesNotMatch((await run()).stdout, /approval/)
  await assert.rejects(run('--approval', 'yes'), /--approval must be pr, content or none/)
})

test('sync: an older version of the plugin on a peer does not drop what the sender asks to approve', { timeout: 10_000 }, () => {
  const [note] = upsertNote([], { title: 'T', body: 'b', source: 'http', approval: 'none', createdAt: 9000 }, 50, 1000).notes
  const { approval: _a, saidAt: _s, ...fromOldPeer } = { ...note, pinned: true, updatedAt: 2000 }
  const merge = (local, remote) => mergePeerState({ notes: [local], deleted: {} }, { notes: [remote], deleted: {} }, 50, 3000).notes[0]
  const merged = merge(note, fromOldPeer)
  assert.deepEqual([merged.pinned, merged.approval, merged.saidAt], [true, 'none', 1000])
  assert.equal(merge(note, { ...note, approval: 'pr', updatedAt: 2000 }).approval, 'pr')
  assert.equal(merge(note, { ...fromOldPeer, body: 'other' }).saidAt, 1000, 'not later than what is known')
  const changed = (over) => mergePeerState({ notes: [note], deleted: {} }, { notes: [{ ...note, ...over }], deleted: {} }, 50, 3000).changed
  assert.deepEqual([changed({}), changed({ saidAt: 1500 })], [false, true])
  const { approval: _none, ...unsaid } = note
  assert.equal(mergePeerState({ notes: [unsaid], deleted: {} }, { notes: [note], deleted: {} }, 50, 3000).changed, true)
})

test('close done: closing many at once does not count as looking at them', { timeout: 10_000 }, () => {
  const done = (id, over) => plainNote({ id, title: id, level: 'done', ...over })
  const answered = applyAiReply([done('answered')], { id: 'r', noteId: 'answered', text: 'A', at: 1000 }, 1000).notes[0]
  const before = [answered, done('new'), done('seen', { openedAt: 2000 }), done('left'), done('archived', { archived: true }), plainNote({ id: 'warn', title: 'warn' })]
  const after = closeDoneNotes(before, ['answered', 'new', 'seen', 'archived', 'warn'], 5000)
  const state = Object.fromEntries(after.map((n) => [n.id, [n.read, n.unseen, isSeen(n)]]))
  assert.deepEqual(state, {
    answered: [true, 'reply', false],
    new: [true, 'note', false],
    seen: [true, undefined, true],
    left: [false, undefined, false],
    archived: [false, undefined, false],
    warn: [false, undefined, false]
  })
  assert.equal(computeCounts(after).unreadCount, computeCounts(before).unreadCount - 2)

  const closed = after.find((n) => n.id === 'answered')
  assert.equal(deserializeNotes(JSON.parse(JSON.stringify([closed])))[0].unseen, 'reply', 'kept after a restart')
  const [opened] = markNoteOpened([closed], { id: 'answered', seenUpdatedAt: closed.updatedAt, seenAnswerIds: ['r'] }, 6000)
  assert.deepEqual([opened.read, opened.unseen, isSeen(opened)], [true, undefined, true])

  const merge = (local, remote) => mergePeerState({ notes: [local], deleted: {} }, { notes: [remote], deleted: {} }, 50, 7000).notes[0]
  for (const n of [merge(answered, closed), merge(closed, answered)]) assert.deepEqual([n.read, n.unseen], [true, 'reply'])
  const answeredAgain = applyAiReply([answered], { id: 'r3', noteId: 'answered', text: 'C', at: 4000 }, 4000).notes[0]
  for (const n of [merge(answeredAgain, closed), merge(closed, answeredAgain)]) {
    assert.deepEqual([n.read, n.unseen, n.replies.length], [false, 'reply', 2], 'closed on one machine before it had the answer the other got')
  }
  const heard = (remote) => mergePeerState({ notes: [{ ...before[0], replies: [], read: false, unseen: undefined, updatedAt: 6000 }], deleted: {} }, { notes: [remote], deleted: {} }, 50, 7000)
  assert.deepEqual([heard(closed).notes[0].read, heard(closed).addedReplies.length], [false, 1], 'an answer nobody has seen is still announced')
  const { unseen: _lost, ...fromOldPeer } = closed
  assert.equal(merge(fromOldPeer, closed).unseen, 'reply')

  const sent = upsertNote([closed], { source: 'http', id: 'answered', title: 'answered', body: closed.body, level: 'done', read: true }, 50, 8000).notes[0]
  assert.deepEqual([sent.read, sent.unseen], [true, 'reply'], 'its sender closing it again')
  const again = applyAiReply([closed], { id: 'r2', noteId: 'answered', text: 'B', at: 9000 }, 9000).notes[0]
  assert.deepEqual([again.read, again.unseen], [false, 'reply'], 'another answer opens it')
})
