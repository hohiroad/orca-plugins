import {
  MAX_AI_REPLY_LENGTH,
  MAX_REPLY_LENGTH,
  type DroppedReply,
  type InboxNote,
  type NewReplyInput,
  type NoteReply,
  type NoteSource,
  type ReplyIngestResult
} from '../protocol.ts'

const REPLAYED_SOURCES = new Set<NoteSource>(['file', 'ssh', 'marker'])
import { isWorkspaceCertain, matchWorkspace, type WorkspaceEntry } from './workspace-match.ts'

export const MAX_REPLIES_PER_NOTE = 100
export const MAX_DROPPED_REPLY_IDS = 200
/** A sender clock further ahead than this is not trusted for ordering. */
export const MAX_REPLY_CLOCK_SKEW_MS = 5 * 60 * 1000
const MAX_MARKER_VALUE_LENGTH = 200
const MAX_REPLY_TARGET_LENGTH = 300
const MAX_REPLY_BY_LENGTH = 120

// Whole escape sequences go first so their parameters ("[31m") do not survive as visible text.
const ESCAPE_SEQUENCES =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]?|\x9b[0-?]*[ -/]*[@-~]|\x9d[^\x07\x9c]*(?:\x07|\x9c)?/g
// A raw newline would press Enter early in the terminal, so each run of line breaks becomes one space.
const LINE_BREAKS = /[ \t]*(?:(?:\r\n|[\r\n\v\f\u0085\u2028\u2029])[ \t]*)+/g
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
// Thread text is shown, never typed into a terminal, so it keeps its line breaks and tabs (Markdown
// code blocks need both); every other control character still goes.
const THREAD_LINE_BREAKS = /\r\n|[\r\v\f\u0085\u2028\u2029]/g
const THREAD_CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

const TERMINAL_HANDLE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/

function stripTerminalControls(raw: string): string {
  return raw
    .replace(ESCAPE_SEQUENCES, '')
    .replace(LINE_BREAKS, ' ')
    .replace(/\t/g, ' ')
    .replace(CONTROL_CHARS, '')
}

export type SanitizedReply = { ok: true; text: string } | { ok: false; reason: string }

export function sanitizeReplyText(raw: unknown, maxLength = MAX_REPLY_LENGTH): SanitizedReply {
  if (typeof raw !== 'string') return { ok: false, reason: 'Reply text is missing.' }
  const text = stripTerminalControls(raw).trim()
  if (!text) return { ok: false, reason: 'Reply is empty.' }
  const length = [...text].length
  if (length > maxLength) {
    return { ok: false, reason: `Reply is too long (${length} / ${maxLength} characters).` }
  }
  return { ok: true, text }
}

// The key and id come from whoever posted the note, and the line may land in a plain shell,
// so only characters with no shell meaning are kept.
const MARKER_UNSAFE = /[^\p{L}\p{N}._:/@+-]+/gu

function sanitizeMarkerValue(raw: string): string {
  const cleaned = stripTerminalControls(raw).trim().replace(MARKER_UNSAFE, '_')
  const chars = [...cleaned]
  return chars.length > MAX_MARKER_VALUE_LENGTH
    ? chars.slice(0, MAX_MARKER_VALUE_LENGTH).join('')
    : cleaned
}

/**
 * How the agent answers back, as a CLI argument. Only a value that survives marker cleaning
 * unchanged is offered, so the command it copies addresses the same note.
 */
export function replyCommandHint(note: Pick<InboxNote, 'id' | 'dedupeKey'>): string | null {
  if (note.id && sanitizeMarkerValue(note.id) === note.id) {
    return `orca-inbox-reply --id ${note.id} --body-stdin`
  }
  if (note.dedupeKey && sanitizeMarkerValue(note.dedupeKey) === note.dedupeKey) {
    return `orca-inbox-reply --key ${note.dedupeKey} --body-stdin`
  }
  return null
}

export function formatReplyMessage(note: Pick<InboxNote, 'id' | 'dedupeKey'>, text: string): string {
  const parts = ['AI Inbox reply']
  const key = note.dedupeKey ? sanitizeMarkerValue(note.dedupeKey) : ''
  if (key) parts.push(`key=${key}`)
  parts.push(`id=${sanitizeMarkerValue(note.id)}`)
  // Same line on purpose: a line break would press Enter in the terminal before the text ends.
  const hint = replyCommandHint(note)
  return `[${parts.join(' ')}] ${text}${hint ? ` (answer in the inbox: ${hint})` : ''}`
}

export function isValidTerminalHandle(value: unknown): value is string {
  return typeof value === 'string' && TERMINAL_HANDLE.test(value)
}

export type ReplyRoute =
  | {
      ok: true
      route: 'local'
      terminalId: string
      workspaceId?: string
      workspaceName?: string
      /** The note's path places it in this workspace (`isWorkspaceCertain`); required to reply elsewhere. */
      workspaceCertain: boolean
    }
  | {
      ok: true
      route: 'paired'
      terminalId: string
      environment: string
      worktreeSelector?: string
      workspaceName?: string
      workspaceCertain: boolean
    }
  | { ok: false; reason: string }

/**
 * The note's own `terminalId`, on this Orca or on the paired environment of the matched workspace.
 * When that terminal has closed, the worker may send to another terminal of the same workspace
 * instead (`pickReplyTerminal`), but only when the note's path makes that workspace certain. The
 * default terminal of a workspace is never used.
 */
export function resolveReplyRoute(
  note: InboxNote,
  workspaces: readonly WorkspaceEntry[]
): ReplyRoute {
  if (!note.terminalId) {
    return { ok: false, reason: 'This note has no terminal to reply to.' }
  }
  if (!isValidTerminalHandle(note.terminalId)) {
    return { ok: false, reason: `Terminal id is not a valid handle: ${String(note.terminalId).slice(0, 40)}` }
  }

  const matched = matchWorkspace(note, workspaces)
  const workspaceName = matched?.name ?? note.workspaceName
  if (matched?.environment && matched.environment !== 'local') {
    if (!isValidEnvironmentName(matched.environment)) {
      return { ok: false, reason: 'The paired environment name is not usable as a CLI argument.' }
    }
    return {
      ok: true,
      route: 'paired',
      terminalId: note.terminalId,
      environment: matched.environment,
      ...(matched.worktreeSelector ? { worktreeSelector: matched.worktreeSelector } : {}),
      workspaceName,
      workspaceCertain: isWorkspaceCertain(note.workspacePath, workspaces, matched)
    }
  }
  return {
    ok: true,
    route: 'local',
    terminalId: note.terminalId,
    workspaceId: matched?.id,
    workspaceName,
    workspaceCertain: matched ? isWorkspaceCertain(note.workspacePath, workspaces, matched) : false
  }
}

export interface TerminalCandidate {
  terminalId: string
  title?: string
  /** An agent runs in it, as Orca reports. */
  agent: boolean
}

export type ReplyTerminalPick =
  | { kind: 'one'; terminal: TerminalCandidate; by: 'title' | 'agent' }
  | { kind: 'choose'; terminals: TerminalCandidate[] }
  | { kind: 'none' }

/**
 * Where a reply goes when the note's terminal has closed, among the terminals open in the same
 * workspace: the only one with the note's terminal title, else the only agent terminal. Anything
 * else is the person's choice, so a reply is never sent on a guess.
 */
export function pickReplyTerminal(
  noteTerminalTitle: string | undefined,
  open: readonly TerminalCandidate[]
): ReplyTerminalPick {
  const usable = open.filter((t) => isValidTerminalHandle(t.terminalId))
  const title = noteTerminalTitle?.trim()
  if (title) {
    const sameTitle = usable.filter((t) => t.title?.trim() === title)
    if (sameTitle.length === 1) return { kind: 'one', terminal: sameTitle[0], by: 'title' }
    if (sameTitle.length > 1) return { kind: 'choose', terminals: sameTitle }
  }
  const agents = usable.filter((t) => t.agent)
  if (agents.length === 1) return { kind: 'one', terminal: agents[0], by: 'agent' }
  if (agents.length > 1) return { kind: 'choose', terminals: agents }
  return usable.length > 0 ? { kind: 'choose', terminals: usable } : { kind: 'none' }
}

export function describeReplyTarget(target: {
  workspaceName?: string
  terminalTitle?: string
  terminalId?: string
  environment?: string
}): string {
  const where = target.workspaceName ?? 'unknown workspace'
  const terminal = target.terminalTitle
    ? `${target.terminalTitle} (${target.terminalId ?? ''})`
    : (target.terminalId ?? 'unknown terminal')
  return `${where} · ${terminal} · ${target.environment ?? 'local'}`
}

export function isValidEnvironmentName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  // Paired environment names may contain spaces ("Ubuntu (WSL)"); execFile passes them as one
  // argument, so only control characters and a leading "-" (read as a flag) are refused.
  return (
    trimmed.length > 0 &&
    trimmed.length <= 120 &&
    trimmed === value &&
    !trimmed.startsWith('-') &&
    stripTerminalControls(trimmed) === trimmed
  )
}

export function cleanSingleLine(value: string): string {
  return stripTerminalControls(value).trim()
}

function cleanReplyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = stripTerminalControls(value).trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed
}

export function cleanThreadText(value: unknown, maxLen = MAX_AI_REPLY_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(ESCAPE_SEQUENCES, '')
    .replace(THREAD_LINE_BREAKS, '\n')
    .replace(THREAD_CONTROL_CHARS, '')
    .replace(/^\s*\n|\s+$/g, '')
  if (!cleaned.trim()) return undefined
  const chars = [...cleaned]
  return chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join('')}…` : cleaned
}

function validTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

export function normalizeReplies(raw: unknown): NoteReply[] {
  if (!Array.isArray(raw)) return []
  const out: NoteReply[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = cleanReplyString(obj.id, 80)
    const text = cleanThreadText(obj.text)
    const at = validTimestamp(obj.at)
    if (!id || !text || at === null) continue
    // Records written before threads existed were all typed by the user into a terminal.
    const reply: NoteReply = { id, from: obj.from === 'ai' ? 'ai' : 'user', at, text }
    const terminalId = cleanReplyString(obj.terminalId, 160)
    if (terminalId !== undefined) reply.terminalId = terminalId
    const target = cleanReplyString(obj.target, MAX_REPLY_TARGET_LENGTH)
    if (target !== undefined) reply.target = target
    const by = cleanReplyString(obj.by, MAX_REPLY_BY_LENGTH)
    if (by !== undefined) reply.by = by
    out.push(reply)
  }
  return mergeReplies(out, [])
}

/** Code-unit order, the same on every machine (localeCompare depends on the locale). */
function compareText(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0
}

/** Thread order: time, then id. */
function compareEntries(x: { at: number; id: string }, y: { at: number; id: string }): number {
  return x.at - y.at || compareText(x.id, y.id)
}

/**
 * Two copies of one reply can carry different times (two machines read the same line at different
 * moments). Keep the earlier one, whichever side it came from, so every machine ends with the same
 * thread; an exact tie falls back to the content.
 */
function pickReply(x: NoteReply, y: NoteReply): NoteReply {
  if (x.at !== y.at) return x.at < y.at ? x : y
  const fx = replyFields(x)
  const fy = replyFields(y)
  for (let i = 0; i < fx.length; i += 1) {
    const order = compareText(String(fx[i]), String(fy[i]))
    if (order !== 0) return order < 0 ? x : y
  }
  return x
}

/** Every field of a thread entry, in a fixed order; a missing optional field reads as ''. */
function replyFields(r: NoteReply): readonly [string, number, string, string, string, string, string] {
  return [r.id, r.at, r.from, r.text, r.by ?? '', r.terminalId ?? '', r.target ?? '']
}

/**
 * Whether two notes hold the same thread: the same entries in the same order with the same fields,
 * and the same dropped entries (both are always kept in canonical order, so position compare is exact).
 */
export function sameThread(a: ThreadSide, b: ThreadSide): boolean {
  const ra = a.replies ?? []
  const rb = b.replies ?? []
  const da = a.droppedReplies ?? []
  const db = b.droppedReplies ?? []
  if (ra.length !== rb.length || da.length !== db.length) return false
  for (let i = 0; i < ra.length; i += 1) {
    const fa = replyFields(ra[i])
    const fb = replyFields(rb[i])
    for (let j = 0; j < fa.length; j += 1) if (fa[j] !== fb[j]) return false
  }
  for (let i = 0; i < da.length; i += 1) {
    if (da[i].id !== db[i].id || da[i].at !== db[i].at) return false
  }
  return true
}

function unionReplies(list: readonly NoteReply[], skip?: ReadonlySet<string>): NoteReply[] {
  const byId = new Map<string, NoteReply>()
  for (const r of list) {
    if (skip?.has(r.id)) continue
    const seen = byId.get(r.id)
    byId.set(r.id, seen ? pickReply(seen, r) : r)
  }
  return [...byId.values()].sort(compareEntries)
}

export function mergeReplies(
  a: readonly NoteReply[] | undefined,
  b: readonly NoteReply[] | undefined
): NoteReply[] {
  return unionReplies([...(a ?? []), ...(b ?? [])]).slice(-MAX_REPLIES_PER_NOTE)
}

export interface ThreadState {
  replies: NoteReply[]
  droppedReplies: DroppedReply[]
}

type ThreadSide = Pick<InboxNote, 'replies' | 'droppedReplies'>

/**
 * The newest MAX_DROPPED_REPLY_IDS entries by (at, id), one per id (its latest time). The order and
 * the cut depend only on the set given, not on which side listed what first, so two peers merging
 * each other's lists agree after one exchange instead of trading cuts every sync.
 */
function boundDropped(entries: Iterable<DroppedReply>): DroppedReply[] {
  const byId = new Map<string, number>()
  for (const d of entries) byId.set(d.id, Math.max(byId.get(d.id) ?? -Infinity, d.at))
  return [...byId]
    .map(([id, at]) => ({ id, at }))
    .sort(compareEntries)
    .slice(-MAX_DROPPED_REPLY_IDS)
}

/**
 * Unions two threads by reply id and applies the cap. Ids either side already dropped stay out, and
 * ids the cap drops now are remembered, so neither a re-read line nor a peer that still holds an
 * entry can bring it back (it would come back unread, with a notification, after each drop).
 */
export function mergeThread(a: ThreadSide, b: ThreadSide): ThreadState {
  const known = [...(a.droppedReplies ?? []), ...(b.droppedReplies ?? [])]
  const droppedSet = new Set(known.map((d) => d.id))
  const sorted = unionReplies([...(a.replies ?? []), ...(b.replies ?? [])], droppedSet)
  const cut = Math.max(0, sorted.length - MAX_REPLIES_PER_NOTE)
  const newlyDropped = sorted.slice(0, cut).map((r) => ({ id: r.id, at: r.at }))
  return { replies: sorted.slice(cut), droppedReplies: boundDropped([...known, ...newlyDropped]) }
}

/** Puts a merged thread on a note, leaving out empty fields as stored notes do. */
export function withThread(note: InboxNote, thread: ThreadState): InboxNote {
  const { replies: _r, droppedReplies: _d, ...rest } = note
  const next: InboxNote = { ...rest }
  if (thread.replies.length > 0) next.replies = thread.replies
  if (thread.droppedReplies.length > 0) next.droppedReplies = thread.droppedReplies
  return next
}

/**
 * Reads stored or synced dropped entries. Also takes the earlier list of bare ids (`droppedReplyIds`),
 * whose entries count as oldest.
 */
export function normalizeDroppedReplies(raw: unknown, legacyIds?: unknown): DroppedReply[] {
  const entries: DroppedReply[] = []
  if (Array.isArray(legacyIds)) {
    for (const v of legacyIds) {
      const id = cleanReplyString(v, 80)
      if (id !== undefined) entries.push({ id, at: 0 })
    }
  }
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (!v || typeof v !== 'object') continue
      const obj = v as Record<string, unknown>
      const id = cleanReplyString(obj.id, 80)
      const at = typeof obj.at === 'number' && Number.isFinite(obj.at) && obj.at >= 0 ? obj.at : 0
      if (id !== undefined) entries.push({ id, at })
    }
  }
  return boundDropped(entries)
}

export function createReplyId(now: number): string {
  return `reply_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function fnv1a(value: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/** A hand-written line without an id gets one from its content, so re-reading it is still a replay. */
export function derivedReplyId(input: Pick<NewReplyInput, 'noteId' | 'noteKey' | 'at' | 'text'>): string {
  const basis = `${input.noteId ?? ''}\u0000${input.noteKey ?? ''}\u0000${input.at ?? ''}\u0000${input.text}`
  return `reply_h${fnv1a(basis, 0x811c9dc5)}${fnv1a(basis, 0x01000193)}`
}

/**
 * When a new entry goes in the thread: its own time, but never at or before the newest entry, so
 * it sorts last and a full thread drops its oldest entry rather than the new one.
 */
export function nextThreadAt(thread: readonly NoteReply[] | undefined, at: number): number {
  const newest = thread && thread.length > 0 ? thread[thread.length - 1].at : 0
  return Math.max(at, newest + 1)
}

export function appendReply(
  notes: readonly InboxNote[],
  noteId: string,
  reply: NoteReply,
  now = Date.now()
): InboxNote[] {
  return notes.map((n) =>
    n.id === noteId ? { ...withThread(n, mergeThread(n, { replies: [reply] })), updatedAt: now } : n
  )
}

export interface AiReplyApplied {
  notes: InboxNote[]
  result: ReplyIngestResult
  /** Set only when the reply is new to the thread, which is when the user is told about it. */
  added?: { note: InboxNote; reply: NoteReply }
}

/**
 * Appends an agent's answer to a note's thread and marks the note unread (and back out of the
 * archive) so the user sees it. Level, title and body stay as they are. A reply id the thread
 * already holds changes nothing, so a JSONL line read again on every poll cannot undo the user's
 * Mark read.
 *
 * The stored time is the sender's, moved to just after the thread's newest entry when it is not
 * later: user replies carry this machine's clock and answers the sender's, and an answer must not
 * sort above the question it answers.
 */
export function applyAiReply(
  notes: readonly InboxNote[],
  input: NewReplyInput,
  now = Date.now()
): AiReplyApplied {
  const unchanged = (result: ReplyIngestResult): AiReplyApplied => ({ notes: [...notes], result })
  const text = cleanThreadText(input.text)
  const noteId = cleanReplyString(input.noteId, 80)
  const noteKey = cleanReplyString(input.noteKey, 200)
  if (!text || (!noteId && !noteKey)) return unchanged({ outcome: 'invalid' })

  let idx = noteId ? notes.findIndex((n) => n.id === noteId) : -1
  if (idx < 0 && noteKey) idx = notes.findIndex((n) => n.dedupeKey === noteKey)
  if (idx < 0) return unchanged({ outcome: 'not_found' })

  const prev = notes[idx]
  const rawAt = validTimestamp(input.at)
  // A clock far ahead would push every later entry behind this one; such a time counts as now.
  const sentAt = rawAt !== null && rawAt > now + MAX_REPLY_CLOCK_SKEW_MS ? now : rawAt
  // The id comes from the sender's own time, not the adjusted one: an id-less line read again at a
  // later "now" must get the same id.
  const id =
    cleanReplyString(input.id, 80) ?? derivedReplyId({ noteId, noteKey, at: rawAt ?? undefined, text })
  const thread = prev.replies ?? []
  if (thread.some((r) => r.id === id) || prev.droppedReplies?.some((d) => d.id === id)) {
    return unchanged({ outcome: 'duplicate', noteId: prev.id, replyId: id })
  }
  // A re-read line older than everything a full thread keeps was trimmed from it before; taking it
  // again would mark the note unread on every poll. HTTP posts are never re-read, so they always land.
  const polled = input.source !== undefined && REPLAYED_SOURCES.has(input.source)
  if (polled && sentAt !== null && thread.length >= MAX_REPLIES_PER_NOTE && sentAt <= thread[0].at) {
    return unchanged({ outcome: 'duplicate', noteId: prev.id, replyId: id })
  }

  const reply: NoteReply = { id, from: 'ai', at: nextThreadAt(thread, sentAt ?? now), text }
  const by = cleanReplyString(input.by, MAX_REPLY_BY_LENGTH)
  if (by !== undefined) reply.by = by
  const note: InboxNote = {
    ...withThread(prev, mergeThread(prev, { replies: [reply] })),
    read: false,
    archived: false,
    updatedAt: now
  }
  const next = [...notes]
  next[idx] = note
  return { notes: next, result: { outcome: 'added', noteId: prev.id, replyId: id }, added: { note, reply } }
}
