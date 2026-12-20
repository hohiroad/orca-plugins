import type { NewNoteInput, NewReplyInput, NoteLevel, NoteSource } from '../protocol.ts'
import { normalizeLevel } from './store.ts'

export const NOTE_MARKER_PREFIX = '[[ORCA_NOTE:'
export const NOTE_MARKER_SUFFIX = ']]'

function toStringOrUndefined(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function rawStringOrUndefined(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

function toNumberOrUndefined(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

export function parseRawNoteObject(
  raw: unknown,
  defaults: Partial<NewNoteInput> & { source: NoteSource }
): NewNoteInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (isReplyRecord(obj)) return null

  const title =
    toStringOrUndefined(obj.title) ??
    toStringOrUndefined(obj.subject) ??
    toStringOrUndefined(obj.summary)
  const body =
    toStringOrUndefined(obj.body) ??
    toStringOrUndefined(obj.message) ??
    toStringOrUndefined(obj.text) ??
    ''

  if (!title && !body) return null

  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === 'string')
    : undefined

  const levelRaw = toStringOrUndefined(obj.level) ?? toStringOrUndefined(obj.severity) ?? defaults.level
  const reopen = typeof obj.reopen === 'boolean' ? obj.reopen : defaults.reopen
  // A sender that reports a note as done is closing it, so it needs no action from the user.
  const read =
    obj.read === true || defaults.read === true || (levelRaw !== undefined && normalizeLevel(levelRaw) === 'done')

  // A record that names another terminal than the one it was read from speaks of that terminal; the
  // reading terminal's workspace says nothing about where that one is.
  const namedTerminal = toStringOrUndefined(obj.terminalId)
  const place =
    defaults.terminalId !== undefined && namedTerminal !== undefined && namedTerminal !== defaults.terminalId
      ? ({} as Partial<typeof defaults>)
      : defaults
  return {
    id: toStringOrUndefined(obj.id) ?? defaults.id,
    dedupeKey: toStringOrUndefined(obj.dedupeKey) ?? toStringOrUndefined(obj.key) ?? defaults.dedupeKey,
    title: title ?? body.split('\n')[0].slice(0, 120),
    body,
    level: levelRaw as NoteLevel | undefined,
    source: defaults.source,
    hostId: toStringOrUndefined(obj.hostId) ?? defaults.hostId,
    hostLabel: toStringOrUndefined(obj.hostLabel) ?? toStringOrUndefined(obj.host) ?? defaults.hostLabel,
    workspaceId: toStringOrUndefined(obj.workspaceId) ?? place.workspaceId,
    workspaceName: toStringOrUndefined(obj.workspaceName) ?? toStringOrUndefined(obj.workspace) ?? place.workspaceName,
    // The path is kept as written (spaces included): it decides where a reply may go.
    workspacePath: rawStringOrUndefined(obj.workspacePath) ?? rawStringOrUndefined(obj.cwd) ?? rawStringOrUndefined(obj.path) ?? place.workspacePath,
    branch: toStringOrUndefined(obj.branch) ?? place.branch,
    terminalId: namedTerminal ?? defaults.terminalId,
    terminalTitle: toStringOrUndefined(obj.terminalTitle),
    filePath: toStringOrUndefined(obj.filePath) ?? toStringOrUndefined(obj.file) ?? defaults.filePath,
    agent: toStringOrUndefined(obj.agent) ?? defaults.agent,
    tags: tags ?? defaults.tags,
    pinned: typeof obj.pinned === 'boolean' ? obj.pinned : defaults.pinned,
    read: read || undefined,
    reopen,
    createdAt: toNumberOrUndefined(obj.createdAt) ?? toNumberOrUndefined(obj.ts) ?? defaults.createdAt
  }
}

/** A line or marker with `"type": "reply"` answers an existing note instead of being a note. */
export function isReplyRecord(raw: unknown): boolean {
  return Boolean(raw && typeof raw === 'object' && (raw as Record<string, unknown>).type === 'reply')
}

/**
 * Reads an agent's thread answer. Line breaks in the text are kept: replies render as Markdown.
 * The send time is the sender's (`at`, `createdAt` or `ts`).
 */
export function parseRawReplyObject(raw: unknown, source?: NoteSource): NewReplyInput | null {
  if (!isReplyRecord(raw)) return null
  const obj = raw as Record<string, unknown>
  const text = [obj.text, obj.body].find((v): v is string => typeof v === 'string' && v.trim() !== '')
  const noteId = toStringOrUndefined(obj.noteId)
  const noteKey = toStringOrUndefined(obj.key) ?? toStringOrUndefined(obj.dedupeKey)
  if (!text || (!noteId && !noteKey)) return null
  return {
    id: toStringOrUndefined(obj.id),
    noteId,
    noteKey,
    text,
    at: toNumberOrUndefined(obj.at) ?? toNumberOrUndefined(obj.createdAt) ?? toNumberOrUndefined(obj.ts),
    by: toStringOrUndefined(obj.by) ?? toStringOrUndefined(obj.agent),
    source
  }
}

export interface ParsedRecords {
  notes: NewNoteInput[]
  replies: NewReplyInput[]
}

export function parseJsonlNotes(
  text: string,
  source: NoteSource,
  contextDefaults: Partial<NewNoteInput> = {},
  dedupePrefix = source
): NewNoteInput[] {
  return parseJsonlRecords(text, source, contextDefaults, dedupePrefix).notes
}

export function parseJsonlRecords(
  text: string,
  source: NoteSource,
  contextDefaults: Partial<NewNoteInput> = {},
  dedupePrefix = source
): ParsedRecords {
  const results: NewNoteInput[] = []
  const replies: NewReplyInput[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    try {
      const parsed = JSON.parse(line)
      if (isReplyRecord(parsed)) {
        const reply = parseRawReplyObject(parsed, source)
        if (reply) replies.push(reply)
        continue
      }
      const note = parseRawNoteObject(parsed, {
        ...contextDefaults,
        source
      })
      if (!note) continue
      if (!note.dedupeKey && !note.id) {
        const stamp = note.createdAt ?? 0
        note.dedupeKey = `${dedupePrefix}:${stamp}:${note.title}:${note.body.slice(0, 80)}`
      }
      results.push(note)
    } catch {
      continue
    }
  }
  return { notes: results, replies }
}

export function extractTerminalMarkers(
  lines: readonly string[],
  context: Partial<NewNoteInput> = {}
): NewNoteInput[] {
  return extractTerminalRecords(lines, context).notes
}

export function extractTerminalRecords(
  lines: readonly string[],
  context: Partial<NewNoteInput> = {}
): ParsedRecords {
  const notes: NewNoteInput[] = []
  const replies: NewReplyInput[] = []
  for (const rawLine of lines) {
    let searchFrom = 0
    while (searchFrom < rawLine.length) {
      const start = rawLine.indexOf(NOTE_MARKER_PREFIX, searchFrom)
      if (start < 0) break
      const jsonStart = start + NOTE_MARKER_PREFIX.length
      const end = rawLine.indexOf(NOTE_MARKER_SUFFIX, jsonStart)
      if (end < 0) break
      searchFrom = end + NOTE_MARKER_SUFFIX.length

      const payload = rawLine.slice(jsonStart, end).trim()
      if (!payload.startsWith('{')) continue
      try {
        const parsed = JSON.parse(payload)
        if (isReplyRecord(parsed)) {
          const reply = parseRawReplyObject(parsed, 'marker')
          if (reply) replies.push(reply)
          continue
        }
        const note = parseRawNoteObject(parsed, {
          ...context,
          source: 'marker'
        })
        if (!note) continue
        if (!note.dedupeKey && !note.id) {
          const scope = note.terminalId ?? note.workspaceId ?? 'term'
          note.dedupeKey = `marker:${scope}:${note.title}:${note.body.slice(0, 80)}`
        }
        notes.push(note)
      } catch {
        continue
      }
    }
  }
  return { notes, replies }
}

export function summarizeTerminalTail(lines: readonly string[], maxLines = 6, maxChars = 420): string {
  const cleaned: string[] = []
  for (let i = lines.length - 1; i >= 0 && cleaned.length < maxLines; i -= 1) {
    const line = lines[i].replace(/\s+$/g, '').trim()
    if (!line) continue
    if (line.includes(NOTE_MARKER_PREFIX)) continue
    cleaned.unshift(line)
  }
  const joined = cleaned.join('\n')
  if (joined.length <= maxChars) return joined
  return `…${joined.slice(joined.length - (maxChars - 1))}`
}
