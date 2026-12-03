import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as main from './worker.ts'
import type { InboxSnapshot, JumpResult } from './protocol.ts'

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
