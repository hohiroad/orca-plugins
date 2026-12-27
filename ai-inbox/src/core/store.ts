import type {
  InboxNote,
  IngestOutcome,
  NewNoteInput,
  NoteLevel,
  NoteQueryOptions,
  NoteSource,
  NotifyThreshold
} from '../protocol.ts'
import { isApprovalKind, isSeen, MAX_TITLE_LENGTH, UNKNOWN_TIME } from '../protocol.ts'
import { normalizePathVariants } from './workspace-match.ts'
import { awaitsAnswer, normalizeDroppedReplies, normalizeReplies } from './reply.ts'

const VALID_LEVELS = new Set<NoteLevel>(['info', 'warn', 'blocker', 'done'])
/** Sources whose lines are read again on every sync. */
export const REPLAYED_SOURCES = new Set<NoteSource>(['file', 'ssh', 'marker'])
const VALID_SOURCES = new Set<NoteSource>(['http', 'file', 'ssh', 'marker', 'agent-event', 'manual'])

const MAX_BODY_LEN = 4000
const MAX_TAGS = 8
const MAX_TAG_LEN = 32
const MAX_TERMINAL_TITLE_LEN = 1000
/** Where the note's terminal is, besides the terminal itself; the panel offers that workspace's terminals. */
const PLACE_FIELDS = ['hostId', 'hostLabel', 'workspaceId', 'workspaceName', 'workspacePath', 'branch'] as const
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
  const title = cleanString(input.title, MAX_TITLE_LENGTH)
  const body = cleanString(input.body ?? '', MAX_BODY_LEN) ?? ''
  if (!title && !body) return null

  const effectiveTitle = title ?? body.split('\n')[0].slice(0, MAX_TITLE_LENGTH)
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
  // A title is matched whole against the open terminals, so one too long to keep is not kept at all
  // rather than cut short.
  const rawTitle = terminalId !== undefined && typeof input.terminalTitle === 'string' ? input.terminalTitle.trim() : ''
  if (rawTitle && rawTitle.length <= MAX_TERMINAL_TITLE_LEN) note.terminalTitle = rawTitle
  const filePath = cleanString(input.filePath, 400)
  if (filePath !== undefined) note.filePath = filePath
  const agent = cleanString(input.agent, 64)
  if (agent !== undefined) note.agent = agent
  if (isApprovalKind(input.approval)) note.approval = input.approval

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
        approval: isApprovalKind(obj.approval) ? obj.approval : undefined,
        createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : undefined
      },
      typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now()
    )
    if (!created) continue
    created.read = Boolean(obj.read)
    created.archived = Boolean(obj.archived)
    if (obj.unseen === 'reply' || (obj.unseen === 'note' && created.read)) created.unseen = obj.unseen
    if (typeof obj.openedAt === 'number' && Number.isFinite(obj.openedAt) && obj.openedAt > 0) created.openedAt = obj.openedAt
    if (typeof obj.lastSentAt === 'number' && Number.isFinite(obj.lastSentAt) && obj.lastSentAt > 0) {
      created.lastSentAt = Math.floor(obj.lastSentAt)
    }
    if (typeof obj.saidAt === 'number' && Number.isFinite(obj.saidAt) && obj.saidAt > 0) created.saidAt = obj.saidAt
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

export function pruneNotes(notes: readonly InboxNote[], maxItems: number, now = Date.now()): InboxNote[] {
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
  const repliedAt = (n: InboxNote): number => n.replies?.at(-1)?.at ?? 0
  const roomForWaiting = Math.floor(remaining / 2)
  const waiting = unpinned
    .filter((n) => awaitsAnswer(n, now))
    .sort((a, b) => repliedAt(b) - repliedAt(a))
    .slice(0, roomForWaiting)
  const others = unpinned.filter((n) => !waiting.includes(n))
  return sortNotes([...pinned, ...waiting, ...others.slice(0, remaining - waiting.length)])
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

  // Two agents of one workspace can wait with the same title; each alert belongs to its own terminal.
  if (candidate.source === 'manual' || candidate.source === 'agent-event') return -1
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
  if (polled && sentAt === undefined) candidate.saidAt = UNKNOWN_TIME
  else if (candidate.createdAt > now) candidate.saidAt = now
  const senderRead = input.read === true && !reopenRequested
  if (senderRead) {
    candidate.read = true
    candidate.unseen = 'note'
  }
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
    // A polled line without a send time is read again on every poll and cannot be ordered against any
    // other line, so it never moves the terminal a note already has (or that terminal's place); a
    // timed newer line or a push does.
    const unordered = replayed || (polled && sentAt === undefined && prev.terminalId !== undefined)
    // A replied note may have been moved to the terminal that took the place of its closed one; the
    // sender's line naming the closed terminal, read again, must not move it back.
    const newTerminal =
      !unordered &&
      candidate.terminalId !== undefined &&
      candidate.terminalId !== prev.movedFrom &&
      (prev.terminalId !== candidate.terminalId ||
        (candidate.terminalTitle !== undefined && prev.terminalTitle !== candidate.terminalTitle))
    const movesTerminal = newTerminal && prev.terminalId !== candidate.terminalId
    // A terminal's place comes with it: from a line that names the note's terminal (or a new one), or,
    // for a note without a terminal, a line without one. A replayed line, or one naming the closed
    // terminal the note was moved from, leaves both as they are.
    const takesPlace =
      !unordered &&
      (candidate.terminalId === undefined ? prev.terminalId === undefined : newTerminal || candidate.terminalId === prev.terminalId)
    const placeChanged = takesPlace && PLACE_FIELDS.some((key) => candidate[key] !== undefined && candidate[key] !== prev[key])
    const approvalChanged =
      candidate.approval !== undefined && candidate.approval !== prev.approval && !replayed && (!polled || sentAt !== undefined || !sameText)
    const withDestination = (note: InboxNote): InboxNote => {
      const next = { ...note, ...(approvalChanged ? { approval: candidate.approval } : {}) }
      if (takesPlace) {
        for (const key of PLACE_FIELDS) {
          if (candidate[key] !== undefined) next[key] = candidate[key]
          // A new terminal's place is the new line's alone, not mixed with the old terminal's.
          else if (movesTerminal) delete next[key]
        }
      }
      if (newTerminal) {
        next.terminalId = candidate.terminalId
        if (movesTerminal) {
          delete next.terminalTitle
          delete next.movedFrom
        }
        if (candidate.terminalTitle !== undefined) next.terminalTitle = candidate.terminalTitle
      }
      return next
    }
    const contentChanged =
      !sameText ||
      prev.level !== candidate.level ||
      placeChanged ||
      approvalChanged ||
      newTerminal ||
      (candidate.filePath !== undefined && prev.filePath !== candidate.filePath)

    // Without a send time, a polled read flag applies only when its content is new to the note.
    const applySenderRead =
      senderRead && prev.unseen !== 'reply' && (!polled || (sentAt !== undefined ? !replayed : contentChanged))

    if (applySenderRead && !contentChanged && !prev.read) {
      const next = replaceAt(existing, matchIdx, { ...prev, read: true, ...(isSeen(prev) ? {} : { unseen: 'note' as const }), ...(lastSentAt !== undefined ? { lastSentAt } : {}), updatedAt: now })
      return { notes: pruneNotes(next, maxItems, now), added: null, updated: true, outcome: 'updated', existingId: prev.id }
    }

    if (!contentChanged && !reopen) return unchanged(prev.read || isSeen(prev) ? 'suppressed_read' : 'deduplicated')

    // If the user already read this note and only metadata/minor text arrived without reopen, keep it
    // read; a reply still goes to the terminal (and its place) the sender's line now names.
    if (prev.read && sameText && !reopen) {
      if (!newTerminal && !placeChanged && !approvalChanged) return unchanged('suppressed_read')
      const next = replaceAt(existing, matchIdx, withDestination({ ...prev, ...(lastSentAt !== undefined ? { lastSentAt } : {}), updatedAt: now }))
      return { notes: next, added: null, updated: true, outcome: 'suppressed_read', existingId: prev.id }
    }

    const merged: InboxNote = {
      ...prev,
      title: candidate.title,
      body: candidate.body || prev.body,
      level: candidate.level,
      tags: candidate.tags.length > 0 ? candidate.tags : prev.tags,
      read: reopen ? false : prev.read || applySenderRead,
      archived: reopen ? false : prev.archived,
      // An agent that stops again is news of now, not of the first time it stopped.
      createdAt: reopen && candidate.source === 'agent-event' ? candidate.createdAt : prev.createdAt,
      updatedAt: now
    }
    const saysMore = !sameText || prev.level !== candidate.level
    const readAgain = replayed || (polled && sentAt === undefined)
    const staysSeen = isSeen(prev) && (!saysMore || readAgain)
    if (staysSeen && !reopen) merged.openedAt = now + 1
    else delete merged.openedAt
    if (applySenderRead && !prev.read && (saysMore || !isSeen(prev))) merged.unseen = 'note'
    else if (!merged.read && merged.unseen === 'note') delete merged.unseen
    if (lastSentAt !== undefined) merged.lastSentAt = lastSentAt
    if ((saysMore || reopen) && !readAgain) merged.saidAt = Math.min(candidate.createdAt, now)
    if (candidate.dedupeKey !== undefined) merged.dedupeKey = candidate.dedupeKey
    if (candidate.filePath !== undefined) merged.filePath = candidate.filePath
    if (candidate.agent !== undefined) merged.agent = candidate.agent

    const next = [...existing]
    next[matchIdx] = withDestination(merged)
    return {
      notes: pruneNotes(next, maxItems, now),
      added: null,
      updated: true,
      outcome: isSeen(prev) && !saysMore && !reopen && !applySenderRead ? 'suppressed_read' : 'updated',
      existingId: prev.id
    }
  }

  return {
    notes: pruneNotes([candidate, ...existing], maxItems, now),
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
    if (status === 'unread' && (n.archived || n.read || isSeen(n))) return false
    if (status === 'read' && (n.archived || !(n.read || isSeen(n)))) return false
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

export function asOpened(note: InboxNote, now: number): InboxNote {
  const { unseen: _unseen, ...rest } = note
  return { ...rest, openedAt: Math.max(now, note.updatedAt + 1) }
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
    notes.map((n) => {
      if (n.id !== id) return n
      const onlyClearsMark = n.read && n.unseen && patch.read && patch.pinned === undefined && patch.archived === undefined
      if (onlyClearsMark) return asOpened(n, now)
      const next = { ...n, ...cleanPatch, updatedAt: now }
      if (patch.read !== undefined) delete next.unseen
      return patch.read === false || isSeen(n) ? asOpened(next, now) : next
    })
  )
}

export function answerIds(note: InboxNote): string[] {
  return (note.replies ?? []).filter((r) => r.from === 'ai').map((r) => r.id)
}

export interface SeenVersion {
  id: string
  seenUpdatedAt: number
  seenAnswerIds: readonly string[]
}

export function markNoteOpened(notes: InboxNote[], seen: SeenVersion, now = Date.now()): InboxNote[] {
  const note = notes.find((n) => n.id === seen.id)
  if (!note || note.updatedAt !== seen.seenUpdatedAt || isSeen(note)) return notes
  const answerSyncedSinceShown = answerIds(note).some((id) => !seen.seenAnswerIds.includes(id))
  if (answerSyncedSinceShown) return notes
  return sortNotes(notes.map((n) => (n === note ? asOpened(n, now) : n)))
}

export function markAllNotesSeen(
  notes: readonly InboxNote[],
  hostId?: string,
  now = Date.now()
): InboxNote[] {
  return sortNotes(
    notes.map((n) => {
      if (n.archived || isSeen(n)) return n
      if (hostId && n.hostId !== hostId) return n
      return asOpened(n, now)
    })
  )
}

export function closeDoneNotes(notes: readonly InboxNote[], ids: readonly string[], now = Date.now()): InboxNote[] {
  return sortNotes(
    notes.map((n) => {
      if (!ids.includes(n.id) || n.level !== 'done' || n.read || n.archived) return n
      const closed = { ...n, read: true, updatedAt: now }
      return isSeen(n) ? asOpened(closed, now) : { ...closed, unseen: n.unseen ?? 'note' }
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
    if (n.archived || n.read || isSeen(n)) continue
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
