import type { NewNoteInput, NoteLevel, NoteSource } from '../protocol.ts'

export const NOTE_MARKER_PREFIX = '[[ORCA_NOTE:'
export const NOTE_MARKER_SUFFIX = ']]'

function toStringOrUndefined(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function toNumberOrUndefined(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/**
 * Normalize an untrusted JSON object (from HTTP POST, JSONL file, or terminal marker)
 * into a NewNoteInput. Returns null if the object has neither title nor body/message.
 */
export function parseRawNoteObject(
  raw: unknown,
  defaults: Partial<NewNoteInput> & { source: NoteSource }
): NewNoteInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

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

  return {
    id: toStringOrUndefined(obj.id) ?? defaults.id,
    dedupeKey: toStringOrUndefined(obj.dedupeKey) ?? toStringOrUndefined(obj.key) ?? defaults.dedupeKey,
    title: title ?? body.split('\n')[0].slice(0, 120),
    body,
    level: (toStringOrUndefined(obj.level) ?? toStringOrUndefined(obj.severity) ?? defaults.level) as NoteLevel | undefined,
    source: defaults.source,
    hostId: toStringOrUndefined(obj.hostId) ?? defaults.hostId,
    hostLabel: toStringOrUndefined(obj.hostLabel) ?? toStringOrUndefined(obj.host) ?? defaults.hostLabel,
    workspaceId: toStringOrUndefined(obj.workspaceId) ?? defaults.workspaceId,
    workspaceName: toStringOrUndefined(obj.workspaceName) ?? toStringOrUndefined(obj.workspace) ?? defaults.workspaceName,
    workspacePath:
      toStringOrUndefined(obj.workspacePath) ??
      toStringOrUndefined(obj.cwd) ??
      toStringOrUndefined(obj.path) ??
      defaults.workspacePath,
    branch: toStringOrUndefined(obj.branch) ?? defaults.branch,
    terminalId: toStringOrUndefined(obj.terminalId) ?? defaults.terminalId,
    filePath: toStringOrUndefined(obj.filePath) ?? toStringOrUndefined(obj.file) ?? defaults.filePath,
    agent: toStringOrUndefined(obj.agent) ?? defaults.agent,
    tags: tags ?? defaults.tags,
    pinned: typeof obj.pinned === 'boolean' ? obj.pinned : defaults.pinned,
    reopen: typeof obj.reopen === 'boolean' ? obj.reopen : defaults.reopen,
    createdAt: toNumberOrUndefined(obj.createdAt) ?? toNumberOrUndefined(obj.ts) ?? defaults.createdAt
  }
}

/**
 * Parse a JSONL document into NewNoteInput items.
 * Invalid/blank lines are skipped safely.
 */
export function parseJsonlNotes(
  text: string,
  source: NoteSource,
  contextDefaults: Partial<NewNoteInput> = {},
  dedupePrefix = source
): NewNoteInput[] {
  const results: NewNoteInput[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    try {
      const parsed = JSON.parse(line)
      const note = parseRawNoteObject(parsed, {
        ...contextDefaults,
        source
      })
      if (!note) continue
      if (!note.dedupeKey && !note.id) {
        // Stable content-based key so re-polling the same JSONL file never duplicates
        const stamp = note.createdAt ?? 0
        note.dedupeKey = `${dedupePrefix}:${stamp}:${note.title}:${note.body.slice(0, 80)}`
      }
      results.push(note)
    } catch {
      // Skip malformed JSONL lines gracefully
    }
  }
  return results
}

/**
 * Extract inline [[ORCA_NOTE:{...}]] markers from terminal output lines.
 */
export function extractTerminalMarkers(
  lines: readonly string[],
  context: Partial<NewNoteInput> = {}
): NewNoteInput[] {
  const notes: NewNoteInput[] = []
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
        // Ignore truncated or invalid JSON inside terminal scrollback
      }
    }
  }
  return notes
}

/**
 * Extract a short, readable snippet from the tail of terminal output
 * (useful when an agent transitions to blocked/waiting/done).
 */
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
