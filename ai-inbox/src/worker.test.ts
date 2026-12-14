import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from './worker.ts'
import type { InboxSnapshot, JumpResult, ReplyResult, ReplyTarget } from './protocol.ts'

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
          'Waiting for approval to run psql'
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
  assert.deepEqual(worker.refusals, [])
})

const REPLY_SETTINGS = {
  httpEnabled: false,
  localInboxFile: '',
  stateSnapshotFile: '',
  sshTargets: '',
  discoverPairedEnvironments: false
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
    text: 'yes,\nship it'
  })) as ReplyResult
  assert.equal(res.ok, true)
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    {
      terminalId: 'term_7',
      text: `[AI Inbox reply key=deploy-approval id=${note.id}] yes, ship it`,
      enter: true
    }
  ])

  const replies = res.snapshot?.notes.find((n) => n.id === note.id)?.replies ?? []
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, 'yes, ship it')
  assert.equal(replies[0].terminalId, 'term_7')
  assert.deepEqual(worker.refusals, [])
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
  const fyiReply = (await worker.request('inbox.reply', { id: fyi.id, text: 'hi' })) as ReplyResult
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
    text: 'x'.repeat(2001)
  })) as ReplyResult
  assert.equal(tooLong.ok, false)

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

  const res = (await worker.request('inbox.reply', { id: added.notes[0].id, text: 'yes' })) as ReplyResult
  assert.equal(res.ok, false)
  assert.equal(host.callsOf('terminal.sendText').length, 0)
})
