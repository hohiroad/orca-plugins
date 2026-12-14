import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { MARKDOWN_TAGS, decodeEntities, renderMarkdown, renderMarkdownCached } from '../src/frame/markdown.ts'
import { escapeHtml, h, isAllowedAttr, isSafeHref, patch, toHtml } from '../src/frame/vdom.ts'
import { replyKeyAction, titleKeyAction } from '../src/frame/keys.ts'
import { createActions } from '../src/frame/actions.ts'
import { createStore, emptyText, hostOptions, initialState, relativeTime, visibleNotes, EMPTY_SNAPSHOT } from '../src/frame/state.ts'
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
  const bridge = fakeBridge(answers, options)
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
  constructor(tag, log) {
    super(1)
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

function fakeDocument() {
  const log = []
  return {
    log,
    created: [],
    createElement(tag) {
      const el = new FakeElement(tag, log)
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

  const shared = h('p', null, 'same')
  patch(doc, root, h('div', null, shared))
  const created = doc.created.length
  patch(doc, root, h('div', null, shared))
  assert.equal(doc.created.length, created)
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
  assert.deepEqual([reply.store.get().replyNoteId, reply.store.get().replyDraft, reply.store.get().replyBusy], [null, '', false])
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
  const v = viewWith({ snapshot: snapshot([n]), replyNoteId: n.id, replyTarget: target }, { 'inbox.reply': { ok: true, message: 'Sent' } })
  const box = () => find(v.tree(), byLabel('Reply'))
  assert.equal(box().tag, 'textarea')
  assert.match(box().attrs.placeholder, /Enter to send · Shift\+Enter for a new line/)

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

  // Typing updates the draft and the counter; the Send Reply button follows it.
  const typing = viewWith({ snapshot: snapshot([n]), replyNoteId: n.id, replyTarget: target })
  find(typing.tree(), byLabel('Reply')).on.input({ target: { value: '日本語' } })
  assert.equal(typing.store.get().replyDraft, '日本語')
  assert.ok(find(typing.tree(), (x) => textOf(x) === '3 / 2000'))
  assert.equal(find(typing.tree(), byText('Send Reply')).attrs.disabled, false)
  typing.store.set({ replyDraft: '  ' })
  assert.equal(find(typing.tree(), byText('Send Reply')).attrs.disabled, true)
})

test('view: the reply form shows its destination, its warnings and its failures', { timeout: 10_000 }, () => {
  const n = note({ source: 'agent-event' })
  const checking = viewWith({ snapshot: snapshot([n]), replyNoteId: n.id, replyTarget: null }).tree()
  assert.ok(find(checking, (x) => textOf(x) === 'Checking reply destination…'))
  const failed = viewWith({ snapshot: snapshot([n]), replyNoteId: n.id, replyTarget: { ok: false, message: 'Terminal not found' } })
  assert.ok(find(failed.tree(), (x) => x.attrs.role === 'alert' && textOf(x).includes('Terminal not found')))
  find(failed.tree(), byText('Close')).on.click()
  assert.equal(failed.store.get().replyNoteId, null)
  const unverified = viewWith({ snapshot: snapshot([n]), replyNoteId: n.id, replyTarget: { ok: true, terminalId: 't', message: 'api · t', verified: false } }).tree()
  assert.ok(find(unverified, (x) => textOf(x) === 'To: api · t (not verified)'))
  assert.ok(find(unverified, (x) => textOf(x).startsWith('This agent may be waiting at an approval prompt')))
  const plain = viewWith({ snapshot: snapshot([note()]), replyNoteId: n.id, replyTarget: { ok: true, terminalId: 't', message: 'm' } }).tree()
  assert.equal(find(plain, (x) => textOf(x).startsWith('This agent may be waiting')), null)
})

test('view: Enter in the new note title saves it, except while composing', { timeout: 10_000 }, async () => {
  const v = viewWith({ composeOpen: true }, { 'inbox.add': snapshot([]) })
  const title = () => find(v.tree(), byLabel('Title'))
  const composingEv = keyEvent('Enter', { isComposing: true, value: 'たいとる' })
  title().on.keydown(composingEv)
  assert.equal(composingEv.defaultPrevented, false)
  const ev = keyEvent('Enter', { value: 'たいとる' })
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
  const v = viewWith({ snapshot: snapshot([n]) })
  const press = (pred) => {
    const el = find(v.tree(), pred)
    assert.ok(el, String(pred))
    el.on.click({ preventDefault() {} })
  }
  press(byText('Jump'))
  press(byText('Open File'))
  press(byText('Reply'))
  press(byLabel('Mark read'))
  press(byLabel('Pin'))
  press(byLabel('Archive'))
  press((x) => x.tag === 'button' && textOf(x).includes('id …x_ab12cd'))
  press((x) => x.tag === 'button' && textOf(x).includes('key deploy'))
  assert.deepEqual(v.calls, [
    ['jump', n.id, false],
    ['jump', n.id, true],
    ['openReply', n.id],
    ['setRead', n.id, true],
    ['setPinned', n.id, true],
    ['setArchived', n.id, true],
    ['copy', n.id, 'id'],
    ['copy', n.id, 'dedupeKey']
  ])

  const archived = note({ archived: true, read: true, pinned: true })
  const va = viewWith({ snapshot: snapshot([archived]), tab: 'archived' })
  find(va.tree(), byLabel('Restore')).on.click()
  find(va.tree(), byLabel('Delete permanently')).on.click()
  find(va.tree(), byLabel('Unpin')).on.click()
  find(va.tree(), byLabel('Mark unread')).on.click()
  find(va.tree(), byText('Clear Archived')).on.click()
  assert.deepEqual(va.calls, [
    ['setArchived', archived.id, false],
    ['remove', archived.id],
    ['setPinned', archived.id, false],
    ['setRead', archived.id, false],
    ['clearArchived']
  ])

  // No terminal, no workspace, replies off: no Reply, Jump or Open File.
  const bare = note({ terminalId: undefined, workspaceId: undefined, workspacePath: undefined, filePath: undefined })
  const vb = viewWith({ snapshot: snapshot([bare], { replyEnabled: true }) }).tree()
  for (const label of ['Reply', 'Jump', 'Open File']) assert.equal(find(vb, byText(label)), null, label)
  const off = viewWith({ snapshot: snapshot([note()], { replyEnabled: false }) }).tree()
  assert.equal(find(off, byText('Reply')), null)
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
  find(tree, (x) => x.attrs['aria-expanded'] !== undefined).on.click()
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
  assert.ok(find(caught, (x) => textOf(x) === 'No unread AI notes'))
  assert.ok(find(viewWith({ loading: true }).tree(), (x) => textOf(x) === 'Loading notes...'))
  const issue = viewWith({ snapshot: snapshot([], { status: { ...EMPTY_SNAPSHOT.status, httpError: 'port in use' } }), feedback: 'Bad' }).tree()
  assert.ok(find(issue, (x) => x.attrs.role === 'alert' && textOf(x) === 'Sync issueport in use'))
  assert.ok(find(issue, (x) => x.attrs.role === 'status' && textOf(x) === 'NoticeBad'))
})

test('view: the thread shows answers as Markdown and the user\'s replies as plain text; a link click opens through Orca', { timeout: 10_000 }, async () => {
  const n = note({
    body: 'See [docs](https://docs.example) <b>raw</b>',
    replies: [
      { id: 'u1', from: 'user', at: NOW - 120_000, text: 'Use **Postgres**', by: 'desk', target: 'api · term_7' },
      { id: 'a1', from: 'ai', at: NOW - 60_000, text: 'Done: `ok` <script>x</script>', by: 'claude' }
    ]
  })
  const v = viewWith({ snapshot: snapshot([n]) })
  const tree = v.tree()
  const entries = findAll(tree, (x) => x.attrs['data-from'] !== undefined)
  assert.deepEqual(entries.map((e) => [e.key, e.attrs['data-from']]), [['u1', 'user'], ['a1', 'ai']])
  assert.equal(find(entries[0], (x) => x.tag === 'strong'), null, 'user text is not Markdown')
  assert.ok(find(entries[0], (x) => textOf(x) === 'Use **Postgres**'))
  assert.match(textOf(entries[0]), /desk → api · term_7 · 2m ago/)
  assert.ok(find(entries[1], (x) => x.tag === 'code' && textOf(x) === 'ok'))
  assertSafeTree(find(entries[1], (x) => x.attrs.class === 'md'), 'thread')
  assert.match(textOf(entries[1]), /claude · 1m ago/)

  const host = find(tree, (x) => x.attrs.class === 'md-host')
  let prevented = false
  host.on.click({ target: { closest: () => ({ getAttribute: () => 'https://docs.example' }) }, preventDefault: () => (prevented = true) })
  assert.equal(prevented, true)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(v.bridge.opened, ['https://docs.example'])
  // A click that is not on a link is left alone.
  let otherPrevented = false
  host.on.click({ target: { closest: () => null }, preventDefault: () => (otherPrevented = true) })
  assert.equal(otherPrevented, false)
})

// ---------------------------------------------------------------------------------------------
// State

test('state: tabs, host and search pick the notes; empty states and relative times read right', { timeout: 10_000 }, () => {
  const notes = [
    note({ id: 'n1', read: false, archived: false, pinned: false, hostLabel: 'a', tags: ['x'] }),
    note({ id: 'n2', read: true, archived: false, pinned: true, hostLabel: undefined, hostId: 'b', title: 'Other', body: '', tags: [] }),
    note({ id: 'n3', read: true, archived: true, pinned: false, hostLabel: undefined, hostId: undefined, title: 'Old', body: '', tags: [] })
  ]
  const ids = (over) => visibleNotes({ snapshot: snapshot(notes), tab: 'all', hostFilter: 'all', search: '', ...over }).map((n) => n.id)
  assert.deepEqual(ids({ tab: 'unread' }), ['n1'])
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
