import { readFileSync } from 'node:fs'
import { isSeen } from '../src/protocol.ts'
import { markNoteOpened, setNoteField, sortNotes } from '../src/core/store.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { MARKDOWN_TAGS, decodeEntities, foldBody, markdownLine, oneLine, renderMarkdown, renderMarkdownCached } from '../src/frame/markdown.ts'
import { escapeHtml, h, isAllowedAttr, isSafeHref, patch, stablePositions, toHtml } from '../src/frame/vdom.ts'
import { replyKeyAction, titleKeyAction } from '../src/frame/keys.ts'
import { createActions } from '../src/frame/actions.ts'
import { createStore, emptyText, foldThread, hostOptions, initialState, relativeTime, visibleNotes, EMPTY_SNAPSHOT } from '../src/frame/state.ts'
import { view } from '../src/frame/view.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FRAME = path.join(ROOT, 'src', 'frame')

// ---------------------------------------------------------------------------------------------
// Helpers

function walk(node, visit) {
  if (typeof node === 'string') return
  visit(node)
  for (const c of node.children) walk(c, visit)
}

function findAll(node, pred) {
  const out = []
  walk(node, (n) => {
    if (pred(n)) out.push(n)
  })
  return out
}

function textOf(node) {
  if (typeof node === 'string') return node
  return node.children.map(textOf).join('')
}

function find(node, pred) {
  return findAll(node, pred)[0] ?? null
}

/** The fake DOM's elements under `node` that match. */
function domAll(node, pred, out = []) {
  for (const c of node.childNodes) {
    if (c.nodeType === 1 && pred(c)) out.push(c)
    domAll(c, pred, out)
  }
  return out
}

const byLabel = (label) => (n) => n.attrs['aria-label'] === label
const byText = (text) => (n) => n.tag === 'button' && textOf(n) === text

/** Every element a Markdown tree holds is allowed, with allowed attributes only. */
function assertSafeTree(tree, source) {
  walk(tree, (n) => {
    assert.ok(MARKDOWN_TAGS.has(n.tag), `tag <${n.tag}> from ${JSON.stringify(source)}`)
    assert.deepEqual(Object.keys(n.on), [], `handler on <${n.tag}> from ${JSON.stringify(source)}`)
    for (const [name, value] of Object.entries(n.attrs)) {
      if (value === undefined) continue
      assert.ok(isAllowedAttr(name, value), `attribute ${name}=${JSON.stringify(value)} from ${JSON.stringify(source)}`)
      assert.ok(!/^on/i.test(name), `event attribute ${name}`)
    }
    if (n.tag === 'a') assert.ok(isSafeHref(n.attrs.href), `href ${n.attrs.href}`)
  })
  const html = toHtml(tree)
  assert.doesNotMatch(html, /<(script|iframe|img|svg|math|object|embed|style|link|meta|form|base|frame)\b/i, html)
  assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, html)
  assert.doesNotMatch(html, /href="(?!https?:|mailto:)/i, html)
}

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0)

function note(over = {}) {
  return {
    id: 'note_mi3k2x_ab12cd',
    title: 'Deploy?',
    body: 'Body **bold**',
    level: 'warn',
    source: 'http',
    tags: ['deploy'],
    pinned: false,
    read: false,
    archived: false,
    createdAt: NOW - 5 * 60_000,
    updatedAt: NOW - 5 * 60_000,
    terminalId: 'term_7',
    workspaceId: 'ws_1',
    workspaceName: 'api',
    branch: 'main',
    agent: 'claude',
    dedupeKey: 'deploy',
    hostLabel: 'dev-box',
    ...over
  }
}

function snapshot(notes, over = {}) {
  return {
    ...EMPTY_SNAPSHOT,
    notes,
    unreadCount: notes.filter((n) => !n.read && !n.archived).length,
    replyEnabled: true,
    ...over
  }
}

function withRead(snap, { id, read }) {
  return snapshot(snap.notes.map((n) => (n.id === id ? { ...n, read: read ?? n.read, unseen: undefined, openedAt: n.updatedAt + 1 } : n)))
}

/** A bridge that records every request and answers from a table. */
function fakeBridge(answers = {}, options = {}) {
  const calls = []
  const opened = []
  const bridge = {
    calls,
    opened,
    async request(name, input) {
      calls.push(input === undefined ? [name] : [name, input])
      const answer = answers[name]
      if (answer instanceof Error) throw answer
      return typeof answer === 'function' ? answer(input) : answer
    }
  }
  if (options.shell !== false) {
    bridge.openExternal = async (url) => {
      opened.push(url)
      return { opened: true }
    }
  }
  return bridge
}

function setup(state = {}, answers = {}, options = {}) {
  const store = createStore({ ...initialState(NOW), loading: false, ...state })
  const bridge = fakeBridge({ ...Object.fromEntries(['inbox.setRead', 'inbox.opened'].map((name) => [name, (input) => withRead(store.get().snapshot, input)])), ...answers }, options)
  const actions = createActions(bridge, store)
  return { store, bridge, actions }
}

function keyEvent(key, over = {}) {
  const ev = {
    key,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    keyCode: key === 'Enter' ? 13 : 0,
    defaultPrevented: false,
    target: { value: over.value ?? '' },
    preventDefault() {
      this.defaultPrevented = true
    },
    ...over
  }
  if (over.value !== undefined) ev.target = over.target ?? { value: over.value }
  return ev
}

// ---------------------------------------------------------------------------------------------
// Markdown: what may reach the page

test('markdown: raw HTML, scripts and event attributes are shown as text, never as elements', { timeout: 10_000 }, () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<SCRIPT SRC=//x.example/x.js></SCRIPT>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<a href="javascript:alert(1)">x</a>',
    '<div onclick="alert(1)">\n*inside*\n</div>',
    '<style>body{display:none}</style>',
    '<meta http-equiv="refresh" content="0;url=https://x.example">',
    '<form action="https://x.example"><input name=a></form>',
    '**bold <b onmouseover=alert(1)>tag</b>**',
    '- item <img src=x onerror=alert(1)>\n- [x] task <script>x</script>',
    '| a | b |\n|---|---|\n| <script>x</script> | <img src=x onerror=y> |',
    '> quote <iframe src=x></iframe>',
    '[text <img src=x onerror=alert(1)>](https://ok.example)',
    '`<script>code</script>`',
    '```html\n<script>alert(1)</script>\n```',
    '<!-- comment --><x-foo onfocus=alert(1) autofocus>',
    '&lt;script&gt;alert(1)&lt;/script&gt;',
    '<a href="https://ok.example" onclick="alert(1)">ok</a>'
  ]
  for (const source of payloads) assertSafeTree(renderMarkdown(source), source)

  const html = toHtml(renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>'))
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  // Inline raw HTML stays text inside the paragraph, the Markdown around it still renders.
  assert.equal(toHtml(renderMarkdown('**a <b>x</b>**')), '<div class="md"><p><strong>a &lt;b&gt;x&lt;/b&gt;</strong></p></div>')
  // Code keeps its text exactly; a block is pre > code.
  assert.equal(toHtml(renderMarkdown('```\nif (a<b) x()\n```')), '<div class="md"><pre><code>if (a&lt;b) x()</code></pre></div>')
  assert.equal(toHtml(renderMarkdown('`&amp;`')), '<div class="md"><p><code>&amp;amp;</code></p></div>')
})

test('markdown: links keep only http, https and mailto; images show their alt text', { timeout: 10_000 }, () => {
  const cases = [
    ['[a](https://ok.example/x?y=1)', 'https://ok.example/x?y=1'],
    ['[a](http://ok.example)', 'http://ok.example'],
    ['[a](mailto:dev@example.com)', 'mailto:dev@example.com'],
    ['<https://auto.example/path>', 'https://auto.example/path'],
    ['[a](javascript:alert(1))', null],
    ['[a](JAVASCRIPT:alert(1))', null],
    ['[a](java\tscript:alert(1))', null],
    ['[a](%6Aavascript:alert(1))', null],
    ['[a](data:text/html;base64,PHNjcmlwdD4=)', null],
    ['[a](vbscript:msgbox)', null],
    ['[a](file:///etc/passwd)', null],
    ['[a](/relative/path)', null],
    ['[a](//evil.example/x)', null],
    ['[a](#anchor)', null],
    ['[a][r]\n\n[r]: javascript:alert(2)', null]
  ]
  for (const [source, href] of cases) {
    const tree = renderMarkdown(source)
    assertSafeTree(tree, source)
    const links = findAll(tree, (n) => n.tag === 'a')
    if (href === null) {
      assert.equal(links.length, 0, source)
      assert.match(textOf(tree), /a/, `${source}: link text stays`)
    } else {
      assert.equal(links.length, 1, source)
      assert.equal(links[0].attrs.href, href, source)
      assert.equal(links[0].attrs.rel, 'noopener noreferrer')
    }
  }
  const image = renderMarkdown('![a cat](https://img.example/cat.png "t")')
  assert.equal(findAll(image, (n) => n.tag === 'img').length, 0)
  assert.equal(textOf(image), 'a cat')
  assert.equal(textOf(renderMarkdown('![](https://img.example/x.png)')), '')
})

test('markdown: GitHub-flavoured blocks render as their elements', { timeout: 10_000 }, () => {
  const tree = renderMarkdown(
    '# Title\n\n- [x] done\n- [ ] todo\n\n3. three\n4. four\n\n| l | c | r |\n|:-|:-:|-:|\n| 1 | 2 | 3 |\n\n> quoted\n\n---\n\n~~gone~~ *em* line  \nbreak'
  )
  assertSafeTree(tree, 'gfm')
  const html = toHtml(tree)
  assert.match(html, /<h1>Title<\/h1>/)
  assert.match(html, /<li><input type="checkbox" checked disabled>done<\/li><li><input type="checkbox" disabled>todo<\/li>/)
  assert.match(html, /<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/)
  assert.match(html, /<th data-align="left">l<\/th><th data-align="center">c<\/th><th data-align="right">r<\/th>/)
  assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote><hr>/)
  assert.match(html, /<del>gone<\/del> <em>em<\/em> line<br>break/)
  assert.equal(toHtml(renderMarkdown('1. one')), '<div class="md"><ol><li>one</li></ol></div>')
  // A loose list keeps its paragraphs.
  assert.match(toHtml(renderMarkdown('- a\n\n- b')), /<ul><li><p>a<\/p><\/li><li><p>b<\/p><\/li><\/ul>/)
})

test('markdown: entity references become characters, and only as text', { timeout: 10_000 }, () => {
  assert.equal(decodeEntities('a &amp; b &lt;i&gt; &quot;q&quot; &#39;s&#39; &#x1F600; &nbsp;'), 'a & b <i> "q" \'s\' 😀  ')
  assert.equal(decodeEntities('&bogus; &#xD800; &#1114112; &#0;'), '&bogus; &#xD800; &#1114112; &#0;')
  const tree = renderMarkdown('&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.deepEqual(tree.children[0].children, ['<script>alert(1)</script>'])
  assert.equal(toHtml(tree), '<div class="md"><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></div>')
})

test('markdown: the cache returns the same tree for the same text and stays bounded', { timeout: 10_000 }, () => {
  const a = renderMarkdownCached('cached **text**')
  assert.equal(renderMarkdownCached('cached **text**'), a)
  for (let i = 0; i < 600; i += 1) renderMarkdownCached(`filler ${i}`)
  assert.notEqual(renderMarkdownCached('cached **text**'), a)
})

// ---------------------------------------------------------------------------------------------
// The DOM layer

class FakeNode {
  constructor(nodeType) {
    this.nodeType = nodeType
    this.childNodes = []
    this.parentNode = null
    this._text = ''
  }
  get textContent() {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v) {
    this._text = v
  }
  insertBefore(node, ref) {
    if (node.parentNode === this) this.moves?.push(['insertBefore', node])
    if (node.parentNode) node.parentNode.removeChild(node)
    const at = ref === null ? this.childNodes.length : this.childNodes.indexOf(ref)
    assert.ok(at >= 0, 'insertBefore: reference is not a child')
    this.childNodes.splice(at, 0, node)
    node.parentNode = this
    return node
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node)
    assert.ok(at >= 0, 'removeChild: not a child')
    this.childNodes.splice(at, 1)
    node.parentNode = null
    return node
  }
}

class FakeElement extends FakeNode {
  constructor(tag, log, moves) {
    super(1)
    this.moves = moves
    this.tagName = tag.toUpperCase()
    this.attributes = {}
    this.listeners = {}
    this.log = log
    this._value = ''
  }
  setAttribute(name, value) {
    this.attributes[name] = value
  }
  removeAttribute(name) {
    delete this.attributes[name]
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] ?? []) fn({ type, target: this, ...event })
  }
  get value() {
    return this._value
  }
  set value(v) {
    this.log.push(['value', this.tagName, v])
    this._value = v
  }
}

function fakeDocument(options = {}) {
  const log = []
  const moves = []
  return {
    log,
    moves,
    created: [],
    createElement(tag) {
      const el = new FakeElement(tag, log, moves)
      if (options.moveBefore) {
        // Like Chromium's: only for a node already in this parent, and it keeps the node's state.
        el.moveBefore = function (node, ref) {
          assert.equal(node.parentNode, this, 'moveBefore: not a child')
          moves.push(['moveBefore', node])
          this.childNodes.splice(this.childNodes.indexOf(node), 1)
          const at = ref === null ? this.childNodes.length : this.childNodes.indexOf(ref)
          assert.ok(at >= 0, 'moveBefore: reference is not a child')
          this.childNodes.splice(at, 0, node)
        }
      }
      this.created.push(el)
      return el
    },
    createTextNode(text) {
      const n = new FakeNode(3)
      n._text = text
      return n
    }
  }
}

test('dom: patch never writes event attributes or unsafe links, and builds only with createElement', { timeout: 10_000 }, () => {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  patch(
    doc,
    root,
    h(
      'div',
      { attrs: { onclick: 'alert(1)', onmouseover: 'x', style: 'x', srcdoc: '<b>', class: 'ok' } },
      h('a', { attrs: { href: 'javascript:alert(1)' } }, 'bad'),
      h('a', { attrs: { href: 'https://ok.example' } }, 'good'),
      '<script>alert(1)</script>'
    )
  )
  const div = root.childNodes[0]
  assert.deepEqual(div.attributes, { class: 'ok' })
  assert.deepEqual(div.childNodes[0].attributes, {})
  assert.deepEqual(div.childNodes[1].attributes, { href: 'https://ok.example' })
  // Text stays a text node, whatever it says.
  assert.equal(div.childNodes[2].nodeType, 3)
  assert.equal(div.childNodes[2].textContent, '<script>alert(1)</script>')
  assert.equal(escapeHtml(`<"'&>`), '&lt;&quot;&#39;&amp;&gt;')
})

test('dom: a keyed field survives re-renders and reordering, and its value is written only when it differs', { timeout: 10_000 }, () => {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  const tree = (items, draft, extra) =>
    h(
      'div',
      null,
      extra ? h('p', { key: 'notice' }, 'Notice') : null,
      items.map((id) => h('article', { key: id }, id)),
      h('textarea', { key: 'reply', props: { value: draft }, on: { input: () => {} } })
    )
  patch(doc, root, tree(['a', 'b', 'c'], ''))
  const box = root.childNodes[0]
  const textarea = box.childNodes[3]
  const articleB = box.childNodes[1]
  assert.equal(textarea.tagName, 'TEXTAREA')

  // The person types; the state follows; the re-render must not write the value back.
  textarea._value = 'こんにちは'
  doc.log.length = 0
  patch(doc, root, tree(['c', 'b', 'a'], 'こんにちは', true))
  assert.equal(box.childNodes[4], textarea, 'same element')
  assert.deepEqual(doc.log, [], 'no value write while it matches')
  assert.deepEqual(box.childNodes.map((n) => n.textContent), ['Notice', 'c', 'b', 'a', ''])
  assert.equal(box.childNodes[2], articleB, 'keyed elements move, not rebuilt')

  patch(doc, root, tree(['a'], ''))
  assert.deepEqual(doc.log, [['value', 'TEXTAREA', '']], 'cleared once after sending')
  assert.equal(box.childNodes.length, 2)
  assert.equal(articleB.parentNode, null, 'removed')
})

test('dom: handlers are swapped in place, a select gets its value after its options, a reused tree is skipped', { timeout: 10_000 }, () => {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  const seen = []
  const select = (value, tag) =>
    h(
      'div',
      null,
      h('select', { key: 's', props: { value }, on: { change: () => seen.push(tag) } }, h('option', { attrs: { value: 'a' } }, 'A'), h('option', { attrs: { value: 'b' } }, 'B'))
    )
  patch(doc, root, select('b', 'first'))
  const el = root.childNodes[0].childNodes[0]
  assert.equal(el.childNodes.length, 2)
  assert.deepEqual(doc.log, [['value', 'SELECT', 'b']])
  patch(doc, root, select('b', 'second'))
  el.dispatch('change')
  assert.deepEqual(seen, ['second'])
  assert.equal(el.listeners.change.length, 1, 'one listener, current handler')

  // A reused tree is not walked again: a field inside keeps what the person typed.
  const shared = h('p', null, h('input', { props: { value: 'cached' } }))
  patch(doc, root, h('div', null, shared))
  const input = root.childNodes[0].childNodes[0].childNodes[0]
  input._value = 'typed'
  const created = doc.created.length
  doc.log.length = 0
  patch(doc, root, h('div', null, shared))
  assert.equal(doc.created.length, created)
  assert.deepEqual(doc.log, [], 'nothing written into the reused tree')
  // The same shape as a new tree is walked, and its value is written back.
  patch(doc, root, h('div', null, h('p', null, h('input', { props: { value: 'cached' } }))))
  assert.deepEqual(doc.log, [['value', 'INPUT', 'cached']])
})

test('dom: attributes that leave the tree are removed, and only value, checked and disabled are set as properties', { timeout: 10_000 }, () => {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  patch(doc, root, h('button', { attrs: { title: 'Pin', class: 'btn', 'aria-label': 'Pin' } }))
  const el = root.childNodes[0]
  assert.deepEqual(el.attributes, { title: 'Pin', class: 'btn', 'aria-label': 'Pin' })
  patch(doc, root, h('button', { attrs: { class: 'btn' } }))
  assert.deepEqual(el.attributes, { class: 'btn' })

  patch(doc, root, h('input', { props: { value: 'v', checked: true, disabled: true, innerHTML: '<b>', title: 'x' } }))
  const input = root.childNodes[0]
  assert.equal(input.value, 'v')
  assert.equal(input.checked, true)
  assert.equal(input.disabled, true)
  assert.equal(input.innerHTML, undefined)
  assert.equal(input.title, undefined)
})

test('dom: only children that changed order move, so a field being typed in keeps its focus', { timeout: 10_000 }, () => {
  assert.deepEqual([...stablePositions([0, 1, 2, 3])].sort(), [0, 1, 2, 3])
  assert.deepEqual([...stablePositions([3, 0, 1, 2])].sort(), [1, 2, 3])
  assert.deepEqual([...stablePositions([-1, 0, -1, 1])].sort(), [1, 3])
  assert.deepEqual([...stablePositions([])], [])

  // Without moveBefore: moving the last of four up moves that one node only.
  const plain = fakeDocument()
  const list = (ids) => h('div', null, ids.map((id) => h('article', { key: id }, id)))
  const rootA = plain.createElement('div')
  patch(plain, rootA, list(['a', 'b', 'c', 'd']))
  const box = rootA.childNodes[0]
  const [a, b, c, d] = box.childNodes
  plain.moves.length = 0
  patch(plain, rootA, list(['d', 'a', 'b', 'c']))
  assert.deepEqual(box.childNodes, [d, a, b, c])
  assert.deepEqual(plain.moves, [['insertBefore', d]])

  // Every order comes out right, with and without moveBefore, with nodes added and removed.
  for (const moveBefore of [false, true]) {
    const doc = fakeDocument({ moveBefore })
    const root = doc.createElement('div')
    let seed = 7
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    for (let round = 0; round < 200; round++) {
      const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].filter(() => rand() < 0.7).sort(() => rand() - 0.5)
      patch(doc, root, list(ids))
      assert.deepEqual(root.childNodes[0].childNodes.map((n) => n.textContent), ids, `${moveBefore} ${ids}`)
    }
  }

  // The note being replied to moves up (an answer marked it unread): it moves with moveBefore,
  // which keeps the focus and composition in its reply box, never with insertBefore.
  const doc = fakeDocument({ moveBefore: true })
  const root = doc.createElement('div')
  const older = note({ id: 'note_a', title: 'A', read: true, createdAt: NOW - 3_600_000 })
  const newer = note({ id: 'note_b', title: 'B', read: true, createdAt: NOW - 60_000 })
  const target = { ok: true, terminalId: 'term_7', message: 'api · term_7 · local', verified: true }
  const v = viewWith({ tab: 'all', snapshot: snapshot([newer, older]), openNoteId: 'note_a', replyNoteId: 'note_a', replyTarget: target, replyDraft: 'にほ' })
  patch(doc, root, v.tree())
  const articles = () => domAll(root, (x) => x.tagName === 'ARTICLE')
  const articleA = articles().find((x) => x.attributes['data-note'] === 'note_a')
  assert.equal(articles()[1], articleA, 'A starts second')
  const box2 = domAll(articleA, (x) => x.tagName === 'TEXTAREA')[0]
  assert.ok(box2, 'reply box inside note A')
  doc.moves.length = 0
  v.store.set({ snapshot: snapshot([{ ...older, read: false }, newer]) })
  patch(doc, root, v.tree())
  assert.equal(articles()[0], articleA, 'A is first now')
  assert.equal(domAll(articleA, (x) => x.tagName === 'TEXTAREA')[0], box2, 'same reply box')
  assert.ok(doc.moves.length > 0)
  assert.deepEqual(doc.moves.filter(([how]) => how === 'insertBefore'), [], 'no connected node moved with insertBefore')
})

// ---------------------------------------------------------------------------------------------
// Keys

test('keys: Enter sends, Shift+Enter is a new line, nothing during an IME composition', { timeout: 10_000 }, () => {
  const cases = [
    [{ key: 'Enter' }, false, 'send'],
    [{ key: 'Enter', metaKey: true }, false, 'send'],
    [{ key: 'Enter', ctrlKey: true }, false, 'send'],
    [{ key: 'Enter', shiftKey: true }, false, 'newline'],
    [{ key: 'Enter', altKey: true }, false, 'ignore'],
    [{ key: 'Enter', isComposing: true }, false, 'ignore'],
    [{ key: 'Enter', keyCode: 229 }, false, 'ignore'],
    [{ key: 'Enter', isComposing: true, shiftKey: true }, false, 'ignore'],
    [{ key: 'Enter' }, true, 'ignore'],
    [{ key: 'Process', keyCode: 229 }, false, 'ignore'],
    [{ key: 'a' }, false, 'ignore'],
    [{ key: 'Escape' }, false, 'ignore']
  ]
  for (const [event, composing, expected] of cases) {
    assert.equal(replyKeyAction(event, composing), expected, JSON.stringify([event, composing]))
  }
  assert.equal(titleKeyAction({ key: 'Enter' }), 'save')
  assert.equal(titleKeyAction({ key: 'Enter', isComposing: true }), 'ignore')
  assert.equal(titleKeyAction({ key: 'Enter', keyCode: 229 }), 'ignore')
  assert.equal(titleKeyAction({ key: 'Enter' }, true), 'ignore')
  assert.equal(titleKeyAction({ key: 'Enter', shiftKey: true }), 'ignore')
  assert.equal(titleKeyAction({ key: 'Enter', altKey: true }), 'ignore')
  assert.equal(titleKeyAction({ key: 'x' }), 'ignore')
})

// ---------------------------------------------------------------------------------------------
// The bridge: what each action asks the worker for

test('bridge: each action sends the request and payload the worker handles', { timeout: 10_000 }, async () => {
  const n = note({ read: false, pinned: false, archived: false })
  const snap = snapshot([n])
  const answers = {
    'inbox.snapshot': snap,
    'inbox.sync': snap,
    'inbox.add': snap,
    'inbox.setRead': snap,
    'inbox.setPinned': snap,
    'inbox.setArchived': snap,
    'inbox.delete': snap,
    'inbox.markAllRead': snap,
    'inbox.closeDone': snap,
    'inbox.clearArchived': snap,
    'inbox.jump': { ok: true, message: 'ok' },
    'inbox.copy': { ok: true, message: 'Copied' },
    'inbox.replyTarget': { ok: true, terminalId: 'term_7', environment: 'dev-box', verified: true, message: 'api · term_7 · dev-box' },
    'inbox.reply': { ok: true, message: 'Sent', snapshot: snap }
  }
  const table = [
    [(a) => a.load(), ['inbox.snapshot']],
    [(a) => a.sync(), ['inbox.sync']],
    [(a) => a.setRead(n, true), ['inbox.setRead', { id: n.id, read: true }]],
    [(a) => a.setRead(n, false), ['inbox.setRead', { id: n.id, read: false }]],
    [(a) => a.setPinned(n, true), ['inbox.setPinned', { id: n.id, pinned: true }]],
    [(a) => a.setArchived(n, true), ['inbox.setArchived', { id: n.id, archived: true }]],
    [(a) => a.setArchived(n, false), ['inbox.setArchived', { id: n.id, archived: false }]],
    [(a) => a.remove(n), ['inbox.delete', { id: n.id }]],
    [(a) => a.markAllRead(), ['inbox.markAllRead', {}]],
    [(a) => a.clearArchived(), ['inbox.clearArchived', {}]],
    [(a) => a.jump(n, false), ['inbox.jump', { id: n.id, openFile: false }]],
    [(a) => a.jump(n, true), ['inbox.jump', { id: n.id, openFile: true }]],
    [(a) => a.copy(n, 'id'), ['inbox.copy', { id: n.id, field: 'id' }]],
    [(a) => a.copy(n, 'dedupeKey'), ['inbox.copy', { id: n.id, field: 'dedupeKey' }]],
    [(a) => a.openReply(n), ['inbox.replyTarget', { id: n.id }]]
  ]
  for (const [act, expected] of table) {
    const { bridge, actions } = setup({}, answers)
    await act(actions)
    assert.deepEqual(bridge.calls, [expected], expected[0])
  }

  const { store, bridge, actions } = setup({ draftTitle: '  Ship it  ', draftBody: ' notes ', draftLevel: 'blocker', composeOpen: true }, answers)
  await actions.addDraft()
  assert.deepEqual(bridge.calls, [
    ['inbox.add', { title: 'Ship it', body: 'notes', level: 'blocker', source: 'manual', hostId: 'local', hostLabel: 'local' }]
  ])
  assert.deepEqual([store.get().draftTitle, store.get().draftBody, store.get().composeOpen], ['', '', false])

  // No title: the first line of the details, cut to 80 characters.
  const body = `${'x'.repeat(90)}\nsecond`
  const untitled = setup({ draftBody: body }, answers)
  await untitled.actions.addDraft()
  assert.equal(untitled.bridge.calls[0][1].title, 'x'.repeat(80))
  const blank = setup({ draftTitle: '  ', draftBody: '\n ' }, answers)
  await blank.actions.addDraft()
  assert.deepEqual(blank.bridge.calls, [])

  const reply = setup({}, answers)
  await reply.actions.openReply(n)
  reply.actions.setReplyDraft('  Go ahead\nline two  ')
  await reply.actions.sendReply(n)
  assert.deepEqual(reply.bridge.calls.at(-1), ['inbox.reply', { id: n.id, text: 'Go ahead\nline two', terminalId: 'term_7', environment: 'dev-box' }])
  assert.deepEqual([reply.store.get().replyNoteId, reply.store.get().replyDraft, reply.store.get().replyBusy], [n.id, '', false], 'the box stays open, empty')

  const unsaved = setup(
    { replyNoteId: n.id, replyTarget: { ok: true, terminalId: 'term_7', message: '' }, replyDraft: 'hi' },
    { 'inbox.reply': { ok: true, message: 'Sent', warning: 'Sent, not saved.' } }
  )
  await unsaved.actions.sendReply(n)
  assert.deepEqual([unsaved.store.get().replyDraft, unsaved.store.get().feedback], ['', 'Sent, not saved.'], 'a sent reply leaves the box, and says it was not saved')
})

test('styles: the reply box keeps its buttons and "(not verified)" whole, and cuts or wraps long names', { timeout: 10_000 }, () => {
  const css = readFileSync(new URL('../src/frame/panel.css', import.meta.url), 'utf8')
  const rule = (selector) => css.split('\n').find((line) => line.startsWith(`${selector} {`)) ?? ''
  assert.match(rule('.dest'), /flex: 1 1 170px; min-width: 0; gap: 4px;/)
  assert.match(rule('.dest-name'), /min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;/)
  assert.match(rule('.nowrap'), /flex: none; white-space: nowrap;/)
  assert.match(rule('.keeps-place'), /visibility: hidden;/)
  assert.match(rule('.send'), /min-width: 6\.4em;/)
  assert.match(rule('.row.wrap'), /flex-wrap: wrap;/)
  assert.match(rule('.reply .btn'), /max-width: 100%; overflow-wrap: anywhere;/)
})

test('approve: sends "approved" once, and never over a draft or to an agent alert', { timeout: 10_000 }, async () => {
  const n = note()
  const target = { ok: true, terminalId: 'term_7', message: 'm' }
  const approved = { ...n, updatedAt: NOW, replies: [{ id: 'r1', from: 'user', at: NOW, text: 'approved' }] }
  const view = (notes, patch = {}) =>
    viewWith({ snapshot: snapshot(notes), openNoteId: n.id, replyNoteId: n.id, replyTarget: target, ...patch }, { 'inbox.reply': { ok: true, message: 'Sent', snapshot: snapshot([approved]) } })
  const approveButton = (v) => find(v.tree(), byText('Approve'))

  const v = view([n])
  const click = approveButton(v).on.click
  click({ detail: 1 })
  await new Promise((r) => setImmediate(r))
  click({ detail: 1 })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.calls, [['inbox.reply', { id: n.id, text: 'approved', terminalId: 'term_7' }]], 'a double click approves once')
  assert.equal(approveButton(v).attrs.disabled, true)
  const answered = { ...approved, replies: [...approved.replies, { id: 'r2', from: 'ai', at: NOW, text: 'One more?' }] }
  assert.equal(approveButton(view([answered])).attrs.disabled, false, 'the agent asked again')
  assert.equal(approveButton(view([{ ...approved, pinned: true, read: false, updatedAt: NOW + 1 }])).attrs.disabled, true, 'pinning or marking unread is not an answer')
  const picked = view([n], { replyTarget: { ...target, chosen: true } })
  approveButton(picked).on.click({ detail: 2 })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(picked.bridge.calls, [], 'a double click on a terminal choice does not approve')
  const followedUp = { ...approved, replies: [...approved.replies, { id: 'r2', from: 'user', at: NOW, text: 'and the docs' }] }
  assert.equal(approveButton(view([followedUp])).attrs.disabled, true, 'your own follow-up is not an answer')
  const agentSaid = { ...n, replies: [{ id: 'r1', from: 'ai', at: NOW, text: 'approved' }] }
  assert.equal(approveButton(view([agentSaid])).attrs.disabled, false, 'the word came from the agent')
  assert.equal(approveButton(view([n], { replyBusy: true })).attrs.disabled, true)
  assert.equal(approveButton(view([n], { replyTarget: null })).attrs.disabled, true)

  const buttons = (patch) => findAll(find(view([n], patch).tree(), (x) => /\breply-buttons\b/.test(x.attrs.class ?? '')), (x) => x.tag === 'button').map(textOf)
  assert.deepEqual(buttons({ replyDraft: 'wait' }), buttons({}), 'Approve never turns up where Jump was when a sent draft empties the box')
  assert.deepEqual(buttons({}), ['Jump', 'Approve', 'Send'])
  const classOf = (match) => find(view([n]).tree(), match).attrs.class
  assert.match(classOf(byText('Send')), /\bsend\b/)
  const counter = find(view([n], { replyDraft: 'あ'.repeat(1601) }).tree(), (x) => textOf(x) === '1601 / 2000' && /\bnowrap\b/.test(x.attrs.class ?? ''))
  assert.ok(counter)
  assert.match(classOf((x) => x.key === 'reply-foot'), /\brow wrap\b/)
  assert.match(classOf((x) => x.key === 'reply-buttons'), /\brow wrap end reply-buttons\b/)

  for (const [notes, patch] of [[[n], { replyDraft: 'wait' }], [[note({ source: 'agent-event' })], {}]]) {
    const hidden = view(notes, patch)
    const shown = approveButton(hidden)
    if (patch.replyDraft) assert.ok(shown.attrs.disabled && /\bkeeps-place\b/.test(shown.attrs.class))
    else assert.equal(shown, null)
    await hidden.actions.approve(notes[0])
    assert.deepEqual(hidden.bridge.calls, [])
  }
})

test('approve: a pull request is approved on GitHub first, and the agent hears only if that worked', { timeout: 10_000 }, async () => {
  const n = note({ body: 'https://github.com/acme/app/pull/7' })
  const about = { label: 'acme/app#7', title: 'Add login', head: 'abcdef123', login: 'dev' }
  const ready = { state: 'ready', ...about }
  const target = { ok: true, terminalId: 'term_7', message: 'm' }
  const answers = {
    'inbox.replyTarget': target,
    'inbox.pullRequest': ready,
    'inbox.approvePullRequest': { ok: true, message: 'ok', target: { ...ready, state: 'approved' } },
    'inbox.reply': { ok: true, message: 'Sent' }
  }
  const open = async (over = {}) => {
    const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id }, { ...answers, ...over })
    await v.actions.openReply(n)
    v.bridge.calls.length = 0
    return v
  }
  const approveButton = (v) => find(v.tree(), (x) => x.key === 'approve')
  const line = (v) => textOf(find(v.tree(), (x) => x.key === 'pull-request') ?? '')

  const v = await open()
  assert.equal(textOf(approveButton(v)), 'PRをApprove')
  assert.equal(approveButton(v).attrs.disabled, false)
  assert.equal(line(v), 'Approves acme/app#7 (abcdef1) on GitHub as dev: Add login')
  await v.actions.approve(n)
  assert.deepEqual(v.bridge.calls, [
    ['inbox.approvePullRequest', { id: n.id, label: 'acme/app#7', head: 'abcdef123' }],
    ['inbox.reply', { id: n.id, text: 'approved', terminalId: 'term_7' }]
  ])
  assert.deepEqual([v.store.get().replyBusy, v.store.get().feedback, textOf(approveButton(v))], [false, null, 'Approve'])

  const stale = { state: 'stale', ...about }
  const refused = await open({ 'inbox.approvePullRequest': { ok: false, message: 'It changed.', target: stale } })
  await Promise.all([refused.actions.approve(n), refused.actions.approve(n)])
  assert.deepEqual(refused.bridge.calls.map(([name]) => name), ['inbox.approvePullRequest'], 'asked once, nothing sent')
  assert.deepEqual([refused.store.get().feedback, refused.store.get().replyBusy], ['It changed.', false])
  assert.deepEqual([textOf(approveButton(refused)), approveButton(refused).attrs.disabled], ['PRをApprove', true])
  assert.match(line(refused), /commits newer than this note/)
  await refused.actions.approve(n)
  assert.equal(refused.bridge.calls.length, 1, 'a stale pull request is not approved')

  const untold = await open({ 'inbox.reply': { ok: false, message: 'Terminal closed' } })
  await untold.actions.approve(n)
  assert.equal(untold.store.get().feedback, 'The pull request is approved on GitHub, but the agent was not told. Terminal closed')

  const offline = await open({ 'inbox.approvePullRequest': { ok: false, message: 'No answer.', target: { state: 'unavailable', message: 'x', unanswered: true } } })
  await offline.actions.approve(n)
  await offline.actions.approve(n)
  assert.deepEqual(offline.bridge.calls.map(([name]) => name), ['inbox.approvePullRequest', 'inbox.approvePullRequest'], 'pressing again tries GitHub again')

  const merged = await open({ 'inbox.approvePullRequest': { ok: false, message: 'It is merged.', target: { state: 'unavailable', message: 'acme/app#7 is merged' } } })
  await merged.actions.approve(n)
  assert.deepEqual([textOf(approveButton(merged)), line(merged)], ['Approve', 'Approve only tells the agent: acme/app#7 is merged.'])

  const alone = await open({ 'inbox.pullRequest': { state: 'unavailable', message: 'gh is not signed in' } })
  assert.equal(textOf(approveButton(alone)), 'Approve')
  assert.equal(line(alone), 'Approve only tells the agent: gh is not signed in.')
  await alone.actions.approve(n)
  assert.deepEqual(alone.bridge.calls.map(([name]) => name), ['inbox.reply'])

  const checking = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: target, pullRequest: null }, answers)
  assert.equal(approveButton(checking).attrs.disabled, true)
  await checking.actions.approve(n)
  assert.deepEqual(checking.bridge.calls, [])
})

test('approve: an answer about a note that is no longer open does not change the open one', { timeout: 10_000 }, async () => {
  const a = note({ id: 'a', body: 'https://github.com/acme/app/pull/1' })
  const b = note({ id: 'b', body: 'https://github.com/acme/app/pull/2' })
  const pr = (label, state = 'ready') => ({ state, label, title: 't', head: 'abc', login: 'dev' })
  let release
  const slow = new Promise((resolve) => (release = resolve))
  const answers = {
    'inbox.replyTarget': { ok: true, terminalId: 'term_7', message: 'm' },
    'inbox.reply': { ok: true, message: 'Sent' }
  }
  const looked = setup({ snapshot: snapshot([a, b]) }, { ...answers, 'inbox.pullRequest': ({ id }) => (id === 'a' ? slow.then(() => pr('acme/app#1')) : pr('acme/app#2')) })
  const first = looked.actions.openReply(a)
  await looked.actions.openReply(b)
  release()
  await first
  assert.equal(looked.store.get().pullRequest.label, 'acme/app#2')

  let approved
  const slowApproval = new Promise((resolve) => (approved = resolve))
  const pressed = setup(
    { snapshot: snapshot([a, b]) },
    { ...answers, 'inbox.pullRequest': ({ id }) => pr(id === 'a' ? 'acme/app#1' : 'acme/app#2'), 'inbox.approvePullRequest': () => slowApproval }
  )
  await pressed.actions.openReply(a)
  const pressing = pressed.actions.approve(a)
  await pressed.actions.openReply(b)
  approved({ ok: true, message: 'ok', target: pr('acme/app#1', 'approved') })
  await pressing
  assert.deepEqual(pressed.store.get().pullRequest, pr('acme/app#2'))
  assert.deepEqual(pressed.bridge.calls.at(-1), ['inbox.reply', { id: 'a', text: 'approved', terminalId: 'term_7' }], 'its own agent still hears')
})

test('approve: the sender chooses between the pull request, the content, and no button', { timeout: 10_000 }, async () => {
  const link = 'https://github.com/acme/app/pull/7'
  const target = { ok: true, terminalId: 'term_7', message: 'm' }
  const open = async (over) => {
    const n = note({ body: link, ...over })
    const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id }, { 'inbox.replyTarget': target, 'inbox.reply': { ok: true, message: 'Sent' } })
    await v.actions.openReply(n)
    const asked = v.bridge.calls.some(([name]) => name === 'inbox.pullRequest')
    v.bridge.calls.length = 0
    await v.actions.approve(n)
    const button = find(v.tree(), (x) => x.key === 'approve')
    return { asked, label: button && textOf(button), sent: v.bridge.calls.map(([name]) => name), line: textOf(find(v.tree(), (x) => x.key === 'pull-request') ?? '') }
  }
  assert.deepEqual(await open({ approval: 'content' }), { asked: false, label: '内容をApprove', sent: ['inbox.reply'], line: '' })
  assert.deepEqual(await open({ approval: 'none' }), { asked: false, label: null, sent: [], line: '' })
  assert.deepEqual(await open({ approval: 'pr', body: 'no link' }), {
    asked: false, label: 'Approve', sent: ['inbox.reply'], line: 'Approve only tells the agent: the note does not link to exactly one pull request.'
  })
})

test('approve: the pull request is checked again when the sender writes, not on every update', { timeout: 10_000 }, async () => {
  const n = note({ body: 'https://github.com/acme/app/pull/7' })
  const { store, bridge, actions } = setup(
    { snapshot: snapshot([n]) },
    { 'inbox.replyTarget': { ok: true, terminalId: 'term_7', message: 'm' }, 'inbox.pullRequest': { state: 'none' } }
  )
  const asked = () => bridge.calls.filter(([name]) => name === 'inbox.pullRequest').length
  await actions.openReply(n)
  actions.received(snapshot([{ ...n, pinned: true, updatedAt: NOW }]))
  assert.equal(asked(), 1)
  actions.received(snapshot([{ ...n, replies: [{ id: 'r1', from: 'ai', at: NOW, text: 'Fixed' }] }]))
  assert.equal(asked(), 2)
  assert.equal(store.get().pullRequest, null, 'the old answer no longer holds')
})

test('bridge: replies are not sent empty, twice, to a stale note, or without a verified destination', { timeout: 10_000 }, async () => {
  const n = note()
  const target = { ok: true, terminalId: 'term_7', message: 'api · term_7 · local' }
  // Every reply waits until released, so a test that sends twice can still finish.
  const waiting = []
  const releaseAll = () => waiting.splice(0).forEach((resolve) => resolve({ ok: true, message: 'Sent' }))
  const answers = {
    'inbox.replyTarget': target,
    'inbox.reply': () => new Promise((resolve) => waiting.push(resolve))
  }
  for (const draft of ['', '   ', '\n\t ']) {
    const { bridge, actions } = setup({ replyNoteId: n.id, replyTarget: target, replyDraft: draft }, { 'inbox.reply': { ok: true, message: 'Sent' } })
    await actions.sendReply(n)
    assert.deepEqual(bridge.calls, [], JSON.stringify(draft))
  }
  const noTarget = setup({ replyNoteId: n.id, replyTarget: { ok: false, message: 'gone' }, replyDraft: 'hi' }, answers)
  await noTarget.actions.sendReply(n)
  assert.deepEqual(noTarget.bridge.calls, [])
  const otherNote = setup({ replyNoteId: 'note_other', replyTarget: target, replyDraft: 'hi' }, answers)
  await otherNote.actions.sendReply(n)
  assert.deepEqual(otherNote.bridge.calls, [])

  const { bridge, actions, store } = setup({ replyNoteId: n.id, replyTarget: target, replyDraft: 'hi' }, answers)
  const first = actions.sendReply(n)
  const second = actions.sendReply(n)
  assert.equal(bridge.calls.length, 1, 'a second send while the first runs is dropped')
  assert.equal(store.get().replyBusy, true)
  releaseAll()
  await Promise.all([first, second])
  assert.equal(store.get().replyBusy, false)

  // A refusal keeps the draft and shows why.
  const refused = setup({ replyNoteId: n.id, replyTarget: target, replyDraft: 'hi' }, { 'inbox.reply': { ok: false, message: 'Terminal closed' } })
  await refused.actions.sendReply(n)
  assert.deepEqual([refused.store.get().feedback, refused.store.get().replyDraft, refused.store.get().replyNoteId], ['Terminal closed', 'hi', n.id])
})

test('bridge: a destination that answers after another reply was opened is dropped; failures become notices', { timeout: 10_000 }, async () => {
  const a = note({ id: 'note_a' })
  const b = note({ id: 'note_b' })
  let answerA
  const { store, actions } = setup({}, {
    'inbox.replyTarget': (input) =>
      input.id === 'note_a' ? new Promise((r) => (answerA = r)) : { ok: true, terminalId: 'term_b', message: 'b' }
  })
  const pending = actions.openReply(a)
  await actions.openReply(b)
  answerA({ ok: true, terminalId: 'term_a', message: 'a' })
  await pending
  assert.deepEqual([store.get().replyNoteId, store.get().replyTarget.terminalId], ['note_b', 'term_b'])

  const failing = setup({}, { 'inbox.replyTarget': new Error('worker down'), 'inbox.setRead': new Error('no'), 'inbox.snapshot': new Error('boot') })
  await failing.actions.openReply(a)
  assert.deepEqual(failing.store.get().replyTarget, { ok: false, message: 'worker down' })
  await failing.actions.setRead(a, true)
  assert.equal(failing.store.get().feedback, 'no')
  await failing.actions.load()
  assert.deepEqual([failing.store.get().feedback, failing.store.get().loading], ['boot', false])

  const jump = setup({}, { 'inbox.jump': { ok: false, message: 'Workspace not open' } })
  await jump.actions.jump(a, false)
  assert.equal(jump.store.get().feedback, 'Workspace not open')
  const copy = setup({}, { 'inbox.copy': { ok: true, message: 'Copied' } })
  await copy.actions.copy(a, 'id')
  assert.equal(copy.store.get().copied, 'note_a:id')

  // Sync does not stack: a second press while one runs sends nothing.
  const syncs = []
  const sync = setup({}, { 'inbox.sync': () => new Promise((r) => syncs.push(() => r(snapshot([])))) })
  const running = sync.actions.sync()
  const again = sync.actions.sync()
  assert.equal(sync.bridge.calls.length, 1)
  syncs.splice(0).forEach((finish) => finish())
  await Promise.all([running, again])
  assert.equal(sync.store.get().syncing, false)
})

test('bridge: links open through Orca only when safe, and say so where Orca cannot open them', { timeout: 10_000 }, async () => {
  const { bridge, actions, store } = setup()
  for (const url of ['javascript:alert(1)', 'data:text/html,x', '/relative', '//evil.example']) await actions.openLink(url)
  assert.deepEqual(bridge.opened, [])
  await actions.openLink('https://ok.example/x')
  assert.deepEqual(bridge.opened, ['https://ok.example/x'])
  assert.equal(store.get().feedback, null)

  const noShell = setup({}, {}, { shell: false })
  await noShell.actions.openLink('https://ok.example/x')
  assert.equal(noShell.store.get().feedback, 'Links open only in the Orca desktop app.')
})

// ---------------------------------------------------------------------------------------------
// The view: what each control does

function viewWith(state, answers = {}) {
  const s = setup(state, answers)
  const calls = []
  const spy = new Proxy(s.actions, {
    get(target, name) {
      const fn = target[name]
      return typeof fn === 'function'
        ? (...args) => {
            calls.push([name, ...args.map((a) => (a && typeof a === 'object' && 'id' in a ? a.id : a))])
            return fn(...args)
          }
        : fn
    }
  })
  return { ...s, calls, tree: () => view(s.store.get(), spy) }
}

test('view: Enter in the reply box sends; Shift+Enter, IME composition and empty text do not', { timeout: 10_000 }, async () => {
  const n = note()
  const target = { ok: true, terminalId: 'term_7', message: 'api · term_7 · local', verified: true }
  const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: target }, { 'inbox.reply': { ok: true, message: 'Sent' } })
  const box = () => find(v.tree(), byLabel('Reply'))
  assert.equal(box().tag, 'textarea')
  assert.match(box().attrs.placeholder, /Enter sends, Shift\+Enter adds a line/)

  // Shift+Enter: the browser inserts the line break.
  const shift = keyEvent('Enter', { shiftKey: true, value: 'line one' })
  box().on.keydown(shift)
  assert.equal(shift.defaultPrevented, false)
  assert.deepEqual(v.calls, [])

  // Enter while composing Japanese: nothing, and the browser keeps the Enter for the IME.
  for (const over of [{ isComposing: true }, { keyCode: 229 }]) {
    const ev = keyEvent('Enter', { ...over, value: 'にほんご' })
    box().on.keydown(ev)
    assert.equal(ev.defaultPrevented, false, JSON.stringify(over))
  }
  const field = { value: 'にほんご' }
  box().on.compositionstart({ target: field })
  const during = keyEvent('Enter', { target: field, value: 'にほんご' })
  box().on.keydown(during)
  assert.equal(during.defaultPrevented, false, 'Enter between compositionstart and compositionend')
  box().on.compositionend({ target: field })
  assert.deepEqual(v.calls, [])

  // Empty: Enter adds no line and sends nothing.
  const empty = keyEvent('Enter', { value: '   ' })
  box().on.keydown(empty)
  assert.equal(empty.defaultPrevented, true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.calls, [])

  // Enter after the composition ended: sends what the field holds.
  field.value = 'にほんご\n二行目'
  const send = keyEvent('Enter', { target: field, value: field.value })
  box().on.keydown(send)
  assert.equal(send.defaultPrevented, true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.calls, [['inbox.reply', { id: n.id, text: 'にほんご\n二行目', terminalId: 'term_7' }]])

  // Typing updates the draft; Send follows it, and the count shows only near the limit.
  const typing = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: target })
  find(typing.tree(), byLabel('Reply')).on.input({ target: { value: '日本語' } })
  assert.equal(typing.store.get().replyDraft, '日本語')
  assert.equal(find(typing.tree(), (x) => textOf(x) === '3 / 2000'), null)
  assert.equal(find(typing.tree(), byText('Send')).attrs.disabled, false)
  typing.store.set({ replyDraft: 'あ'.repeat(1601) })
  assert.ok(find(typing.tree(), (x) => textOf(x) === '1601 / 2000'))
  typing.store.set({ replyDraft: '  ' })
  assert.equal(find(typing.tree(), byText('Send')).attrs.disabled, true)
  typing.store.set({ replyDraft: 'next', replyBusy: true })
  assert.equal(find(typing.tree(), byText('Sending…')).attrs.disabled, true)
  const busyBox = find(typing.tree(), byLabel('Reply'))
  assert.deepEqual([busyBox.attrs.readonly, busyBox.attrs.disabled], [true, undefined], 'a disabled field would lose the focus')
})

test('view: the reply form shows its destination, its warnings and its failures', { timeout: 10_000 }, () => {
  const n = note({ source: 'agent-event' })
  const checking = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: null }).tree()
  assert.ok(find(checking, (x) => textOf(x) === 'Checking reply destination…'))
  const failed = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: false, message: 'Terminal not found' } })
  assert.ok(find(failed.tree(), (x) => x.attrs.role === 'status' && textOf(x) === 'Cannot reply: Terminal not found'))
  assert.equal(find(failed.tree(), byLabel('Reply')), null)
  find(failed.tree(), byText('Check again')).on.click()
  assert.deepEqual(failed.bridge.calls, [['inbox.replyTarget', { id: n.id }]])
  const named = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: true, terminalId: 'term_7', terminalTitle: 'claude', workspaceName: 'api', environment: 'dev-box', message: 'api · claude (term_7) · dev-box' } }).tree()
  const to = find(named, (x) => /\bdest\b/.test(x.attrs.class ?? '') && textOf(x) === 'To: api · claude · dev-box')
  assert.equal(to.attrs.title, 'api · claude (term_7) · dev-box', 'the terminal id is in the tooltip')
  const untitled = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: true, terminalId: 'term_7', workspaceName: 'api', message: 'm' } }).tree()
  assert.ok(find(untitled, (x) => textOf(x) === 'To: api · term_7'), 'an unnamed terminal shows its id')
  const unverified = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: true, terminalId: 't', message: 'api · t', verified: false } }).tree()
  assert.ok(find(unverified, (x) => textOf(x) === 'To: api · t (not verified)'))
  const cut = find(unverified, (x) => x.attrs.class === 'dest-name')
  const kept = find(unverified, (x) => x.attrs.class === 'nowrap' && textOf(x) === ' (not verified)')
  assert.deepEqual([textOf(cut), textOf(kept)], ['To: api · t', ' (not verified)'], 'only the name may be cut')
  assert.ok(find(unverified, (x) => textOf(x).startsWith('This agent may be waiting at an approval prompt')))
  const plain = viewWith({ snapshot: snapshot([note()]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: true, terminalId: 't', message: 'm' } }).tree()
  assert.equal(find(plain, (x) => textOf(x).startsWith('This agent may be waiting')), null)
})

test('view: a closed terminal lists the terminals to choose from, the suggested one first, and only a choice is sent', { timeout: 10_000 }, async () => {
  const n = note()
  const choices = [{ terminalId: 'term_a', title: 'lead' }, { terminalId: 'term_b' }]
  const asking = viewWith(
    {
      snapshot: snapshot([n]),
      openNoteId: n.id,
      replyNoteId: n.id,
      replyDraft: 'plan B',
      replyTarget: { ok: false, route: 'paired', terminalId: 'term_old', environment: 'dev-box', workspaceName: 'api', message: 'Terminal term_old is no longer open on dev-box. Choose the terminal to reply to:', choices, suggested: 'term_a' }
    },
    { 'inbox.reply': { ok: true, message: 'Sent' } }
  )
  const tree = asking.tree()
  assert.ok(find(tree, (x) => x.attrs.role === 'status' && textOf(x) === 'Terminal term_old is no longer open on dev-box. Choose the terminal to reply to:'))
  assert.equal(find(tree, byLabel('Reply')), null, 'no reply box until a terminal is chosen')
  assert.ok(find(tree, byText('term_b')))
  // The suggestion stands out, but nothing is chosen until the person presses it.
  assert.match(find(tree, byText('lead (term_a) — suggested')).attrs.class, /\bprimary\b/)
  assert.doesNotMatch(find(tree, byText('term_b')).attrs.class, /\bprimary\b/)
  assert.equal(asking.store.get().replyTarget.ok, false)
  find(tree, byText('lead (term_a) — suggested')).on.click()

  const chosen = asking.store.get().replyTarget
  assert.deepEqual(chosen, {
    ok: true,
    route: 'paired',
    terminalId: 'term_a',
    environment: 'dev-box',
    workspaceName: 'api',
    terminalTitle: 'lead',
    verified: true,
    chosen: true,
    notice: "The note's own terminal is closed. The reply goes to the terminal you chose.",
    message: 'api · lead (term_a) · dev-box'
  })
  assert.ok(find(asking.tree(), (x) => textOf(x) === 'To: api · lead · dev-box'))
  await asking.actions.sendReply(n)
  // Only a pick says so to the worker, which refuses one of several that the person did not pick.
  assert.deepEqual(asking.bridge.calls, [['inbox.reply', { id: n.id, text: 'plan B', terminalId: 'term_a', environment: 'dev-box', chosen: true }]])
  // Sent: the note now goes there, so the next reply is neither a pick nor a replacement.
  assert.equal(asking.store.get().replyTarget.terminalId, 'term_a')
  assert.deepEqual([asking.store.get().replyTarget.notice, asking.store.get().replyTarget.chosen], [undefined, undefined])

  // A choice from a list that is no longer shown changes nothing.
  asking.store.set({ replyTarget: { ok: false, message: 'x', choices: [{ terminalId: 'term_c' }] } })
  asking.actions.chooseReplyTerminal(n, choices[0])
  assert.equal(asking.store.get().replyTarget.ok, false)
})

test('bridge: a refused reply shows where it can go now, and keeps the draft', { timeout: 10_000 }, async () => {
  const n = note()
  const choices = [{ terminalId: 'term_a', title: 'lead' }, { terminalId: 'term_b', title: 'lead' }]
  const now = { ok: false, terminalId: 'term_old', workspaceName: 'api', message: 'Terminal term_old is no longer open in api. Choose the terminal to reply to:', choices }
  const v = viewWith(
    {
      snapshot: snapshot([n]),
      openNoteId: n.id,
      replyNoteId: n.id,
      replyDraft: 'plan B',
      replyTarget: { ok: true, terminalId: 'term_a', terminalTitle: 'lead', workspaceName: 'api', verified: true, chosen: true, message: 'api · lead (term_a) · local', notice: "The note's own terminal is closed. The reply goes to the terminal you chose." }
    },
    { 'inbox.reply': { ok: false, message: now.message }, 'inbox.replyTarget': now }
  )
  await v.actions.sendReply(n)
  assert.deepEqual(v.bridge.calls.map((c) => c[0]), ['inbox.reply', 'inbox.replyTarget'])
  assert.deepEqual(v.store.get().replyTarget, now)
  assert.equal(v.store.get().replyDraft, 'plan B')
  assert.ok(find(v.tree(), byText('lead (term_b)')))
})

test('view: Enter in the new note title saves it, except while composing', { timeout: 10_000 }, async () => {
  const v = viewWith({ composeOpen: true }, { 'inbox.add': snapshot([]) })
  const title = () => find(v.tree(), byLabel('Title'))
  for (const over of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { shiftKey: true }]) {
    const ev = keyEvent('Enter', { ...over, value: 'たいとる' })
    title().on.keydown(ev)
    assert.equal(ev.defaultPrevented, false, JSON.stringify(over))
  }
  // Between compositionstart and compositionend, Enter confirms the conversion and saves nothing.
  const field = { value: 'たいとる' }
  title().on.compositionstart({ target: field })
  const during = keyEvent('Enter', { target: field, value: 'たいとる' })
  title().on.keydown(during)
  assert.equal(during.defaultPrevented, false)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.calls, [])
  title().on.compositionend({ target: field })
  const ev = keyEvent('Enter', { target: field, value: 'たいとる' })
  title().on.keydown(ev)
  assert.equal(ev.defaultPrevented, true)
  await new Promise((r) => setImmediate(r))
  assert.equal(v.bridge.calls[0][0], 'inbox.add')
  assert.equal(v.bridge.calls[0][1].title, 'たいとる')
  // The details box is Markdown: Enter there is just a line break.
  v.store.set({ composeOpen: true })
  assert.equal(find(v.tree(), byLabel('Details')).on.keydown, undefined)
})

test('view: every control on a note calls its action', { timeout: 10_000 }, () => {
  const n = note({ filePath: 'src/app.ts', pinned: false, read: false, archived: false })
  const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id })
  const press = (pred) => {
    const el = find(v.tree(), pred)
    assert.ok(el, String(pred))
    el.on.click({ preventDefault() {} })
  }
  press(byText('Jump'))
  press(byText('Open File'))
  press(byText('Reply')) // open, but its destination was never asked for
  press(byLabel('Close note'))
  press(byLabel('Pin'))
  press(byLabel('Archive'))
  assert.equal(find(v.tree(), (x) => textOf(x).includes('id …')), null)
  assert.doesNotMatch(textOf(find(v.tree(), (x) => x.tag === 'article')), /x_ab12cd/, 'no ids until Details opens')
  press(byText('Details'))
  press((x) => x.tag === 'button' && textOf(x) === '⧉ …x_ab12cd')
  press((x) => x.tag === 'button' && textOf(x) === '⧉ deploy')
  assert.deepEqual(v.calls, [
    ['jump', n.id, false],
    ['jump', n.id, true],
    ['openReply', n.id],
    ['setRead', n.id, true],
    ['setPinned', n.id, true],
    ['setArchived', n.id, true],
    ['toggleDetails'],
    ['copy', n.id, 'id'],
    ['copy', n.id, 'dedupeKey']
  ])

  const archived = note({ archived: true, read: true, pinned: true })
  const va = viewWith({ snapshot: snapshot([archived]), tab: 'archived', openNoteId: archived.id })
  find(va.tree(), byLabel('Restore')).on.click()
  find(va.tree(), byLabel('Delete permanently')).on.click()
  find(va.tree(), byLabel('Unpin')).on.click()
  find(va.tree(), byLabel('Reopen note')).on.click()
  find(va.tree(), byText('Clear Archived')).on.click()
  assert.deepEqual(va.calls, [
    ['setArchived', archived.id, false],
    ['remove', archived.id],
    ['setPinned', archived.id, false],
    ['setRead', archived.id, false],
    ['clearArchived']
  ])

  // No terminal, no workspace, replies off: no reply box, Jump or Open File.
  const bare = note({ terminalId: undefined, workspaceId: undefined, workspacePath: undefined, filePath: undefined })
  const vb = viewWith({ snapshot: snapshot([bare], { replyEnabled: true }), openNoteId: bare.id }).tree()
  for (const label of ['Reply', 'Jump', 'Open File']) assert.equal(find(vb, byText(label)), null, label)
  assert.equal(find(vb, byLabel('Reply')), null)
  // It says why there is nothing to reply with, unless replies are off altogether.
  const why = (tree) => find(tree, (x) => x.attrs.role === 'status' && textOf(x) === 'This note has no terminal to reply to.')
  assert.ok(why(vb))
  const off = viewWith({ snapshot: snapshot([note()], { replyEnabled: false }), openNoteId: n.id }).tree()
  assert.equal(find(off, byText('Reply')) ?? find(off, byLabel('Reply')), null)
  assert.equal(why(viewWith({ snapshot: snapshot([bare], { replyEnabled: false }), openNoteId: bare.id }).tree()), null)
})

test('view: header, tabs, filters, compose and status controls call their actions', { timeout: 10_000 }, () => {
  const a = note({ id: 'n1', hostLabel: 'zeta', read: false })
  const b = note({ id: 'n2', hostLabel: 'alpha', read: true, pinned: true })
  const v = viewWith({ snapshot: snapshot([a, b], { blockerCount: 1 }) })
  const tree = v.tree()
  assert.ok(find(tree, (x) => x.attrs['data-tone'] === 'danger' && textOf(x) === '1 unread'))
  find(tree, byLabel('New note')).on.click()
  find(tree, byLabel('Sync now')).on.click()
  find(tree, byLabel('Mark all read')).on.click()
  find(tree, (x) => x.attrs.role === 'tab' && textOf(x) === 'Pinned').on.click()
  find(tree, byLabel('Search notes')).on.input({ target: { value: 'deploy' } })
  find(tree, byLabel('Host')).on.change({ target: { value: 'alpha' } })
  find(tree, (x) => x.attrs['aria-expanded'] !== undefined && textOf(x).includes('Sync & Receivers')).on.click()
  assert.deepEqual(v.calls, [['toggleCompose'], ['sync'], ['markAllRead'], ['setTab', 'pinned'], ['setSearch', 'deploy'], ['setHostFilter', 'alpha'], ['toggleStatus']])
  assert.deepEqual(
    findAll(v.tree(), (x) => x.tag === 'option' && x.key !== undefined).map((o) => o.attrs.value),
    ['all', 'alpha', 'zeta']
  )
  assert.ok(find(v.tree(), (x) => textOf(x) === 'Sync Peers'), 'status opens')

  // Compose: Save, Cancel, details and priority.
  const c = viewWith({ composeOpen: true })
  find(c.tree(), byLabel('Details')).on.input({ target: { value: '- [ ] step' } })
  find(c.tree(), byLabel('Priority')).on.change({ target: { value: 'blocker' } })
  find(c.tree(), byText('Save Note')).on.click()
  find(c.tree(), byText('Cancel')).on.click()
  assert.deepEqual(c.calls, [['setDraftBody', '- [ ] step'], ['setDraftLevel', 'blocker'], ['addDraft'], ['closeCompose']])
  c.actions.setDraftLevel('nonsense')
  assert.equal(c.store.get().draftLevel, 'info')

  const caught = viewWith({ snapshot: snapshot([]) }).tree()
  assert.ok(find(caught, (x) => textOf(x) === 'All caught up'))
  assert.equal(find(caught, byLabel('Mark all read')), null)
  assert.ok(find(caught, (x) => textOf(x) === 'No open notes'))
  assert.ok(find(viewWith({ loading: true }).tree(), (x) => textOf(x) === 'Loading notes...'))
  const issue = viewWith({ snapshot: snapshot([], { status: { ...EMPTY_SNAPSHOT.status, httpError: 'port in use' } }), feedback: 'Bad' }).tree()
  assert.ok(find(issue, (x) => x.attrs.role === 'alert' && textOf(x) === 'Sync issueport in use'))
  assert.ok(find(issue, (x) => x.attrs.role === 'status' && textOf(x) === 'NoticeBad'))
})

test('view: the thread shows answers as Markdown and the user\'s replies as plain text; a link click opens through Orca', { timeout: 10_000 }, async () => {
  const n = note({
    body: 'See [docs](https://docs.example) <b>raw</b>',
    replies: [
      { id: 'u1', from: 'user', at: NOW - 120_000, text: 'Use **Postgres**', by: 'desk', target: 'api · term_7 · local' },
      { id: 'a1', from: 'ai', at: NOW - 60_000, text: 'Done: `ok` <script>x</script>', by: 'claude' }
    ]
  })
  const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id })
  const tree = v.tree()
  const entries = findAll(tree, (x) => x.attrs['data-from'] !== undefined)
  assert.deepEqual(entries.map((e) => [e.key, e.attrs['data-from']]), [['u1', 'user'], ['a1', 'ai']])
  assert.deepEqual(find(entries[0], (x) => x.attrs.class === 'entry-text').children, ['Use **Postgres**'], 'user text is not Markdown')
  assert.equal(textOf(entries[0]), 'You (desk) 2m agoUse **Postgres**', 'who and when; the destination is in Details')
  const details = find(viewWith({ snapshot: snapshot([n]), openNoteId: n.id, detailsOpen: true }).tree(), (x) => textOf(x) === 'Sent toapi · term_7 · local')
  assert.ok(details)
  assert.ok(find(entries[1], (x) => x.tag === 'code' && textOf(x) === 'ok'))
  assertSafeTree(find(entries[1], (x) => x.attrs.class === 'md'), 'thread')
  assert.match(textOf(entries[1]), /^claude 1m ago/)

  const host = find(tree, (x) => x.attrs.class === 'md-host')
  let prevented = false
  host.on.click({ target: { closest: () => ({ getAttribute: () => 'https://docs.example' }) }, preventDefault: () => (prevented = true) })
  assert.equal(prevented, true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.opened, ['https://docs.example'])
  // Right, back and forward buttons on a link do nothing: no open, and the browser keeps its menu.
  for (const button of [2, 3, 4]) {
    let prevented = false
    host.on.auxclick({ button, target: { closest: () => ({ getAttribute: () => 'https://right.example' }) }, preventDefault: () => (prevented = true) })
    assert.equal(prevented, false, `button ${button}`)
  }
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.opened, ['https://docs.example'])
  // A middle click on a link opens it through Orca too, never as a new window from the frame.
  let middlePrevented = false
  host.on.auxclick({ button: 1, target: { closest: () => ({ getAttribute: () => 'https://other.example' }) }, preventDefault: () => (middlePrevented = true) })
  assert.equal(middlePrevented, true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.opened, ['https://docs.example', 'https://other.example'])
  // A click that is not on a link is left alone.
  let otherPrevented = false
  host.on.click({ target: { closest: () => null }, preventDefault: () => (otherPrevented = true) })
  assert.equal(otherPrevented, false)
})

const thread = (count) =>
  Array.from({ length: count }, (_, i) => ({ id: `r${i + 1}`, from: i % 2 ? 'ai' : 'user', at: NOW - (count - i) * 60_000, text: `text ${i + 1}`, by: i % 2 ? 'claude' : 'Orca Desktop' }))
const byHead = (x) => x.tag === 'button' && x.attrs.class === 'note-head'
const entryKeys = (tree) => findAll(tree, (x) => x.attrs['data-from'] !== undefined).map((e) => e.key)

test('view: a closed note is one row with its state, title and newest reply, and no ids, body or thread', { timeout: 10_000 }, () => {
  const replies = [...thread(7), { id: 'r8', from: 'ai', at: NOW - 60_000, text: '# Done\n\n- moved **all** rows\n- `ok`', by: 'claude' }]
  const v = viewWith({ snapshot: snapshot([note({ replies, pinned: true })]) })
  const row = find(v.tree(), (x) => x.tag === 'article')
  assert.equal(textOf(find(row, byHead)), 'Review★api · dev-box · 8 replies5m agoDeploy?claude 1m ago: Done moved all rows ok')
  assert.deepEqual(findAll(row, (x) => x.attrs.class === 'md-host' || x.tag === 'textarea'), [])
  assert.doesNotMatch(textOf(row), /term_7|ab12cd|text 7/)
  assert.deepEqual(findAll(row, (x) => x.tag === 'button' && x.attrs['aria-label']).map((b) => b.attrs['aria-label']), ['Close note', 'Archive'])

  const preview = (over) => textOf(find(viewWith({ snapshot: snapshot([note(over)]), tab: 'all' }).tree(), (x) => x.attrs.class === 'preview'))
  assert.equal(preview({ replies: [{ id: 'u', from: 'user', at: NOW, text: 'Use **it**\nnow', by: 'Orca Desktop' }] }), 'You just now: Use **it** now', 'your text is not Markdown')
  assert.equal(preview({}), 'Body bold', 'no reply yet: the body')
  // A read note has no unread mark.
  const dot = (x) => x.attrs.title === 'Unread'
  assert.ok(find(v.tree(), dot))
  assert.equal(find(viewWith({ snapshot: snapshot([note({ read: true })]), tab: 'all' }).tree(), dot), null)
})

test('view: old replies fold behind a count; the newest two always show, also when one more arrives', { timeout: 10_000 }, () => {
  const sizes = [0, 1, 2, 3, 4, 8].map((n) => [foldThread(thread(n)).earlier.length, foldThread(thread(n)).newest.length])
  assert.deepEqual(sizes, [[0, 0], [0, 1], [0, 2], [0, 3], [2, 2], [6, 2]], 'a single reply is never folded')

  const v = viewWith({ snapshot: snapshot([note({ replies: thread(8) })]), openNoteId: note().id })
  assert.deepEqual(entryKeys(v.tree()), ['r7', 'r8'])
  v.actions.received(snapshot([note({ replies: thread(9) })]))
  assert.deepEqual(entryKeys(v.tree()), ['r8', 'r9'])
  const more = find(v.tree(), byText('7 earlier replies'))
  assert.equal(more.attrs['aria-expanded'], 'false')
  more.on.click()
  assert.deepEqual(entryKeys(v.tree()), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'])
  find(v.tree(), byText('Hide 7 earlier replies')).on.click()
  assert.deepEqual(entryKeys(v.tree()), ['r8', 'r9'])
  const short = viewWith({ snapshot: snapshot([note({ replies: thread(3) })]), openNoteId: note().id }).tree()
  assert.deepEqual(entryKeys(short), ['r1', 'r2', 'r3'])
  assert.equal(find(short, (x) => x.attrs.class === 'divider'), null)
})

const LONG_BODY = [
  'The certificate ends on the 24th.',
  '### Steps',
  '1. Run the command\n2. Wait for `OK`\n3. Answer here\n4. I check it',
  'Run this:',
  '```sh\ncd work\n./install --what?\n./check\n```',
  'Can you do it today?',
  'Thanks.'
].join('\n\n')

test('markdown: a long body folds its middle in whole blocks and keeps the question', { timeout: 10_000 }, () => {
  const parts = (source) => {
    const fold = foldBody(source)
    return fold && [fold.start, fold.end].map((part) => part.children.map((b) => b.tag))
  }
  assert.deepEqual(parts(LONG_BODY), [['p', 'h3', 'ol'], ['p', 'p']], 'the command goes with the line that leads into it')
  assert.match(textOf(foldBody(LONG_BODY).end), /^Can you do it today\?Thanks\.$/, 'a ? inside a command is not the question')

  const lines = (n) => `\`\`\`\n${'x\n'.repeat(n)}\`\`\``
  assert.deepEqual(parts(`one\n\n${lines(20)}\n\nlast`), [['p'], ['p']], 'no question: the last block stays')
  assert.deepEqual(parts(`${lines(20)}\n\n${lines(20)}\n\nlast`), [['pre'], ['p']], 'the first block shows whole, however long')
  assert.deepEqual(parts(`one\n\n## Two\n\n${lines(20)}\n\n終わりましたか？`), [['p'], ['p']], 'no heading is left without its text')
  assert.equal(parts('one\n\ntwo\n\nthree'), null)
  assert.equal(parts(lines(40)), null, 'a single block is never cut')
  assert.equal(parts(''), null)
  // Wide characters fill a line twice as fast.
  assert.equal(foldBody(Array.from({ length: 6 }, () => 'a'.repeat(48)).join('\n\n')), null)
  assert.deepEqual(parts(Array.from({ length: 6 }, () => 'あ'.repeat(48)).join('\n\n')), [['p', 'p', 'p'], ['p']])
})

test('view: a long body folds only when a thread follows it, and opens in full', { timeout: 10_000 }, () => {
  const open = (over) => viewWith({ snapshot: snapshot([note({ body: LONG_BODY, ...over })]), openNoteId: note().id })
  const command = (tree) => find(tree, (x) => x.tag === 'pre')
  const alone = open({}).tree()
  assert.ok(command(alone), 'nothing follows the body: all of it shows')
  assert.equal(find(alone, byText('⋯ Show more')), null)

  const v = open({ replies: thread(1) })
  assert.equal(command(v.tree()), null)
  assert.match(textOf(find(v.tree(), (x) => x.attrs.class === 'body')), /I check it⋯ Show moreCan you do it today\?Thanks\.$/)
  find(v.tree(), byText('⋯ Show more')).on.click()
  assert.ok(command(v.tree()))
  find(v.tree(), byText('Show less')).on.click()
  assert.equal(command(v.tree()), null)
  assert.equal(find(open({ body: 'short', replies: thread(1) }).tree(), byText('⋯ Show more')), null)
})

test('view: an open note reads title, body, thread, reply box, and its buttons come last', { timeout: 10_000 }, () => {
  const n = note({ replies: thread(3), filePath: 'a.ts' })
  const target = { ok: true, terminalId: 'term_7', message: 'm' }
  const v = viewWith({ snapshot: snapshot([n, note({ id: 'note_b' })]), openNoteId: n.id, replyNoteId: n.id, replyTarget: target, detailsOpen: true })
  const parts = () => find(v.tree(), (x) => x.attrs.class === 'note-open').children.map((x) => x.key)
  assert.deepEqual(parts(), ['body', 'thread', `reply-${n.id}`, 'footer', 'details'])
  assert.ok(find(v.tree(), (x) => x.attrs.class === 'list has-open'))

  // Jump sits next to Send, and moves to the last row when there is no box to send from.
  const jumpIn = () => {
    const jumps = findAll(v.tree(), byText('Jump')).length
    const inReply = Boolean(find(find(v.tree(), (x) => x.key === `reply-${n.id}`), byText('Jump')))
    return [jumps, inReply ? 'reply' : 'footer']
  }
  assert.deepEqual(jumpIn(), [1, 'reply'])
  v.store.set({ replyTarget: null })
  assert.deepEqual(jumpIn(), [1, 'reply'], 'while the destination is checked')
  v.store.set({ replyTarget: { ok: false, message: 'gone' } })
  assert.deepEqual(jumpIn(), [1, 'footer'])
  v.store.set({ openNoteId: null })
  assert.ok(find(v.tree(), (x) => x.attrs.class === 'list'))
})

test('view: opening a note asks for its destination, closes the other one and folds it again', { timeout: 10_000 }, async () => {
  const a = note({ id: 'note_a', replies: thread(8) })
  const b = note({ id: 'note_b' })
  const bare = note({ id: 'note_c', terminalId: undefined })
  const v = viewWith({ snapshot: snapshot([a, b, bare]) }, { 'inbox.replyTarget': { ok: true, terminalId: 'term_7', message: 'm' } })
  const head = (id) => find(find(v.tree(), (x) => x.attrs['data-note'] === id), byHead)
  const openNotes = () => findAll(v.tree(), (x) => x.tag === 'button' && x.attrs.class === 'note-head' && x.attrs['aria-expanded'] === 'true').length
  const click = async (id) => {
    head(id).on.click()
    await new Promise((r) => setImmediate(r))
  }
  await click('note_a')
  v.store.set({ earlierOpen: true, bodyOpen: true, detailsOpen: true })
  await click('note_b')
  assert.equal(openNotes(), 1)
  const { openNoteId, earlierOpen, bodyOpen, detailsOpen } = v.store.get()
  assert.deepEqual([openNoteId, earlierOpen, bodyOpen, detailsOpen], ['note_b', false, false, false])
  await click('note_c')
  const asked = v.bridge.calls.filter(([name]) => name !== 'inbox.opened')
  assert.deepEqual(asked, [['inbox.replyTarget', { id: 'note_a' }], ['inbox.replyTarget', { id: 'note_b' }]], 'nothing is sent')
  await click('note_c')
  assert.equal(openNotes(), 0)
})

test('bridge: each note keeps its unsent reply while others are open; sending clears only its own', { timeout: 10_000 }, async () => {
  const a = note({ id: 'note_a' })
  const b = note({ id: 'note_b' })
  let finish
  const { store, actions } = setup({ snapshot: snapshot([a, b]) }, {
    'inbox.replyTarget': { ok: true, terminalId: 'term_7', message: 'm' },
    'inbox.reply': () => new Promise((r) => (finish = r))
  })
  await actions.toggleNote(a)
  actions.setReplyDraft('for a')
  await actions.toggleNote(b)
  assert.equal(store.get().replyDraft, '')
  actions.setReplyDraft('for b')
  await actions.toggleNote(b)
  assert.deepEqual([store.get().openNoteId, store.get().replyDraft], [null, ''])
  await actions.toggleNote(a)
  assert.equal(store.get().replyDraft, 'for a')
  await actions.openReply(a)
  assert.equal(store.get().replyDraft, 'for a', 'checking the destination again keeps the text')

  // The send finishes after the person moved on to the other note.
  const sending = actions.sendReply(a)
  await actions.toggleNote(b)
  finish({ ok: true, message: 'Sent' })
  await sending
  assert.deepEqual([store.get().replyNoteId, store.get().replyDraft], ['note_b', 'for b'])
  await actions.toggleNote(a)
  assert.equal(store.get().replyDraft, '', 'the sent text does not come back')

  // Text deleted by hand does not come back either.
  await actions.toggleNote(b)
  actions.setReplyDraft(' ')
  await actions.toggleNote(a)
  await actions.toggleNote(b)
  assert.equal(store.get().replyDraft, '')
})

test('dom: the reply box is the same element through a new answer, folding and details', { timeout: 10_000 }, () => {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  const n = note({ replies: thread(3) })
  const v = viewWith({ snapshot: snapshot([n]), openNoteId: n.id, replyNoteId: n.id, replyTarget: { ok: true, terminalId: 'term_7', message: 'm' }, replyDraft: 'half' })
  const box = () => domAll(root, (x) => x.tagName === 'TEXTAREA')[0]
  patch(doc, root, v.tree())
  const first = box()
  assert.ok(first)
  const steps = [
    () => v.actions.received(snapshot([{ ...n, replies: thread(8) }])),
    () => v.actions.toggleEarlier(),
    () => v.actions.toggleDetails(),
    () => v.actions.toggleEarlier(),
    () => v.actions.toggleDetails(),
    () => v.store.set({ replyBusy: true })
  ]
  for (const [i, step] of steps.entries()) {
    step()
    patch(doc, root, v.tree())
    assert.equal(box(), first, `step ${i}`)
    assert.equal(box().value, 'half')
  }
})

test('markdown: a one-line preview drops the marks, keeps words apart and cuts by character', { timeout: 10_000 }, () => {
  assert.equal(markdownLine('# A\n\n- b `c`\n- [d](https://x.example)\n\n| e | f |\n|---|---|\n| g | h |\n\n```\ni\n```'), 'A b c d e f g h i')
  assert.equal(markdownLine('<b>x</b> &amp; y'), '<b>x</b> & y')
  assert.equal(oneLine('😀😀😀😀', 3), '😀😀…')
  assert.equal(oneLine('  a\n\tb ', 3), 'a b')
})

// ---------------------------------------------------------------------------------------------
// The page: main.ts with a stand-in orca and document

/** Imports a fresh main.ts against a stand-in page. The page globals stay until `restore()`,
 *  because main.ts renders again on later microtasks. */
async function loadMain(tag, { shell }) {
  const doc = fakeDocument()
  const root = doc.createElement('div')
  let fallbackRemoved = false
  // main.ts scrolls to the note, or the details, just opened.
  const scrolled = []
  root.querySelectorAll = (selector) =>
    domAll(root, (x) => (selector === '.details' ? x.attributes.class?.startsWith('details') : x.tagName === 'ARTICLE')).map((x) => ({
      getAttribute: (name) => x.attributes[name],
      scrollIntoView: (options) => scrolled.push([x.attributes['data-note'] ?? 'details', options])
    }))
  doc.getElementById = (id) => (id === 'root' ? root : id === 'fallback' ? { remove: () => (fallbackRemoved = true) } : null)
  let pushed = snapshot([])
  const bridge = fakeBridge({ 'inbox.snapshot': pushed, 'inbox.opened': (input) => withRead(pushed, input) }, { shell: false })
  const pushes = {}
  const intervals = []
  const saved = { orca: globalThis.orca, document: globalThis.document, setInterval: globalThis.setInterval }
  globalThis.document = doc
  globalThis.setInterval = (fn, ms) => intervals.push([fn, ms])
  globalThis.orca = {
    plugin: { request: (name, input) => bridge.request(name, input), on: (event, fn) => (pushes[event] = (snap) => fn((pushed = snap))) },
    shell: shell ? { openExternal: async (url) => bridge.opened.push(url) } : undefined
  }
  const restore = () => Object.assign(globalThis, saved)
  try {
    await import(`../src/frame/main.ts?${tag}`)
  } catch (error) {
    restore()
    throw error
  }
  const settle = () => new Promise((r) => setImmediate(r))
  await settle()
  return { root, bridge, pushes, scrolled, intervals, settle, restore, fallbackRemoved: () => fallbackRemoved }
}

test('page: loads the inbox, shows worker pushes, and opens links through Orca only when it can', { timeout: 10_000 }, async () => {
  const page = await loadMain('desktop', { shell: true })
  try {
    await checkDesktopPage(page)
  } finally {
    page.restore()
  }
  const bare = await loadMain('no-shell', { shell: false })
  try {
    await checkBrowserlessLinks(bare)
  } finally {
    bare.restore()
  }
})

const linkTarget = { closest: () => ({ getAttribute: () => 'https://docs.example' }) }

async function checkDesktopPage(page) {
  assert.equal(page.fallbackRemoved(), true)
  assert.deepEqual(page.bridge.calls, [['inbox.snapshot']])
  assert.deepEqual(page.intervals.map(([, ms]) => ms), [30_000])
  assert.deepEqual(Object.keys(page.pushes), ['inbox.updated'])

  page.pushes['inbox.updated'](snapshot([note({ id: 'note_pushed', body: 'See [docs](https://docs.example)' })]))
  await page.settle()
  const cards = domAll(page.root, (x) => x.tagName === 'ARTICLE')
  assert.deepEqual(cards.map((x) => x.attributes['data-note']), ['note_pushed'])

  // Opening a note scrolls to it once; later pushes leave the scroll position alone.
  await openFirstNote(page)
  page.pushes['inbox.updated'](snapshot([note({ id: 'note_pushed', body: 'See [docs](https://docs.example)' })]))
  await page.settle()
  assert.deepEqual(page.scrolled, [['note_pushed', { block: 'nearest' }]])
  domAll(page.root, (x) => x.tagName === 'BUTTON' && x.textContent === 'Details')[0].dispatch('click')
  await page.settle()
  page.pushes['inbox.updated'](snapshot([note({ id: 'note_pushed', body: 'See [docs](https://docs.example)' })]))
  await page.settle()
  assert.deepEqual(page.scrolled.slice(1), [['details', { block: 'nearest' }]])

  const host = domAll(page.root, (x) => x.attributes.class === 'md-host')[0]
  host.dispatch('click', { target: linkTarget, preventDefault() {} })
  await page.settle()
  assert.deepEqual(page.bridge.opened, ['https://docs.example'])
}

async function openFirstNote(page) {
  domAll(page.root, (x) => x.attributes.class === 'note-head')[0].dispatch('click')
  await page.settle()
}

/** Without Orca's shell the link stays shut and the panel says why. */
async function checkBrowserlessLinks(bare) {
  bare.pushes['inbox.updated'](snapshot([note({ id: 'note_pushed', body: 'See [docs](https://docs.example)' })]))
  await bare.settle()
  await openFirstNote(bare)
  domAll(bare.root, (x) => x.attributes.class === 'md-host')[0].dispatch('click', { target: linkTarget, preventDefault() {} })
  await bare.settle()
  assert.deepEqual(bare.bridge.opened, [])
  assert.match(bare.root.textContent, /Links open only in the Orca desktop app\./)
}

// ---------------------------------------------------------------------------------------------
// State

test('state: tabs, host and search pick the notes; empty states and relative times read right', { timeout: 10_000 }, () => {
  const notes = [
    note({ id: 'n1', read: false, archived: false, pinned: false, hostLabel: 'a', tags: ['x'] }),
    note({ id: 'n2', read: true, archived: false, pinned: true, hostLabel: undefined, hostId: 'b', title: 'Other', body: '', tags: [] }),
    note({ id: 'n3', read: true, archived: true, pinned: false, hostLabel: undefined, hostId: undefined, title: 'Old', body: '', tags: [] })
  ]
  const ids = (over) => visibleNotes({ snapshot: snapshot(notes), tab: 'all', hostFilter: 'all', search: '', ...over }).map((n) => n.id)
  assert.deepEqual(ids({ tab: 'open' }), ['n1'])
  assert.deepEqual(ids({ tab: 'all' }), ['n1', 'n2'])
  assert.deepEqual(ids({ tab: 'pinned' }), ['n2'])
  assert.deepEqual(ids({ tab: 'archived' }), ['n3'])
  assert.deepEqual(ids({ hostFilter: 'b' }), ['n2'])
  assert.deepEqual(ids({ tab: 'archived', hostFilter: 'local' }), ['n3'])
  assert.deepEqual(ids({ search: '  OTHER ' }), ['n2'])
  assert.deepEqual(ids({ search: 'x' }), ['n1'])
  assert.deepEqual(hostOptions(notes).map((o) => o.value), ['all', 'a', 'b'])
  assert.deepEqual(emptyText('archived'), { title: 'Archive is empty', description: 'Adjust your filter or add a quick note.' })
  assert.equal(relativeTime(NOW - 10_000, NOW), 'just now')
  assert.equal(relativeTime(NOW - 5 * 60_000, NOW), '5m ago')
  assert.equal(relativeTime(NOW - 3 * 3600_000, NOW), '3h ago')
  assert.equal(relativeTime(NOW - 2 * 86_400_000, NOW), '2d ago')
  assert.equal(relativeTime(Date.UTC(2026, 0, 2), NOW), '2026-01-02')

  // A snapshot from the worker replaces the notes and ends loading; a tick moves the clock.
  const { store, actions } = setup({ loading: true })
  actions.received(snapshot(notes))
  assert.deepEqual([store.get().loading, store.get().snapshot.notes.length], [false, 3])
  actions.tick(NOW + 60_000)
  assert.equal(store.get().now, NOW + 60_000)
})

test('open: opening a note marks it seen once and leaves it in Open, in place; ✓ and ✕ take it out', { timeout: 10_000 }, async () => {
  const [fresh, mid, old] = [1000, 2000, 3000].map((ago, i) => note({ id: `n${i + 1}`, createdAt: NOW - ago }))
  const { store, bridge, actions } = setup(
    { snapshot: snapshot(sortNotes([old, mid, fresh])) },
    {
      'inbox.opened': (seen) => snapshot(markNoteOpened(store.get().snapshot.notes, seen, NOW)),
      'inbox.setRead': ({ id, read }) => snapshot(setNoteField(store.get().snapshot.notes, id, { read }, NOW)),
      'inbox.setArchived': ({ id, archived }) => snapshot(setNoteField(store.get().snapshot.notes, id, { archived, read: archived }, NOW))
    }
  )
  assert.equal(store.get().tab, 'open')
  const ids = (tab) => visibleNotes({ ...store.get(), tab }).map((n) => n.id)
  const current = (id) => store.get().snapshot.notes.find((n) => n.id === id)
  const opens = () => bridge.calls.filter(([name]) => name === 'inbox.opened').map(([, input]) => input)
  for (const _ of ['open', 'close', 'open again', 'close again']) {
    await actions.toggleNote(current('n2'))
    for (const tab of ['open', 'all']) assert.deepEqual(ids(tab), ['n1', 'n2', 'n3'])
  }
  assert.deepEqual(opens(), [{ id: 'n2', seenUpdatedAt: mid.updatedAt, seenAnswerIds: [] }])
  assert.equal(isSeen(current('n2')), true)
  await actions.setRead(current('n2'), true)
  assert.deepEqual(ids('open'), ['n1', 'n3'])
  await actions.setArchived(current('n3'), true)
  assert.deepEqual([ids('open'), ids('archived')], [['n1'], ['n3']])
  await actions.setArchived(current('n3'), false)
  await actions.setRead(current('n2'), false)
  assert.deepEqual(ids('open'), ['n1', 'n2', 'n3'])
  assert.deepEqual([isSeen(current('n2')), isSeen(current('n3'))], [true, true], 'reopening does not make a note unread')
})

test('open: a note that needs no action is listed in All, not in Open, unless its sender reopened it', { timeout: 10_000 }, async () => {
  const other = note({ id: 'other' })
  const done = note({ id: 'done', level: 'done', read: true, unseen: 'note' })
  const readOnArrival = note({ id: 'read', read: true, unseen: 'note' })
  const pleaseLook = note({ id: 'look', level: 'done' })
  const { store, actions } = setup({ snapshot: snapshot([other, pleaseLook, done, readOnArrival]) })
  const ids = () => visibleNotes(store.get()).map((n) => n.id)
  const tabText = () => textOf(find(viewWith(store.get()).tree(), (x) => x.attrs.role === 'tab'))
  assert.deepEqual(ids(), ['other', 'look'])
  assert.equal(tabText(), 'Open (2)')

  store.set({ tab: 'all' })
  assert.deepEqual(ids(), ['other', 'look', 'done', 'read'])
  await actions.toggleNote(done)
  store.set({ tab: 'open' })
  assert.deepEqual(ids(), ['other', 'look'], 'reading it in All does not open it')

  await actions.setRead(store.get().snapshot.notes.find((n) => n.id === 'done'), false)
  assert.deepEqual(ids(), ['other', 'look', 'done'], 'the user can still reopen it')
})

test('open: the note being read stays in Open when its sender closes it, until it is folded or closed', { timeout: 10_000 }, async () => {
  const a = note({ id: 'a' })
  const b = note({ id: 'b' })
  const start = async () => {
    const t = setup({ snapshot: snapshot([a, b]) })
    await t.actions.toggleNote(a)
    t.actions.received(snapshot([b, { ...a, read: true, openedAt: a.updatedAt + 1 }]))
    return { ...t, ids: () => visibleNotes(t.store.get()).map((n) => n.id).sort(), current: () => t.store.get().snapshot.notes.find((n) => n.id === 'a') }
  }
  for (const leave of [(t) => t.actions.toggleNote(t.current()), (t) => t.actions.toggleNote(b), (t) => t.actions.setRead(t.current(), true)]) {
    const t = await start()
    assert.deepEqual(t.ids(), ['a', 'b'])
    await leave(t)
    assert.deepEqual(t.ids(), ['b'])
  }
  const t = await start()
  await t.actions.setRead(t.current(), true)
  await t.actions.setRead(t.current(), false)
  t.actions.received(snapshot([b, { ...t.current(), read: true }]))
  assert.deepEqual(t.ids(), ['a', 'b'], 'reopened while it is being read')
})

test('open: an answer that comes while the note is open stays new until the note closes', { timeout: 10_000 }, async () => {
  const a = note({ id: 'note_a', read: true })
  const b = note({ id: 'note_b', read: true })
  const { store, actions } = setup({ snapshot: snapshot([a, b]), tab: 'all' })
  const current = (id) => store.get().snapshot.notes.find((n) => n.id === id)
  await actions.toggleNote(a)
  actions.received(snapshot([{ ...a, read: false, unseen: 'reply' }, b]))
  assert.equal(isSeen(current('note_a')), false)
  await actions.toggleNote(b)
  assert.deepEqual([current('note_a').read, isSeen(current('note_a'))], [false, true])

  const failing = setup({ snapshot: snapshot([note()]) }, { 'inbox.opened': new Error('storage full') })
  await failing.actions.toggleNote(note())
  assert.deepEqual([failing.store.get().feedback, failing.store.get().openNoteId], ['storage full', note().id])
})

test('open: an answer that comes while a tab or a search hides the open note stays new', { timeout: 10_000 }, async () => {
  const a = note({ id: 'note_a', read: true })
  const b = note({ id: 'note_b', read: true, title: 'Other' })
  for (const hide of [{ tab: 'pinned' }, { search: 'other' }]) {
    const { store, bridge, actions } = setup({ snapshot: snapshot([a, b]), tab: 'all' })
    await actions.toggleNote(a)
    store.set(hide)
    actions.received(snapshot([{ ...a, read: false, unseen: 'reply' }, b]))
    await actions.toggleNote(b)
    assert.equal(store.get().snapshot.notes[0].unseen, 'reply')
    assert.equal(bridge.calls.some(([name]) => name === 'inbox.opened'), false)
  }
})

test('close done: closes the done notes the Open list shows, and is offered only there', { timeout: 10_000 }, async () => {
  const notes = [
    note({ id: 'a', level: 'done', unseen: 'reply' }),
    note({ id: 'b', level: 'done', hostLabel: 'other', title: 'Nightly build' }),
    note({ id: 'c', level: 'warn' }),
    note({ id: 'd', level: 'done', read: true })
  ]
  const label = (over) => {
    const b = find(viewWith({ snapshot: snapshot(notes), tab: 'open', ...over }).tree(), (x) => x.tag === 'button' && /^Done を閉じる/.test(textOf(x)))
    return b && textOf(b)
  }
  assert.equal(label({}), 'Done を閉じる（2）')
  assert.equal(label({ hostFilter: 'other' }), 'Done を閉じる（1）')
  assert.equal(label({ search: 'nightly' }), 'Done を閉じる（1）')
  assert.equal(label({ keptWhileReadingId: 'd' }), 'Done を閉じる（2）', 'one closed already, still being read')
  assert.equal(label({ snapshot: snapshot([notes[2], notes[3]]) }), null)
  for (const tab of ['all', 'pinned', 'archived']) assert.equal(label({ tab }), null, tab)

  const v = viewWith({ snapshot: snapshot(notes), tab: 'open' })
  find(v.tree(), byText('Done を閉じる（2）')).on.click()
  assert.deepEqual(v.calls, [['closeDone']])

  const { actions, bridge } = setup({ snapshot: snapshot(notes), tab: 'open' }, { 'inbox.closeDone': snapshot([]) })
  await actions.closeDone()
  assert.deepEqual(bridge.calls, [['inbox.closeDone', { ids: ['a', 'b'] }]])
  const reading = setup({ snapshot: snapshot(notes), tab: 'open', openNoteId: 'a', replyNoteId: 'a', replyDraft: 'half' }, { 'inbox.closeDone': snapshot(notes.map((n) => (n.level === 'done' ? { ...n, read: true } : n))) })
  await reading.actions.closeDone()
  assert.deepEqual(visibleNotes(reading.store.get()).map((n) => n.id), ['a', 'c'], 'the one being read stays')
  assert.equal(reading.store.get().replyDraft, 'half')
  const searched = setup({ snapshot: snapshot(notes), tab: 'open', search: 'nightly' }, { 'inbox.closeDone': snapshot([]) })
  await searched.actions.closeDone()
  assert.deepEqual(searched.bridge.calls, [['inbox.closeDone', { ids: ['b'] }]])
})

test('labels: a note whose id is also the name of something every object has is listed like any other', { timeout: 10_000 }, async () => {
  const notes = ['constructor', 'toString', '__proto__'].map((id) => note({ id }))
  const labels = { names: ['UI'], byNote: JSON.parse('{"__proto__":["UI"]}') }
  const state = { snapshot: snapshot(notes, { labels }), tab: 'open' }
  const rows = findAll(viewWith(state).tree(), (x) => x.tag === 'article').map((a) => [...toHtml(a).matchAll(/class="label /g)].length)
  assert.deepEqual(rows, [0, 0, 1])
  const { actions, store } = setup(state, { 'inbox.opened': state.snapshot })
  await actions.toggleNote(notes[0])
  actions.toggleLabelFilter('UI')
  assert.deepEqual(visibleNotes(store.get()).map((n) => n.id), ['__proto__'])
})

test('labels: shown on their notes, and a press shows only the notes with that label until the next press', { timeout: 10_000 }, async () => {
  const notes = [note({ id: 'a' }), note({ id: 'b', level: 'done' }), note({ id: 'c', level: 'done' }), note({ id: 'd', read: true }), note({ id: 'e', hostLabel: 'other' })]
  const labels = { names: ['UI', 'API', 'Infra'], byNote: { a: ['UI', 'API'], b: ['UI'], d: ['Infra'], e: ['API'] } }
  const state = { snapshot: snapshot(notes, { labels }), tab: 'open' }
  const filters = (over) => findAll(viewWith({ ...state, ...over }).tree(), (x) => /^Show (only|all)/.test(x.attrs.title ?? '')).map((x) => [textOf(x), x.attrs['aria-pressed']])
  assert.deepEqual(filters({}), [['UI 2', 'false'], ['API 2', 'false']], 'no note in Open has Infra')
  assert.deepEqual(filters({ tab: 'all' }).at(-1), ['Infra 1', 'false'])
  assert.deepEqual(filters({ hostFilter: 'dev-box', labelFilter: 'API' }), [['UI 2', 'false'], ['API 1', 'true']])
  assert.deepEqual(filters({ labelFilter: 'Infra' }).at(-1), ['Infra 0', 'true'], 'the way back stays')
  const onNotes = findAll(viewWith(state).tree(), (x) => x.tag === 'article').map((a) => [...toHtml(a).matchAll(/class="label label-(\d)">(\w+)</g)].map((m) => [m[2], m[1]]))
  assert.deepEqual(onNotes, [[['UI', '0'], ['API', '1']], [['UI', '0']], [], [['API', '1']]])

  const v = viewWith(state)
  find(v.tree(), byText('UI 2')).on.click()
  assert.deepEqual(v.calls, [['toggleLabelFilter', 'UI']])
  const { actions, bridge, store } = setup(state, { 'inbox.closeDone': state.snapshot, 'inbox.opened': state.snapshot })
  const ids = () => visibleNotes(store.get()).map((n) => n.id)
  actions.toggleLabelFilter('UI')
  assert.deepEqual(ids(), ['a', 'b'])
  await actions.closeDone()
  assert.deepEqual(bridge.calls, [['inbox.closeDone', { ids: ['b'] }]])
  actions.toggleLabelFilter('API')
  assert.deepEqual(ids(), ['a', 'e'])
  actions.toggleLabelFilter('API')
  assert.deepEqual(ids(), ['a', 'b', 'c', 'e'])
  const relabel = (byNote) => actions.received(snapshot(notes, { labels: { ...labels, byNote: { ...labels.byNote, ...byNote } } }))
  await actions.toggleNote(notes[0])
  actions.toggleLabelFilter('UI')
  actions.setReplyDraft('half')
  relabel({ a: [] })
  assert.deepEqual(ids(), ['a', 'b'], 'the note being read stays when its labels change')
  assert.equal(store.get().replyDraft, 'half')
  await actions.toggleNote(notes[0])
  relabel({ a: [] })
  assert.deepEqual(ids(), ['b'], 'until it is folded')
  relabel({})
  await actions.toggleNote(notes[1])
  relabel({ b: [] })
  assert.deepEqual(ids(), ['a', 'b'], 'one opened in the filtered list stays too')
  actions.toggleLabelFilter('API')
  assert.deepEqual(ids(), ['a', 'e'], 'picking a label it does not have hides it')
  actions.toggleLabelFilter('API')
  store.set({ labelFilter: 'Gone' })
  assert.deepEqual(ids(), ['a', 'b', 'c', 'e'], 'a label taken out of the settings hides nothing')
})

test('view: unread, a new answer and a never opened done note each look different; a seen note has no mark', { timeout: 10_000 }, () => {
  const row = (over) => find(viewWith({ snapshot: snapshot([note(over)]), tab: 'all' }).tree(), (x) => x.tag === 'article')
  const marks = (over) => {
    const r = row(over)
    const m = find(r, (x) => /^(dot|new-reply)/.test(x.attrs.class ?? ''))
    return [r.attrs.class.includes('unread'), m?.attrs.class, find(r, byLabel('Close note')) !== null]
  }
  assert.deepEqual(marks({}), [true, 'dot', true])
  assert.deepEqual(marks({ unseen: 'reply' }), [true, 'new-reply', true])
  assert.deepEqual(marks({ level: 'done', read: true, unseen: 'note' }), [true, 'dot hollow', false])
  assert.deepEqual(marks({ level: 'done', read: true, unseen: 'reply' }), [true, 'new-reply', false])
  assert.deepEqual(marks({ read: true }), [false, undefined, false])
  const archived = find(viewWith({ snapshot: snapshot([note({ archived: true, read: true, unseen: 'note' })]), tab: 'archived' }).tree(), (x) => x.tag === 'article')
  assert.equal(find(archived, (x) => /^dot/.test(x.attrs.class ?? '')), null)
  assert.match(textOf(row({ unseen: 'reply' })), /返信あり/)
  const header = (over) => find(viewWith({ snapshot: snapshot([note(over)]) }).tree(), byLabel('Mark all read'))
  assert.ok(header({ read: true, unseen: 'note' }))
  assert.equal(header({ read: true }), null)
})

// ---------------------------------------------------------------------------------------------
// What the frame may contain

test('frame: no HTML strings, no eval, no network in the panel code; a strict policy in the page', { timeout: 10_000 }, async () => {
  const files = (await fs.readdir(FRAME)).filter((f) => f.endsWith('.ts'))
  assert.ok(files.includes('main.ts') && files.includes('view.ts'))
  const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new Function|Function\s*\(|fetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|setAttributeNS|createElementNS|srcdoc|window\.open)\b/
  for (const file of files) {
    const source = await fs.readFile(path.join(FRAME, file), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(code, forbidden, file)
  }

  const html = await fs.readFile(path.join(FRAME, 'index.html'), 'utf8')
  const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1]
  assert.ok(csp, 'the page sets its own policy')
  const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]))
  assert.deepEqual(directives, {
    'default-src': "'none'",
    'script-src': "'self'",
    'style-src': "'self' 'unsafe-inline'",
    'img-src': "'self' data:",
    'font-src': "'self' data:",
    'connect-src': "'none'",
    'frame-src': "'none'",
    'object-src': "'none'",
    'base-uri': "'none'",
    'form-action': "'none'"
  })
  // Only the module script, no inline script.
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => [m[0].match(/src="([^"]+)"/)?.[1], m[1].trim()]), [['./main.ts', '']])
  assert.match(html, /<p id="fallback">AI Inbox runs in the Orca desktop app/)

  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const panel = manifest.contributes.panels.find((p) => p.id === 'inbox')
  assert.equal(panel.entry, 'src/frame/index.html')
  assert.equal(panel.ui, undefined, 'an HTML panel, not components')
})

test('frame: the vendored Markdown lexer is the pinned release, unchanged', { timeout: 10_000 }, async () => {
  const bytes = await fs.readFile(path.join(FRAME, 'vendor', 'marked.esm.js'))
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), '3a488bed1b0b13e29306b669ce92ad8cbaac56671d755231b3768affb1507e89')
  assert.match(bytes.toString('utf8', 0, 200), /marked v18\.4\.1/)
  const license = await fs.readFile(path.join(FRAME, 'vendor', 'marked.LICENSE.md'), 'utf8')
  assert.match(license, /Copyright \(c\) 2018\+, MarkedJS/)
  assert.match(license, /Permission is hereby granted, free of charge/)
})
