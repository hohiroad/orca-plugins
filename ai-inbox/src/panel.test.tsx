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
  replyEnabled: true,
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

const REPLY_NOTE = {
  ...BASE_SNAPSHOT.notes[0],
  id: 'note_mi3k2x_ab12cd',
  dedupeKey: 'deploy-approval',
  terminalId: 'term_7'
}

test('shows short note id and key, copies them, and hides Reply without a terminal', async () => {
  const copied: unknown[] = []
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({
        ...BASE_SNAPSHOT,
        notes: [REPLY_NOTE, { ...BASE_SNAPSHOT.notes[0], id: 'n2', title: 'No terminal here' }]
      }),
      'inbox.copy': (input) => {
        copied.push(input)
        return { ok: true, message: 'Copied' }
      }
    }
  })

  panel = await mount(panelModule, { host })

  assert.ok(panel.find({ role: 'button', text: 'id …x_ab12cd' }))
  await panel.press({ role: 'button', text: 'key deploy-approval' })
  assert.deepEqual(copied, [{ id: 'note_mi3k2x_ab12cd', field: 'dedupeKey' }])

  assert.equal(panel.findAll({ role: 'button', text: 'Reply' }).length, 1)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('reply form shows the destination before sending and sends the typed text', async () => {
  const sent: unknown[] = []
  let current: InboxSnapshot = { ...BASE_SNAPSHOT, notes: [REPLY_NOTE] }
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => current,
      'inbox.replyTarget': () => ({
        ok: true,
        route: 'paired',
        terminalId: 'term_7',
        environment: 'dev-box',
        workspaceName: 'api',
        verified: true,
        message: 'api · claude (term_7) · dev-box'
      }),
      'inbox.reply': (input) => {
        sent.push(input)
        current = {
          ...current,
          notes: [
            {
              ...REPLY_NOTE,
              replies: [
                {
                  id: 'reply_1',
                  from: 'user',
                  at: 1764400002000,
                  text: 'Go ahead',
                  terminalId: 'term_7',
                  target: 'api · term_7 · dev-box',
                  by: 'desk'
                }
              ]
            }
          ]
        }
        return { ok: true, message: 'Sent', snapshot: current }
      }
    }
  })

  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: 'Reply' })
  assert.ok(panel.find({ text: /To: api · claude \(term_7\) · dev-box/ }))

  await panel.type({ label: 'Reply' }, 'Go ahead')
  await panel.press({ role: 'button', text: 'Send Reply' })

  assert.deepEqual(sent, [
    { id: 'note_mi3k2x_ab12cd', text: 'Go ahead', terminalId: 'term_7', environment: 'dev-box' }
  ])
  assert.ok(panel.find({ text: /Go ahead/ }))
  assert.equal(panel.find({ role: 'button', text: 'Send Reply' }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('reply form explains why a note cannot be replied to and offers no send', async () => {
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({ ...BASE_SNAPSHOT, notes: [REPLY_NOTE] }),
      'inbox.replyTarget': () => ({ ok: false, message: 'Terminal not found on dev-box (it may have been closed).' })
    }
  })

  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: 'Reply' })
  assert.ok(panel.find({ text: /Terminal not found on dev-box/ }))
  assert.equal(panel.find({ role: 'button', text: 'Send Reply' }), null)
  assert.deepEqual(panel.errors, [])
})

test('reply form warns that an auto-captured blocked agent may take the reply as a prompt answer', async () => {
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({ ...BASE_SNAPSHOT, notes: [{ ...REPLY_NOTE, source: 'agent-event' }] }),
      'inbox.replyTarget': () => ({ ok: true, terminalId: 'term_7', verified: true, message: 'api · term_7 · local' })
    }
  })

  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: 'Reply' })
  assert.ok(panel.find({ text: /waiting at an approval prompt/ }))
  assert.deepEqual(panel.errors, [])
})

test('sends the previewed terminal even if the note is re-pointed while the form is open', async () => {
  const sent: unknown[] = []
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({ ...BASE_SNAPSHOT, notes: [REPLY_NOTE] }),
      'inbox.replyTarget': () => ({
        ok: true,
        route: 'local',
        terminalId: 'term_7',
        verified: true,
        message: 'api · claude (term_7) · local'
      }),
      'inbox.reply': (input) => {
        sent.push(input)
        return { ok: false, message: 'The destination of this note changed since you opened Reply.' }
      }
    }
  })

  panel = await mount(panelModule, { host })

  await panel.press({ role: 'button', text: 'Reply' })
  panel.post('inbox.updated', {
    ...BASE_SNAPSHOT,
    notes: [{ ...REPLY_NOTE, terminalId: 'term_other' }]
  })
  await panel.type({ label: 'Reply' }, 'Go ahead')
  await panel.press({ role: 'button', text: 'Send Reply' })

  assert.deepEqual(sent, [{ id: 'note_mi3k2x_ab12cd', text: 'Go ahead', terminalId: 'term_7' }])
  assert.ok(panel.find({ text: /destination of this note changed/ }))
  assert.deepEqual(panel.errors, [])
})

function drawnOrder(node: ReturnType<TestPanel['tree']>, out: string[] = []): string[] {
  if (node === null) return out
  if (typeof node === 'string') {
    out.push(node)
    return out
  }
  const props = node.props ?? {}
  if (node.type === 'Markdown') out.push(`md:${String(props.content)}`)
  if (node.type === 'Textarea' || node.type === 'Input') out.push(`field:${String(props.label)}`)
  for (const child of node.children ?? []) drawnOrder(child, out)
  return out
}

test('shows the thread under the note body, oldest first, with user text plain and AI answers as Markdown, and the reply box below it', async () => {
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({
        ...BASE_SNAPSHOT,
        notes: [
          {
            ...REPLY_NOTE,
            body: 'Which database?',
            agent: 'claude',
            replies: [
              { id: 'r1', from: 'user', at: 1764400001000, text: 'Use **Postgres**', terminalId: 'term_7', target: 'api · term_7 · local', by: 'desk' },
              { id: 'r2', from: 'ai', at: 1764400002000, text: 'Switched:\n```sql\nselect 1;\n```', by: 'claude' },
              { id: 'r3', from: 'ai', at: 1764400003000, text: 'Migrated.' }
            ]
          }
        ]
      }),
      'inbox.replyTarget': () => ({ ok: true, terminalId: 'term_7', verified: true, message: 'api · term_7 · local' })
    }
  })

  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: 'Reply' })

  const markdown = panel.findAll({ type: 'Markdown' }).map((m) => m.props.content)
  assert.deepEqual(markdown, ['Which database?', 'Switched:\n```sql\nselect 1;\n```', 'Migrated.'])
  // The user's text is shown as typed, not rendered.
  assert.ok(panel.find({ type: 'Text', text: 'Use **Postgres**' }))
  assert.ok(panel.find({ text: /You desk → api · term_7 · local/ }))
  assert.ok(panel.find({ text: /AI claude ·/ }))

  const order = drawnOrder(panel.tree())
  const at = (needle: string) => order.findIndex((t) => t.includes(needle))
  assert.ok(at('md:Which database?') < at('Use **Postgres**'))
  assert.ok(at('Use **Postgres**') < at('md:Switched'))
  assert.ok(at('md:Switched') < at('md:Migrated.'))
  assert.ok(at('md:Migrated.') < at('field:Reply'))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('a note from before threads existed shows its replies as the user\'s', async () => {
  const host = mockHost({
    requests: {
      'inbox.snapshot': () => ({
        ...BASE_SNAPSHOT,
        notes: [{ ...REPLY_NOTE, replies: [{ id: 'r1', from: 'user', at: 1764400001000, text: 'ok' }] }]
      })
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /^You You ·/ }))
  assert.equal(panel.findAll({ type: 'Markdown' }).length, 1)
  assert.deepEqual(panel.errors, [])
})

function replyHost(sent: unknown[]) {
  return mockHost({
    requests: {
      'inbox.snapshot': () => ({ ...BASE_SNAPSHOT, notes: [REPLY_NOTE] }),
      'inbox.replyTarget': () => ({ ok: true, route: 'local', terminalId: 'term_7', verified: true, message: 'api · term_7 · local' }),
      'inbox.reply': (input) => {
        sent.push(input)
        return { ok: true, message: 'Sent' }
      }
    }
  })
}

test('Enter in the reply box sends the reply', async () => {
  const sent: unknown[] = []
  panel = await mount(panelModule, { host: replyHost(sent) })
  await panel.press({ role: 'button', text: 'Reply' })

  // A one-line field: Enter cannot insert a line break, it submits.
  assert.equal(panel.find({ label: 'Reply' })?.type, 'Input')
  assert.match(String(panel.find({ label: 'Reply' })?.props.placeholder), /^Enter to send/)

  await panel.type({ label: 'Reply' }, 'Go ahead', { submit: true })
  assert.deepEqual(sent, [{ id: 'note_mi3k2x_ab12cd', text: 'Go ahead', terminalId: 'term_7' }])
  assert.equal(panel.find({ label: 'Reply' }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('Enter on an empty or whitespace-only reply sends nothing', async () => {
  const sent: unknown[] = []
  panel = await mount(panelModule, { host: replyHost(sent) })
  await panel.press({ role: 'button', text: 'Reply' })

  await panel.submit({ label: 'Reply' })
  await panel.type({ label: 'Reply' }, '   ', { submit: true })
  assert.deepEqual(sent, [])
  assert.ok(panel.find({ label: 'Reply' }))
  assert.equal(panel.find({ role: 'button', text: 'Send Reply' })?.disabled, true)
  assert.deepEqual(panel.errors, [])
})
