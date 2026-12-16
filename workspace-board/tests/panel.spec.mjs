import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { mount } from '../src/panel.ts'

class Element {
  style = { cssText: '' }
  children = []
  textContent = ''
  constructor(tag) {
    this.tag = tag
    this.tagName = tag.toUpperCase()
  }
  append(...items) {
    this.children.push(...items)
  }
  replaceChildren(...items) {
    this.children = items
  }
  contains(child) {
    return this.all().includes(child)
  }
  focus() {
    this.ownerDocument.activeElement = this
  }
  select() {
    this.focus()
    this.selected = true
  }
  remove() {
    this.removed = true
  }
  all() {
    return [this, ...this.children.flatMap((c) => c.all())]
  }
}
const command = 'gh pr view 7 --repo example/app --web'
async function setup() {
  const root = new Element('main'),
    calls = [],
    writes = []
  const doc = {
    createElement: (tag) => Object.assign(new Element(tag), { ownerDocument: doc }),
    execCommand: () => false
  }
  const board = {
    workerId: 'first',
    generation: 3,
    collectedAt: Date.parse('2026-01-01T12:00Z'),
    machines: ['local', 'dev-box'],
    failures: ['screen timeout'],
    notes: ['latest 300'],
    rows: ['Done', 'Running', 'Permanent', 'Waiting', 'Stopped'].map((state, i) => ({
      state,
      machine: [1, 4].includes(i) ? 'dev-box' : 'local',
      key: String(i),
      name: 'item' + i,
      reason: '<strong>ready</strong>',
      next: 'review',
      terminal: 'Resume',
      pr: '#7 OPEN',
      age: '30m',
      copyText: i === 3 ? command : undefined
    }))
  }
  let receive
  const plugin = {
    on: (event, fn) => {
      assert.equal(event, 'board.changed')
      receive = fn
    },
    request: async (method, args) => {
      calls.push([method, args])
      if (method === 'board.get') return board
      if (method === 'board.jump') return { ok: false, message: 'Permission denied' }
      return { refreshing: true, generation: 3 }
    }
  }
  const clipboard = {
    writeText: async (text) => {
      writes.push(text)
    }
  }
  mount(root, doc, plugin, clipboard)
  await tick()
  const elements = (tag) => root.all().filter((c) => c.tag === tag)
  const button = (text) => elements('button').find((c) => c.textContent === text)
  const text = () =>
    root
      .all()
      .map((c) => c.textContent)
      .join(' ')
  return { board, calls, writes, elements, button, text, doc, clipboard, receive }
}
test('boardView', async () => {
  const f = await setup()
  const rows = () => f.elements('article')
  assert.equal(rows().length, 4)
  assert.match(f.text(), /local · 3.*1 permanent.*dev-box · 2/)
  assert.match(f.text(), /12:00:00/)
  assert.match(f.text(), /screen timeout/)
  assert.match(f.text(), /latest 300/)
  assert.match(f.text(), /item3.*item4.*item0.*item1/)
  for (const row of rows()) {
    const content = row
      .all()
      .map((c) => c.textContent)
      .join(' ')
    for (const value of ['<strong>ready</strong>', 'review', 'Resume', '#7 OPEN', '30m'])
      assert.ok(content.includes(value))
  }
  await f.button('item3').onclick()
  assert.deepEqual(f.calls.at(-1), ['board.jump', { workerId: 'first', key: '3', generation: 3 }])
  assert.match(f.text(), /Permission denied/)
  f.button('Show permanent').onclick()
  assert.equal(rows().length, 5)
  await f.button('Refresh').onclick()
  assert.deepEqual(
    f.calls.filter(([name]) => name === 'board.refresh'),
    [['board.refresh', {}]]
  )
  f.receive({ ...f.board, generation: 4, rows: [] })
  f.receive(f.board)
  assert.equal(rows().length, 0)
})
test('copyGesture', async () => {
  const f = await setup()
  assert.deepEqual(f.writes, [])
  await f.button('Copy')?.onclick()
  assert.deepEqual(f.writes, [command])
  assert.equal(f.elements('button').filter((b) => b.textContent === 'Copy').length, 1)
  f.clipboard.writeText = async () => {
    throw Error('denied')
  }
  await f.button('Copy').onclick()
  assert.match(f.text(), /Press ⌘C \/ Ctrl\+C/)
  const field = f.elements('textarea').at(-1)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.value, command)
  let fallback
  f.doc.execCommand = (name) => {
    fallback = name
    return true
  }
  await f.button('Copy').onclick()
  assert.equal(fallback, 'copy')
  assert.deepEqual(f.calls, [['board.get', {}]])
})

test('copy does not navigate when the click bubbles', async () => {
  const f = await setup()
  const copy = f.button('Copy')
  const article = f.elements('article').find((row) => row.all().includes(copy))
  await copy.onclick()
  article.onclick({ target: { closest: (selectors) => (selectors.includes('button') ? copy : null) } })
  assert.deepEqual(f.calls, [['board.get', {}]])
})

test('worker diagnostics', async () => {
  const f = await setup()
  const failures = ['Settings · patterns invalid', 'Snapshot too large. Lower the workspace limit.']
  f.receive({ ...f.board, failures })
  assert.deepEqual(f.elements('aside').map((e) => e.textContent), failures)
})
test('restart resets generation', async () => {
  const f = await setup()
  await f.button('Refresh').onclick()
  f.receive({ ...f.board, workerId: 'second', generation: 1, rows: [], refreshing: false })
  assert.equal(f.elements('article').length, 0)
  assert.equal(f.button('Refresh').disabled, false)
})
test('legacy copy exception', async () => {
  const f = await setup()
  f.clipboard.writeText = f.doc.execCommand = () => { throw Error('denied') }
  await f.button('Copy').onclick()
  const field = f.elements('textarea').at(-1)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.style.cssText, '')
  assert.equal(field.value, command)
  assert.match(f.text(), /Press ⌘C/)
})

test('manual copy survives redraw', async () => {
  const f = await setup()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('Copy').onclick()
  const [before] = f.elements('textarea')
  assert.ok(before.selected)
  before.selected = false
  f.receive({ ...f.board, generation: 4 })
  const [field] = f.elements('textarea')
  assert.ok(field?.selected && field.readOnly)
  assert.equal(field.value, command)
  assert.match(f.text(), /Press ⌘C/)
  f.receive({ ...f.board, generation: 5, rows: [] })
  assert.equal(f.elements('textarea').length, 0)
})

test('row feedback survives redraw within one worker', async () => {
  const f = await setup()
  await f.button('Copy').onclick()
  await f.button('item0').onclick()
  f.receive({ ...f.board, generation: 4 })
  assert.match(f.text(), /Copied/)
  assert.match(f.text(), /Permission denied/)
  f.receive({ ...f.board, workerId: 'second' })
  assert.doesNotMatch(f.text(), /Copied|Permission denied/)
})

test('replacement row does not inherit a selected command', async () => {
  const f = await setup()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('Copy').onclick()
  assert.equal(f.elements('textarea')[0].value, command)
  const rows = [{ ...f.board.rows[3], name: 'replacement', copyText: 'tidy replacement' }]
  f.receive({ ...f.board, generation: 4, rows })
  assert.equal(f.button('Copy').title, 'tidy replacement')
  assert.equal(f.elements('textarea').length, 0)
})
