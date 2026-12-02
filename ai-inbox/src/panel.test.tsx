import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel.tsx'
import type { InboxSnapshot } from './protocol.ts'

let panel: TestPanel | undefined
afterEach(() => {
  panel?.unmount()
  panel = undefined
})

const BASE_SNAPSHOT: InboxSnapshot = {
  notes: [
    {
      id: 'n1',
      title: 'Check remote migration',
      body: 'Added index on events table.',
      level: 'warn',
      source: 'ssh',
      hostId: 'ssh:dev-box',
      hostLabel: 'ssh:dev-box',
      workspaceId: 'repo::/home/dev/api',
      workspaceName: 'api',
      filePath: 'db/schema.sql',
      tags: ['db'],
      pinned: false,
      read: false,
      archived: false,
      createdAt: 1764400000000,
      updatedAt: 1764400000000
    }
  ],
  unreadCount: 1,
  blockerCount: 0,
  status: {
    httpListening: true,
    httpUrl: 'http://127.0.0.1:39421/notes',
    httpError: null,
    sshTargetCount: 1,
    peerCount: 1,
    lastSyncAt: 1764400000000,
    lastError: null,
    remoteWorkspaceCount: 1,
    localWorkspaceCount: 1
  }
}

test('renders remote notes and triggers jump request', async () => {
  const jumped: unknown[] = []
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => BASE_SNAPSHOT,
      'inbox.jump': (input) => {
        jumped.push(input)
        return { ok: true, action: 'workspace', message: 'Opened api' }
      }
    }
  })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ text: /Check remote migration/ }))
  assert.ok(panel.find({ text: /ssh:dev-box/ }))

  await panel.press({ role: 'button', text: 'Jump' })
  assert.equal(jumped.length, 1)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('opens compose form and submits a manual note', async () => {
  let current = { ...BASE_SNAPSHOT, notes: [], unreadCount: 0 }
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => current,
      'inbox.add': (input: Record<string, unknown>) => {
        current = {
          ...current,
          notes: [
            {
              id: 'manual-1',
              title: String(input.title),
              body: String(input.body ?? ''),
              level: 'info',
              source: 'manual',
              hostId: 'local',
              hostLabel: 'local',
              tags: [],
              pinned: false,
              read: false,
              archived: false,
              createdAt: 1764400001000,
              updatedAt: 1764400001000
            }
          ],
          unreadCount: 1
        }
        return current
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /No unread AI notes/ }))

  await panel.press({ label: 'New note' })
  await panel.type({ label: 'Title' }, 'Follow up on PR #42')
  await panel.press({ role: 'button', text: 'Save Note' })

  assert.ok(panel.find({ text: /Follow up on PR #42/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
