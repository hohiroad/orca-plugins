import type {
  InboxNote,
  IngestOutcome,
  NewNoteInput,
  NoteLevel,
  NoteQueryOptions,
  NoteSource,
  NotifyThreshold
} from '../protocol.ts'
import { normalizePathVariants } from './workspace-match.ts'
import { normalizeDroppedReplies, normalizeReplies } from './reply.ts'

const VALID_LEVELS = new Set<NoteLevel>(['info', 'warn', 'blocker', 'done'])
const REPLAYED_SOURCES = new Set<NoteSource>(['file', 'ssh', 'marker'])
const VALID_SOURCES = new Set<NoteSource>(['http', 'file', 'ssh', 'marker', 'agent-event', 'manual'])

const MAX_TITLE_LEN = 200
const MAX_BODY_LEN = 4000
const MAX_TAGS = 8
const MAX_TAG_LEN = 32
const MAX_TERMINAL_TITLE_LEN = 1000
const MAX_WORKSPACE_PATH_LEN = 4096
/** The fields besides the terminal that decide where a note's reply goes. */
const ROUTE_FIELDS = ['hostId', 'hostLabel', 'workspaceId', 'workspaceName', 'workspacePath', 'branch'] as const
const TITLE_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000

function cleanString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed
}

export function normalizeLevel(value: unknown): NoteLevel {
  if (typeof value === 'string') {
    const lower = value.toLowerCase().trim()
    if (VALID_LEVELS.has(lower as NoteLevel)) return lower as NoteLevel
    if (lower === 'error' || lower === 'urgent' || lower === 'critical') return 'blocker'
    if (lower === 'warning' || lower === 'attention' || lower === 'question') return 'warn'
    if (lower === 'success' || lower === 'completed' || lower === 'ok') return 'done'
  }
  return 'info'
}

export function normalizeSource(value: unknown): NoteSource {
  if (typeof value === 'string' && VALID_SOURCES.has(value as NoteSource)) {
    return value as NoteSource
  }
  return 'manual'
}

export function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of value) {
    const tag = cleanString(raw, MAX_TAG_LEN)
    if (!tag) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

export function normalizeTextForDedupe(value: string): string {
  return value
    .toLowerCase()
    .replace(/^\[[^\]]+\]\s*/g, '')
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[!！?？。、.,:;'"`~〜\-–—]+$/g, '')
    .trim()
}

function sameWorkspaceScope(
  existing: Pick<InboxNote, 'workspaceId' | 'workspacePath' | 'workspaceName' | 'branch'>,
  candidate: Pick<InboxNote, 'workspaceId' | 'workspacePath' | 'workspaceName' | 'branch'>
): boolean {
  if (existing.workspaceId && candidate.workspaceId) {
    return existing.workspaceId === candidate.workspaceId
  }
  if (existing.workspacePath && candidate.workspacePath) {
    const a = normalizePathVariants(existing.workspacePath)
    const b = new Set(normalizePathVariants(candidate.workspacePath))
    if (a.some((v) => b.has(v))) return true
  }
  if (existing.branch && candidate.branch && existing.branch === candidate.branch) {
    return true
  }
  if (
    existing.workspaceName &&
    candidate.workspaceName &&
    existing.workspaceName.toLowerCase() === candidate.workspaceName.toLowerCase()
  ) {
    return true
  }
  const existingHasScope = Boolean(
    existing.workspaceId || existing.workspacePath || existing.workspaceName || existing.branch
  )
  const candidateHasScope = Boolean(
    candidate.workspaceId || candidate.workspacePath || candidate.workspaceName || candidate.branch
  )
  return !existingHasScope && !candidateHasScope
}

export function createNoteId(now: number): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `note_${now.toString(36)}_${rand}`
}

export function createNoteFromInput(input: NewNoteInput, now = Date.now()): InboxNote | null {
  const title = cleanString(input.title, MAX_TITLE_LEN)
  const body = cleanString(input.body ?? '', MAX_BODY_LEN) ?? ''
  if (!title && !body) return null

  const effectiveTitle = title ?? body.split('\n')[0].slice(0, MAX_TITLE_LEN)
  const createdAt =
    typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
      ? Math.floor(input.createdAt)
      : now

  const note: InboxNote = {
    id: cleanString(input.id, 80) ?? createNoteId(now),
    title: effectiveTitle,
    body,
    level: normalizeLevel(input.level),
    source: normalizeSource(input.source),
    tags: normalizeTags(input.tags),
    pinned: Boolean(input.pinned),
    read: false,
    archived: false,
    createdAt,
    updatedAt: now
  }

  const dedupeKey = cleanString(input.dedupeKey, 200)
  if (dedupeKey !== undefined) note.dedupeKey = dedupeKey
  const hostId = cleanString(input.hostId, 120)
  if (hostId !== undefined) note.hostId = hostId
  const hostLabel = cleanString(input.hostLabel, 120)
  if (hostLabel !== undefined) note.hostLabel = hostLabel
  const workspaceId = cleanString(input.workspaceId, 260)
  if (workspaceId !== undefined) note.workspaceId = workspaceId
  const workspaceName = cleanString(input.workspaceName, 120)
  if (workspaceName !== undefined) note.workspaceName = workspaceName
  // A path decides where a reply may go, so it is kept exactly as written (spaces are part of a name on
  // POSIX) or not at all: one too long to keep is dropped, never cut short.
  const rawPath = typeof input.workspacePath === 'string' ? input.workspacePath : ''
  const workspacePath = rawPath.trim() && rawPath.length <= MAX_WORKSPACE_PATH_LEN ? rawPath : undefined
  if (workspacePath !== undefined) note.workspacePath = workspacePath
  const branch = cleanString(input.branch, 160)
  if (branch !== undefined) note.branch = branch
  const terminalId = cleanString(input.terminalId, 160)
  if (terminalId !== undefined) note.terminalId = terminalId
  // A title is matched whole against the open terminals, so one too long to keep is not kept at all
  // rather than cut short.
  const rawTitle = terminalId !== undefined && typeof input.terminalTitle === 'string' ? input.terminalTitle.trim() : ''
  if (rawTitle && rawTitle.length <= MAX_TERMINAL_TITLE_LEN) note.terminalTitle = rawTitle
  const filePath = cleanString(input.filePath, 400)
  if (filePath !== undefined) note.filePath = filePath
  const agent = cleanString(input.agent, 64)
  if (agent !== undefined) note.agent = agent

  return note
}

export function deserializeNotes(raw: unknown): InboxNote[] {
  if (!Array.isArray(raw)) return []
  const notes: InboxNote[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const created = createNoteFromInput(
      {
        id: typeof obj.id === 'string' ? obj.id : undefined,
        dedupeKey: typeof obj.dedupeKey === 'string' ? obj.dedupeKey : undefined,
        title: typeof obj.title === 'string' ? obj.title : '',
        body: typeof obj.body === 'string' ? obj.body : '',
        level: obj.level as NoteLevel,
        source: obj.source as NoteSource,
        hostId: typeof obj.hostId === 'string' ? obj.hostId : undefined,
        hostLabel: typeof obj.hostLabel === 'string' ? obj.hostLabel : undefined,
        workspaceId: typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
        workspaceName: typeof obj.workspaceName === 'string' ? obj.workspaceName : undefined,
        workspacePath: typeof obj.workspacePath === 'string' ? obj.workspacePath : undefined,
        branch: typeof obj.branch === 'string' ? obj.branch : undefined,
        terminalId: typeof obj.terminalId === 'string' ? obj.terminalId : undefined,
        terminalTitle: typeof obj.terminalTitle === 'string' ? obj.terminalTitle : undefined,
        filePath: typeof obj.filePath === 'string' ? obj.filePath : undefined,
        agent: typeof obj.agent === 'string' ? obj.agent : undefined,
        tags: Array.isArray(obj.tags) ? (obj.tags as string[]) : [],
        pinned: Boolean(obj.pinned),
        createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : undefined
      },
      typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now()
    )
    if (!created) continue
    created.read = Boolean(obj.read)
    created.archived = Boolean(obj.archived)
    if (typeof obj.lastSentAt === 'number' && Number.isFinite(obj.lastSentAt) && obj.lastSentAt > 0) {
      created.lastSentAt = Math.floor(obj.lastSentAt)
    }
    const replies = normalizeReplies(obj.replies)
    if (replies.length > 0) created.replies = replies
    const dropped = normalizeDroppedReplies(obj.droppedReplies, obj.droppedReplyIds)
    if (dropped.length > 0) created.droppedReplies = dropped
    if (created.terminalId && typeof obj.movedFrom === 'string' && obj.movedFrom.trim()) {
      created.movedFrom = obj.movedFrom.trim().slice(0, 200)
    }
    if (typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)) {
      created.updatedAt = obj.updatedAt
    }
    notes.push(created)
  }
  return sortNotes(notes)
}

export function sortNotes(notes: readonly InboxNote[]): InboxNote[] {
  return [...notes].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.read !== b.read) return a.read ? 1 : -1
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
    return b.updatedAt - a.updatedAt
  })
}

export function pruneNotes(notes: readonly InboxNote[], maxItems: number): InboxNote[] {
  const limit = Math.max(20, Math.min(1000, Math.floor(maxItems || 200)))
  if (notes.length <= limit) return sortNotes(notes)

  const pinned = notes.filter((n) => n.pinned)
  const unpinned = notes
    .filter((n) => !n.pinned)
    .sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1
      return b.createdAt - a.createdAt
    })

  const remaining = Math.max(0, limit - pinned.length)
  return sortNotes([...pinned, ...unpinned.slice(0, remaining)])
}

function replaceAt(notes: readonly InboxNote[], idx: number, note: InboxNote): InboxNote[] {
  const next = [...notes]
  next[idx] = note
  return next
}

export interface UpsertResult {
  notes: InboxNote[]
  added: InboxNote | null
  updated: boolean
  outcome: IngestOutcome
  existingId?: string
}

function findMatchingNoteIndex(
  existing: readonly InboxNote[],
  candidate: InboxNote,
  now: number
): number {
  const exactIdx = existing.findIndex(
    (n) =>
      n.id === candidate.id ||
      (candidate.dedupeKey !== undefined && n.dedupeKey === candidate.dedupeKey)
  )
  if (exactIdx >= 0) return exactIdx

  if (candidate.source === 'manual') return -1
  const normTitle = normalizeTextForDedupe(candidate.title)
  if (!normTitle) return -1

  return existing.findIndex((n) => {
    if (normalizeTextForDedupe(n.title) !== normTitle) return false
    if (!sameWorkspaceScope(n, candidate)) return false
    if (n.pinned) return true
    return Math.abs(now - n.updatedAt) <= TITLE_DEDUPE_WINDOW_MS
  })
}

export function upsertNote(
  existing: readonly InboxNote[],
  input: NewNoteInput,
  maxItems: number,
  now = Date.now()
): UpsertResult {
  const candidate = createNoteFromInput(input, now)
  if (!candidate) {
    return { notes: [...existing], added: null, updated: false, outcome: 'invalid' }
  }

  const reopenRequested = Boolean(input.reopen)
  // File, SSH and marker sources read the same lines again on every poll; only their send times are
  // recorded and compared (sender clock against sender clock, never this machine's clock). HTTP
  // posts, agent alerts and panel notes are never replayed, so they neither record nor check one.
  const polled = REPLAYED_SOURCES.has(candidate.source)
  const sentAt =
    polled && typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
      ? Math.floor(input.createdAt)
      : undefined
  const senderRead = input.read === true && !reopenRequested
  if (senderRead) candidate.read = true
  if (sentAt !== undefined) candidate.lastSentAt = sentAt
  const matchIdx = findMatchingNoteIndex(existing, candidate, now)

  if (matchIdx >= 0) {
    const prev = existing[matchIdx]

    // A polled line whose send time is not newer than the newest one already seen for this note is a
    // replay: its read and reopen flags are ignored, so an old line never overrides a newer one or the
    // user's own read state.
    const replayed = sentAt !== undefined && sentAt <= (prev.lastSentAt ?? 0)
    const reopen = reopenRequested && !replayed
    const lastSentAt = sentAt !== undefined ? Math.max(prev.lastSentAt ?? 0, sentAt) : prev.lastSentAt
    const recorded = lastSentAt === prev.lastSentAt ? existing : replaceAt(existing, matchIdx, { ...prev, lastSentAt })
    const unchanged = (outcome: IngestOutcome): UpsertResult => ({
      notes: [...recorded],
      added: null,
      updated: recorded !== existing,
      outcome,
      existingId: prev.id
    })

    // Respect human dismissal: do not resurface archived notes unless explicitly reopened
    if (prev.archived && !reopen) return unchanged('suppressed_archived')

    const sameText =
      normalizeTextForDedupe(prev.title) === normalizeTextForDedupe(candidate.title) &&
      normalizeTextForDedupe(prev.body) === normalizeTextForDedupe(candidate.body)
    // A replied note may have been moved to a new terminal after its own closed; the old line read
    // again, with or without a send time, must not move it back.
    const newTerminal =
      !replayed &&
      candidate.terminalId !== undefined &&
      candidate.terminalId !== prev.movedFrom &&
      (prev.terminalId !== candidate.terminalId ||
        (candidate.terminalTitle !== undefined && prev.terminalTitle !== candidate.terminalTitle))
    // Where a reply goes comes from one line as a whole: a line that names the note's terminal (a new
    // one, or the same again) brings all of it, and what that line leaves out is not kept from an
    // older line. A line that names no terminal, or the closed one the note was moved from, or one
    // replayed, says nothing about where the note's terminal is and changes none of it. This holds
    // even when the line's text is the same and the note is otherwise left as it was.
    const namesItsTerminal =
      !replayed && (newTerminal || (candidate.terminalId !== undefined && candidate.terminalId === prev.terminalId))
    const destinationChanged = newTerminal || (namesItsTerminal && ROUTE_FIELDS.some((key) => candidate[key] !== prev[key]))
    /** The note pointed where the line says: its terminal (if new) and that terminal's place. */
    const withDestination = (note: InboxNote): InboxNote => {
      if (!namesItsTerminal) return note
      const next = { ...note }
      for (const key of ROUTE_FIELDS) {
        if (candidate[key] !== undefined) next[key] = candidate[key]
        else delete next[key]
      }
      if (newTerminal) {
        next.terminalId = candidate.terminalId
        if (candidate.terminalTitle !== undefined) next.terminalTitle = candidate.terminalTitle
        else if (prev.terminalId !== candidate.terminalId) delete next.terminalTitle
        if (prev.terminalId !== candidate.terminalId) delete next.movedFrom
      }
      return next
    }
    // A note left as it was (same text, or already read) still follows the line to its terminal.
    const kept = (outcome: IngestOutcome): UpsertResult =>
      destinationChanged
        ? {
            notes: replaceAt(existing, matchIdx, withDestination({ ...prev, lastSentAt, updatedAt: now })),
            added: null,
            updated: true,
            outcome,
            existingId: prev.id
          }
        : unchanged(outcome)
    const contentChanged =
      !sameText ||
      prev.level !== candidate.level ||
      (candidate.workspaceId !== undefined && prev.workspaceId !== candidate.workspaceId) ||
      newTerminal ||
      (candidate.filePath !== undefined && prev.filePath !== candidate.filePath)

    // Without a send time, a polled read flag applies only when its content is new to the note.
    const applySenderRead = senderRead && (!polled || (sentAt !== undefined ? !replayed : contentChanged))

    if (applySenderRead && !contentChanged && !prev.read) {
      const read = { ...prev, read: true, lastSentAt, updatedAt: now }
      const next = replaceAt(existing, matchIdx, withDestination(read))
      return { notes: pruneNotes(next, maxItems), added: null, updated: true, outcome: 'updated', existingId: prev.id }
    }

    if (!contentChanged && !reopen) return kept(prev.read ? 'suppressed_read' : 'deduplicated')

    // If the user already read this note and only metadata/minor text arrived without reopen, keep it read
    if (prev.read && sameText && !reopen) return kept('suppressed_read')

    const merged: InboxNote = {
      ...prev,
      title: candidate.title,
      body: candidate.body || prev.body,
      level: candidate.level,
      tags: candidate.tags.length > 0 ? candidate.tags : prev.tags,
      read: reopen ? false : prev.read || applySenderRead,
      archived: reopen ? false : prev.archived,
      updatedAt: now
    }
    if (lastSentAt !== undefined) merged.lastSentAt = lastSentAt
    if (candidate.dedupeKey !== undefined) merged.dedupeKey = candidate.dedupeKey
    if (!replayed && candidate.terminalId === undefined && prev.terminalId === undefined) {
      for (const key of ROUTE_FIELDS) if (candidate[key] !== undefined) merged[key] = candidate[key]
    }
    if (candidate.filePath !== undefined) merged.filePath = candidate.filePath
    if (candidate.agent !== undefined) merged.agent = candidate.agent

    const next = [...existing]
    next[matchIdx] = withDestination(merged)
    return {
      notes: pruneNotes(next, maxItems),
      added: null,
      updated: true,
      outcome: 'updated',
      existingId: prev.id
    }
  }

  return {
    notes: pruneNotes([candidate, ...existing], maxItems),
    added: candidate,
    updated: true,
    outcome: 'added',
    existingId: candidate.id
  }
}

export function queryNotes(notes: readonly InboxNote[], options: NoteQueryOptions = {}): InboxNote[] {
  const status = options.status ?? 'all'
  const wsFilter = options.workspace?.trim().toLowerCase()
  const pathVariants = options.workspacePath ? normalizePathVariants(options.workspacePath) : []
  const branchFilter = options.branch?.trim()
  const hostFilter = options.host?.trim().toLowerCase()
  const q = options.q?.trim().toLowerCase()
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 30)))

  const filtered = notes.filter((n) => {
    if (status === 'active' && n.archived) return false
    if (status === 'unread' && (n.archived || n.read)) return false
    if (status === 'read' && (n.archived || !n.read)) return false
    if (status === 'pinned' && (n.archived || !n.pinned)) return false
    if (status === 'archived' && !n.archived) return false

    if (hostFilter) {
      const host = (n.hostLabel ?? n.hostId ?? 'local').toLowerCase()
      if (!host.includes(hostFilter)) return false
    }

    if (wsFilter || pathVariants.length > 0 || branchFilter) {
      let matchedScope = false
      if (wsFilter) {
        const candidates = [n.workspaceId, n.workspaceName, n.branch, n.workspacePath]
          .filter((v): v is string => Boolean(v))
          .map((v) => v.toLowerCase())
        if (candidates.some((c) => c === wsFilter || c.includes(wsFilter))) {
          matchedScope = true
        }
      }
      if (!matchedScope && pathVariants.length > 0 && n.workspacePath) {
        const noteVars = normalizePathVariants(n.workspacePath)
        if (
          pathVariants.some((pv) =>
            noteVars.some((nv) => pv === nv || pv.startsWith(`${nv}/`) || nv.startsWith(`${pv}/`))
          )
        ) {
          matchedScope = true
        }
      }
      if (!matchedScope && branchFilter && n.branch === branchFilter) {
        matchedScope = true
      }
      if (!matchedScope) return false
    }

    if (q) {
      const hay = [
        n.title,
        n.body,
        n.workspaceName ?? '',
        n.branch ?? '',
        n.hostLabel ?? '',
        n.agent ?? '',
        n.dedupeKey ?? '',
        ...n.tags
      ]
        .join(' ')
        .toLowerCase()
      if (!hay.includes(q)) return false
    }

    return true
  })

  return filtered.slice(0, limit)
}

export function setNoteField(
  notes: readonly InboxNote[],
  id: string,
  patch: Partial<Pick<InboxNote, 'read' | 'pinned' | 'archived'>>,
  now = Date.now()
): InboxNote[] {
  const cleanPatch: Partial<Pick<InboxNote, 'read' | 'pinned' | 'archived'>> = {}
  if (patch.read !== undefined) cleanPatch.read = patch.read
  if (patch.pinned !== undefined) cleanPatch.pinned = patch.pinned
  if (patch.archived !== undefined) cleanPatch.archived = patch.archived
  return sortNotes(
    notes.map((n) => (n.id === id ? { ...n, ...cleanPatch, updatedAt: now } : n))
  )
}

export function markAllNotesRead(
  notes: readonly InboxNote[],
  hostId?: string,
  now = Date.now()
): InboxNote[] {
  return sortNotes(
    notes.map((n) => {
      if (n.archived || n.read) return n
      if (hostId && n.hostId !== hostId) return n
      return { ...n, read: true, updatedAt: now }
    })
  )
}

export function deleteNote(notes: readonly InboxNote[], id: string): InboxNote[] {
  return notes.filter((n) => n.id !== id)
}

export function clearArchivedNotes(notes: readonly InboxNote[]): InboxNote[] {
  return notes.filter((n) => !n.archived)
}

export function computeCounts(notes: readonly InboxNote[]): {
  unreadCount: number
  blockerCount: number
} {
  let unreadCount = 0
  let blockerCount = 0
  for (const n of notes) {
    if (n.archived || n.read) continue
    unreadCount += 1
    if (n.level === 'blocker') blockerCount += 1
  }
  return { unreadCount, blockerCount }
}

export function shouldNotify(level: NoteLevel, threshold: NotifyThreshold): boolean {
  if (threshold === 'none') return false
  if (threshold === 'all') return true
  if (threshold === 'blocker') return level === 'blocker'
  return level === 'blocker' || level === 'warn'
}
