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
    this.textContent = ''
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
    failures: ['local · item0 · 画面 タイムアウト'],
    rowFailures: 1,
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
  const label = (el) => el.all().map((c) => c.textContent).filter(Boolean).join(' ')
  const button = (text) => elements('button').find((c) => c.textContent === text)
  const fold = (text) => elements('button').find((c) => c.className === 'fold' && label(c).includes(text))
  const text = () =>
    root
      .all()
      .map((c) => c.textContent)
      .join(' ')
  return { board, calls, writes, elements, button, fold, label, text, doc, clipboard, receive, plugin, root }
}
test('あなた待ちだけを札で出し、ほかは原因ごとの件数に畳む', async () => {
  const f = await setup()
  const rows = () => f.elements('article')
  assert.equal(rows().length, 1)
  assert.match(f.text(), /1 件があなた待ち/)
  const [card] = rows()
  assert.equal(card.className, 'card')
  assert.match(f.label(card), /マージするか決める item3 作業を終えました3/)
  assert.equal(f.elements('p')[0].title, '作業を終えました3')
  assert.doesNotMatch(f.text(), /ready|Resume|#7|30m|コピー|item[0124]|タイムアウト/)
  assert.match(f.text(), /止まっている.*1 Actions の課金 review.*見なくてよい.*1 走っている.*1 片付けてよい.*1 常設/)
  assert.match(f.text(), /1 読めなかったもの.*直近の PR 300件のみ.*この機械 3 · dev-box 2/)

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

  for (const name of ['Actions の課金', '走っている', '片付けてよい', '常設', '読めなかったもの']) f.fold(name).onclick()
  assert.deepEqual(rows().map((r) => r.className), ['card', 'item', 'item', 'item', 'item'])
  assert.match(f.text(), /item4 +dev-box/)
  assert.match(f.text(), /item0 +マージ済み/)
  assert.match(f.text(), /この機械 · item0 · 画面 タイムアウト/)
  assert.equal(f.elements('p').length, 1)

  await f.button('更新').onclick()
  assert.deepEqual(f.calls.filter(([name]) => name === 'board.refresh'), [['board.refresh', {}]])
})

test('あなた待ちが無い・読めていない・一覧を読めないを見分ける', async () => {
  const f = await setup()
  f.receive({ ...f.board, generation: 4, rows: f.board.rows.filter((r) => r.group !== 'yours') })
  assert.match(f.text(), /0 件があなた待ち.*あなた待ちの workspace はありません/)
  f.receive({ ...f.board, generation: 5, rows: [], failures: ['local · 一覧 タイムアウト'] })
  assert.match(f.text(), /まだ読めていません/)
  assert.doesNotMatch(f.text(), /件があなた待ち/)
  assert.deepEqual(f.elements('aside').map((e) => e.textContent), ['この機械 · 一覧 タイムアウト'])
  f.receive({ ...f.board, generation: 6, rows: [], failures: [], collectedAt: null, refreshing: true })
  assert.match(f.text(), /読み込み中…/)
  f.receive({ ...f.board, generation: 7, rows: [], failures: [], rowFailures: 0 })
  assert.match(f.text(), /0 件があなた待ち/)
  assert.doesNotMatch(f.text(), /workspace はありません/)
})

test('札は急ぎの頼みを先に並べ、頼みの言葉を原因から決める', async () => {
  const f = await setup()
  const base = f.board.rows[3]
  const rows = [['instructions', '返事をする'], ['review', 'マージするか決める'], ['approval', '承認するか決める'], ['resume', '再開のしかたを選ぶ（1 か 2）'], ['input', '入力する']]
    .map(([cause], i) => ({ ...base, cause, key: 'y' + i, name: 'y' + i, title: cause === 'review' ? '注文の取消' : undefined, machine: i ? 'local' : 'dev-box' }))
  f.receive({ ...f.board, generation: 4, rows })
  const cards = f.elements('article')
  assert.deepEqual(cards.map((c) => c.all().find((e) => e.className === 'ask').textContent),
    ['承認するか決める', '再開のしかたを選ぶ（1 か 2）', '入力する', 'マージするか決める', '返事をする'])
  assert.deepEqual(cards.map((c) => c.className), ['card urgent', 'card urgent', 'card urgent', 'card', 'card'])
  assert.match(f.label(cards[3]), /注文の取消.*y1/)
  assert.match(f.label(cards[4]), /y0 .*dev-box/)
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
  f.receive({ ...f.board, failures, rowFailures: 0 })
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
  f.fold('片付けてよい').onclick()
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

test('止まっている原因の件数と開閉は worker に従う', async () => {
  const f = await setup()
  const extra = { ...f.board.rows[4], key: '5', name: 'item5' }
  const board = { ...f.board, rows: [...f.board.rows, extra, { ...extra, key: '6', name: 'item6', cause: 'conflict', next: 'main を取り込む' }] }
  f.receive(board)
  const folds = f.elements('button').filter((b) => b.className === 'fold').map(f.label)
  assert.deepEqual(folds.slice(0, 2), ['2 Actions の課金 review', '1 マージ先と衝突 main を取り込む'])
  assert.equal(f.button('item4'), undefined)
  f.fold('Actions の課金').onclick()
  f.elements('button').filter((b) => b.textContent === '詳細').at(-1).onclick()
  f.receive({ ...board, generation: 4 })
  assert.ok(f.button('item4') && f.button('item5') && !f.button('item6'))
  assert.equal(f.elements('p').length, 1)
  assert.equal(f.fold('Actions の課金').ariaExpanded, 'true')
  await f.button('item5').onclick()
  assert.equal(f.calls.at(-1)[1].key, '5')
  f.receive({ ...board, workerId: 'new' })
  assert.equal(f.button('item4'), undefined)
  assert.equal(f.button('コピー'), undefined)
})

test('止まっている原因の次の一手は、行ごとに違えば出さない', async () => {
  const f = await setup()
  const stop = f.board.rows[4]
  f.receive({ ...f.board, rows: [stop, { ...stop, key: '9', name: 'item9', next: '別の手' }] })
  assert.equal(f.label(f.fold('Actions の課金')), '2 Actions の課金')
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
  const cards = f.elements('article')
  assert.deepEqual(cards.map((card) => [card.all().find((e) => e.className === 't').textContent,
    card.all().find((e) => e.className === 'more').ariaExpanded]), [['b', 'false'], ['a', 'true']])
  assert.equal(f.elements('textarea')[0], field)
  assert.ok(field.selected && field.readOnly)
  assert.equal(field.value, command)
  assert.match(f.text(), /⌘C \/ Ctrl\+C/)
})

test('自分で足した待ちの画面も、レビュー待ちより先に並べる', async () => {
  const f = await setup()
  const review = f.board.rows[3]
  f.receive({ ...f.board, rows: [review, { ...review, cause: 'custom-waiting', name: 'prompt', key: 'p' }] })
  assert.deepEqual(f.elements('article').map((e) => e.children[1].textContent), ['prompt', 'item3'])
})

test('一部の機械の一覧を読めないときは、待ちが無いと言い切らない', async () => {
  const f = await setup()
  f.receive({ ...f.board, rows: [f.board.rows[0]], failures: ['dev-box · 一覧 タイムアウト'], rowFailures: 0 })
  assert.match(f.text(), /0 件があなた待ち（読めた範囲）/)
  assert.match(f.text(), /読めた範囲には、あなた待ちの workspace はありません/)
  f.receive({ ...f.board, rows: [f.board.rows[0]], failures: [], rowFailures: 0 })
  assert.doesNotMatch(f.text(), /読めた範囲/)
})

test('札のボタン以外の所を押しても、その workspace へ移る', async () => {
  const f = await setup()
  const [card] = f.elements('article')
  card.onclick({ target: { closest: () => null } })
  await tick()
  assert.deepEqual(f.calls.at(-1), ['board.jump', { workerId: 'first', key: '3', generation: 3 }])
})

test('機械の名前に区切りの文字が入っていても、一覧の失敗は全体の失敗として出す', async () => {
  const f = await setup()
  f.receive({ ...f.board, rows: [f.board.rows[0]], failures: ['Dev · Box · 一覧 アクセス拒否'], rowFailures: 0 })
  assert.match(f.text(), /読めた範囲には、あなた待ちの workspace はありません/)
  assert.deepEqual(f.elements('aside').map((e) => e.textContent), ['Dev · Box · 一覧 アクセス拒否'])
})

test('一覧の失敗は、行の失敗の数で分けて全体の失敗として出し、区切りを含む環境名は受け付けない', async () => {
  const f = await setup()
  const w = { worktreeId: 'key-a', path: '/home/dev/work/item0', isMainWorktree: true }
  const run = async (_, a) => (a.includes('--environment') ? { ok: false } : { ok: true, result: { worktrees: [w] } })
  assert.deepEqual(settings({ environments: '["local · item0"]' }).failures, ['設定 · environments が無効です'])
  const b = await collect(settings({ environments: '["dev-box"]' }), { folder: async () => true, run })
  assert.deepEqual([b.rowFailures, b.failures], [0, ['dev-box · 一覧 アクセス拒否']])
  f.receive({ ...b, workerId: 'first', generation: 4 })
  assert.match(f.text(), /読めた範囲には、あなた待ちの workspace はありません/)
  assert.equal(f.elements('aside').length, 1)
})

test('頼みの言葉・古い版・閉じた詳細と知らせの持ち越し', async () => {
  const f = await setup()
  const base = f.board.rows[3]
  f.receive({ ...f.board, generation: 4, rows: [{ ...base, cause: 'no-checks', key: 'a' }, { ...base, cause: 'custom-waiting', key: 'b', name: 'b' }] })
  assert.deepEqual(f.elements('article').map((c) => c.all().find((e) => e.className === 'ask').textContent), ['確かめる', '受け入れるか決める'])
  f.receive({ ...f.board, generation: 2, rows: [] })
  assert.equal(f.elements('article').length, 2)
  f.receive({ ...f.board, generation: 5 })
  f.button('詳細').onclick()
  f.receive({ ...f.board, workerId: 'second', generation: 1 })
  assert.ok(f.button('詳細') && !f.button('詳細を閉じる'))
  f.button('詳細').onclick()
  await f.button('コピー').onclick()
  f.receive({ ...f.board, workerId: 'second', generation: 2, rows: [] })
  f.receive({ ...f.board, workerId: 'second', generation: 3 })
  assert.ok(f.button('詳細') && !f.button('詳細を閉じる'))
  assert.doesNotMatch(f.text(), /コピーしました/)
  const statuses = f.root.all().filter((e) => e.role === 'status')
  assert.equal(statuses.length, 1 + f.elements('article').length)
  f.fold('Actions の課金').onclick()
  const sub = f.root.all().filter((e) => e.className === 'meta').map((e) => e.children[0])
  assert.ok(sub.some((e) => e.textContent))
  assert.deepEqual(sub.map((e) => e.title), sub.map((e) => e.textContent))
})

test('更新と移動に失敗したら、そう知らせて押し直せるようにする', async () => {
  const f = await setup()
  const request = f.plugin.request
  let release
  f.plugin.request = async (method, args) => {
    if (method === 'board.refresh') {
      await new Promise((resolve) => (release = resolve))
      return { refreshing: false, generation: 3 }
    }
    return request(method, args)
  }
  const refresh = f.button('更新')
  const pending = refresh.onclick()
  assert.equal(refresh.disabled, true)
  f.calls.length = 0
  release()
  await pending
  assert.deepEqual(f.calls, [['board.get', {}]])
  f.plugin.request = async () => { throw Error('gone') }
  const again = f.button('更新')
  await again.onclick()
  assert.match(f.text(), /更新できませんでした/)
  assert.equal(again.disabled, false)
  await f.button('item3').onclick()
  assert.match(f.text(), /ワークスペースを開けませんでした/)
})

test('コピーの写し方', async () => {
  const f = await setup()
  f.button('詳細').onclick()
  f.clipboard.writeText = async () => { throw Error('blocked') }
  await f.button('コピー').onclick()
  assert.equal(f.elements('textarea').length, 1)
  f.clipboard.writeText = async () => {}
  await f.button('コピー').onclick()
  assert.equal(f.elements('textarea').length, 0)
  f.clipboard.writeText = async () => { throw Error('blocked') }
  let seen
  f.doc.execCommand = () => {
    const field = f.elements('textarea')[0]
    seen = [field.style.cssText, field.selected]
    return true
  }
  await f.button('コピー').onclick()
  assert.deepEqual(seen, ['position:fixed;left:-10000px', true])
  assert.ok(f.elements('textarea').every((e) => e.removed))
  assert.doesNotMatch(f.text(), /⌘C/)
  assert.match(f.text(), /コピーしました/)
  f.doc.execCommand = () => false
  await f.button('コピー').onclick()
  assert.equal(f.elements('textarea').filter((e) => !e.removed).length, 1)
  f.button('詳細を閉じる').onclick()
  assert.equal(f.elements('textarea').length, 0)
})

test('最初の読み込みに失敗したら、開き直すよう知らせる', async () => {
  const root = new Element('main')
  const doc = { createElement: (tag) => Object.assign(new Element(tag), { ownerDocument: doc }) }
  mount(root, doc, { on: () => {}, request: async () => { throw Error('gone') } })
  await tick()
  assert.deepEqual(root.children.map((c) => c.textContent), ['パネルを開き直してください。'])
})
