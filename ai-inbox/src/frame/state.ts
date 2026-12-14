/** The panel's state, and what is worked out from it. No DOM and no Orca: tested in Node. */
import type { InboxNote, InboxSnapshot, NoteLevel, ReplyTarget } from '../protocol.ts'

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
  replyNoteId: string | null
  replyTarget: ReplyTarget | null
  replyDraft: string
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
    replyNoteId: null,
    replyTarget: null,
    replyDraft: '',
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

/** The notes the current tab, host and search show, in the order the worker sent them. */
export function visibleNotes(state: Pick<PanelState, 'snapshot' | 'tab' | 'hostFilter' | 'search'>): InboxNote[] {
  const q = state.search.trim().toLowerCase()
  return state.snapshot.notes.filter((n) => {
    if (state.tab === 'archived') {
      if (!n.archived) return false
    } else {
      if (n.archived) return false
      if (state.tab === 'unread' && n.read) return false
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
