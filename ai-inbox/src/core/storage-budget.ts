import { isSeen, type InboxNote, type NewNoteInput } from '../protocol.ts'
import { awaitsAnswer, normalizeDroppedReplies, withThread } from './reply.ts'
import { createNoteFromInput, REPLAYED_SOURCES } from './store.ts'

/** Orca refuses a stored value over this many bytes of JSON, and then nothing is saved or announced. */
export const MAX_STORED_BYTES = 262144
/** Old notes the user is done with go already here, some way below what Orca takes. */
export const MAX_NOTES_BYTES = 240 * 1024
/**
 * An inbox file is read up to 512 KB, about 2500 lines as orca-inbox-send writes them, and most take one
 * mark. Both records together stay under what Orca takes for one value.
 */
const MAX_LINE_MARKS = 5000
const MAX_COPY_MARKS = 2000

const encoder = new TextEncoder()

export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

function byAge(a: InboxNote, b: InboxNote): number {
  const touched = (n: InboxNote): number => Math.max(n.updatedAt, n.openedAt ?? 0)
  return touched(a) - touched(b) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** The note without the older half of its thread, remembered as dropped so that no peer or line brings it back. */
function withShorterThread(note: InboxNote): InboxNote {
  const replies = note.replies ?? []
  const cut = Math.floor(replies.length / 2)
  const dropped = replies.slice(0, cut).map((r) => ({ id: r.id, at: r.at }))
  return withThread(note, {
    replies: replies.slice(cut),
    droppedReplies: normalizeDroppedReplies([...(note.droppedReplies ?? []), ...dropped])
  })
}

/**
 * Makes the notes fit the storage. Over `maxBytes`, archived notes go first, then closed ones, the least
 * recently changed first; the last closed one changed stays while Orca takes it. A note waiting for an
 * agent's answer counts as unread. Over `maxStored`, open notes that were seen or need no action go
 * next. Only when unread and pinned notes alone are over it are their longest threads halved, again and
 * again down to the last answer, and after that the oldest unread notes go. Pinned notes and the newest
 * unread one always stay; if those are too much, nothing goes and saving fails, so that the sender hears
 * of it. Returns the same array when they fit below `maxBytes`, or not at all.
 */
export function fitNotes(notes: InboxNote[], maxBytes = MAX_NOTES_BYTES, maxStored = MAX_STORED_BYTES, now = Date.now()): InboxNote[] {
  // Each note is counted with one separator; the brackets take the place of the last one.
  let total = 1
  const sizes = new Map<string, number>()
  for (const n of notes) {
    const size = jsonBytes(n) + 1
    sizes.set(n.id, size)
    total += size
  }
  if (total <= maxBytes) return notes

  const kept = new Map(notes.map((n) => [n.id, n]))
  const drop = (candidates: InboxNote[], limit: number): void => {
    for (const n of candidates) {
      if (total <= limit) return
      kept.delete(n.id)
      total -= sizes.get(n.id) ?? 0
    }
  }
  const removable = notes.filter((n) => !n.pinned && !awaitsAnswer(n, now))
  drop(removable.filter((n) => n.archived).sort(byAge), maxBytes)
  const closed = removable.filter((n) => !n.archived && n.read && !n.unseen).sort(byAge)
  drop(closed.slice(0, -1), maxBytes)
  drop(closed.slice(-1), maxStored)
  drop(removable.filter((n) => !n.archived && !closed.includes(n) && (n.read || isSeen(n))).sort(byAge), maxStored)

  while (total > maxStored) {
    let longest: InboxNote | null = null
    let longestBytes = 0
    for (const n of kept.values()) {
      if ((n.replies?.length ?? 0) < 2) continue
      const bytes = jsonBytes(n.replies)
      if (bytes > longestBytes) {
        longest = n
        longestBytes = bytes
      }
    }
    if (!longest) break
    const shorter = withShorterThread(longest)
    const size = jsonBytes(shorter) + 1
    total += size - (sizes.get(longest.id) ?? 0)
    sizes.set(longest.id, size)
    kept.set(longest.id, shorter)
  }

  drop([...kept.values()].filter((n) => !n.pinned).sort(byAge).slice(0, -1), maxStored)
  if (total > maxStored) return notes
  return notes.flatMap((n) => kept.get(n.id) ?? [])
}

/** One letter each, as thousands are stored. The first three tell a line, the others a peer's copy of a note. */
const MARK_KINDS = { id: 'i', key: 'k', line: 'l', note: 'n', noteKey: 'm', noteText: 't', pinnedText: 'p' }
const COPY_MARK = /^[nmtp]:/

/** Short stand-in for an id, a key or a whole line, which can be long. */
function hashed(kind: keyof typeof MARK_KINDS, value: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < value.length; i += 1) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193) >>> 0
    b = Math.imul(b ^ value.charCodeAt(i), 0x5bd1e995) >>> 0
  }
  return `${MARK_KINDS[kind]}:${a.toString(36)}.${b.toString(36)}`
}

/** What tells a line of a file, SSH pull or terminal when it is read again, with its send time. */
export type LineMarks = [mark: string, sentAt: number][]

/**
 * The marks of a line that is read again on every sync; none for anything posted. A line with a send
 * time is known by its id and key up to that time, one without only by its whole content.
 */
export function lineMarks(input: NewNoteInput): LineMarks {
  const note = createNoteFromInput(input)
  if (!note || !REPLAYED_SOURCES.has(note.source)) return []
  if (typeof input.createdAt !== 'number' || !Number.isFinite(input.createdAt) || input.createdAt <= 0) {
    return [contentMark(note)]
  }
  return timedMarks(input.id === undefined ? undefined : note.id, note.dedupeKey, note.createdAt)
}

function contentMark(note: InboxNote): [string, number] {
  return [hashed('line', JSON.stringify([note.dedupeKey ?? note.id, note.title, note.body, note.level])), 0]
}

/** The marks a note itself gives: those of its newest line, also when that was read before a restart. */
function ownMarks(note: InboxNote): LineMarks {
  if (note.lastSentAt !== undefined) {
    // An id made up here is in no line, so the key alone tells it.
    const madeUp = note.dedupeKey !== undefined && /^note_[a-z0-9]+_[a-z0-9]+$/.test(note.id)
    return timedMarks(madeUp ? undefined : note.id, note.dedupeKey, note.lastSentAt)
  }
  return REPLAYED_SOURCES.has(note.source) ? [contentMark(note)] : []
}

function timedMarks(id: string | undefined, dedupeKey: string | undefined, sentAt: number): LineMarks {
  return [
    ...(id === undefined ? [] : [[hashed('id', id), sentAt] as [string, number]]),
    ...(dedupeKey === undefined ? [] : [[hashed('key', dedupeKey), sentAt] as [string, number]])
  ]
}

export function deserializeGone(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  // A time too long to be one would make the record too large to save.
  const marks = Object.entries(raw as Record<string, unknown>)
    .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
    .map(([mark, at]): [string, number] => [mark, Math.min(Math.floor(at), Number.MAX_SAFE_INTEGER)])
  return Object.fromEntries([
    ...marks.filter(([mark]) => !COPY_MARK.test(mark)).slice(-MAX_LINE_MARKS),
    ...marks.filter(([mark]) => COPY_MARK.test(mark)).slice(-MAX_COPY_MARKS)
  ])
}

/**
 * Remembers the lines of the notes of `before` that are not in `after`: every line in `linesOf`, as
 * lines with other keys may have gone into one note, and the note's own. Also when the note last
 * changed. Returns the same record when none left. The newest marks come last and stay longest.
 */
export function rememberGone(
  gone: Record<string, number>,
  before: readonly InboxNote[],
  after: readonly InboxNote[],
  linesOf: ReadonlyMap<string, ReadonlyMap<string, number>>
): Record<string, number> {
  const ids = new Set(after.map((n) => n.id))
  const marks = before
    .filter((n) => !ids.has(n.id))
    .flatMap((n): LineMarks => [...(linesOf.get(n.id) ?? []), ...ownMarks(n), ...copyMarks(n), ...textMarks(n)])
  if (marks.length === 0) return gone
  const next = new Map(Object.entries(gone))
  for (const [mark, sentAt] of marks) {
    const at = Math.max(next.get(mark) ?? 0, sentAt)
    next.delete(mark)
    next.set(mark, at)
  }
  return deserializeGone(Object.fromEntries(next))
}

/**
 * Whether this is an old line, read again after its note left the inbox. A line sent later than the
 * ones the note had is news, and so is one whose id or key a note in the inbox has.
 */
export function isLineOfGoneNote(
  input: NewNoteInput,
  notes: readonly InboxNote[],
  gone: Readonly<Record<string, number>>
): boolean {
  if (!lineMarks(input).some(([mark, sentAt]) => Object.hasOwn(gone, mark) && sentAt <= gone[mark])) return false
  const note = createNoteFromInput(input)
  return !notes.some((n) => n.id === note?.id || (n.dedupeKey !== undefined && n.dedupeKey === note?.dedupeKey))
}

function newestReplyAt(note: InboxNote): number {
  return Math.max(0, ...(note.replies ?? []).map((r) => r.at))
}

/** What the note said, with the time of its newest reply, and once more if it was pinned. */
function textMarks(note: InboxNote): LineMarks {
  const text = JSON.stringify([note.dedupeKey ?? note.id, note.title, note.body, note.level])
  const at = newestReplyAt(note)
  return [[hashed('noteText', text), at], ...(note.pinned ? [[hashed('pinnedText', text), at] as [string, number]] : [])]
}

/** By key as well: two machines that read the same line each give their note an id of its own. */
function copyMarks(note: InboxNote): LineMarks {
  return [
    [hashed('note', note.id), note.updatedAt],
    ...(note.dedupeKey === undefined ? [] : [[hashed('noteKey', note.dedupeKey), note.updatedAt] as [string, number]])
  ]
}

/**
 * Whether a peer's copy of a note is no newer than the one that left the inbox here. A copy that took
 * a line sent later than any known here is news, whenever the note here last changed.
 */
export function isCopyOfGoneNote(note: InboxNote, gone: Readonly<Record<string, number>>): boolean {
  const old = copyMarks(note).some(([mark, at]) => Object.hasOwn(gone, mark) && at <= gone[mark])
  const sentAt = note.lastSentAt
  // The peer may have read the same line only later, even after the note left here. A note from a line
  // without a time is known as that line is; one that was posted has no line, so posting it again is news.
  const texts = textMarks(note)
  const sameLine = sentAt !== undefined || ownMarks(note).some(([mark]) => Object.hasOwn(gone, mark))
  // A pin or replies it already had when it left are no change either.
  const untouched = sameLine && texts.every(([mark, at]) => Object.hasOwn(gone, mark) && at <= gone[mark])
  if (sentAt === undefined) return old || untouched
  if (!old && !untouched) return false
  const known = timedMarks(note.id, note.dedupeKey, sentAt).flatMap(([mark]) => (Object.hasOwn(gone, mark) ? [gone[mark]] : []))
  return sentAt <= Math.max(...known)
}
