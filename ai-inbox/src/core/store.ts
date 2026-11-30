import type { InboxNote, NewNoteInput, NoteLevel, NoteSource, NotifyThreshold } from '../protocol.ts'

const VALID_LEVELS = new Set<NoteLevel>(['info', 'warn', 'blocker', 'done'])
const VALID_SOURCES = new Set<NoteSource>(['http', 'file', 'ssh', 'marker', 'agent-event', 'manual'])

const MAX_TITLE_LEN = 200
const MAX_BODY_LEN = 4000
const MAX_TAGS = 8
const MAX_TAG_LEN = 32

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
  const workspacePath = cleanString(input.workspacePath, 400)
  if (workspacePath !== undefined) note.workspacePath = workspacePath
  const branch = cleanString(input.branch, 160)
  if (branch !== undefined) note.branch = branch
  const terminalId = cleanString(input.terminalId, 160)
  if (terminalId !== undefined) note.terminalId = terminalId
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

export interface UpsertResult {
  notes: InboxNote[]
  added: InboxNote | null
  updated: boolean
}

export function upsertNote(
  existing: readonly InboxNote[],
  input: NewNoteInput,
  maxItems: number,
  now = Date.now()
): UpsertResult {
  const candidate = createNoteFromInput(input, now)
  if (!candidate) return { notes: [...existing], added: null, updated: false }

  const matchIdx = existing.findIndex(
    (n) =>
      n.id === candidate.id ||
      (candidate.dedupeKey !== undefined && n.dedupeKey === candidate.dedupeKey)
  )

  if (matchIdx >= 0) {
    const prev = existing[matchIdx]
    const contentChanged =
      prev.title !== candidate.title ||
      prev.body !== candidate.body ||
      prev.level !== candidate.level ||
      prev.workspaceId !== candidate.workspaceId ||
      prev.terminalId !== candidate.terminalId ||
      prev.filePath !== candidate.filePath

    if (!contentChanged) {
      return { notes: [...existing], added: null, updated: false }
    }

    const merged: InboxNote = {
      ...prev,
      title: candidate.title,
      body: candidate.body || prev.body,
      level: candidate.level,
      tags: candidate.tags.length > 0 ? candidate.tags : prev.tags,
      updatedAt: now
    }
    if (candidate.hostId !== undefined) merged.hostId = candidate.hostId
    if (candidate.hostLabel !== undefined) merged.hostLabel = candidate.hostLabel
    if (candidate.workspaceId !== undefined) merged.workspaceId = candidate.workspaceId
    if (candidate.workspaceName !== undefined) merged.workspaceName = candidate.workspaceName
    if (candidate.workspacePath !== undefined) merged.workspacePath = candidate.workspacePath
    if (candidate.branch !== undefined) merged.branch = candidate.branch
    if (candidate.terminalId !== undefined) merged.terminalId = candidate.terminalId
    if (candidate.filePath !== undefined) merged.filePath = candidate.filePath
    if (candidate.agent !== undefined) merged.agent = candidate.agent
    const next = [...existing]
    next[matchIdx] = merged
    return { notes: pruneNotes(next, maxItems), added: null, updated: true }
  }

  return {
    notes: pruneNotes([candidate, ...existing], maxItems),
    added: candidate,
    updated: true
  }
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
  // 'warn'
  return level === 'blocker' || level === 'warn'
}
