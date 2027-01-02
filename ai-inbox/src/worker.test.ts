import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from './worker.ts'
import { approvePullRequest, lookUpLabels } from './ingestors/github-cli.ts'
import { isSeen, STORAGE_KEY_NOTES, type ApprovePullRequestResult, type InboxSnapshot, type JumpResult, type PullRequestTarget, type ReplyResult, type ReplyTarget } from './protocol.ts'

let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
})

test('captures blocked agent alerts, terminal markers, and jumps to remote workspace', async () => {
  const host = mockHost({
    settings: {
      httpEnabled: false,
      localInboxFile: '',
      stateSnapshotFile: '',
      sshTargets: '',
      discoverPairedEnvironments: false,
      autoCaptureAgentAlerts: true,
      scanTerminalMarkers: true,
      notifyOnPriority: 'warn'
    },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'repo-1::/home/dev/api',
            kind: 'worktree',
            name: 'api-refactor',
            path: '/home/dev/api',
            branch: 'feat/auth',
            hostId: 'ssh:dev-box'
          }
        ],
        truncated: false
      },
      'terminal.read': {
        lines: [
          'Running migrations...',
          '[[ORCA_NOTE:{"title":"Confirm column default","body":"Check users.role","level":"warn","filePath":"db/schema.sql"}]]',
          'Would you like to run the following command?',
          '$ psql -f db/schema.sql',
          '› 1. Yes, proceed (y)'
        ],
        truncated: false
      },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  worker = await mountWorker(main, { host })

  await worker.emit('agent.status.changed', {
    workspaceId: 'repo-1::/home/dev/api',
    workspaceListId: 'repo-1::/home/dev/api',
    paneKey: 'tab-1:pane-1',
    terminalId: 'term_99',
    title: 'Claude',
    state: 'blocked',
    receivedAt: 1764400000000
  })

  const snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.equal(snap.notes.length, 2)
  assert.equal(snap.unreadCount, 2)
  assert.equal(snap.blockerCount, 1)

  const markerNote = snap.notes.find((n) => n.source === 'marker')
  assert.ok(markerNote)
  assert.equal(markerNote.hostId, 'ssh:dev-box')
  assert.equal(markerNote.filePath, 'db/schema.sql')

  const openFileRes = (await worker.request('inbox.jump', {
    id: markerNote.id,
    openFile: true
  })) as JumpResult
  assert.equal(openFileRes.ok, true)
  assert.equal(openFileRes.action, 'file')

  const alertNote = snap.notes.find((n) => n.source === 'agent-event')
  assert.ok(alertNote)
  const focusRes = (await worker.request('inbox.jump', { id: alertNote.id })) as JumpResult
  assert.equal(focusRes.ok, true)
  assert.equal(focusRes.action, 'terminal')

  assert.equal(host.callsOf('notifications.show').length, 2)
  assert.deepEqual(worker.refusals, [])
})

test('adds manual note, marks read, and archives cleanly', async () => {
  const host = mockHost({
    settings: {
      httpEnabled: false,
      localInboxFile: '',
      stateSnapshotFile: '',
      sshTargets: '',
      discoverPairedEnvironments: false
    },
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'statusBar.update': { ok: true }
    }
  })

  worker = await mountWorker(main, { host })

  const afterAdd = (await worker.request('inbox.add', {
    title: 'Remember to rotate token',
    body: 'Before Friday deploy',
    level: 'info'
  })) as InboxSnapshot

  assert.equal(afterAdd.notes.length, 1)
  assert.equal(afterAdd.unreadCount, 1)

  const id = afterAdd.notes[0].id
  const afterRead = (await worker.request('inbox.setRead', { id, read: true })) as InboxSnapshot
  assert.equal(afterRead.unreadCount, 0)

  const afterArchive = (await worker.request('inbox.setArchived', {
    id,
    archived: true
  })) as InboxSnapshot
  assert.equal(afterArchive.notes[0].archived, true)
  const [restored] = ((await worker.request('inbox.setArchived', { id, archived: false })) as InboxSnapshot).notes
  assert.deepEqual([restored.archived, restored.read], [false, false], 'back in Open')

  const added = (await worker.request('inbox.add', { title: 'Deployed', level: 'done', reopen: true })) as InboxSnapshot
  const { notes: closed } = (await worker.request('inbox.closeDone', { ids: added.notes.map((n) => n.id) })) as InboxSnapshot
  assert.deepEqual(closed.map((n) => [n.title, n.read, n.unseen]), [['Remember to rotate token', false, undefined], ['Deployed', true, 'note']])
  assert.deepEqual(worker.refusals, [])
})

test('sender-read and done notes from the inbox file arrive read, without a notification, and stay open once the user reopens them', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-sender-read-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const line = (obj: Record<string, unknown>) => `${JSON.stringify({ createdAt: Date.now(), ...obj })}\n`
  try {
    await fs.writeFile(
      file,
      line({ key: 'ack', title: 'Nothing to do', level: 'blocker', read: true }) +
        line({ key: 'job', title: 'Job finished', level: 'done' }) +
        line({ key: 'look', title: 'Finished, please look', level: 'done', reopen: true }) +
        line({ key: 'review', title: 'Please review', level: 'warn' }) +
        line({ key: 'later', title: 'Build', level: 'warn', createdAt: Date.now() - 60_000 }) +
        line({ key: 'later', title: 'Build', level: 'done', createdAt: Date.now() - 30_000 }) +
        `${JSON.stringify({ key: 'nostamp', title: 'Hand written', level: 'done' })}\n`
    )
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: file, notifyOnPriority: 'all', scanTerminalMarkers: false },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    const snap = (await worker.request('inbox.sync')) as InboxSnapshot
    const readByKey = Object.fromEntries(snap.notes.map((n) => [n.dedupeKey, n.read]))
    assert.deepEqual(readByKey, { ack: true, job: true, look: false, review: false, later: true, nostamp: true })
    assert.equal(snap.unreadCount, 2)
    assert.equal(snap.blockerCount, 0)
    const notified = host.callsOf('notifications.show').map((c) => (c as { title: string }).title)
    assert.deepEqual(notified.sort(), ['Finished, please look', 'Please review'])

    // The user reopens done notes; the same old lines read again on the next sync must not close them.
    for (const key of ['job', 'later', 'nostamp']) {
      const id = snap.notes.find((n) => n.dedupeKey === key)?.id
      assert.ok(id)
      await worker.request('inbox.setRead', { id, read: false })
    }
    const resynced = (await worker.request('inbox.sync')) as InboxSnapshot
    const reopened = resynced.notes.filter((n) => ['job', 'later', 'nostamp'].includes(n.dedupeKey ?? ''))
    assert.deepEqual(reopened.map((n) => n.read), [false, false, false])

    // A new send for an existing unread note marks it read.
    await fs.appendFile(file, line({ key: 'review', title: 'Please review', level: 'warn', read: true }))
    const acked = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(acked.notes.find((n) => n.dedupeKey === 'review')?.read, true)
    assert.equal(acked.unreadCount, 1, 'the notes the user reopened are open, not unread')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a send recorded on an already-read note is saved, so Mark unread sticks after a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-sender-read-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const line = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`
  try {
    await fs.writeFile(file, line({ key: 'p', title: 'Pipeline', level: 'warn', createdAt: 100 }))
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false },
      results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
    })
    worker = await mountWorker(main, { host })
    const first = (await worker.request('inbox.sync')) as InboxSnapshot
    const id = first.notes[0].id
    await worker.request('inbox.setRead', { id, read: true })

    // Only the send time changes here (the note is already read).
    await fs.appendFile(file, line({ key: 'p', title: 'Pipeline', level: 'warn', read: true, createdAt: 200 }))
    await worker.request('inbox.sync')
    await worker.deactivate()

    worker = await mountWorker(main, { host })
    await worker.request('inbox.setRead', { id, read: false })
    const after = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(after.notes[0].read, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('an agent "Task finished" alert stays unread even though its level is done', async () => {
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, captureDoneAlerts: true, scanTerminalMarkers: false, notifyOnPriority: 'all' },
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'terminal.read': { lines: ['all tests passed'], truncated: false },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })
  worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', {
    workspaceId: 'repo-1::/home/dev/app',
    workspaceListId: 'repo-1::/home/dev/app',
    paneKey: 'tab-1:pane-1',
    terminalId: 'term_5',
    title: 'Codex',
    state: 'done',
    receivedAt: 1764400000000
  })
  const snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.equal(snap.notes.length, 1)
  assert.equal(snap.notes[0].level, 'done')
  assert.equal(snap.notes[0].read, false)
  assert.equal(snap.unreadCount, 1)
  assert.equal(host.callsOf('notifications.show').length, 1)
})

const HINT = (noteId: string) => ` (answer in the inbox: orca-inbox-reply --id ${noteId} --body-stdin)`

const REPLY_SETTINGS = {
  httpEnabled: false,
  localInboxFile: '',
  stateSnapshotFile: '',
  sshTargets: '',
  discoverPairedEnvironments: false,
  pullRequestLabels: ''
}

const REPLY_RESULTS = {
  'workspace.list': {
    workspaces: [
      {
        id: 'repo-1::/home/dev/work/api',
        kind: 'worktree',
        name: 'api',
        path: '/home/dev/work/api',
        branch: 'main',
        hostId: 'local'
      }
    ],
    truncated: false
  },
  'terminal.list': { terminals: [{ id: 'term_7', title: 'claude' }], truncated: false },
  'terminal.sendText': { accepted: true },
  'statusBar.update': { ok: true }
}

test('replies to the note terminal on this Orca and records the reply under the note', async () => {
  const host = mockHost({ settings: REPLY_SETTINGS, results: REPLY_RESULTS })
  worker = await mountWorker(main, { host })

  const added = (await worker.request('inbox.add', {
    dedupeKey: 'deploy-approval',
    title: 'Deploy to staging?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_7'
  })) as InboxSnapshot
  const note = added.notes[0]
  assert.equal(added.replyEnabled, true)

  const target = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(target.ok, true)
  assert.equal(target.route, 'local')
  assert.equal(target.verified, true)
  assert.equal(target.message, 'api · claude (term_7) · local')

  const res = (await worker.request('inbox.reply', {
    id: note.id,
    text: 'yes,\nship it',
    terminalId: 'term_7'
  })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    {
      terminalId: 'term_7',
      text: `[AI Inbox reply key=deploy-approval id=${note.id}] yes, ship it${HINT(note.id)}`,
      enter: true
    }
  ])

  const replies = res.snapshot?.notes.find((n) => n.id === note.id)?.replies ?? []
  assert.equal(replies.length, 1)
  assert.equal(replies[0].from, 'user')
  assert.equal(replies[0].text, 'yes, ship it')
  assert.equal(replies[0].terminalId, 'term_7')
  assert.equal(replies[0].by, 'Orca Desktop')
  assert.deepEqual(worker.refusals, [])
})

test('a reply that reached the terminal counts as sent even when the inbox cannot save it', async () => {
  const host = mockHost({ settings: REPLY_SETTINGS, results: REPLY_RESULTS })
  let full = false
  const activate: typeof main.default = (orca) =>
    main.default({
      ...orca,
      storage: {
        ...orca.storage,
        set: async (...args: Parameters<typeof orca.storage.set>) => {
          if (full) throw new Error('value exceeds 262144 bytes')
          return orca.storage.set(...args)
        }
      }
    })
  worker = await mountWorker({ ...main, default: activate }, { host })
  const added = (await worker.request('inbox.add', {
    title: 'Deploy to staging?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_7'
  })) as InboxSnapshot
  const note = added.notes[0]

  full = true
  const res = (await worker.request('inbox.reply', { id: note.id, text: 'ship it', terminalId: 'term_7' })) as ReplyResult
  full = false
  assert.equal(host.callsOf('terminal.sendText').length, 1)
  assert.equal(res.ok, true)
  assert.match(res.warning ?? '', /was sent, but the inbox could not save it \(value exceeds 262144 bytes\)/)
  assert.equal(res.snapshot?.notes.find((n) => n.id === note.id)?.replies?.at(-1)?.text, 'ship it')
})

test('refuses to reply without a terminal, to a closed terminal, or when replies are off', async () => {
  const host = mockHost({ settings: REPLY_SETTINGS, results: REPLY_RESULTS })
  worker = await mountWorker(main, { host })

  const noTerminal = (await worker.request('inbox.add', {
    title: 'FYI only',
    workspacePath: '/home/dev/work/api'
  })) as InboxSnapshot
  const fyi = noTerminal.notes[0]
  const fyiTarget = (await worker.request('inbox.replyTarget', { id: fyi.id })) as ReplyTarget
  assert.equal(fyiTarget.ok, false)
  const fyiReply = (await worker.request('inbox.reply', {
    id: fyi.id,
    text: 'hi',
    terminalId: 'term_7'
  })) as ReplyResult
  assert.equal(fyiReply.ok, false)

  const closed = (await worker.request('inbox.add', {
    title: 'Closed terminal',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_gone'
  })) as InboxSnapshot
  const closedNote = closed.notes.find((n) => n.terminalId === 'term_gone')
  assert.ok(closedNote)
  const closedTarget = (await worker.request('inbox.replyTarget', { id: closedNote.id })) as ReplyTarget
  assert.equal(closedTarget.ok, false)
  assert.match(closedTarget.message, /no longer open/)

  const tooLong = (await worker.request('inbox.reply', {
    id: closedNote.id,
    text: 'x'.repeat(2001),
    terminalId: 'term_gone'
  })) as ReplyResult
  assert.equal(tooLong.ok, false)

  // Sending re-checks the terminal, not only the preview.
  const closedReply = (await worker.request('inbox.reply', {
    id: closedNote.id,
    text: 'hello',
    terminalId: 'term_gone'
  })) as ReplyResult
  assert.equal(closedReply.ok, false)
  assert.match(closedReply.message, /no longer open/)

  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('reply requests are refused when the replyEnabled setting is off', async () => {
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, replyEnabled: false },
    results: REPLY_RESULTS
  })
  worker = await mountWorker(main, { host })

  const added = (await worker.request('inbox.add', {
    title: 'Question',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_7'
  })) as InboxSnapshot
  assert.equal(added.replyEnabled, false)

  const target = (await worker.request('inbox.replyTarget', { id: added.notes[0].id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.match(target.message, /turned off/)

  const res = (await worker.request('inbox.reply', {
    id: added.notes[0].id,
    text: 'yes',
    terminalId: 'term_7'
  })) as ReplyResult
  assert.equal(res.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('refuses a reply when the note was re-pointed to another terminal after the preview', async () => {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: {
      ...REPLY_RESULTS,
      'terminal.list': {
        terminals: [
          { id: 'term_7', title: 'claude' },
          { id: 'term_other', title: 'shell' }
        ],
        truncated: false
      }
    }
  })
  worker = await mountWorker(main, { host })

  const added = (await worker.request('inbox.add', {
    dedupeKey: 'deploy-approval',
    title: 'Deploy to staging?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_7'
  })) as InboxSnapshot
  const note = added.notes[0]
  const preview = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(preview.terminalId, 'term_7')

  const rebound = (await worker.request('inbox.add', {
    dedupeKey: 'deploy-approval',
    title: 'Deploy to staging?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_other'
  })) as InboxSnapshot
  assert.equal(rebound.notes.find((n) => n.id === note.id)?.terminalId, 'term_other')

  const res = (await worker.request('inbox.reply', {
    id: note.id,
    text: 'yes',
    terminalId: 'term_7'
  })) as ReplyResult
  assert.equal(res.ok, false)
  assert.match(res.message, /destination of this note changed/)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

// A stand-in `orca` CLI, reached through the ORCA_CLI_COMMAND override the bridge already honors.
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify(args) + '\\n')
const out = (v) => process.stdout.write(JSON.stringify(v))
const has = (x) => args.includes(x)
if (args[0] === 'worktree' && args[1] === 'ps' && !has('--environment')) {
  out({ ok: true, result: { worktrees: [], hostScope: { omittedHostSelectors: [{ hostId: 'runtime:dev-box', selector: '--environment dev-box' }] } } })
} else if (args[0] === 'worktree' && args[1] === 'ps') {
  out({ ok: true, result: { worktrees: [{ worktreeId: 'repo-2::/home/dev/work/app', repoId: 'repo-2', repo: 'app', displayName: 'app', path: '/home/dev/work/app', branch: 'feat/x', hostId: 'local', address: { environment: 'dev-box', worktree: 'id:repo-2::/home/dev/work/app' } }] } })
} else if (args[0] === 'terminal' && args[1] === 'show') {
  const handle = args[args.indexOf('--terminal') + 1]
  if (handle === 'term_remote' || handle === 'term_readonly') {
    out({ ok: true, result: { terminal: { handle, title: 'claude', writable: handle === 'term_remote' } } })
  } else if (handle === 'term_unreachable') {
    out({ ok: false, error: { code: 'runtime_unavailable', message: 'dev-box did not answer; terminal_not_found is not confirmed' } })
    process.exit(1)
  } else {
    out({ ok: false, error: { code: 'terminal_handle_stale', message: 'terminal_handle_stale' } })
    process.exit(1)
  }
} else if (args[0] === 'terminal' && args[1] === 'list' && process.env.FAKE_ORCA_TERMINALS) {
  out({ ok: true, result: { terminals: JSON.parse(process.env.FAKE_ORCA_TERMINALS), truncated: false } })
} else if (args[0] === 'agent' && args[1] === 'list' && process.env.FAKE_ORCA_AGENTS) {
  out({ ok: true, result: { agents: JSON.parse(process.env.FAKE_ORCA_AGENTS), truncated: false } })
} else if (args[0] === 'terminal' && args[1] === 'send') {
  const delay = Number(process.env.FAKE_ORCA_SEND_DELAY_MS || 0)
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
  out({ ok: true, result: { send: { handle: args[args.indexOf('--terminal') + 1], accepted: true } } })
} else {
  out({ ok: true, result: {} })
}
`

async function withFakeOrca(
  run: (logFile: string) => Promise<void>,
  sendDelayMs = 0
): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-fake-orca-'))
  const bin = path.join(dir, 'orca')
  const logFile = path.join(dir, 'calls.jsonl')
  await fs.writeFile(bin, FAKE_ORCA, { mode: 0o755 })
  await fs.writeFile(logFile, '')
  const prevCli = process.env.ORCA_CLI_COMMAND
  const prevLog = process.env.FAKE_ORCA_LOG
  process.env.ORCA_CLI_COMMAND = bin
  process.env.FAKE_ORCA_LOG = logFile
  process.env.FAKE_ORCA_SEND_DELAY_MS = String(sendDelayMs)
  try {
    await run(logFile)
  } finally {
    if (prevCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCli
    if (prevLog === undefined) delete process.env.FAKE_ORCA_LOG
    else process.env.FAKE_ORCA_LOG = prevLog
    delete process.env.FAKE_ORCA_SEND_DELAY_MS
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function readCalls(logFile: string): Promise<string[][]> {
  const raw = await fs.readFile(logFile, 'utf8')
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
}

test('replies to a paired-environment terminal through orca terminal send --environment', async () => {
  await withFakeOrca(async (logFile) => {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, discoverPairedEnvironments: true },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    const added = (await worker.request('inbox.add', {
      dedupeKey: 'review',
      title: 'Review the plan?',
      workspacePath: '/home/dev/work/app',
      terminalId: 'term_remote'
    })) as InboxSnapshot
    const note = added.notes[0]

    const target = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
    assert.equal(target.ok, true)
    assert.equal(target.route, 'paired')
    assert.equal(target.environment, 'dev-box')
    assert.equal(target.message, 'app · claude (term_remote) · dev-box')

    const res = (await worker.request('inbox.reply', {
      id: note.id,
      text: 'looks good',
      terminalId: 'term_remote',
      environment: 'dev-box'
    })) as ReplyResult
    assert.equal(res.ok, true)

    const sends = (await readCalls(logFile)).filter((a) => a[0] === 'terminal' && a[1] === 'send')
    assert.deepEqual(sends, [
      [
        'terminal', 'send', '--environment', 'dev-box', '--terminal', 'term_remote',
        '--text', `[AI Inbox reply key=review id=${note.id}] looks good${HINT(note.id)}`, '--enter', '--json'
      ]
    ])
    assert.equal(host.callsOf('terminal.sendText').length, 0)

    // A preview taken as local does not authorize a send to the paired environment.
    const mismatch = (await worker.request('inbox.reply', {
      id: note.id,
      text: 'again',
      terminalId: 'term_remote'
    })) as ReplyResult
    assert.equal(mismatch.ok, false)
  })
})

test('refuses paired replies when the terminal is gone or does not accept input', async () => {
  await withFakeOrca(async (logFile) => {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, discoverPairedEnvironments: true },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    for (const [terminalId, pattern] of [
      ['term_gone', /not found on dev-box/],
      ['term_readonly', /does not accept input/]
    ] as const) {
      const added = (await worker.request('inbox.add', {
        title: `Question for ${terminalId}`,
        workspacePath: '/home/dev/work/app',
        terminalId
      })) as InboxSnapshot
      const note = added.notes.find((n) => n.terminalId === terminalId)
      assert.ok(note)

      const target = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
      assert.equal(target.ok, false)
      assert.match(target.message, pattern)

      const res = (await worker.request('inbox.reply', {
        id: note.id,
        text: 'hi',
        terminalId,
        environment: 'dev-box'
      })) as ReplyResult
      assert.equal(res.ok, false)
      assert.match(res.message, pattern)
    }

    const sends = (await readCalls(logFile)).filter((a) => a[0] === 'terminal' && a[1] === 'send')
    assert.deepEqual(sends, [])
  })
})

test('a second reply to the same note is refused while the first is still being sent', async () => {
  await withFakeOrca(async (logFile) => {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, discoverPairedEnvironments: true },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    worker = await mountWorker(main, { host })

    const added = (await worker.request('inbox.add', {
      title: 'Review the plan?',
      workspacePath: '/home/dev/work/app',
      terminalId: 'term_remote'
    })) as InboxSnapshot
    const note = added.notes[0]
    const input = { id: note.id, text: 'go', terminalId: 'term_remote', environment: 'dev-box' }

    const [first, second] = (await Promise.all([
      worker.request('inbox.reply', input),
      worker.request('inbox.reply', input)
    ])) as ReplyResult[]

    assert.equal(first.ok, true)
    assert.equal(second.ok, false)
    assert.match(second.message, /still being sent/)
    const sends = (await readCalls(logFile)).filter((a) => a[0] === 'terminal' && a[1] === 'send')
    assert.equal(sends.length, 1)
  }, 400)
})

test('a local note with no matching workspace is shown as unverified and still sent to its own terminal', async () => {
  const host = mockHost({ settings: REPLY_SETTINGS, results: REPLY_RESULTS })
  worker = await mountWorker(main, { host })

  const added = (await worker.request('inbox.add', {
    title: 'Question from an unknown folder',
    terminalId: 'term_loose'
  })) as InboxSnapshot
  const note = added.notes[0]

  const target = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(target.ok, true)
  assert.equal(target.route, 'local')
  assert.equal(target.verified, false)
  assert.equal(target.message, 'unknown workspace · term_loose · local')

  const res = (await worker.request('inbox.reply', {
    id: note.id,
    text: 'ok',
    terminalId: 'term_loose'
  })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    { terminalId: 'term_loose', text: `[AI Inbox reply id=${note.id}] ok${HINT(note.id)}`, enter: true }
  ])
})

test('an AI reply line in the inbox file joins the thread, marks the note unread and notifies once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-thread-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const line = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`
  try {
    // The reply is in the file before its note: it waits for the note instead of being dropped.
    await fs.writeFile(file, line({ type: 'reply', id: 'reply_ai_1', key: 'deploy', text: 'Deployed.\n```\nok\n```', at: 300, agent: 'claude' }))
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false, notifyOnPriority: 'blocker' },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    const before = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(before.notes.length, 0)

    await fs.appendFile(file, line({ key: 'deploy', title: 'Deploy?', level: 'info', read: true, createdAt: 100 }))
    const synced = (await worker.request('inbox.sync')) as InboxSnapshot
    const note = synced.notes[0]
    assert.equal(synced.notes.length, 1)
    assert.equal(note.read, false)
    assert.deepEqual([note.level, note.title], ['info', 'Deploy?'])
    assert.deepEqual(note.replies, [{ id: 'reply_ai_1', from: 'ai', at: 300, text: 'Deployed.\n```\nok\n```', by: 'claude' }])
    // An info note is below the "blocker" threshold, but an answer to the user still notifies.
    assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'Reply: Deploy?', body: 'Deployed. ``` ok ```' }])

    await worker.request('inbox.setRead', { id: note.id, read: true })
    await worker.request('inbox.setArchived', { id: note.id, archived: true })
    const resynced = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(resynced.notes[0].read, true)
    assert.equal(resynced.notes[0].archived, true)
    assert.equal(resynced.notes[0].replies?.length, 1)
    assert.equal(host.callsOf('notifications.show').length, 1)

    // A new answer brings the archived note back, unread.
    await fs.appendFile(file, line({ type: 'reply', id: 'reply_ai_2', noteId: note.id, text: 'Also done', at: 400 }))
    const answered = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(answered.notes[0].archived, false)
    assert.equal(answered.notes[0].read, false)
    assert.deepEqual(answered.notes[0].replies?.map((r) => r.id), ['reply_ai_1', 'reply_ai_2'])
    assert.equal(host.callsOf('notifications.show').length, 2)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a user reply and the AI answer share the thread in order, and notifications stay off when turned off', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-thread-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  try {
    await fs.writeFile(file, '')
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false, notifyOnPriority: 'none' },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    const added = (await worker.request('inbox.add', {
      title: 'Which DB?',
      workspacePath: '/home/dev/work/api',
      terminalId: 'term_7'
    })) as InboxSnapshot
    const note = added.notes[0]
    const sent = (await worker.request('inbox.reply', { id: note.id, text: 'Postgres', terminalId: 'term_7' })) as ReplyResult
    assert.equal(sent.ok, true)
    assert.equal(host.callsOf('terminal.sendText').length, 1)

    await fs.appendFile(file, `${JSON.stringify({ type: 'reply', id: 'reply_ai', noteId: note.id, text: 'Switched to Postgres', at: Date.now() + 1000 })}\n`)
    const synced = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.deepEqual(
      synced.notes[0].replies?.map((r) => [r.from, r.text]),
      [['user', 'Postgres'], ['ai', 'Switched to Postgres']]
    )
    assert.equal(synced.notes[0].read, false)
    assert.equal(host.callsOf('notifications.show').length, 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0))
    })
  })
}

test('POST /replies on the worker appends an AI reply, marks unread and notifies; unknown notes get 404 and a token is required', async () => {
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret', notifyOnPriority: 'warn' },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', { dedupeKey: 'q1', title: 'Question', level: 'info' })) as InboxSnapshot
  const note = added.notes[0]
  await worker.request('inbox.setRead', { id: note.id, read: true })

  const post = (body: unknown, token = 's3cret') =>
    fetch(`http://127.0.0.1:${port}/replies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })

  assert.equal((await post({ noteId: note.id, text: 'hi' }, '')).status, 401)
  assert.equal((await post({ noteId: 'note_missing', text: 'hi' })).status, 404)
  assert.equal(host.callsOf('notifications.show').length, 0)

  const res = await post({ id: 'reply_http', key: 'q1', text: '**Answer**', agent: 'codex' })
  assert.equal(res.status, 201)
  const snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  const after = snap.notes.find((n) => n.id === note.id)
  assert.equal(after?.read, false)
  assert.equal(after?.replies?.[0].from, 'ai')
  assert.equal(after?.replies?.[0].by, 'codex')
  assert.equal(host.callsOf('notifications.show').length, 1)

  assert.equal((await post({ id: 'reply_http', key: 'q1', text: '**Answer**' })).status, 200)
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('an AI answer that arrives through peer sync (POST /sync) marks the note unread and notifies', async () => {
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret' },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', { dedupeKey: 'q2', title: 'Question', level: 'info' })) as InboxSnapshot
  const note = added.notes[0]
  const read = (await worker.request('inbox.setRead', { id: note.id, read: true })) as InboxSnapshot
  const local = read.notes[0]

  const peerNote = {
    ...local,
    read: false,
    updatedAt: local.updatedAt + 1000,
    replies: [{ id: 'reply_peer', from: 'ai', at: local.updatedAt + 500, text: 'Answered on the other desktop' }]
  }
  const res = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [peerNote], deleted: {} })
  })
  assert.equal(res.status, 200)
  const snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.equal(snap.notes[0].read, false)
  assert.equal(snap.notes[0].replies?.[0].id, 'reply_peer')
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'Reply: Question', body: 'Answered on the other desktop' }])
})

test('a note from a sync peer is announced only when it was not opened there', async () => {
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret' },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  await worker.request('inbox.snapshot')
  const base = { body: 'b', level: 'warn', source: 'http', read: false, createdAt: 1000, updatedAt: 1000 }
  const res = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [{ ...base, id: 'new', title: 'New' }, { ...base, id: 'opened', title: 'Opened', openedAt: 2000 }], deleted: {} })
  })
  assert.equal(res.status, 200)
  const snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.deepEqual([snap.notes.length, snap.unreadCount], [2, 1])
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'New', body: 'b' }])
})

const replyMarker = (obj: Record<string, unknown>) => `[[ORCA_NOTE:${JSON.stringify({ type: 'reply', ...obj })}]]`

test('an AI answer printed as a marker is taken when its agent changes state: once, unread, one notification', async () => {
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, autoCaptureAgentAlerts: false, scanTerminalMarkers: true },
    results: {
      ...REPLY_RESULTS,
      'notifications.show': { delivered: true },
      'terminal.read': {
        lines: ['working...', replyMarker({ id: 'reply_evt', key: 'evt', text: 'Answered from the terminal', at: 300 })],
        truncated: false
      }
    }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', { dedupeKey: 'evt', title: 'Ask', terminalId: 'term_7' })) as InboxSnapshot
  await worker.request('inbox.setRead', { id: added.notes[0].id, read: true })

  const event = { workspaceId: 'repo-1::/home/dev/work/api', paneKey: 'tab-1:pane-1', terminalId: 'term_7', title: 'Claude', receivedAt: 1764400000000 }
  await worker.emit('agent.status.changed', { ...event, state: 'waiting' })
  let snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.equal(snap.notes.length, 1)
  assert.equal(snap.notes[0].read, false)
  assert.deepEqual(snap.notes[0].replies?.map((r) => [r.id, r.from]), [['reply_evt', 'ai']])
  assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'Reply: Ask', body: 'Answered from the terminal' }])

  // The same terminal output read again on the next state change adds nothing and keeps Mark read.
  await worker.request('inbox.setRead', { id: snap.notes[0].id, read: true })
  await worker.emit('agent.status.changed', { ...event, state: 'blocked' })
  snap = (await worker.request('inbox.snapshot')) as InboxSnapshot
  assert.equal(snap.notes[0].replies?.length, 1)
  assert.equal(snap.notes[0].read, true)
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('an AI answer printed as a marker is taken by the periodic terminal scan: once, unread, one notification', async () => {
  const long = `Answer ${'x'.repeat(300)}`
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, scanTerminalMarkers: true },
    results: {
      ...REPLY_RESULTS,
      'notifications.show': { delivered: true },
      'workspace.readContext': { workspaceId: 'repo-1::/home/dev/work/api', branch: 'main', displayName: 'api', terminals: [{ id: 'term_7', title: 'claude' }] },
      'terminal.read': { lines: [replyMarker({ id: 'reply_scan', key: 'scan', text: long, at: 300 })], truncated: false }
    }
  })
  worker = await mountWorker(main, { host })
  // Let the start-up sync finish first; it scans the same terminal before the note exists.
  await worker.request('inbox.sync')
  const added = (await worker.request('inbox.add', { dedupeKey: 'scan', title: 'Ask', terminalId: 'term_7' })) as InboxSnapshot
  await worker.request('inbox.setRead', { id: added.notes[0].id, read: true })

  let snap = (await worker.request('inbox.sync')) as InboxSnapshot
  assert.equal(snap.notes[0].read, false)
  assert.equal(snap.notes[0].replies?.[0].id, 'reply_scan')
  const shown = host.callsOf('notifications.show') as { title: string; body: string }[]
  assert.equal(shown.length, 1)
  // The notification carries the start of the answer, cut to 200 characters.
  assert.equal(shown[0].body.length, 200)
  assert.ok(shown[0].body.startsWith('Answer xxx') && shown[0].body.endsWith('…'))

  await worker.request('inbox.setRead', { id: snap.notes[0].id, read: true })
  snap = (await worker.request('inbox.sync')) as InboxSnapshot
  assert.equal(snap.notes[0].replies?.length, 1)
  assert.equal(snap.notes[0].read, true)
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('an AI answer pulled from a sync peer marks the note unread and notifies once', async () => {
  // A stand-in peer that answers each sync with what it was sent, plus an agent answer on the first note.
  const peer = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw) as { notes: Record<string, unknown>[] }
      const notes = body.notes.map((n, i) =>
        i === 0
          ? { ...n, read: false, updatedAt: Number(n.updatedAt) + 1000, replies: [{ id: 'reply_peer', from: 'ai', at: Number(n.updatedAt) + 500, text: 'Answered over there' }] }
          : n
      )
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, notes, deleted: {} }))
    })
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()))
  const addr = peer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, syncPeers: `http://127.0.0.1:${port}` },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    const added = (await worker.request('inbox.add', { dedupeKey: 'peer', title: 'Ask', level: 'info' })) as InboxSnapshot
    await worker.request('inbox.setRead', { id: added.notes[0].id, read: true })
    const before = host.callsOf('notifications.show').length

    const snap = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(snap.notes[0].read, false)
    assert.deepEqual(snap.notes[0].replies?.map((r) => r.id), ['reply_peer'])
    assert.deepEqual(host.callsOf('notifications.show').slice(before), [{ title: 'Reply: Ask', body: 'Answered over there' }])
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})

test('in a full thread, an answer dated in the future does not push the user\'s next reply out', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-thread-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const now = Date.now()
  const replies = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, from: 'ai', at: now - 100_000 + i, text: `n${i}` }))
  try {
    await fs.writeFile(file, '')
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false },
      storage: {
        [STORAGE_KEY_NOTES]: [
          {
            id: 'note_full',
            title: 'Long talk',
            body: '',
            level: 'info',
            source: 'manual',
            workspacePath: '/home/dev/work/api',
            terminalId: 'term_7',
            tags: [],
            pinned: false,
            read: true,
            archived: false,
            createdAt: now - 200_000,
            updatedAt: now - 200_000,
            replies
          }
        ]
      },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    await worker.request('inbox.sync')

    // The agent's clock is a day ahead.
    await fs.appendFile(file, `${JSON.stringify({ type: 'reply', id: 'r_future', noteId: 'note_full', text: 'ahead', at: now + 86_400_000 })}\n`)
    const synced = (await worker.request('inbox.sync')) as InboxSnapshot
    const future = synced.notes[0].replies?.at(-1)
    assert.equal(future?.id, 'r_future')
    assert.ok((future?.at ?? 0) <= Date.now() + 1000, 'a time far ahead is taken as now')

    // A few minutes ahead is within what is trusted, so it keeps its time; the user's reply still goes after it.
    await fs.appendFile(file, `${JSON.stringify({ type: 'reply', id: 'r_ahead', noteId: 'note_full', text: 'slightly ahead', at: Date.now() + 4 * 60_000 })}\n`)
    await worker.request('inbox.sync')

    const sent = (await worker.request('inbox.reply', { id: 'note_full', text: 'and now me', terminalId: 'term_7' })) as ReplyResult
    assert.equal(sent.ok, true)
    const thread = sent.snapshot?.notes[0].replies ?? []
    assert.equal(thread.length, 100)
    assert.deepEqual(thread.slice(-3).map((r) => [r.id, r.from]), [['r_future', 'ai'], ['r_ahead', 'ai'], [thread.at(-1)?.id, 'user']])
    assert.equal(thread.at(-1)?.text, 'and now me')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function sentTo(host: ReturnType<typeof mockHost>): string[] {
  return host.callsOf('terminal.sendText').map((c) => (c as { terminalId: string }).terminalId)
}

/** Paths of fields set to undefined, which Orca refuses as not plain JSON. */
function undefinedFields(value: unknown, at = ''): string[] {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([k, v]) => (v === undefined ? [`${at}${k}`] : undefinedFields(v, `${at}${k}.`)))
}

/** A local note whose terminal `term_old` has closed; `open` is what is open in its workspace now. */
async function closedTerminalNote(
  open: { id: string; title?: string }[],
  agents: string[],
  terminalTitle?: string
): Promise<{ host: ReturnType<typeof mockHost>; note: InboxSnapshot['notes'][number] }> {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: {
      ...REPLY_RESULTS,
      'terminal.list': { terminals: open, truncated: false },
      'agents.list': {
        agents: agents.map((terminalId) => ({ terminalId, title: null, agent: 'claude', state: 'done', stateStartedAt: 1 }))
      }
    }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', {
    dedupeKey: 'lead-question',
    title: 'Which plan?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_old',
    ...(terminalTitle ? { terminalTitle } : {})
  })) as InboxSnapshot
  return { host, note: added.notes[0] }
}

test('a reply to a closed terminal waits for the person to pick one, offers the same title first, and moves the note there', async () => {
  const { host, note } = await closedTerminalNote(
    [{ id: 'term_shell', title: 'zsh' }, { id: 'term_new', title: 'lead' }],
    ['term_shell'],
    'lead'
  )

  const target = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.deepEqual(target, {
    ok: false,
    route: 'local',
    terminalId: 'term_old',
    workspaceName: 'api',
    message: 'Terminal term_old is no longer open in api. Choose the terminal in api · local to reply to:',
    choices: [{ terminalId: 'term_new', title: 'lead' }, { terminalId: 'term_shell', title: 'zsh' }],
    suggested: 'term_new'
  })

  // The suggestion is not sent to until the person picks it.
  for (const terminalId of ['term_new', 'term_old']) {
    const unpicked = (await worker!.request('inbox.reply', { id: note.id, text: 'plan B', terminalId })) as ReplyResult
    assert.equal(unpicked.ok, false, terminalId)
    assert.match(unpicked.message, /Choose the terminal/)
  }
  assert.equal(host.callsOf('terminal.sendText').length, 0)

  const res = (await worker!.request('inbox.reply', { id: note.id, text: 'plan B', terminalId: 'term_new', chosen: true })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(sentTo(host), ['term_new'])
  const moved = res.snapshot?.notes.find((n) => n.id === note.id)
  assert.deepEqual([moved?.terminalId, moved?.terminalTitle, moved?.movedFrom], ['term_new', 'lead', 'term_old'])

  // From now on the note's own terminal is the new one, so nothing is asked.
  const again = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.deepEqual([again.ok, again.terminalId, again.choices, again.notice], [true, 'term_new', undefined, undefined])
})

test('a closed terminal with two terminals of its title suggests none, and sends only to a terminal picked from those open', async () => {
  const { host, note } = await closedTerminalNote(
    [{ id: 'term_a', title: 'lead' }, { id: 'term_b', title: 'lead' }, { id: 'term_c', title: 'other' }],
    ['term_a', 'term_b', 'term_c'],
    'lead'
  )

  const target = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.equal(target.suggested, undefined)
  assert.deepEqual(target.choices?.map((c) => c.terminalId), ['term_a', 'term_b', 'term_c'])

  // A pick that is not open there is refused.
  const outside = (await worker!.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_zzz', chosen: true })) as ReplyResult
  assert.equal(outside.ok, false)
  const unpicked = (await worker!.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_b' })) as ReplyResult
  assert.equal(unpicked.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)

  const res = (await worker!.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_b', chosen: true })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(sentTo(host), ['term_b'])
  assert.equal(res.snapshot?.notes.find((n) => n.id === note.id)?.terminalId, 'term_b')
})

test('a closed terminal never offers or sends to a terminal whose handle is not valid', async () => {
  const { host, note } = await closedTerminalNote(
    [{ id: 'bad handle', title: 'lead' }, { id: 'term_a', title: 'other' }],
    ['bad handle', 'term_a'],
    'lead'
  )

  const target = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.deepEqual(target.choices?.map((c) => c.terminalId), ['term_a'])
  assert.equal(target.suggested, 'term_a')

  // Refused before the workspace's terminals are listed again.
  const listed = host.callsOf('terminal.list').length
  const res = (await worker!.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'bad handle', chosen: true })) as ReplyResult
  assert.equal(res.ok, false)
  assert.equal(host.callsOf('terminal.list').length, listed)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('a closed terminal with nothing else open says so and sends nothing', async () => {
  const { host, note } = await closedTerminalNote([], [], 'lead')

  const target = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.deepEqual(target, {
    ok: false,
    route: 'local',
    terminalId: 'term_old',
    workspaceName: 'api',
    message: 'Terminal term_old is no longer open in api. No other terminal is open there to reply to.'
  })
  const res = (await worker!.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_old' })) as ReplyResult
  assert.equal(res.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('a note sent before titles were kept suggests the only agent terminal of its workspace', async () => {
  const { host, note } = await closedTerminalNote(
    [{ id: 'term_shell', title: 'zsh' }, { id: 'term_agent', title: 'lead' }],
    ['term_agent']
  )

  const target = (await worker!.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.equal(target.suggested, 'term_agent')
  assert.deepEqual(target.choices?.map((c) => c.terminalId), ['term_agent', 'term_shell'])

  const res = (await worker!.request('inbox.reply', { id: note.id, text: 'go', terminalId: 'term_agent', chosen: true })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(sentTo(host), ['term_agent'])
  const moved = res.snapshot?.notes.find((n) => n.id === note.id)
  assert.equal(moved?.terminalId, 'term_agent')
  assert.equal(moved?.terminalTitle, 'lead', 'the title is kept for the next replacement')
})

test('a picked terminal that closed before the reply was sent is not sent to', async () => {
  const open = [{ id: 'term_a', title: 'lead' }]
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: { ...REPLY_RESULTS, 'terminal.list': () => ({ terminals: [...open], truncated: false }), 'agents.list': { agents: [] } }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', {
    title: 'Which plan?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_old',
    terminalTitle: 'lead'
  })) as InboxSnapshot
  const id = added.notes[0].id
  const seen = (await worker.request('inbox.replyTarget', { id })) as ReplyTarget
  assert.equal(seen.suggested, 'term_a')

  open.splice(0, 1, { id: 'term_b', title: 'lead' })
  const res = (await worker.request('inbox.reply', { id, text: 'hi', terminalId: 'term_a', chosen: true })) as ReplyResult
  assert.equal(res.ok, false)
  assert.match(res.message, /Choose the terminal/)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('a note whose workspace is only a guess from its branch names that workspace and machine, and waits for a pick', async () => {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: {
      ...REPLY_RESULTS,
      'terminal.list': { terminals: [{ id: 'term_a', title: 'lead' }], truncated: false },
      'agents.list': { agents: [] }
    }
  })
  worker = await mountWorker(main, { host })
  // Sent from another machine's /home/dev/work/other on branch main; only this machine's api is on main.
  const added = (await worker.request('inbox.add', {
    title: 'Which plan?',
    hostId: 'dev-box',
    workspacePath: '/home/dev/work/other',
    branch: 'main',
    terminalId: 'term_old',
    terminalTitle: 'lead'
  })) as InboxSnapshot
  const id = added.notes[0].id

  const target = (await worker.request('inbox.replyTarget', { id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.match(target.message, /in api · local to reply to:$/)
  assert.deepEqual(target.choices, [{ terminalId: 'term_a', title: 'lead' }])
  const unpicked = (await worker.request('inbox.reply', { id, text: 'hi', terminalId: 'term_a' })) as ReplyResult
  assert.equal(unpicked.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('without the agent list, the person chooses instead of the worker guessing the agent terminal', async () => {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: {
      ...REPLY_RESULTS,
      'terminal.list': { terminals: [{ id: 'term_a', title: 'zsh' }, { id: 'term_b', title: 'lead' }], truncated: false },
      'agents.list': () => {
        throw new Error('agents.list failed')
      }
    }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', {
    title: 'Which plan?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_old'
  })) as InboxSnapshot

  const target = (await worker.request('inbox.replyTarget', { id: added.notes[0].id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.equal(target.suggested, undefined)
  assert.deepEqual(target.choices?.map((c) => c.terminalId), ['term_a', 'term_b'])
})

test('a newer line naming another terminal while a reply is sent keeps that terminal', async () => {
  const line = { dedupeKey: 'q', title: 'Which plan?', workspacePath: '/home/dev/work/api', terminalId: 'term_old', terminalTitle: 'lead' }
  let started!: () => void
  let deliver!: () => void
  const sending = new Promise<void>((resolve) => (started = resolve))
  const delivered = new Promise<void>((resolve) => (deliver = resolve))
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret' },
    results: {
      ...REPLY_RESULTS,
      'terminal.list': { terminals: [{ id: 'term_a', title: 'lead' }], truncated: false },
      'agents.list': { agents: [] },
      'terminal.sendText': async () => {
        started()
        await delivered
        return { accepted: true }
      }
    }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', line)) as InboxSnapshot
  const note = added.notes[0]

  const replying = worker.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_a', chosen: true }) as Promise<ReplyResult>
  await sending
  // The other desktop learns the sender's new terminal while this one is still delivering.
  const synced = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [{ ...note, body: 'new', terminalId: 'term_3', updatedAt: note.updatedAt + 1000 }], deleted: {} })
  })
  assert.equal(synced.status, 200)
  deliver()
  const res = await replying
  assert.equal(res.ok, true)
  assert.equal(res.snapshot?.notes.find((n) => n.id === note.id)?.terminalId, 'term_3')
})

for (const [change, moved] of [
  ['another terminal', { terminalId: 'term_3' }],
  ['another title for the same terminal', { terminalTitle: 'ops' }]
] as const) {
test(`a note re-pointed to ${change} while its terminal is being checked is not sent to the terminal checked before`, async () => {
  const line = { dedupeKey: 'q', title: 'Which plan?', workspacePath: '/home/dev/work/api', terminalId: 'term_old', terminalTitle: 'lead' }
  let lists = 0
  let checking!: () => void
  let answer!: () => void
  const checked = new Promise<void>((resolve) => (checking = resolve))
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret' },
    results: {
      ...REPLY_RESULTS,
      'terminal.list': async () => {
        lists += 1
        if (lists === 2) {
          checking()
          await answered
        }
        return { terminals: [{ id: 'term_a', title: 'lead' }], truncated: false }
      },
      'agents.list': { agents: [] }
    }
  })
  worker = await mountWorker(main, { host })
  const note = ((await worker.request('inbox.add', line)) as InboxSnapshot).notes[0]
  const seen = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
  assert.equal(seen.suggested, 'term_a')

  const replying = worker.request('inbox.reply', { id: note.id, text: 'hi', terminalId: 'term_a', chosen: true }) as Promise<ReplyResult>
  await checked
  const synced = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [{ ...note, ...moved, updatedAt: note.updatedAt + 1000 }], deleted: {} })
  })
  assert.equal(synced.status, 200)
  answer()
  const res = await replying
  assert.equal(res.ok, false)
  assert.match(res.message, /destination of this note changed/)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})
}

test('a note from another machine is not answered in this machine\'s directory of the same path', async () => {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: { ...REPLY_RESULTS, 'terminal.list': { terminals: [{ id: 'term_a', title: 'lead' }], truncated: false }, 'agents.list': { agents: [] } }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', {
    title: 'Which plan?',
    hostId: 'runtime:dev-box',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_old',
    terminalTitle: 'lead'
  })) as InboxSnapshot
  const id = added.notes[0].id

  const target = (await worker.request('inbox.replyTarget', { id })) as ReplyTarget
  assert.equal(target.ok, false)
  assert.deepEqual(target.choices, [{ terminalId: 'term_a', title: 'lead' }])
  const res = (await worker.request('inbox.reply', { id, text: 'hi', terminalId: 'term_a' })) as ReplyResult
  assert.equal(res.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('a closed terminal is not replaced while the workspace\'s terminal list is cut short', async () => {
  const host = mockHost({
    settings: REPLY_SETTINGS,
    results: {
      ...REPLY_RESULTS,
      'terminal.list': { terminals: [{ id: 'term_a', title: 'lead' }], truncated: true },
      'agents.list': { agents: [{ terminalId: 'term_a' }] }
    }
  })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', {
    title: 'Which plan?',
    workspacePath: '/home/dev/work/api',
    terminalId: 'term_old',
    terminalTitle: 'lead'
  })) as InboxSnapshot
  const id = added.notes[0].id

  const target = (await worker.request('inbox.replyTarget', { id })) as ReplyTarget
  assert.notEqual(target.terminalId, 'term_a')
  for (const chosen of [false, true]) {
    const res = (await worker.request('inbox.reply', { id, text: 'hi', terminalId: 'term_a', chosen })) as ReplyResult
    assert.equal(res.ok, false)
  }
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})

test('a paired terminal that cannot be checked is not replaced by another', async () => {
  await withFakeOrca(async (logFile) => {
    process.env.FAKE_ORCA_TERMINALS = JSON.stringify([{ handle: 'term_remote_new', title: 'lead', writable: true, tabId: 't', leafId: 'l' }])
    try {
      const host = mockHost({
        settings: { ...REPLY_SETTINGS, discoverPairedEnvironments: true },
        results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
      })
      worker = await mountWorker(main, { host })
      const added = (await worker.request('inbox.add', {
        title: 'Review?',
        workspacePath: '/home/dev/work/app',
        terminalId: 'term_unreachable',
        terminalTitle: 'lead'
      })) as InboxSnapshot
      const id = added.notes[0].id

      const target = (await worker.request('inbox.replyTarget', { id })) as ReplyTarget
      assert.equal(target.ok, false)
      assert.equal(target.choices, undefined)
      const res = (await worker.request('inbox.reply', { id, text: 'ok', terminalId: 'term_remote_new', environment: 'dev-box' })) as ReplyResult
      assert.equal(res.ok, false)
      const calls = await readCalls(logFile)
      assert.equal(calls.filter((a) => (a[0] === 'terminal' && (a[1] === 'list' || a[1] === 'send')) || a[0] === 'agent').length, 0)
    } finally {
      delete process.env.FAKE_ORCA_TERMINALS
    }
  })
})

test('a note whose terminal cannot be checked answers in plain JSON, with no undefined fields', async () => {
  const host = mockHost({ settings: REPLY_SETTINGS, results: { ...REPLY_RESULTS, 'workspace.list': { workspaces: [], truncated: false } } })
  worker = await mountWorker(main, { host })
  const added = (await worker.request('inbox.add', { title: 'Somewhere else', terminalId: 'term_9' })) as InboxSnapshot

  const target = (await worker.request('inbox.replyTarget', { id: added.notes[0].id })) as ReplyTarget
  assert.deepEqual(undefinedFields(target), [])
  assert.equal(target.verified, false)
  const res = (await worker.request('inbox.reply', { id: added.notes[0].id, text: 'hi', terminalId: 'term_9' })) as ReplyResult
  assert.deepEqual(undefinedFields(res), [])
})

test('a paired note whose terminal closed suggests the terminal with the same title there, and sends only once it is picked', async () => {
  await withFakeOrca(async (logFile) => {
    process.env.FAKE_ORCA_TERMINALS = JSON.stringify([
      { handle: 'term_shell', title: 'zsh', writable: true, tabId: 't1', leafId: 'l1' },
      { handle: 'term_remote_new', title: 'lead', writable: true, tabId: 't2', leafId: 'l2' }
    ])
    process.env.FAKE_ORCA_AGENTS = JSON.stringify([{ kind: 'terminal', paneKey: 't2:l2', agent: 'claude' }])
    try {
      const host = mockHost({
        settings: { ...REPLY_SETTINGS, discoverPairedEnvironments: true },
        results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
      })
      worker = await mountWorker(main, { host })
      const added = (await worker.request('inbox.add', {
        title: 'Review?',
        workspacePath: '/home/dev/work/app',
        terminalId: 'term_gone',
        terminalTitle: 'lead'
      })) as InboxSnapshot
      const note = added.notes[0]

      const target = (await worker.request('inbox.replyTarget', { id: note.id })) as ReplyTarget
      assert.equal(target.ok, false)
      assert.equal(target.environment, 'dev-box')
      assert.equal(target.suggested, 'term_remote_new')
      assert.match(target.message, /^Terminal not found on dev-box .* Choose the terminal in app · dev-box to reply to:$/)

      const send = { id: note.id, text: 'ok', terminalId: 'term_remote_new', environment: 'dev-box' }
      const unpicked = (await worker.request('inbox.reply', send)) as ReplyResult
      assert.equal(unpicked.ok, false)
      assert.equal((await readCalls(logFile)).filter((a) => a[0] === 'terminal' && a[1] === 'send').length, 0)
      const res = (await worker.request('inbox.reply', { ...send, chosen: true })) as ReplyResult
      assert.equal(res.ok, true)
      const calls = await readCalls(logFile)
      assert.ok(calls.some((a) => a.join(' ') === 'terminal list --environment dev-box --worktree id:repo-2::/home/dev/work/app --limit 50 --json'))
      const sends = calls.filter((a) => a[0] === 'terminal' && a[1] === 'send')
      assert.deepEqual(sends.map((a) => a[a.indexOf('--terminal') + 1]), ['term_remote_new'])
      assert.equal(res.snapshot?.notes[0].terminalId, 'term_remote_new')
    } finally {
      delete process.env.FAKE_ORCA_TERMINALS
      delete process.env.FAKE_ORCA_AGENTS
    }
  })
})

const RULE_ROW = '─'.repeat(80)
const LOGO_ROWS = ['      ▄▀▀▄', '     ▀▀▀▀▀▀', '    ▀▀▀▀▀▀▀▀', '   ▄▀▀    ▀▀▄']
const SCREENS = {
  signingIn: [...LOGO_ROWS, 'Welcome to the Antigravity CLI. You are currently not signed in.', '⣷  Signing in...'],
  gitAccess: [
    'Read /srv/work/a-long-directory-name/that-the-terminal-breaks/cloudfl',
    'are-deploy/.git',
    '',
    'Allow access to this file?',
    '> 1. Yes, allow access',
    '  2. No, deny access',
    '↑/↓ Navigate',
    'esc to cancel                                 auto · Gemini Carbon · high'
  ],
  codexWorking: [
    '• Working (3m 11s • esc to interrupt)',
    '  └ Tip: Use /hooks to view and manage lifecycle hooks.',
    '› Ask Codex to do anything',
    'GPT-6.3-Astra medium · /repo'
  ],
  weeklyLimit: [
    "  ⎿  You've hit your weekly limit · resets 1pm (Asia/Tokyo)",
    '▔'.repeat(80),
    'What do you want to do?',
    '❯ 1. Stop and wait for limit to reset',
    '  2. Wait here, then continue automatically at 1pm',
    '  3. Switch to usage credits',
    'enter to confirm · esc to cancel'
  ],
  bash: [
    RULE_ROW,
    ' Bash command',
    '',
    '   git push origin main',
    '   Push the branch',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    ' esc to cancel · Tab to amend'
  ],
  edit: [
    RULE_ROW,
    ' Edit file',
    ' src/app.ts',
    '╌'.repeat(80),
    ' 1 -const a = 1',
    ' 1 +const a = 2',
    '╌'.repeat(80),
    ' Do you want to make this edit to app.ts?',
    ' ❯ 1. Yes',
    '   2. No'
  ],
  codexRun: [
    '  Would you like to run the following command?',
    '',
    '  $ rm -rf /repo/build',
    '    /repo/dist',
    '',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    '  Press enter to confirm or esc to cancel'
  ],
  trust: ['Quick safety check: Is this a project you created?', '❯ No, exit', '  Yes', 'enter to confirm · esc to cancel'],
  inputBox: ['Do you want to proceed?', '  1. Yes', RULE_ROW, '❯', RULE_ROW, '⏵⏵ auto mode on (shift+tab to cycle)'],
  odd: ['▀▄▀▄', 'Tip: try /help', 'some output nobody can classify']
}

async function alertWorker(lines: string[], agent: string | null = null, settings = {}) {
  const screen = { lines, truncated: false }
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, scanTerminalMarkers: false, notifyOnPriority: 'warn', ...settings },
    results: {
      ...REPLY_RESULTS,
      'agents.list': { agents: [{ terminalId: 'term_5', title: null, agent, state: 'waiting', stateStartedAt: 1 }] },
      'terminal.read': screen,
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })
  worker = await mountWorker(main, { host })
  const emit = (state: 'working' | 'blocked' | 'waiting' | 'done', extra = {}) =>
    worker!.emit('agent.status.changed', {
      workspaceId: 'repo-1::/home/dev/work/api',
      workspaceListId: 'repo-1::/home/dev/work/api',
      paneKey: 'tab-1:pane-1',
      terminalId: 'term_5',
      title: 'Terminal 5',
      state,
      receivedAt: Date.now(),
      ...extra
    })
  const notes = async () => ((await worker!.request('inbox.snapshot')) as InboxSnapshot).notes
  return { host, screen, emit, notes }
}

for (const [name, agent, title, body, level] of [
  ['gitAccess', 'antigravity', 'api の Gemini: ファイルの読み書きの許可待ち', 'ファイルの読み書きの許可を求めている: /srv/work/a-long-directory-name/that-the-terminal-breaks/cloudflare-deploy/.git', 'blocker'],
  ['weeklyLimit', 'claude', 'api の Claude: 週の上限で止まった', '週の上限で止まった（1pm に戻る）。/restart で別のアカウントへ', 'blocker'],
  ['bash', null, 'api の エージェント: コマンドの実行の許可待ち', 'コマンドの実行の許可を求めている: git push origin main ⏎ Push the branch', 'blocker'],
  ['edit', 'claude', 'api の Claude: ファイルの書き込みの許可待ち', 'ファイルの書き込みの許可を求めている: src/app.ts', 'blocker'],
  ['codexRun', null, 'api の Codex: コマンドの実行の許可待ち', 'コマンドの実行の許可を求めている: rm -rf /repo/build ⏎ /repo/dist', 'blocker'],
  ['trust', 'claude', 'api の Claude: 止まっている', 'api の Claude が止まっている。端末を見て', 'warn']
] as const) {
  test(`an agent stopped at the "${name}" screen gives one readable line, not a piece of the screen`, async () => {
    const { host, emit, notes } = await alertWorker(SCREENS[name], agent)
    await emit('waiting')
    const all = await notes()
    assert.deepEqual(all.map((n) => [n.title, n.body, n.level]), [[title, body, level]])
    assert.equal(host.callsOf('notifications.show').length, 1)
  })
}

for (const name of ['signingIn', 'codexWorking', 'inputBox', 'odd'] as const) {
  test(`the "${name}" screen adds nothing to the inbox when the agent is reported as stopped`, async () => {
    const { emit, notes } = await alertWorker(SCREENS[name])
    await emit('blocked')
    await emit('waiting')
    assert.deepEqual(await notes(), [])
  })
}

test('nothing is told about a stopped or finished agent when its setting is off', async () => {
  const { emit, notes } = await alertWorker(SCREENS.bash, 'claude', { autoCaptureAgentAlerts: false, captureDoneAlerts: false })
  await emit('blocked')
  await emit('waiting')
  await emit('done')
  assert.deepEqual(await notes(), [])
})

test('an agent whose screen cannot be read is still reported, by name only', async () => {
  const { emit, notes } = await alertWorker([])
  await emit('blocked', { terminalId: undefined })
  assert.deepEqual((await notes()).map((n) => [n.body, n.level]), [['api の エージェント が止まっている。端末を見て', 'blocker']])
})

test('a terminal a person named keeps its name in front', async () => {
  const { emit, notes } = await alertWorker(SCREENS.bash, 'claude')
  await emit('waiting', { title: 'release notes' })
  assert.equal((await notes())[0].title, 'release notes: コマンドの実行の許可待ち')
})

test('one terminal keeps one note: going back and forth adds none, and a new request reopens and announces it', async () => {
  const { host, screen, emit, notes } = await alertWorker(SCREENS.bash, 'claude')
  await emit('waiting')
  await emit('waiting')
  const [first] = await notes()
  await worker!.request('inbox.setArchived', { id: first.id, archived: true })

  await emit('working')
  await emit('waiting')
  assert.deepEqual((await notes()).map((n) => [n.id, n.archived]), [[first.id, true]])
  assert.equal(host.callsOf('notifications.show').length, 1)

  await emit('working')
  screen.lines = SCREENS.edit
  await emit('waiting')
  const after = await notes()
  assert.deepEqual(after.map((n) => [n.id, n.archived, n.read]), [[first.id, false, false]])
  assert.match(after[0].body, /src\/app\.ts$/)
  assert.equal(host.callsOf('notifications.show').length, 2)
})

const LIBRARY_MENU = ['Which library should the parser use?', '❯ 1. A', '  2. B', 'Enter to select · Esc to cancel']
const BASH_ROWS = (...rows: string[]) => [RULE_ROW, ' Bash command', '', ...rows, '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No']
const LONG_COMMAND = (last: string) => [RULE_ROW, ' Bash command', '', '   cd app &&', '   ls &&', `   ${last}`, '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No']

for (const [name, first, second] of [
  ['another menu', SCREENS.trust, LIBRARY_MENU],
  ['a command with one more row', BASH_ROWS('git status'), BASH_ROWS('git status', '', 'rm -rf data')],
  ['another command that is cut at the same place', LONG_COMMAND('ls'), LONG_COMMAND('rm -rf build')]
] as const) {
  test(`${name} right after the first was dealt with reopens the note`, async () => {
    const { host, screen, emit, notes } = await alertWorker([...first], 'claude')
    await emit('waiting')
    const [note] = await notes()
    await worker!.request('inbox.setArchived', { id: note.id, archived: true })

    await emit('working')
    screen.lines = [...first]
    await emit('waiting')
    assert.equal((await notes())[0].archived, true)

    await emit('working')
    screen.lines = [...second]
    await emit('waiting')
    assert.deepEqual((await notes()).map((n) => [n.id, n.body, n.archived, n.read]), [[note.id, name === 'a command with one more row' ? `${note.body} ⏎ rm -rf data` : note.body, false, false]])
    assert.equal(host.callsOf('notifications.show').length, 2)
  })
}

test('a different question is announced even while the note of the one before is unread', async () => {
  const { host, screen, emit, notes } = await alertWorker(SCREENS.trust, 'claude')
  await emit('waiting')
  await emit('working')
  await emit('waiting')
  assert.equal(host.callsOf('notifications.show').length, 1)
  await emit('working')
  screen.lines = LIBRARY_MENU
  await emit('waiting')
  assert.equal((await notes()).length, 1)
  assert.equal(host.callsOf('notifications.show').length, 2)
})

test('another edit of the same file is a new request, and output above the same dialog is not', async () => {
  const { host, screen, emit, notes } = await alertWorker(SCREENS.edit, 'claude')
  await emit('waiting')
  await worker!.request('inbox.setArchived', { id: (await notes())[0].id, archived: true })
  screen.lines = ['Running 2 agents (12s)', ...SCREENS.edit]
  await emit('waiting')
  await emit('working')
  await emit('waiting')
  assert.equal(host.callsOf('notifications.show').length, 1)
  await emit('working')
  screen.lines = SCREENS.edit.map((line) => line.replace('const a = 2', 'const a = 3'))
  await emit('waiting')
  assert.deepEqual((await notes()).map((n) => n.archived), [false])
  assert.equal(host.callsOf('notifications.show').length, 2)
})

test('an agent whose screen cannot be read is told again once the note was dealt with, but not while it is unread', async () => {
  const { host, emit, notes } = await alertWorker([])
  const stop = async () => {
    await emit('working', { terminalId: undefined })
    await emit('waiting', { terminalId: undefined })
  }
  await stop()
  await stop()
  assert.equal(host.callsOf('notifications.show').length, 1)
  await worker!.request('inbox.setRead', { id: (await notes())[0].id, read: true })
  await stop()
  assert.deepEqual((await notes()).map((n) => n.read), [false])
  assert.equal(host.callsOf('notifications.show').length, 2)
  const [{ id, updatedAt }] = await notes()
  await worker!.request('inbox.opened', { id, seenUpdatedAt: updatedAt, seenAnswerIds: [] })
  assert.deepEqual((await notes()).map(isSeen), [true])
  await stop()
  assert.deepEqual((await notes()).map(isSeen), [false], 'seen is dealt with too')
  assert.equal(host.callsOf('notifications.show').length, 3)
})

test('the same request long after the first one is a new request', async () => {
  const { emit, notes } = await alertWorker(SCREENS.bash, 'claude')
  await emit('waiting')
  const [first] = await notes()
  await worker!.request('inbox.setArchived', { id: first.id, archived: true })
  await emit('working')
  const later = Date.now() + 10 * 60 * 1000
  mock.method(Date, 'now', () => later)
  try {
    await emit('waiting')
  } finally {
    mock.restoreAll()
  }
  assert.deepEqual((await notes()).map((n) => [n.id, n.archived, n.createdAt]), [[first.id, false, later]])
})

for (const patch of ['read', 'archived'] as const) {
  test(`the same request long after the first one is new even when the note was just marked ${patch}`, async () => {
    const { host, emit, notes } = await alertWorker(SCREENS.bash, 'claude')
    await emit('waiting')
    const [first] = await notes()
    await emit('working')
    const start = Date.now()
    let minutes = 10
    mock.method(Date, 'now', () => start + minutes * 60 * 1000)
    try {
      await worker!.request(patch === 'read' ? 'inbox.setRead' : 'inbox.setArchived', { id: first.id, [patch]: true } as never)
      minutes = 11
      await emit('waiting')
    } finally {
      mock.restoreAll()
    }
    assert.deepEqual((await notes()).map((n) => [n.id, n.read, n.archived]), [[first.id, false, false]])
    assert.equal(host.callsOf('notifications.show').length, 2)
  })
}

test('one stay at the same question is told once, however long it lasts', async () => {
  const { host, emit } = await alertWorker(SCREENS.bash, 'claude')
  await emit('waiting')
  const later = Date.now() + 10 * 60 * 1000
  mock.method(Date, 'now', () => later)
  try {
    await emit('waiting')
  } finally {
    mock.restoreAll()
  }
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('another limit right after the first was dealt with is a new request', async () => {
  const { screen, emit, notes } = await alertWorker(["You've hit your weekly limit · resets 1pm"], 'claude')
  await emit('waiting')
  await worker!.request('inbox.setArchived', { id: (await notes())[0].id, archived: true })
  await emit('working')
  screen.lines = ["You've hit your weekly limit · resets 6pm"]
  await emit('waiting')
  assert.deepEqual((await notes()).map((n) => [n.body, n.archived]), [['週の上限で止まった（6pm に戻る）。/restart で別のアカウントへ', false]])
})

test('an agent that goes on while its screen is read is not reported', async () => {
  const { emit, notes } = await alertWorker(SCREENS.bash, 'claude')
  await notes()
  await Promise.all([emit('waiting'), emit('working')])
  assert.deepEqual(await notes(), [])
})

test('an agent that goes on while its kind is looked up is not reported', async () => {
  const { host, emit, notes } = await alertWorker(SCREENS.bash, 'claude')
  await notes()
  const before = host.callsOf('agents.list').length
  const waiting = emit('waiting')
  for (let i = 0; i < 10_000 && host.callsOf('agents.list').length === before; i += 1) await Promise.resolve()
  assert.equal(host.callsOf('agents.list').length, before + 1)
  await Promise.all([waiting, emit('working')])
  assert.deepEqual(await notes(), [])
})

test('two agents of one workspace stopped at the same question keep a note each', async () => {
  const { emit, notes } = await alertWorker(SCREENS.trust)
  await emit('waiting')
  await emit('waiting', { terminalId: 'term_6' })
  assert.deepEqual((await notes()).map((n) => n.terminalId).sort(), ['term_5', 'term_6'])
})

for (const [label, later, expected] of [
  ['still signing in', SCREENS.signingIn, ['ログインが要る']],
  ['now asking', SCREENS.bash, ['コマンドの実行の許可を求めている: git push origin main ⏎ Push the branch']],
  ['still not known', SCREENS.odd, []]
] as const) {
  test(`a screen that said nothing is read once more after a while: ${label}`, async () => {
    const { screen, emit, notes } = await alertWorker(SCREENS.signingIn)
    await notes()
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await emit('blocked')
      assert.deepEqual(await notes(), [])
      screen.lines = [...later]
      mock.timers.tick(45_000)
      for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve))
    } finally {
      mock.timers.reset()
    }
    assert.deepEqual((await notes()).map((n) => n.body), expected)
  })
}

test('a second look dropped for a question can be set again later in the same state', async () => {
  const { screen, emit, notes } = await alertWorker(SCREENS.signingIn)
  await notes()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await emit('blocked')
    screen.lines = SCREENS.trust
    await emit('blocked')
    screen.lines = SCREENS.signingIn
    await emit('blocked')
    mock.timers.tick(45_000)
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve))
  } finally {
    mock.timers.reset()
  }
  assert.deepEqual((await notes()).map((n) => n.body), ['ログインが要る'])
})

test('repeated events do not push the second look back', async () => {
  const { emit, notes } = await alertWorker(SCREENS.signingIn)
  await notes()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await emit('blocked')
    mock.timers.tick(30_000)
    await emit('blocked')
    mock.timers.tick(15_000)
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve))
  } finally {
    mock.timers.reset()
  }
  assert.deepEqual((await notes()).map((n) => n.body), ['ログインが要る'])
})

test('an agent that went on before the second look is not reported', async () => {
  const { emit, notes } = await alertWorker(SCREENS.signingIn)
  await notes()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await emit('blocked')
    await emit('working')
    mock.timers.tick(45_000)
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve))
  } finally {
    mock.timers.reset()
  }
  assert.deepEqual(await notes(), [])
})

test('a finished agent is told without its screen, and again each time it finishes', async () => {
  const { host, emit, notes } = await alertWorker(SCREENS.odd, 'codex', { captureDoneAlerts: true, notifyOnPriority: 'all' })
  await emit('done')
  const [first] = await notes()
  assert.deepEqual([first.title, first.body], ['api の Codex: 作業が終わった', 'api の Codex の作業が終わった'])
  await worker!.request('inbox.setRead', { id: first.id, read: true })
  await emit('working')
  await emit('done')
  assert.deepEqual((await notes()).map((n) => [n.id, n.read]), [[first.id, false]])
  assert.equal(host.callsOf('notifications.show').length, 2)
})

/** Read notes of about 4 KB each, oldest first, that together are close to what Orca stores. */
function nearlyFullInbox(count: number, fields: Record<string, unknown> = {}): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `old${i}`,
    title: `Old ${i}`,
    body: 'x'.repeat(3900),
    level: 'info',
    source: 'http',
    tags: [],
    pinned: false,
    read: true,
    archived: false,
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
    ...fields
  }))
}

test('a full inbox still saves and announces a new note, and drops its oldest read ones', async () => {
  const stored = nearlyFullInbox(63)
  assert.ok(JSON.stringify(stored).length > 250_000)
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, notifyOnPriority: 'all' },
    storage: { [STORAGE_KEY_NOTES]: stored as never },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  const snap = (await worker.request('inbox.add', { title: 'New ask', body: 'z'.repeat(3900), level: 'warn' })) as InboxSnapshot

  assert.equal(snap.notes[0].title, 'New ask')
  assert.ok(!snap.notes.some((n) => n.id === 'old0'))
  assert.ok(snap.notes.some((n) => n.id === 'old62'))
  const saved = JSON.stringify(host.data().storage[STORAGE_KEY_NOTES])
  assert.ok(Buffer.byteLength(saved, 'utf8') <= 240 * 1024)
  assert.ok(saved.includes('New ask'))
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('a note removed for space or deleted does not come back from its old line, even after a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-gone-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const line = (key: string, createdAt: number) => `${JSON.stringify({ key, title: `Line ${key}`, level: 'warn', createdAt })}\n`
  const settings = { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false, notifyOnPriority: 'all' }
  const results = { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  try {
    await fs.writeFile(file, line('crowded', 2000) + line('deleted', 3000))
    const crowded = { ...nearlyFullInbox(1)[0], id: 'crowded_id', dedupeKey: 'crowded', title: 'Line crowded', body: '', level: 'warn', source: 'file', lastSentAt: 2000, updatedAt: 1 }
    const host = mockHost({ settings, results, storage: { [STORAGE_KEY_NOTES]: [crowded, ...nearlyFullInbox(62)] as never } })
    worker = await mountWorker(main, { host })
    let snap = (await worker.request('inbox.sync')) as InboxSnapshot
    const added = snap.notes.find((n) => n.dedupeKey === 'deleted')
    assert.ok(added)
    assert.ok(!snap.notes.some((n) => n.dedupeKey === 'crowded'))
    await worker.request('inbox.delete', { id: added.id })
    snap = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.ok(!snap.notes.some((n) => n.source === 'file'))
    assert.equal(host.callsOf('notifications.show').length, 1)

    await worker.deactivate()
    const next = mockHost({ settings, results, storage: host.data().storage as never })
    worker = await mountWorker(main, { host: next })
    snap = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.ok(!snap.notes.some((n) => n.source === 'file'))
    assert.equal(next.callsOf('notifications.show').length, 0)

    // A line sent later is news.
    await fs.appendFile(file, line('crowded', 9000))
    snap = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.equal(snap.notes.find((n) => n.dedupeKey === 'crowded')?.read, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

/** A worker that reads `file`, starting with `storage`. */
async function fileWorker(file: string, notes: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, localInboxFile: file, scanTerminalMarkers: false, notifyOnPriority: 'all', ...extra },
    storage: { [STORAGE_KEY_NOTES]: notes as never },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  const mounted = await mountWorker(main, { host })
  worker = mounted
  const sync = async (): Promise<InboxSnapshot> => (await mounted.request('inbox.sync')) as InboxSnapshot
  return { mounted, sync, announced: () => host.callsOf('notifications.show').length }
}

test('none of the lines that went into one note bring it back after it is deleted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-gone-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  const write = (o: object): Promise<void> => fs.appendFile(file, `${JSON.stringify(o)}\n`)
  try {
    // Without a key, lines with one title become one note, which keeps the newest line's key only.
    await write({ title: 'Build failed', body: 'log one', level: 'warn', createdAt: 2000 })
    await write({ title: 'Build failed', body: 'log two', level: 'warn', createdAt: 3000 })
    await write({ key: 'hand', title: 'By hand', body: 'first', level: 'warn' })
    const { mounted, sync, announced } = await fileWorker(file, [])
    for (const n of (await sync()).notes) await mounted.request('inbox.delete', { id: n.id })
    const before = announced()
    assert.deepEqual((await sync()).notes, [])
    assert.equal(announced(), before)

    await write({ key: 'hand', title: 'By hand', body: 'second', level: 'warn' })
    assert.deepEqual((await sync()).notes.map((n) => n.body), ['second'])
    assert.equal(announced(), before + 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a line that only moved the send time of a note does not bring it back when that save removes it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-gone-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  try {
    await fs.writeFile(file, `${JSON.stringify({ key: 'k', title: 'Seen', level: 'warn', createdAt: 5000 })}\n`)
    const seen = { ...nearlyFullInbox(1)[0], id: 'seen', dedupeKey: 'k', title: 'Seen', body: '', level: 'warn', source: 'file', hostId: 'local', hostLabel: 'local', lastSentAt: 2000, updatedAt: 1 }
    const { sync, announced } = await fileWorker(file, [seen, ...nearlyFullInbox(62)])
    await sync()
    assert.ok(!(await sync()).notes.some((n) => n.title === 'Seen'))
    assert.equal(announced(), 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a line older than everything a full inbox keeps is not announced, now or on later syncs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-gone-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  try {
    await fs.writeFile(file, `${JSON.stringify({ key: 'late', title: 'Late', level: 'warn', createdAt: 5 })}\n`)
    const { mounted, sync, announced } = await fileWorker(file, nearlyFullInbox(20, { body: '' }), { maxItems: 20 })
    await sync()
    await mounted.request('inbox.delete', { id: 'old19' })
    const snap = await sync()
    assert.ok(!snap.notes.some((n) => n.title === 'Late'))
    assert.equal(announced(), 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('an unread note a peer still holds, for which there is no room here, is not announced', async () => {
  let round = 0
  const note = (id: string, at: number): Record<string, unknown> => ({ ...nearlyFullInbox(1)[0], id, title: id, read: false, createdAt: at, updatedAt: at })
  const peer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      round += 1
      const sent = JSON.parse(body) as { notes: unknown[]; deleted: unknown }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ notes: [...sent.notes, note('no_room', 10), note(`fresh_${round}`, 9000 + round)], deleted: sent.deleted }))
    })
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()))
  const addr = peer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, notifyOnPriority: 'all', syncPeers: `http://127.0.0.1:${port}` },
      storage: { [STORAGE_KEY_NOTES]: nearlyFullInbox(64, { read: false }) as never },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    await worker.request('inbox.sync')
    await worker.request('inbox.sync')
    const titles = host.callsOf('notifications.show').map((c) => (c as { title: string }).title)
    assert.ok(titles.includes('fresh_1'))
    assert.ok(!titles.includes('no_room'))
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})

test('pinned notes near the limit do not make unread and new notes vanish', async () => {
  const pinned = nearlyFullInbox(62, { pinned: true })
  const unread = { ...nearlyFullInbox(1)[0], id: 'unread', body: '', read: false }
  assert.ok(JSON.stringify([...pinned, unread]).length > 240 * 1024)
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, notifyOnPriority: 'all' },
    storage: { [STORAGE_KEY_NOTES]: [...pinned, unread] as never },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  const snap = (await worker.request('inbox.add', { title: 'New ask', level: 'blocker' })) as InboxSnapshot
  assert.equal(snap.notes.length, 64)
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('a line without a send time stays away when its note is deleted before the line is read again', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-gone-'))
  const file = path.join(dir, 'ai-inbox.jsonl')
  try {
    // The note is from before a restart; its line shows up only after the note was deleted.
    const old = { ...nearlyFullInbox(1)[0], id: 'hand_id', dedupeKey: 'hand', title: 'By hand', body: 'first', level: 'warn', source: 'file' }
    const { mounted, sync, announced } = await fileWorker(file, [old])
    await sync()
    await mounted.request('inbox.delete', { id: 'hand_id' })
    await fs.writeFile(file, `${JSON.stringify({ key: 'hand', title: 'By hand', body: 'first', level: 'warn' })}\n`)
    assert.deepEqual((await sync()).notes, [])
    assert.equal(announced(), 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a note marked read and removed for space does not come back unread from a peer', async () => {
  const unread = nearlyFullInbox(64, { read: false })
  const peer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      // Its copy of old7 changed after the one saved here, but before it was archived here.
      res.end(JSON.stringify({ notes: unread.map((n) => (n.id === 'old7' ? { ...n, updatedAt: 5000 } : n)), deleted: {} }))
    })
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()))
  const addr = peer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, notifyOnPriority: 'all', syncPeers: `http://127.0.0.1:${port}` },
      storage: { [STORAGE_KEY_NOTES]: unread as never },
      results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
    })
    worker = await mountWorker(main, { host })
    await worker.request('inbox.setRead', { id: 'old5', read: true })
    const snap = (await worker.request('inbox.setRead', { id: 'old6', read: true })) as InboxSnapshot
    assert.deepEqual(snap.notes.filter((n) => n.read).map((n) => n.id), ['old6'])
    await worker.request('inbox.setArchived', { id: 'old7', archived: true })
    const synced = (await worker.request('inbox.sync')) as InboxSnapshot
    assert.ok(!synced.notes.some((n) => n.id === 'old5' || n.id === 'old7'))
    assert.equal(host.callsOf('notifications.show').length, 0)
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})

test('a peer that pushes its old copy of a deleted note does not bring it back, also under another id', async () => {
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret', notifyOnPriority: 'all' },
    storage: { [STORAGE_KEY_NOTES]: [{ ...nearlyFullInbox(1)[0], dedupeKey: 'deploy', read: false }] as never },
    results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
  })
  worker = await mountWorker(main, { host })
  await worker.request('inbox.delete', { id: 'old0' })
  const copy = { ...nearlyFullInbox(1)[0], id: 'their_id', dedupeKey: 'deploy', read: false }
  const res = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [copy], deleted: {} })
  })
  assert.equal(res.status, 200)
  assert.deepEqual(((await worker.request('inbox.snapshot')) as InboxSnapshot).notes, [])
  assert.equal(host.callsOf('notifications.show').length, 0)
})

for (const way of ['pull', 'push'] as const) {
  test(`a note removed for space in the same sync that brought a peer's newer copy stays out (${way})`, async () => {
    const small = { ...nearlyFullInbox(1)[0], id: 'small', title: 'Small', body: 'x'.repeat(200), read: false, updatedAt: 10 }
    const stored = [small, ...nearlyFullInbox(64, { read: false })]
    const size = JSON.stringify(stored).length
    assert.ok(size > 259_000 && size < 262_144, String(size))
    // Room for the new note takes more than the small one, so that there is space for it again.
    const fresh = { ...nearlyFullInbox(1, { read: false })[0], id: 'fresh', title: 'Fresh', updatedAt: 9000 }
    const state = JSON.stringify({ notes: [{ ...small, updatedAt: 20 }, fresh], deleted: {} })
    const peer = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.setHeader('content-type', 'application/json')
        res.end(state)
      })
    })
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()))
    const addr = peer.address()
    const peerPort = typeof addr === 'object' && addr ? addr.port : 0
    const port = await freePort()
    try {
      const host = mockHost({
        settings: {
          ...REPLY_SETTINGS,
          notifyOnPriority: 'all',
          ...(way === 'pull'
            ? { syncPeers: `http://127.0.0.1:${peerPort}` }
            : { httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret' })
        },
        storage: { [STORAGE_KEY_NOTES]: stored as never },
        results: { ...REPLY_RESULTS, 'notifications.show': { delivered: true } }
      })
      worker = await mountWorker(main, { host })
      // Answered once the worker is up, its receiver included.
      await worker.request('inbox.snapshot')
      for (let round = 0; round < 3; round += 1) {
        if (way === 'pull') await worker.request('inbox.sync')
        else {
          const res = await fetch(`http://127.0.0.1:${port}/sync`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
            body: state
          })
          assert.equal(res.status, 200)
        }
        const ids = ((await worker.request('inbox.snapshot')) as InboxSnapshot).notes.map((n) => n.id)
        assert.deepEqual([ids.includes('fresh'), ids.includes('small')], [true, false])
      }
      assert.deepEqual(host.callsOf('notifications.show').map((c) => (c as { title: string }).title), ['Fresh'])
    } finally {
      await new Promise<void>((resolve) => peer.close(() => resolve()))
    }
  })
}

test('replying in an inbox full of unread notes keeps the note, so its answer can arrive', async () => {
  const asked = { ...nearlyFullInbox(1)[0], id: 'asked', title: 'Ask', body: '', read: true, terminalId: 'term_7', workspaceId: 'repo-1::/home/dev/work/api' }
  const host = mockHost({
    settings: REPLY_SETTINGS,
    storage: { [STORAGE_KEY_NOTES]: [...nearlyFullInbox(64, { read: false }), asked] as never },
    results: REPLY_RESULTS
  })
  worker = await mountWorker(main, { host })
  const sent = (await worker.request('inbox.reply', { id: 'asked', text: 'Go', terminalId: 'term_7' })) as ReplyResult
  assert.equal(sent.ok, true, sent.message)
  const filled = (await worker.request('inbox.add', { title: 'More', body: 'z'.repeat(3900), level: 'warn' })) as InboxSnapshot
  const kept = filled.notes.find((n) => n.id === 'asked')
  assert.deepEqual([kept?.read, kept?.replies?.length], [true, 1])
})

test('opening marks only the shown version seen; a reply marks its note seen, but not an answer that came while it was sent; neither closes it', async () => {
  const port = await freePort()
  const host = mockHost({
    settings: { ...REPLY_SETTINGS, httpEnabled: true, httpHost: '127.0.0.1', httpPort: port, httpToken: 's3cret', notifyOnPriority: 'none' },
    results: REPLY_RESULTS
  })
  let noteId = ''
  const answer = async (id: string): Promise<void> => {
    const res = await fetch(`http://127.0.0.1:${port}/replies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
      body: JSON.stringify({ id, noteId, text: id })
    })
    assert.equal(res.status, 201)
  }
  let duringSend: string | null = null
  const activate: typeof main.default = (orca) => {
    const call = orca.host.call.bind(orca.host) as (name: string, input?: unknown) => Promise<unknown>
    const wrapped = async (name: string, input?: unknown): Promise<unknown> => {
      if (name === 'terminal.sendText' && duringSend) await answer(duringSend)
      return call(name, input)
    }
    return main.default({ ...orca, host: { ...orca.host, call: wrapped as typeof orca.host.call } })
  }
  worker = await mountWorker({ ...main, default: activate }, { host })
  const added = (await worker.request('inbox.add', { title: 'Ask', workspacePath: '/home/dev/work/api', terminalId: 'term_7' })) as InboxSnapshot
  const { id, updatedAt } = added.notes[0]
  noteId = id
  const state = async (): Promise<unknown[]> => {
    const [n] = ((await worker!.request('inbox.snapshot')) as InboxSnapshot).notes
    return [n.read, n.unseen ?? isSeen(n)]
  }
  const reply = async (): Promise<void> => {
    const res = (await worker!.request('inbox.reply', { id, text: 'go', terminalId: 'term_7' })) as ReplyResult
    assert.equal(res.ok, true, res.message)
  }

  await worker.request('inbox.opened', { id, seenUpdatedAt: updatedAt, seenAnswerIds: [] })
  assert.deepEqual(await state(), [false, true])
  await new Promise((resolve) => setTimeout(resolve, 5))
  await answer('first')
  await worker.request('inbox.opened', { id, seenUpdatedAt: updatedAt, seenAnswerIds: [] })
  assert.deepEqual(await state(), [false, 'reply'], 'the panel had not shown this answer yet')
  const [shown] = ((await worker.request('inbox.snapshot')) as InboxSnapshot).notes
  const peerCopy = { ...added.notes[0], unseen: 'reply', replies: [{ id: 'synced', from: 'ai', at: updatedAt + 1, text: 'synced' }] }
  const pushed = await fetch(`http://127.0.0.1:${port}/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' },
    body: JSON.stringify({ notes: [peerCopy], deleted: {} })
  })
  assert.equal(pushed.status, 200)
  await worker.request('inbox.opened', { id, seenUpdatedAt: shown.updatedAt, seenAnswerIds: ['first'] })
  assert.deepEqual(await state(), [false, 'reply'], 'the answer from the peer was not on screen')
  await reply()
  assert.deepEqual(await state(), [false, true])
  duringSend = 'late'
  await reply()
  assert.deepEqual(await state(), [false, 'reply'])
})

const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs')
const dir = process.env.FAKE_GH_DIR
const args = process.argv.slice(2)
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify(args) + '\\n')
const isMutation = args.some((a) => a.startsWith('query=mutation'))
const answer = JSON.parse(fs.readFileSync(dir + '/answer.json', 'utf8'))
if (answer.wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.wait)
if (answer.exit || (isMutation && answer.refuse)) {
  process.stderr.write('gh: ' + (answer.refuse || 'To get started, run gh auth login') + '\\n')
  process.exit(answer.exit || 1)
}
process.stdout.write(JSON.stringify(isMutation ? { data: {} } : answer))
`

test('approves the linked pull request through gh, only at the commit shown and while nothing newer was pushed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-fake-gh-'))
  const saved = { GH_PATH: process.env.GH_PATH, FAKE_GH_DIR: process.env.FAKE_GH_DIR }
  process.env.GH_PATH = path.join(dir, 'gh')
  process.env.FAKE_GH_DIR = dir
  try {
    await fs.writeFile(process.env.GH_PATH, FAKE_GH, { mode: 0o755 })
    const calls = () => readCalls(path.join(dir, 'calls.jsonl'))
    const mutations = async () => (await calls()).filter((a) => a.some((x) => x.startsWith('query=mutation')))
    const github = (head: string, committedAt: number, extra = {}, pr = {}) =>
      fs.writeFile(
        path.join(dir, 'answer.json'),
        JSON.stringify({
          ...extra,
          data: {
            viewer: { login: 'dev' },
            repository: {
              pullRequest: {
                id: 'PR_1', title: 'Add login', state: 'OPEN', viewerDidAuthor: false, headRefOid: head, viewerLatestReview: null,
                commits: { nodes: [{ commit: { oid: head, committedDate: new Date(committedAt).toISOString(), checkSuites: { nodes: [] } } }] },
                ...pr
              }
            }
          }
        })
      )
    const results = { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
    worker = await mountWorker(main, { host: mockHost({ settings: { ...REPLY_SETTINGS }, results }) })
    const add = async (body: string) =>
      ((await worker!.request('inbox.add', { title: `Merge? ${body}`, body })) as InboxSnapshot).notes.find((n) => n.body === body)!.id
    const id = await add('https://github.com/acme/app/pull/7')
    const look = async (noteId = id) => (await worker!.request('inbox.pullRequest', { id: noteId })) as PullRequestTarget
    const approve = async (head: string, label = 'acme/app#7') => (await worker!.request('inbox.approvePullRequest', { id, label, head })) as ApprovePullRequestResult
    const old = Date.now() - 3_600_000

    assert.deepEqual(await look(await add('no link')), { state: 'none' })
    await assert.rejects(calls(), 'gh is not run without a link')

    await github('abc', old)
    assert.deepEqual(await look(), { state: 'ready', label: 'acme/app#7', title: 'Add login', head: 'abc', login: 'dev' })
    const [query] = await calls()
    assert.deepEqual(query.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com'])
    assert.deepEqual(query.slice(-6), ['-f', 'owner=acme', '-f', 'name=app', '-F', 'number=7'])

    await github('def', old)
    assert.equal((await approve('abc')).ok, false, 'another commit than the one shown')
    assert.equal((await approve('def', 'acme/app#8')).ok, false, 'another pull request than the one shown')
    await github('abc', Date.now() + 60_000)
    const stale = await approve('abc')
    assert.deepEqual([stale.ok, stale.target.state], [false, 'stale'])
    assert.deepEqual(await mutations(), [])

    await github('abc', old, { refuse: 'Resource not accessible' })
    const refused = await approve('abc')
    assert.equal(refused.ok, false)
    assert.match(refused.message, /nothing was sent to the agent: Resource not accessible/)

    await github('abc', old)
    const done = await approve('abc')
    assert.deepEqual([done.ok, done.target.state], [true, 'approved'])
    assert.deepEqual((await mutations()).at(-1)?.slice(-4), ['-f', 'id=PR_1', '-f', 'head=abc'])

    const sent = (await mutations()).length
    await github('abc', old, {}, { viewerLatestReview: { state: 'APPROVED', commit: { oid: 'abc' } } })
    assert.equal((await approve('abc')).ok, true)
    assert.equal((await approve('old')).ok, false, 'approved at another commit than the one shown')
    assert.equal((await approve('abc', 'acme/app#8')).ok, false)
    assert.equal((await mutations()).length, sent, 'already approved')

    await fs.writeFile(path.join(dir, 'answer.json'), JSON.stringify({ exit: 4 }))
    assert.equal((await approve('abc')).message, 'Nothing was approved or sent: gh is not signed in (run gh auth login).')
    assert.deepEqual(await look(), { state: 'unavailable', message: 'gh is not signed in (run gh auth login)', unanswered: true })

    await github('abc', old)
    for (const off of [{ approvePullRequests: false }, { replyEnabled: false }]) {
      await worker.deactivate()
      worker = await mountWorker(main, { host: mockHost({ settings: { ...REPLY_SETTINGS, ...off }, results }) })
      const before = (await calls()).length
      const noteId = await add('https://github.com/acme/app/pull/7')
      assert.deepEqual(await look(noteId), { state: 'none' })
      const res = (await worker.request('inbox.approvePullRequest', { id: noteId, label: 'acme/app#7', head: 'abc' })) as ApprovePullRequestResult
      assert.equal(res.ok, false)
      assert.equal((await calls()).length, before, `turned off: ${Object.keys(off)}`)
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('labels: read from GitHub once per pull request, again for an open note later, and kept when GitHub does not answer', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-fake-gh-'))
  const saved = { GH_PATH: process.env.GH_PATH, FAKE_GH_DIR: process.env.FAKE_GH_DIR }
  process.env.GH_PATH = path.join(dir, 'gh')
  process.env.FAKE_GH_DIR = dir
  const realNow = Date.now
  try {
    await fs.writeFile(process.env.GH_PATH, FAKE_GH, { mode: 0o755 })
    const queries = async () => (await readCalls(path.join(dir, 'calls.jsonl')).catch(() => [])).map((a) => a.find((x) => x.startsWith('query='))!)
    const calls = async () => (await queries()).length
    const github = async (answer: object) => {
      await fs.writeFile(path.join(dir, 'next.json'), JSON.stringify(answer))
      await fs.rename(path.join(dir, 'next.json'), path.join(dir, 'answer.json'))
    }
    const withLabels = (...names: string[]) => ({ pullRequest: { labels: { nodes: names.map((name) => ({ name })) } } })
    const labelled = (...names: string[]) => ({ data: { p0: withLabels(...names), p1: withLabels(...names), p2: withLabels(...names) } })
    const results = { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
    const mount = async (pullRequestLabels: string) => {
      await worker?.deactivate()
      worker = await mountWorker(main, { host: mockHost({ settings: { ...REPLY_SETTINGS, pullRequestLabels }, results }) })
    }
    const posted = () => (worker!.posts.at(-1)?.payload as InboxSnapshot | undefined)?.labels.byNote
    const shown = async () => ((await worker!.request('inbox.snapshot')) as InboxSnapshot).labels.byNote
    const until = async (check: () => Promise<boolean>, what: string) => {
      for (let i = 0; i < 800; i++) {
        if (await check()) return
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.fail(what)
    }
    const add = async (pr = 7) => {
      const body = `https://github.com/acme/app/pull/${pr}`
      return ((await worker!.request('inbox.add', { title: `Merge ${pr}?`, body })) as InboxSnapshot).notes.find((n) => n.body === body)!.id
    }
    const sync = () => worker!.request('inbox.sync')
    /** One query asks about everything that is due, so it also shows what was not. */
    const askedAfter = async (act: () => Promise<unknown>) => {
      const before = await calls()
      await act()
      await until(async () => (await calls()) > before, 'GitHub is asked')
      return [...(await queries()).at(-1)!.matchAll(/number: (\d+)/g)].map((m) => Number(m[1]))
    }

    await github({ ...labelled('web'), wait: 500 })
    await mount('')
    await add(5)
    await sync()

    await mount('web=UI\nbackend=API')
    const id = await add()
    const meanwhile = await add(6)
    await until(async () => posted()?.[id]?.join() === 'UI', 'the panel is told')
    assert.ok((await queries()).every((q) => !q.includes('number: 5)')), 'GitHub is asked nothing while turned off')
    await github(labelled('web'))
    await until(async () => posted()?.[meanwhile]?.join() === 'UI', 'one that arrived during the question is asked about right after it')
    await worker!.request('inbox.setRead', { id: meanwhile, read: true })
    let eight = ''
    assert.deepEqual(await askedAfter(async () => (eight = await add(8))), [8], 'not asked again while fresh')
    await until(async () => (await shown())[eight]?.join() === 'UI', 'the answer is in')

    let later = 6 * 60_000
    await github({ data: { p0: withLabels('backend'), p1: null } })
    Date.now = () => realNow() + later
    await until(async () => (await sync(), await shown())[eight]?.join() === 'API', 'asked again')
    assert.deepEqual((await shown())[id], ['UI'], 'kept when GitHub leaves it out')

    await github({ ...labelled('backend', 'web'), exit: 1 })
    later *= 2
    await until(async () => (await sync(), JSON.stringify(worker!.logs).includes('Could not read pull request labels')), 'asked again, in vain')
    assert.deepEqual((await shown())[id], ['UI'], 'kept')

    await github(labelled('backend', 'web'))
    later *= 2
    await until(async () => (await sync(), await shown())[id]?.join() === 'UI,API', 'the new label')

    await worker!.request('inbox.setRead', { id, read: true })
    assert.deepEqual(await askedAfter(async () => ((later *= 2), await sync())), [8], 'a closed note is not asked about again')

    await worker!.request('inbox.setArchived', { id, archived: true })
    await worker!.request('inbox.setRead', { id, read: false })
    await github({ data: { p0: null, p1: null } })
    assert.deepEqual(await askedAfter(async () => ((later *= 2), await sync())), [8], 'nor an archived one')
    let unanswered = ''
    assert.deepEqual(await askedAfter(async () => (unanswered = await add(9))), [9])
    await worker!.request('inbox.setRead', { id: unanswered, read: true })
    assert.deepEqual(await askedAfter(() => add(10)), [10], 'which waits for the answer about 9')
    await github(labelled('web'))
    later *= 2
    await until(async () => (await sync(), await shown())[unanswered]?.join() === 'UI', 'a closed note without an answer yet is asked about again')
  } finally {
    Date.now = realNow
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('labels: notes from before the worker started get theirs too, closed and archived ones included', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-fake-gh-'))
  const saved = { GH_PATH: process.env.GH_PATH, FAKE_GH_DIR: process.env.FAKE_GH_DIR }
  process.env.GH_PATH = path.join(dir, 'gh')
  process.env.FAKE_GH_DIR = dir
  try {
    await fs.writeFile(process.env.GH_PATH, FAKE_GH, { mode: 0o755 })
    const labelled = { pullRequest: { labels: { nodes: [{ name: 'web' }] } } }
    await fs.writeFile(path.join(dir, 'answer.json'), JSON.stringify({ data: { p0: labelled, p1: labelled, p2: labelled } }))
    const inboxFile = path.join(dir, 'inbox.jsonl')
    await fs.writeFile(inboxFile, `${JSON.stringify({ id: 'from-file', title: 'No link' })}\n`)
    const stored = (id: string, pr: number, over: object) => ({
      id, title: id, body: `https://github.com/acme/app/pull/${pr}`, level: 'review', read: false, archived: false, pinned: false, source: 'http', createdAt: 1_000, ...over
    })
    const host = mockHost({
      settings: { ...REPLY_SETTINGS, localInboxFile: inboxFile, pullRequestLabels: 'web=UI' },
      storage: { [STORAGE_KEY_NOTES]: [stored('open', 1, {}), stored('closed', 2, { read: true }), stored('archived', 3, { read: true, archived: true })] },
      results: { 'workspace.list': { workspaces: [], truncated: false }, 'statusBar.update': { ok: true } }
    })
    worker = await mountWorker(main, { host })
    let byNote: Record<string, string[]> = {}
    for (let i = 0; i < 200 && Object.keys(byNote).length < 3; i++) {
      await new Promise((r) => setTimeout(r, 25))
      byNote = ((await worker.request('inbox.snapshot')) as InboxSnapshot).labels.byNote
    }
    assert.deepEqual(byNote, { open: ['UI'], closed: ['UI'], archived: ['UI'] })

    const onPanel = () => (worker!.posts.at(-1)?.payload as InboxSnapshot).labels
    for (const [setting, names] of [['web=Web', ['Web']], ['', []]] as const) {
      await host.worker.call('settings.set', { key: 'pullRequestLabels', value: setting })
      for (let i = 0; i < 100 && onPanel().names.join() !== names.join(); i++) await new Promise((r) => setTimeout(r, 25))
      assert.deepEqual(onPanel(), { names, byNote: setting ? { open: ['Web'], closed: ['Web'], archived: ['Web'] } : {} }, `the panel is told when the setting becomes "${setting}"`)
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('labels: a pull request GitHub does not show leaves the labels of the others', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-inbox-fake-gh-'))
  const before = process.env.GH_PATH
  process.env.GH_PATH = path.join(dir, 'gh')
  try {
    const partial = JSON.stringify({ data: { p0: null, p1: { pullRequest: { labels: { nodes: [{ name: 'web' }] } } } }, errors: [{ type: 'NOT_FOUND' }] })
    await fs.writeFile(process.env.GH_PATH, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(partial)}, () => process.exit(1))\n`, { mode: 0o755 })
    const found = await lookUpLabels([{ owner: 'acme', repo: 'hidden', number: 1 }, { owner: 'acme', repo: 'app', number: 2 }])
    assert.deepEqual([...found], [['acme/app#2', ['web']]])
    await assert.rejects(approvePullRequest('PR_1', 'abc'), 'an approval that failed in part did not go through')

    const answerAll = `const n = process.argv.join(' ').match(/p\\d+:/g).length
process.stdout.write(JSON.stringify({ data: Object.fromEntries(Array.from({ length: n }, (_, i) => ['p' + i, { pullRequest: { labels: { nodes: [{ name: 'of ' + n }] } } }])) }))`
    await fs.writeFile(process.env.GH_PATH, `#!/usr/bin/env node\n${answerAll}\n`, { mode: 0o755 })
    const many = await lookUpLabels(Array.from({ length: 51 }, (_, i) => ({ owner: 'acme', repo: 'app', number: i + 1 })))
    assert.deepEqual([many.size, many.get('acme/app#50'), many.get('acme/app#51')], [51, ['of 50'], ['of 1']])

    await fs.writeFile(process.env.GH_PATH, `#!/usr/bin/env node\nif (process.argv.join(' ').includes('p1:')) process.exit(1)\n${answerAll}\n`, { mode: 0o755 })
    const rest = await lookUpLabels(Array.from({ length: 51 }, (_, i) => ({ owner: 'acme', repo: 'app', number: i + 1 })))
    assert.deepEqual([...rest], [['acme/app#51', ['of 1']]], 'one failed question leaves the answers to the others')

    await fs.writeFile(process.env.GH_PATH, `#!/usr/bin/env node\nprocess.stderr.write('gh: Bad credentials (HTTP 401)\\n')\nprocess.stdout.write('{"message":"Bad credentials"}', () => process.exit(1))\n`, { mode: 0o755 })
    await assert.rejects(lookUpLabels([{ owner: 'acme', repo: 'app', number: 1 }]), /Bad credentials/)
  } finally {
    if (before === undefined) delete process.env.GH_PATH
    else process.env.GH_PATH = before
    await fs.rm(dir, { recursive: true, force: true })
  }
})
