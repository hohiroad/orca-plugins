import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { collect } from '../src/collect.ts'
import { settings } from '../src/settings.ts'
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
  querySelector(tag) {
    return this.all().find((c) => c.tag === tag)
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
    failures: ['画面 タイムアウト'],
    notes: ['直近の PR 300件のみ'],
    rows: ['Done', 'Running', 'Permanent', 'Waiting', 'Stopped'].map((state, i) => ({
      state,
      group: ['cleanup', 'running', 'permanent', 'yours', 'stopped'][i],
      cause: ['merged', 'working', 'main', 'review', 'billing'][i],
      lastAssistantMessage: '作業を終えました' + i,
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
      if (method === 'board.jump') return { ok: false, message: 'アクセス拒否' }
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
  assert.equal(rows().length, 1)
  assert.match(f.text(), /この機械 3.*dev-box 2/)
  assert.match(f.text(), /12:00:00/)
  assert.match(f.text(), /画面 タイムアウト/)
  assert.match(f.text(), /直近の PR 300件のみ/)
  assert.match(f.text(), /あなたの番 1.*止まっている 1.*走っている 1.*片付け候補 1/)
  assert.match(f.text(), /item3.*この機械.*review.*作業を終えました3/)
  assert.equal(f.elements('p')[0].title, '作業を終えました3')
  assert.doesNotMatch(f.text(), /ready|Resume|#7|30m|コピー|item[0124]/)
  f.button('詳細').onclick()
  assert.deepEqual(f.calls, [['board.get', {}]])
  for (const value of ['<strong>ready</strong>', '端末', 'Resume', '#7 OPEN', '30m', 'コピー'])
    assert.ok(f.text().includes(value))
  f.receive({ ...f.board, generation: 4 })
  assert.ok(f.button('コピー'))
  f.button('詳細を閉じる').onclick()
  assert.equal(f.button('コピー'), undefined)
  assert.deepEqual(f.calls, [['board.get', {}]])
  await f.button('item3').onclick()
  assert.deepEqual(f.calls.at(-1), ['board.jump', { workerId: 'first', key: '3', generation: 4 }])
  assert.match(f.text(), /アクセス拒否/)
  f.button('常設を表示').onclick()
  assert.equal(rows().length, 2)
  f.button('走っている 1').onclick()
  f.button('片付け候補 1').onclick()
  f.button('マージ済み 1件').onclick()
  assert.equal(rows().length, 4)
  assert.equal(f.elements('p').length, 1)
  await f.button('更新').onclick()
  assert.deepEqual(
    f.calls.filter(([name]) => name === 'board.refresh'),
    [['board.refresh', {}]]
  )
  f.receive({ ...f.board, generation: 4, rows: [] })
  f.receive(f.board)
  assert.equal(rows().length, 0)
  assert.match(f.text(), /あなたの番の workspace はありません/)
})
test('copyGesture', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  assert.deepEqual(f.writes, [])
  await f.button('コピー')?.onclick()
  assert.deepEqual(f.writes, [command])
  assert.equal(f.elements('button').filter((b) => b.textContent === 'コピー').length, 1)
  f.clipboard.writeText = async () => {
    throw Error('denied')
  }
  await f.button('コピー').onclick()
  assert.match(f.text(), /⌘C \/ Ctrl\+C でコピー/)
  const field = f.elements('textarea').at(-1)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.value, command)
  let fallback
  f.doc.execCommand = (name) => {
    fallback = name
    return true
  }
  await f.button('コピー').onclick()
  assert.equal(fallback, 'copy')
  assert.deepEqual(f.calls, [['board.get', {}]])
})

test('copy does not navigate when the click bubbles', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  const copy = f.button('コピー')
  const article = f.elements('article').find((row) => row.all().includes(copy))
  await copy.onclick()
  article.onclick({ target: { closest: (selectors) => (selectors.includes('button') ? copy : null) } })
  assert.deepEqual(f.calls, [['board.get', {}]])
})

test('worker diagnostics', async () => {
  const f = await setup()
  const failures = ['設定 · patterns が無効です', '収集結果が大きすぎます。']
  f.receive({ ...f.board, failures })
  assert.deepEqual(f.elements('aside').map((e) => e.textContent), failures)
})
test('restart resets generation', async () => {
  const f = await setup()
  await f.button('更新').onclick()
  f.receive({ ...f.board, workerId: 'second', generation: 1, rows: [], refreshing: false })
  assert.equal(f.elements('article').length, 0)
  assert.equal(f.button('更新').disabled, false)
})
test('legacy copy exception', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  f.clipboard.writeText = f.doc.execCommand = () => { throw Error('denied') }
  await f.button('コピー').onclick()
  const field = f.elements('textarea').at(-1)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.style.cssText, '')
  assert.equal(field.value, command)
  assert.match(f.text(), /⌘C/)
})

test('manual copy survives redraw', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('コピー').onclick()
  const [before] = f.elements('textarea')
  assert.ok(before.selected)
  before.selected = false
  f.receive({ ...f.board, generation: 4 })
  const [field] = f.elements('textarea')
  assert.ok(field?.selected && field.readOnly)
  assert.equal(field.value, command)
  assert.match(f.text(), /⌘C/)
  f.receive({ ...f.board, generation: 5, rows: [] })
  assert.equal(f.elements('textarea').length, 0)
})

test('row feedback survives redraw within one worker', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  await f.button('コピー').onclick()
  f.button('片付け候補 1').onclick()
  f.button('マージ済み 1件').onclick()
  await f.button('item0').onclick()
  f.receive({ ...f.board, generation: 4 })
  assert.match(f.text(), /コピーしました/)
  assert.match(f.text(), /アクセス拒否/)
  f.receive({ ...f.board, workerId: 'second' })
  assert.doesNotMatch(f.text(), /コピーしました|アクセス拒否/)
})

test('replacement row does not inherit a selected command', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('コピー').onclick()
  assert.equal(f.elements('textarea')[0].value, command)
  const rows = [{ ...f.board.rows[3], key: '5', name: 'replacement', copyText: 'tidy replacement' }]
  f.receive({ ...f.board, generation: 4, rows })
  assert.equal(f.button('コピー'), undefined)
  assert.equal(f.button('詳細を閉じる'), undefined)
  f.button('詳細').onclick()
  assert.equal(f.button('コピー').title, 'tidy replacement')
  assert.equal(f.elements('textarea').length, 0)
})

test('同じ行でコマンドが変わると、選んでいた古いコマンドを捨てる', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('コピー').onclick()
  assert.equal(f.elements('textarea')[0].value, command)
  const rows = f.board.rows.map((row) => (row.key === '3' ? { ...row, copyText: 'tidy item3' } : row))
  f.receive({ ...f.board, generation: 4, rows })
  assert.equal(f.elements('textarea').length, 0)
  assert.equal(f.button('コピー').title, 'tidy item3')
})

test('cause counts and expansion follow the worker', async () => {
  const f = await setup()
  const extra = { ...f.board.rows[4], key: '5', name: 'item5' }
  const board = { ...f.board, rows: [...f.board.rows, extra, { ...extra, key: '6', name: 'item6', cause: 'conflict' }] }
  f.receive(board)
  assert.ok(f.button('止まっている 3'))
  f.button('止まっている 3').onclick()
  assert.equal(f.elements('button').filter((b) => b.textContent === 'Actions の課金 2件').length, 1)
  assert.ok(f.button('main と衝突 1件'))
  assert.equal(f.button('item4'), undefined)
  f.button('Actions の課金 2件').onclick()
  f.button('詳細').onclick()
  f.receive({ ...board, generation: 4 })
  assert.ok(f.button('item4') && f.button('item5') && !f.button('item6'))
  assert.equal(f.elements('p').length, 1)
  await f.button('item5').onclick()
  assert.equal(f.calls.at(-1)[1].key, '5')
  f.receive({ ...board, workerId: 'new' })
  assert.equal(f.button('item4'), undefined)
  assert.equal(f.button('コピー'), undefined)
})

test('発言がない行は一段で、詳細ボタンのクリックが伝播しても移動しない', async () => {
  const f = await setup()
  const row = { ...f.board.rows[3], lastAssistantMessage: undefined }
  f.receive({ ...f.board, rows: [row] })
  const [article] = f.elements('article')
  const detail = f.button('詳細')
  assert.ok(article.all().includes(detail))
  assert.equal(f.elements('p').length, 0)
  detail.onclick()
  article.onclick({ target: { closest: (selectors) => selectors.includes('button') ? detail : null } })
  assert.deepEqual(f.calls, [['board.get', {}]])
  assert.ok(f.button('コピー'))
  f.receive({ ...f.board, rows: [{ ...row, key: 'other' }] })
  assert.equal(f.button('コピー'), undefined)
})

test('並び替えても同じ行に詳細と手動コピーの選択を保つ', async () => {
  const f = await setup()
  const rowKeys = new Map()
  async function scan(ids, generation) {
    const worktrees = ids.map((worktreeId) => ({
      worktreeId, path: '/home/dev/' + worktreeId, repo: 'app', branch: 'topic', agents: []
    }))
    const run = async (_, args) => {
      switch (args.slice(0, 2).join(' ')) {
        case 'worktree ps': return { ok: true, result: { worktrees } }
        case 'repo view': return { nameWithOwner: 'example/app' }
        case 'pr list': return [{ number: 7, state: 'OPEN', headRefName: 'topic',
          headRepository: { nameWithOwner: 'example/app' }, updatedAt: '2026-01-01T00:00Z' }]
        case 'pr view': return { number: 7, state: 'OPEN', mergeStateStatus: 'CLEAN', isDraft: false, statusCheckRollup: [] }
        default: throw Error('unexpected')
      }
    }
    const board = await collect(settings({}), { rowKeys, run, folder: async () => true })
    f.receive({ ...board, workerId: 'first', generation })
  }
  await scan(['a', 'b'], 4)
  f.button('詳細').onclick()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('コピー').onclick()
  const [field] = f.elements('textarea')
  assert.ok(field.selected)
  field.selected = false
  await scan(['b', 'a'], 5)
  const lines = f.elements('div').filter((el) => el.className === 'line')
  assert.deepEqual(lines.map((line) => [line.children[0].textContent, line.children.at(-1).ariaExpanded]),
    [['b', 'false'], ['a', 'true']])
  assert.equal(f.elements('textarea')[0], field)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.value, command)
  assert.match(f.text(), /⌘C \/ Ctrl\+C/)
})
