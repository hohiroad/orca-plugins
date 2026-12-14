/**
 * A small keyed virtual DOM for the panel frame. Views return plain objects; `patch` turns them into
 * DOM with createElement, setAttribute and text nodes only (never innerHTML), and keeps elements
 * whose key and tag match, so a field being typed in (or mid IME composition) is never replaced by
 * a re-render.
 */

export type AttrValue = string | number | boolean | null | undefined
export type Handler = (event: Event) => void

export interface VElement {
  tag: string
  key?: string
  attrs: Record<string, AttrValue>
  /** DOM properties written only when they differ from the element's (value, checked). */
  props: Record<string, AttrValue>
  on: Record<string, Handler>
  children: VNode[]
}

export type VNode = VElement | string

type Child = VNode | null | undefined | false | readonly Child[]

export interface ElementOptions {
  key?: string
  attrs?: Record<string, AttrValue>
  props?: Record<string, AttrValue>
  on?: Record<string, Handler>
  class?: string | readonly (string | false | null | undefined)[]
}

function flatten(children: readonly Child[], out: VNode[]): VNode[] {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue
    if (Array.isArray(c)) flatten(c, out)
    else out.push(c as VNode)
  }
  return out
}

/** Builds an element. `class` takes a list; empty entries are left out. */
export function h(tag: string, options: ElementOptions | null, ...children: Child[]): VElement {
  const o = options ?? {}
  const attrs: Record<string, AttrValue> = { ...(o.attrs ?? {}) }
  if (o.class !== undefined) {
    const cls = typeof o.class === 'string' ? o.class : o.class.filter(Boolean).join(' ')
    if (cls) attrs.class = cls
  }
  const el: VElement = { tag, attrs, props: { ...(o.props ?? {}) }, on: { ...(o.on ?? {}) }, children: flatten(children, []) }
  if (o.key !== undefined) el.key = o.key
  return el
}

/** Attribute names a view may set. Event handlers go through `on`, never attributes. */
const ALLOWED_ATTRS = new Set([
  'class',
  'id',
  'type',
  'role',
  'title',
  'href',
  'rel',
  'target',
  'placeholder',
  'rows',
  'maxlength',
  'disabled',
  'checked',
  'value',
  'start',
  'for',
  'name',
  'tabindex',
  'datetime',
  'hidden',
  'aria-label',
  'aria-pressed',
  'aria-selected',
  'aria-expanded',
  'aria-live',
  'aria-busy',
  'data-align',
  'data-tone',
  'data-from',
  'data-note',
  'spellcheck',
  'autocomplete',
  'enterkeyhint'
])

/** Link schemes that may appear in an `href`; everything else is refused (javascript:, data:, relative). */
export function isSafeHref(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:'
}

/** Whether `patch` writes this attribute: known names only, and an `href` only with a safe scheme. */
export function isAllowedAttr(name: string, value: AttrValue): boolean {
  if (!ALLOWED_ATTRS.has(name)) return false
  if (name === 'href') return typeof value === 'string' && isSafeHref(value)
  return true
}

/** Serialises a tree to HTML, escaping every text and attribute. For tests and snapshots only. */
export function toHtml(node: VNode | readonly VNode[]): string {
  if (Array.isArray(node)) return node.map((n) => toHtml(n)).join('')
  if (typeof node === 'string') return escapeHtml(node)
  const el = node as VElement
  let out = `<${el.tag}`
  for (const [name, value] of Object.entries(el.attrs)) {
    if (value === null || value === undefined || value === false || !isAllowedAttr(name, value)) continue
    out += value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`
  }
  out += '>'
  if (VOID_TAGS.has(el.tag)) return out
  return `${out}${toHtml(el.children)}</${el.tag}>`
}

const VOID_TAGS = new Set(['br', 'hr', 'input'])

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The parts of the DOM `patch` uses, so tests can drive it with a stand-in document. */
export interface MiniNode {
  readonly nodeType: number
  textContent: string | null
  readonly childNodes: ArrayLike<MiniNode>
  parentNode: MiniNode | null
  insertBefore(node: MiniNode, ref: MiniNode | null): unknown
  removeChild(node: MiniNode): unknown
}
export interface MiniElement extends MiniNode {
  readonly tagName: string
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  addEventListener(type: string, listener: (event: Event) => void): void
}
export interface MiniDocument {
  createElement(tag: string): MiniElement
  createTextNode(text: string): MiniNode
}

interface Mounted {
  node: MiniNode
  vnode: VNode
  children: Mounted[]
  handlers?: Record<string, Handler>
}

const MOUNTED = Symbol('vdom')
type Root = MiniElement & { [MOUNTED]?: Mounted[] }

function keyOf(v: VNode, index: number): string {
  if (typeof v === 'string') return `#text:${index}`
  return v.key !== undefined ? `k:${v.key}` : `i:${v.tag}:${index}`
}

function applyAttrs(el: MiniElement, prev: VElement | null, next: VElement): void {
  for (const name of Object.keys(prev?.attrs ?? {})) {
    if (!(name in next.attrs)) el.removeAttribute(name)
  }
  for (const [name, value] of Object.entries(next.attrs)) {
    if (prev && prev.attrs[name] === value) continue
    if (value === null || value === undefined || value === false || !isAllowedAttr(name, value)) {
      el.removeAttribute(name)
    } else {
      el.setAttribute(name, value === true ? '' : String(value))
    }
  }
}

/** DOM properties, after the children exist (a select's value needs its options). */
function applyProps(el: MiniElement, next: VElement): void {
  const target = el as unknown as Record<string, unknown>
  for (const [name, value] of Object.entries(next.props)) {
    if (name !== 'value' && name !== 'checked' && name !== 'disabled') continue
    // Written only when different, so a re-render with the same text leaves the caret and any
    // composition alone.
    if (target[name] !== value) target[name] = value
  }
}

function create(doc: MiniDocument, v: VNode): Mounted {
  if (typeof v === 'string') return { node: doc.createTextNode(v), vnode: v, children: [] }
  const el = doc.createElement(v.tag)
  const mounted: Mounted = { node: el, vnode: v, children: [], handlers: { ...v.on } }
  applyAttrs(el, null, v)
  for (const type of Object.keys(v.on)) {
    el.addEventListener(type, (event) => mounted.handlers?.[type]?.(event))
  }
  mounted.children = v.children.map((c) => create(doc, c))
  for (const c of mounted.children) el.insertBefore(c.node, null)
  applyProps(el, v)
  return mounted
}

function update(doc: MiniDocument, m: Mounted, next: VNode): Mounted {
  // A subtree the view reused (cached Markdown) is already in place.
  if (m.vnode === next) return m
  if (typeof next === 'string') {
    if (m.vnode !== next) m.node.textContent = next
    m.vnode = next
    return m
  }
  const el = m.node as MiniElement
  const prev = m.vnode as VElement
  applyAttrs(el, prev, next)
  for (const type of Object.keys(next.on)) {
    if (!m.handlers || !(type in m.handlers)) {
      el.addEventListener(type, (event) => m.handlers?.[type]?.(event))
    }
  }
  m.handlers = { ...next.on }
  m.children = patchChildren(doc, el, m.children, next.children)
  applyProps(el, next)
  m.vnode = next
  return m
}

function sameKind(m: Mounted, v: VNode): boolean {
  if (typeof v === 'string' || typeof m.vnode === 'string') return typeof v === typeof m.vnode
  return m.vnode.tag === v.tag && m.vnode.key === v.key
}

function patchChildren(doc: MiniDocument, parent: MiniNode, old: Mounted[], next: readonly VNode[]): Mounted[] {
  const byKey = new Map<string, Mounted>()
  old.forEach((m, i) => byKey.set(keyOf(m.vnode, i), m))
  const result: Mounted[] = []
  next.forEach((v, i) => {
    const k = keyOf(v, i)
    const found = byKey.get(k)
    if (found && sameKind(found, v)) {
      byKey.delete(k)
      result.push(update(doc, found, v))
    } else {
      result.push(create(doc, v))
    }
  })
  for (const m of byKey.values()) {
    if (m.node.parentNode === parent) parent.removeChild(m.node)
  }
  // Put each node in place, moving only the ones that are not already where they belong.
  result.forEach((m, i) => {
    const at = parent.childNodes[i] ?? null
    if (at !== m.node) parent.insertBefore(m.node, at)
  })
  return result
}

/** Brings `root`'s children in line with `next`, reusing what the last patch made. */
export function patch(doc: MiniDocument, root: MiniElement, next: VNode | readonly VNode[]): void {
  const r = root as Root
  const list = Array.isArray(next) ? (next as readonly VNode[]) : [next as VNode]
  r[MOUNTED] = patchChildren(doc, root, r[MOUNTED] ?? [], list)
}
