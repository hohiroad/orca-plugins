import { isSeen, type InboxNote, type NoteReply, type PeerSyncPayload } from '../protocol.ts'
import { deserializeNotes, pruneNotes } from './store.ts'
import { fitNotes, isCopyOfGoneNote } from './storage-budget.ts'
import { mergeThread, sameThread, withThread } from './reply.ts'

const TOMBSTONE_TTL_MS = 14 * 24 * 60 * 60 * 1000
const MAX_TOMBSTONES = 1000

export function deserializeDeleted(raw: unknown, now = Date.now()): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: [string, number][] = []
  for (const [id, ts] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim()) continue
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue
    if (now - ts > TOMBSTONE_TTL_MS) continue
    entries.push([id, Math.floor(ts)])
  }
  entries.sort((a, b) => b[1] - a[1])
  const out: Record<string, number> = {}
  for (const [id, ts] of entries.slice(0, MAX_TOMBSTONES)) {
    out[id] = ts
  }
  return out
}

export function recordDeletedIds(
  deleted: Readonly<Record<string, number>>,
  ids: readonly string[],
  now = Date.now()
): Record<string, number> {
  const next: Record<string, number> = { ...deleted }
  for (const id of ids) {
    if (!id) continue
    next[id] = Math.max(next[id] ?? 0, now)
  }
  return deserializeDeleted(next, now)
}


function notesEqual(a: InboxNote, b: InboxNote): boolean {
  return (
    // Content too: copies with the same id and time but different fields must still converge.
    sameThread(a, b) &&
    a.lastSentAt === b.lastSentAt &&
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.read === b.read &&
    a.unseen === b.unseen &&
    a.openedAt === b.openedAt &&
    a.pinned === b.pinned &&
    a.archived === b.archived &&
    a.title === b.title &&
    a.body === b.body &&
    a.level === b.level &&
    a.approval === b.approval &&
    a.saidAt === b.saidAt &&
    a.workspaceId === b.workspaceId &&
    a.terminalId === b.terminalId &&
    a.terminalTitle === b.terminalTitle &&
    a.movedFrom === b.movedFrom &&
    a.filePath === b.filePath
  )
}

function pickNewerNote(a: InboxNote, b: InboxNote): InboxNote {
  if (b.updatedAt !== a.updatedAt) {
    return b.updatedAt > a.updatedAt ? b : a
  }
  // Deterministic tie-breaker: prefer archived > read > pinned > lexicographical id
  if (b.archived !== a.archived) return b.archived ? b : a
  if (b.read !== a.read) return b.read ? b : a
  if (Boolean(b.unseen) !== Boolean(a.unseen)) return b.unseen ? a : b
  if (b.pinned !== a.pinned) return b.pinned ? b : a
  return b.createdAt >= a.createdAt ? b : a
}

function mergeNote(a: InboxNote, b: InboxNote): InboxNote {
  const newer = pickNewerNote(a, b)
  const older = newer === a ? b : a
  const merged = withThread(newer, mergeThread(a, b))
  // An older version of the plugin drops both fields.
  if (merged.approval === undefined && older.approval !== undefined) merged.approval = older.approval
  if (older.saidAt !== undefined) {
    if (older.title === newer.title && older.body === newer.body) merged.saidAt = Math.max(older.saidAt, newer.saidAt ?? 0)
    else merged.saidAt ??= Math.min(older.saidAt, newer.createdAt)
  }
  if (older.unseen === 'reply' && (newer.read || newer.unseen !== 'reply')) {
    const known = new Set([...(newer.replies ?? []), ...(newer.droppedReplies ?? [])].map((r) => r.id))
    if (older.replies?.some((r) => r.from === 'ai' && !known.has(r.id))) {
      return { ...merged, read: false, archived: false, unseen: 'reply' }
    }
  }
  if (older.updatedAt !== newer.updatedAt) return merged
  const openedAt = Math.max(older.openedAt ?? 0, newer.openedAt ?? 0)
  if (openedAt > 0) merged.openedAt = openedAt
  // The same version, neither opened nor marked: an older version of the plugin lost the mark.
  if (openedAt <= newer.updatedAt && older.unseen && older.read === newer.read) merged.unseen = older.unseen
  return merged
}

export interface MergeSyncResult {
  notes: InboxNote[]
  /** Those there was no room for, as merged: the peer's newer copy, not the one this side had. */
  removedNotes: InboxNote[]
  deleted: Record<string, number>
  changed: boolean
  /** Notes new to this side, and automatic alerts the peer reopened for a new request. */
  addedNotes: InboxNote[]
  /** Agent answers this side had not seen, on notes that are still unread here after the merge. */
  addedReplies: { note: InboxNote; reply: NoteReply }[]
}

export function mergePeerState(
  local: PeerSyncPayload,
  remoteRaw: { notes?: unknown; deleted?: unknown },
  maxItems: number,
  now = Date.now(),
  gone: Readonly<Record<string, number>> = {}
): MergeSyncResult {
  const remoteNotes = deserializeNotes(remoteRaw.notes)
  const remoteDeleted = deserializeDeleted(remoteRaw.deleted, now)

  const mergedDeleted: Record<string, number> = deserializeDeleted(local.deleted, now)
  let deletedChanged = false
  for (const [id, ts] of Object.entries(remoteDeleted)) {
    if ((mergedDeleted[id] ?? 0) < ts) {
      mergedDeleted[id] = ts
      deletedChanged = true
    }
  }
  const cleanDeleted = deserializeDeleted(mergedDeleted, now)

  const byId = new Map<string, InboxNote>()
  const idByDedupeKey = new Map<string, string>()

  const localMap = new Map<string, InboxNote>()
  for (const n of local.notes) {
    localMap.set(n.id, n)
    const delTs = cleanDeleted[n.id] ?? 0
    if (delTs >= n.updatedAt) continue
    byId.set(n.id, n)
    if (n.dedupeKey) idByDedupeKey.set(n.dedupeKey, n.id)
  }

  const addedNotes: InboxNote[] = []
  for (const rn of remoteNotes) {
    const delTs = cleanDeleted[rn.id] ?? 0
    if (delTs >= rn.updatedAt) continue

    const targetId =
      byId.has(rn.id)
        ? rn.id
        : rn.dedupeKey && idByDedupeKey.has(rn.dedupeKey)
          ? idByDedupeKey.get(rn.dedupeKey)!
          : rn.id

    const existing = byId.get(targetId)
    if (!existing) {
      if (isCopyOfGoneNote(rn, gone)) continue
      byId.set(rn.id, rn)
      if (rn.dedupeKey) idByDedupeKey.set(rn.dedupeKey, rn.id)
      addedNotes.push(rn)
    } else {
      // Replies are append-only, so a newer read/pin change from the peer must not drop them.
      const winner: InboxNote = { ...mergeNote(existing, rn), id: targetId }
      const lastSentAt = Math.max(existing.lastSentAt ?? 0, rn.lastSentAt ?? 0)
      if (lastSentAt > 0) winner.lastSentAt = lastSentAt
      byId.set(targetId, winner)
      // Only a new request moves the time of an automatic alert, which keeps one note per terminal.
      if (winner.source === 'agent-event' && winner.createdAt > existing.createdAt && !winner.read && !winner.archived) {
        addedNotes.push(winner)
      }
    }
  }

  // Fitted here too: a note this side has no room for must not count as a change on every sync.
  const mergedNotes = fitNotes(pruneNotes([...byId.values()], maxItems, now), undefined, undefined, now)
  const kept = new Set(mergedNotes.map((n) => n.id))

  // A new note already notifies on its own; only answers added to a note this side had count here.
  const addedReplies: { note: InboxNote; reply: NoteReply }[] = []
  const readOnPeer = new Set(remoteNotes.flatMap((n) => (isSeen(n) || (n.read && n.unseen !== 'reply') ? (n.replies ?? []).map((r) => r.id) : [])))
  for (const mn of mergedNotes) {
    const prev = localMap.get(mn.id)
    if (!prev || mn.read || mn.archived) continue
    const known = new Set((prev.replies ?? []).map((r) => r.id))
    for (const reply of mn.replies ?? []) {
      if (reply.from === 'ai' && !known.has(reply.id) && !readOnPeer.has(reply.id)) addedReplies.push({ note: mn, reply })
    }
  }

  let notesChanged = mergedNotes.length !== local.notes.length
  if (!notesChanged) {
    for (const mn of mergedNotes) {
      const prev = localMap.get(mn.id)
      if (!prev || !notesEqual(prev, mn)) {
        notesChanged = true
        break
      }
    }
  }

  return {
    notes: mergedNotes,
    removedNotes: [...byId.values()].filter((n) => !kept.has(n.id)),
    deleted: cleanDeleted,
    changed: notesChanged || deletedChanged,
    addedNotes,
    addedReplies
  }
}
