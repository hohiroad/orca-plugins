import { MAX_REPLY_LENGTH, type InboxNote, type NoteReply } from '../protocol.ts'
import { matchWorkspace, type WorkspaceEntry } from './workspace-match.ts'

export const MAX_REPLIES_PER_NOTE = 20
const MAX_MARKER_VALUE_LENGTH = 200
const MAX_REPLY_TARGET_LENGTH = 300
const MAX_REPLY_BY_LENGTH = 120

// Whole escape sequences go first so their parameters ("[31m") do not survive as visible text.
const ESCAPE_SEQUENCES =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]?|\x9b[0-?]*[ -/]*[@-~]|\x9d[^\x07\x9c]*(?:\x07|\x9c)?/g
// A raw newline would press Enter early in the terminal, so each run of line breaks becomes one space.
const LINE_BREAKS = /[ \t]*(?:(?:\r\n|[\r\n\v\f\u0085\u2028\u2029])[ \t]*)+/g
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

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

export function formatReplyMessage(note: Pick<InboxNote, 'id' | 'dedupeKey'>, text: string): string {
  const parts = ['AI Inbox reply']
  const key = note.dedupeKey ? sanitizeMarkerValue(note.dedupeKey) : ''
  if (key) parts.push(`key=${key}`)
  parts.push(`id=${sanitizeMarkerValue(note.id)}`)
  return `[${parts.join(' ')}] ${text}`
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
    }
  | {
      ok: true
      route: 'paired'
      terminalId: string
      environment: string
      workspaceName?: string
    }
  | { ok: false; reason: string }

/**
 * The destination is only ever the note's own `terminalId`; the matched workspace decides
 * whether that handle belongs to this Orca or to a paired environment.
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
      workspaceName
    }
  }
  return {
    ok: true,
    route: 'local',
    terminalId: note.terminalId,
    workspaceId: matched?.id,
    workspaceName
  }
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

export function normalizeReplies(raw: unknown): NoteReply[] {
  if (!Array.isArray(raw)) return []
  const out: NoteReply[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = cleanReplyString(obj.id, 80)
    const text = cleanReplyString(obj.text, MAX_REPLY_LENGTH * 2)
    const terminalId = cleanReplyString(obj.terminalId, 160)
    const at = typeof obj.at === 'number' && Number.isFinite(obj.at) && obj.at > 0 ? obj.at : null
    if (!id || !text || !terminalId || at === null) continue
    out.push({
      id,
      at: Math.floor(at),
      text,
      terminalId,
      target: cleanReplyString(obj.target, MAX_REPLY_TARGET_LENGTH) ?? terminalId,
      by: cleanReplyString(obj.by, MAX_REPLY_BY_LENGTH) ?? 'unknown'
    })
  }
  return mergeReplies(out, [])
}

export function mergeReplies(
  a: readonly NoteReply[] | undefined,
  b: readonly NoteReply[] | undefined
): NoteReply[] {
  const byId = new Map<string, NoteReply>()
  for (const r of [...(a ?? []), ...(b ?? [])]) {
    if (!byId.has(r.id)) byId.set(r.id, r)
  }
  return [...byId.values()]
    .sort((x, y) => x.at - y.at || x.id.localeCompare(y.id))
    .slice(-MAX_REPLIES_PER_NOTE)
}

export function createReplyId(now: number): string {
  return `reply_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function appendReply(
  notes: readonly InboxNote[],
  noteId: string,
  reply: NoteReply,
  now = Date.now()
): InboxNote[] {
  return notes.map((n) =>
    n.id === noteId ? { ...n, replies: mergeReplies(n.replies, [reply]), updatedAt: now } : n
  )
}
