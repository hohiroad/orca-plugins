import type { InboxNote, NewNoteInput } from '../protocol.ts'
import { normalizeDroppedReplies, withThread } from './reply.ts'
import { createNoteFromInput, REPLAYED_SOURCES } from './store.ts'

/**
 * Orca refuses a stored value over 262144 bytes of JSON, and then nothing is saved or announced. The
 * notes stay below that by a margin.
 */
export const MAX_NOTES_BYTES = 240 * 1024
const MAX_GONE_KEYS = 1000

const encoder = new TextEncoder()

export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

function byAge(a: InboxNote, b: InboxNote): number {
  return a.updatedAt - b.updatedAt || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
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
 * Makes the notes fit the storage: archived notes go first, then read ones, the least recently changed
 * first. Only when unread and pinned notes alone are too much are their longest threads shortened, and
 * after that the oldest unread notes go. Pinned notes always stay. Returns the same array when it fits.
 */
export function fitNotes(notes: InboxNote[], maxBytes = MAX_NOTES_BYTES): InboxNote[] {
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
  const drop = (candidates: InboxNote[]): void => {
    for (const n of candidates.sort(byAge)) {
      if (total <= maxBytes) return
      kept.delete(n.id)
      total -= sizes.get(n.id) ?? 0
    }
  }
  drop(notes.filter((n) => !n.pinned && n.archived))
  drop(notes.filter((n) => !n.pinned && !n.archived && n.read))

  while (total > maxBytes) {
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

  drop([...kept.values()].filter((n) => !n.pinned))
  return notes.flatMap((n) => kept.get(n.id) ?? [])
}

/** Short stand-in for an id or key, which can be long. */
function goneKey(kind: 'id' | 'key', value: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < value.length; i += 1) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193) >>> 0
    b = Math.imul(b ^ value.charCodeAt(i), 0x5bd1e995) >>> 0
  }
  return `${kind}:${a.toString(36)}.${b.toString(36)}`
}

function goneKeysOf(note: InboxNote): string[] {
  return [goneKey('id', note.id), ...(note.dedupeKey === undefined ? [] : [goneKey('key', note.dedupeKey)])]
}

export function deserializeGone(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
      .slice(-MAX_GONE_KEYS)
  )
}

/**
 * Remembers the notes of `before` that are not in `after`, with the newest send time taken from their
 * lines. Returns the same record when none left. The newest entries come last and stay longest.
 */
export function rememberGone(
  gone: Record<string, number>,
  before: readonly InboxNote[],
  after: readonly InboxNote[]
): Record<string, number> {
  const ids = new Set(after.map((n) => n.id))
  const left = before.filter((n) => !ids.has(n.id))
  if (left.length === 0) return gone
  const next = new Map(Object.entries(gone))
  for (const n of left) {
    const sentAt = n.lastSentAt ?? (REPLAYED_SOURCES.has(n.source) ? n.createdAt : 0)
    for (const key of goneKeysOf(n)) {
      const at = Math.max(next.get(key) ?? 0, sentAt)
      next.delete(key)
      next.set(key, at)
    }
  }
  return deserializeGone(Object.fromEntries(next))
}

/**
 * Whether this is a line of a file, SSH pull or terminal, read again after its note left the inbox. A
 * line sent later than the ones the note had is news, and so is anything posted.
 */
export function isLineOfGoneNote(
  input: NewNoteInput,
  notes: readonly InboxNote[],
  gone: Readonly<Record<string, number>>
): boolean {
  const note = createNoteFromInput(input)
  if (!note || !REPLAYED_SOURCES.has(note.source)) return false
  if (notes.some((n) => n.id === note.id || (note.dedupeKey !== undefined && n.dedupeKey === note.dedupeKey))) return false
  const times = goneKeysOf(note).flatMap((key) => (Object.hasOwn(gone, key) ? [gone[key]] : []))
  if (times.length === 0) return false
  // A line without a usable send time cannot be told from the one the note had.
  return !Number.isFinite(input.createdAt) || (input.createdAt ?? 0) <= Math.max(...times)
}
