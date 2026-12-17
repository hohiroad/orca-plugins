/**
 * Markdown for note bodies and agent answers. `marked` (vendored, GitHub-flavoured) only tokenises;
 * this module turns its tokens into a tree of allowed elements, so no HTML string is ever parsed:
 * raw HTML in the source is shown as text, links keep only http, https and mailto, and images show
 * their alt text. That matches what Orca's own Markdown component showed in the components panel.
 */
import { Lexer, type Token, type Tokens } from './vendor/marked.esm.js'
import { h, isSafeHref, type VElement, type VNode } from './vdom.ts'

/** Every tag this module can produce. */
export const MARKDOWN_TAGS = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'hr',
  'br',
  'strong',
  'em',
  'del',
  'a',
  'span',
  'input',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td'
])

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

/**
 * Turns the entity references Markdown text may hold into characters. Safe because the result only
 * ever becomes a text node; a code point that is not a valid character is left as written.
 */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole
      return String.fromCodePoint(code)
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

function inline(tokens: readonly Token[] | undefined): VNode[] {
  const out: VNode[] = []
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'text': {
        const tt = t as Tokens.Text
        if (tt.tokens && tt.tokens.length > 0) out.push(...inline(tt.tokens))
        else out.push(decodeEntities(tt.text))
        break
      }
      case 'escape':
        out.push(decodeEntities((t as Tokens.Escape).text))
        break
      case 'strong':
        out.push(h('strong', null, inline((t as Tokens.Strong).tokens)))
        break
      case 'em':
        out.push(h('em', null, inline((t as Tokens.Em).tokens)))
        break
      case 'del':
        out.push(h('del', null, inline((t as Tokens.Del).tokens)))
        break
      case 'codespan':
        out.push(h('code', null, (t as Tokens.Codespan).text))
        break
      case 'br':
        out.push(h('br', null))
        break
      case 'link': {
        const link = t as Tokens.Link
        const children = inline(link.tokens)
        // Relative and protocol-relative links would navigate the frame; they stay plain text.
        if (isSafeHref(link.href)) {
          out.push(h('a', { attrs: { href: link.href, rel: 'noopener noreferrer', title: link.href } }, children))
        } else {
          out.push(h('span', null, children))
        }
        break
      }
      case 'image': {
        const alt = (t as Tokens.Image).text
        if (alt) out.push(h('span', null, decodeEntities(alt)))
        break
      }
      case 'checkbox':
        out.push(h('input', { attrs: { type: 'checkbox', checked: (t as Tokens.Checkbox).checked, disabled: true } }))
        break
      default:
        // Raw HTML (`html`) and anything this module does not know is shown as its source text.
        out.push(t.raw)
    }
  }
  return out
}

function block(t: Token): VNode | VNode[] | null {
  switch (t.type) {
    case 'space':
    case 'def':
      return null
    case 'paragraph':
      return h('p', null, inline((t as Tokens.Paragraph).tokens))
    case 'heading': {
      const heading = t as Tokens.Heading
      const depth = Math.min(Math.max(heading.depth, 1), 6)
      return h(`h${depth}`, null, inline(heading.tokens))
    }
    case 'code':
      return h('pre', null, h('code', null, (t as Tokens.Code).text))
    case 'hr':
      return h('hr', null)
    case 'blockquote':
      return h('blockquote', null, blocks((t as Tokens.Blockquote).tokens))
    case 'list': {
      const list = t as Tokens.List
      const items = list.items.map((item) =>
        h('li', null, item.loose ? blocks(item.tokens) : item.tokens.flatMap((c) => listItemPart(c)))
      )
      if (!list.ordered) return h('ul', null, items)
      const start = typeof list.start === 'number' && list.start !== 1 ? list.start : undefined
      return h('ol', { attrs: { start } }, items)
    }
    case 'table': {
      const table = t as Tokens.Table
      const cell = (tag: 'th' | 'td', c: Tokens.TableCell) =>
        h(tag, { attrs: { 'data-align': c.align ?? undefined } }, inline(c.tokens))
      return h(
        'table',
        null,
        h('thead', null, h('tr', null, table.header.map((c) => cell('th', c)))),
        h('tbody', null, table.rows.map((row) => h('tr', null, row.map((c) => cell('td', c)))))
      )
    }
    case 'text': {
      const text = t as Tokens.Text
      return h('p', null, text.tokens ? inline(text.tokens) : decodeEntities(text.text))
    }
    default:
      // A raw HTML block, or anything unknown: its source as a paragraph of text.
      return h('p', null, t.raw.replace(/\n+$/, ''))
  }
}

/** A tight list item holds bare inline text; anything else is a block. */
function listItemPart(t: Token): VNode[] {
  if (t.type === 'text') {
    const text = t as Tokens.Text
    return text.tokens ? inline(text.tokens) : [decodeEntities(text.text)]
  }
  if (t.type === 'checkbox') return inline([t])
  const b = block(t)
  return b === null ? [] : Array.isArray(b) ? b : [b]
}

function blocks(tokens: readonly Token[]): VNode[] {
  const out: VNode[] = []
  for (const t of tokens) {
    const b = block(t)
    if (b === null) continue
    if (Array.isArray(b)) out.push(...b)
    else out.push(b)
  }
  return out
}

/** Markdown source to a tree of allowed elements, ready for `patch`. */
export function renderMarkdown(source: string): VElement {
  let tokens: Token[]
  try {
    tokens = Lexer.lex(source, { gfm: true, breaks: false })
  } catch {
    // The lexer never should throw; if it does, the text is still shown, as text.
    return h('div', { class: 'md' }, h('p', null, source))
  }
  return h('div', { class: 'md' }, blocks(tokens))
}

const CACHE_LIMIT = 500
const cache = new Map<string, VElement>()

/**
 * `renderMarkdown`, remembered by source: the panel redraws on every key press, and a reused tree
 * lets `patch` skip it whole. The oldest entries go first once the cache is full.
 */
export function renderMarkdownCached(source: string): VElement {
  const hit = cache.get(source)
  if (hit) {
    cache.delete(source)
    cache.set(source, hit)
    return hit
  }
  const tree = renderMarkdown(source)
  cache.set(source, tree)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string)
  return tree
}

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'blockquote', 'th', 'td', 'br', 'hr'])

function collectText(node: VNode, out: string[]): void {
  if (typeof node === 'string') {
    out.push(node)
    return
  }
  for (const child of node.children) collectText(child, out)
  if (BLOCK_TAGS.has(node.tag)) out.push(' ')
}

/** Markdown as one line of plain text, without its marks, for a row that previews it. */
export function markdownLine(source: string, max = 160): string {
  const out: string[] = []
  collectText(renderMarkdownCached(source), out)
  return oneLine(out.join(''), max)
}

/** Text on one line, cut to `max` characters (the row clips what does not fit). */
export function oneLine(text: string, max = 160): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

/** Half-width characters on one line of an open note, at Orca's default sidebar width. */
const LINE_WIDTH = 48
const HEAD_LINES = 6
/** Hiding fewer lines than this is not worth a control. */
const MIN_HIDDEN_LINES = 4

function plainText(node: VNode): string {
  const out: string[] = []
  collectText(node, out)
  return out.join('')
}

/** Roughly how many lines a block takes; wide (CJK) characters count as two. */
function lineCount(node: VNode): number {
  if (typeof node !== 'string') {
    if (node.tag === 'pre') return plainText(node).trimEnd().split('\n').length + 1
    if (node.tag === 'ul' || node.tag === 'ol' || node.tag === 'blockquote' || node.tag === 'thead' || node.tag === 'tbody' || node.tag === 'table') {
      return node.children.reduce((sum, child) => sum + lineCount(child), 0)
    }
    if (node.tag === 'tr') return 1
  }
  let width = 0
  for (const char of plainText(node).trim()) width += (char.codePointAt(0) as number) >= 0x1100 ? 2 : 1
  return Math.max(1, Math.ceil(width / LINE_WIDTH))
}

/** A heading, or a line like "Run this:", which makes no sense without the block after it. */
function leadsIn(node: VNode): boolean {
  return typeof node !== 'string' && (/^h[1-6]$/.test(node.tag) || (node.tag === 'p' && /[:：]\s*$/.test(plainText(node))))
}

/**
 * Splits a long body into its start and its end, so what it asks stays readable while the middle is
 * hidden. Only whole blocks are hidden, so a command or a list is never cut. The end starts at the
 * last block that holds a question, or is the last block. Null when it is short enough to show.
 */
export function foldBody(source: string): { start: VElement; end: VElement } | null {
  const blocks = renderMarkdownCached(source).children
  const lines = blocks.map(lineCount)
  const asks = blocks.map((b) => typeof b !== 'string' && b.tag !== 'pre' && /[?？]/.test(plainText(b))).lastIndexOf(true)
  const endAt = asks < 0 ? blocks.length - 1 : asks
  let startTo = 0
  for (let used = 0; startTo < endAt && (startTo === 0 || used + lines[startTo] <= HEAD_LINES); startTo++) used += lines[startTo]
  while (startTo > 1 && startTo < endAt && leadsIn(blocks[startTo - 1])) startTo--
  const hidden = lines.slice(startTo, endAt).reduce((sum, n) => sum + n, 0)
  if (hidden < MIN_HIDDEN_LINES) return null
  return { start: h('div', { class: 'md' }, blocks.slice(0, startTo)), end: h('div', { class: 'md' }, blocks.slice(endAt)) }
}
