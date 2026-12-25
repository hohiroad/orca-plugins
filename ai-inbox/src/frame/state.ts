/** The panel's state, and what is worked out from it. No DOM and no Orca: tested in Node. */
import type { InboxNote, InboxSnapshot, NoteLevel, NoteReply, ReplyTarget } from '../protocol.ts'

export type Tab = 'unread' | 'all' | 'pinned' | 'archived'
export const TABS: readonly Tab[] = ['unread', 'all', 'pinned', 'archived']

export interface PanelState {
  snapshot: InboxSnapshot
  loading: boolean
  syncing: boolean
  feedback: string | null
  tab: Tab
  hostFilter: string
  search: string
  composeOpen: boolean
  draftTitle: string
  draftBody: string
  draftLevel: NoteLevel
  /** The note whose body, thread and reply box are shown; the others are one row each. */
  openNoteId: string | null
  aboveOpened: readonly string[] | null
  keepUnread: boolean
  /** For the open note only; each goes back to folded when another note opens. */
  earlierOpen: boolean
  bodyOpen: boolean
  detailsOpen: boolean
  replyNoteId: string | null
  replyTarget: ReplyTarget | null
  replyDraft: string
  /** Unsent reply text of notes that are not open, by note id. */
  savedDrafts: Readonly<Record<string, string>>
  replyBusy: boolean
  /** `<note id>:<field>` of the last value copied, for the check mark. */
  copied: string | null
  statusOpen: boolean
  /** The clock relative times are drawn against; moved forward by a timer. */
  now: number
}

export const EMPTY_SNAPSHOT: InboxSnapshot = {
  notes: [],
  unreadCount: 0,
  blockerCount: 0,
  replyEnabled: false,
  status: {
    httpListening: false,
    httpUrl: null,
    httpError: null,
    sshTargetCount: 0,
    peerCount: 0,
    lastSyncAt: null,
    lastError: null,
    remoteWorkspaceCount: 0,
    localWorkspaceCount: 0
  }
}

export function initialState(now: number): PanelState {
  return {
    snapshot: EMPTY_SNAPSHOT,
    loading: true,
    syncing: false,
    feedback: null,
    tab: 'unread',
    hostFilter: 'all',
    search: '',
    composeOpen: false,
    draftTitle: '',
    draftBody: '',
    draftLevel: 'info',
    openNoteId: null,
    aboveOpened: null,
    keepUnread: false,
    earlierOpen: false,
    bodyOpen: false,
    detailsOpen: false,
    replyNoteId: null,
    replyTarget: null,
    replyDraft: '',
    savedDrafts: {},
    replyBusy: false,
    copied: null,
    statusOpen: false,
    now
  }
}

export interface Store {
  get(): PanelState
  set(patch: Partial<PanelState>): void
  subscribe(listener: (state: PanelState) => void): () => void
}

export function createStore(initial: PanelState): Store {
  let state = initial
  const listeners = new Set<(state: PanelState) => void>()
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...patch }
      for (const l of listeners) l(state)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

export function noteHost(note: InboxNote): string {
  return note.hostLabel ?? note.hostId ?? 'local'
}

/** "All hosts" and each host that sent a note, sorted. */
export function hostOptions(notes: readonly InboxNote[]): { value: string; label: string }[] {
  const hosts = new Set<string>()
  for (const n of notes) {
    if (n.hostLabel) hosts.add(n.hostLabel)
    else if (n.hostId) hosts.add(n.hostId)
  }
  const sorted = [...hosts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return [{ value: 'all', label: 'All hosts' }, ...sorted.map((h) => ({ value: h, label: h }))]
}

export function isSeen(note: InboxNote): boolean {
  return note.read && !note.unseen
}

function withOpenInPlace(notes: readonly InboxNote[], openId: string, above: readonly string[]): readonly InboxNote[] {
  const open = notes.find((n) => n.id === openId)
  if (!open?.read) return notes
  const others = notes.filter((n) => n !== open)
  const at = others.findIndex((n) => {
    if (n.pinned !== open.pinned) return open.pinned
    if (n.read || n.createdAt !== open.createdAt) return n.read || n.createdAt < open.createdAt
    return !above.includes(n.id)
  })
  return at < 0 ? [...others, open] : [...others.slice(0, at), open, ...others.slice(at)]
}

type ListState = Pick<PanelState, 'snapshot' | 'tab' | 'hostFilter' | 'search'> & Partial<Pick<PanelState, 'openNoteId' | 'aboveOpened'>>

/** The notes the current tab, host and search show, in the order the worker sent them. */
export function visibleNotes(state: ListState): InboxNote[] {
  const q = state.search.trim().toLowerCase()
  const heldId = state.aboveOpened && state.openNoteId ? state.openNoteId : null
  const notes = heldId ? withOpenInPlace(state.snapshot.notes, heldId, state.aboveOpened ?? []) : state.snapshot.notes
  return notes.filter((n) => {
    if (state.tab === 'archived') {
      if (!n.archived) return false
    } else {
      if (n.archived) return false
      if (state.tab === 'unread' && n.read && n.id !== heldId) return false
      if (state.tab === 'pinned' && !n.pinned) return false
    }
    if (state.hostFilter !== 'all' && noteHost(n) !== state.hostFilter) return false
    if (q) {
      const haystack = [
        n.title,
        n.body,
        n.workspaceName ?? '',
        n.branch ?? '',
        n.hostLabel ?? '',
        n.agent ?? '',
        n.dedupeKey ?? '',
        n.id,
        ...n.tags
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
}

/** The newest replies that always show: usually a question and its answer. */
const NEWEST_SHOWN = 2

/**
 * Splits a thread (oldest first) into the replies that fold away and the newest ones that stay. A
 * single reply is never folded: the control would take as much room as the reply.
 */
export function foldThread(replies: readonly NoteReply[]): { earlier: readonly NoteReply[]; newest: readonly NoteReply[] } {
  const hidden = replies.length - NEWEST_SHOWN
  if (hidden < 2) return { earlier: [], newest: replies }
  return { earlier: replies.slice(0, hidden), newest: replies.slice(hidden) }
}

/** Whether a note can be answered from the panel. */
export function canReply(state: Pick<PanelState, 'snapshot'>, note: InboxNote): boolean {
  return state.snapshot.replyEnabled && Boolean(note.terminalId)
}

export function emptyText(tab: Tab): { title: string; description: string } {
  const title =
    tab === 'unread'
      ? 'No unread AI notes'
      : tab === 'pinned'
        ? 'No pinned notes'
        : tab === 'archived'
          ? 'Archive is empty'
          : 'Inbox is empty'
  const description =
    tab === 'unread'
      ? 'Notes from local/remote AI agents and blocked-agent alerts will appear here.'
      : 'Adjust your filter or add a quick note.'
  return { title, description }
}

export function levelTone(level: NoteLevel): 'danger' | 'warning' | 'success' | 'accent' {
  if (level === 'blocker') return 'danger'
  if (level === 'warn') return 'warning'
  if (level === 'done') return 'success'
  return 'accent'
}

export function levelLabel(level: NoteLevel): string {
  if (level === 'blocker') return 'Blocker'
  if (level === 'warn') return 'Review'
  if (level === 'done') return 'Done'
  return 'Info'
}

export function sourceLabel(source: InboxNote['source']): string {
  if (source === 'http') return 'HTTP'
  if (source === 'ssh') return 'SSH'
  if (source === 'file') return 'File'
  if (source === 'marker') return 'Marker'
  if (source === 'agent-event') return 'Agent'
  return 'Manual'
}

export function truncateEnd(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** "just now", "5m ago", "3h ago", "2d ago", then the date. */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.round((now - at) / 1000)
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(at).toISOString().slice(0, 10)
}

export const APPROVAL = 'approved'

/** Not for an agent alert: its agent may be at a terminal prompt, which the text and Enter would answer. */
export function takesApproval(note: InboxNote): boolean {
  return note.source !== 'agent-event'
}

export function offersApprove(state: PanelState, note: InboxNote): boolean {
  return takesApproval(note) && !state.replyDraft.trim()
}

export function isApproved(note: InboxNote): boolean {
  const newest = note.replies?.at(-1)
  const changedSince = newest !== undefined && note.updatedAt > newest.at
  return !changedSince && newest?.from === 'user' && newest.text.trim().toLowerCase() === APPROVAL
}
