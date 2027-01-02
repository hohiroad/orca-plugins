/** The panel's state, and what is worked out from it. No DOM and no Orca: tested in Node. */
import { findOnlyPullRequest, senderLastSaidAt, pullRequestLabel } from '../core/pull-request.ts'
import type { InboxNote, InboxSnapshot, NoteLevel, NoteReply, PullRequestTarget, ReplyTarget } from '../protocol.ts'

export type Tab = 'open' | 'all' | 'pinned' | 'archived'
export const TABS: readonly Tab[] = ['open', 'all', 'pinned', 'archived']

export interface PanelState {
  snapshot: InboxSnapshot
  loading: boolean
  syncing: boolean
  feedback: string | null
  tab: Tab
  hostFilter: string
  labelFilter: string | null
  keptInLabelId: string | null
  search: string
  composeOpen: boolean
  draftTitle: string
  draftBody: string
  draftLevel: NoteLevel
  /** The note whose body, thread and reply box are shown; the others are one row each. */
  openNoteId: string | null
  keptWhileReadingId: string | null
  /** For the open note only; each goes back to folded when another note opens. */
  earlierOpen: boolean
  bodyOpen: boolean
  detailsOpen: boolean
  replyNoteId: string | null
  replyTarget: ReplyTarget | null
  pullRequest: PullRequestTarget | null
  checkedPullRequestKey: string | null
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
  labels: { names: [], byNote: {} },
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
    tab: 'open',
    hostFilter: 'all',
    labelFilter: null,
    keptInLabelId: null,
    search: '',
    composeOpen: false,
    draftTitle: '',
    draftBody: '',
    draftLevel: 'info',
    openNoteId: null,
    keptWhileReadingId: null,
    earlierOpen: false,
    bodyOpen: false,
    detailsOpen: false,
    replyNoteId: null,
    replyTarget: null,
    pullRequest: { state: 'none' },
    checkedPullRequestKey: null,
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

type ListState = Pick<PanelState, 'snapshot' | 'tab' | 'hostFilter' | 'search'> & Partial<Pick<PanelState, 'keptWhileReadingId' | 'labelFilter' | 'keptInLabelId'>>

export function isOpen(state: Partial<Pick<PanelState, 'keptWhileReadingId'>>, note: InboxNote): boolean {
  return !note.archived && (!note.read || state.keptWhileReadingId === note.id)
}

export function openDoneNotes(state: ListState): InboxNote[] {
  return state.tab === 'open' ? visibleNotes(state).filter((n) => n.level === 'done' && !n.read) : []
}

function pickedLabel(state: ListState): string | null {
  return state.labelFilter && state.snapshot.labels.names.includes(state.labelFilter) ? state.labelFilter : null
}

/** A sender chooses the id, so it can be `constructor`, which every object has. */
export function labelsOf(state: Pick<PanelState, 'snapshot'>, noteId: string): readonly string[] {
  const { byNote } = state.snapshot.labels
  return Object.hasOwn(byNote, noteId) ? byNote[noteId] : []
}

export function labelOptions(state: ListState): { name: string; count: number; picked: boolean }[] {
  const { names } = state.snapshot.labels
  const notes = visibleNotes({ ...state, labelFilter: null })
  return names
    .map((name) => ({ name, count: notes.filter((n) => labelsOf(state, n.id).includes(name)).length, picked: name === pickedLabel(state) }))
    .filter((o) => o.count > 0 || o.picked)
}

/** The notes the current tab, host, label and search show, in the order the worker sent them. */
export function visibleNotes(state: ListState): InboxNote[] {
  const label = pickedLabel(state)
  const q = state.search.trim().toLowerCase()
  return state.snapshot.notes.filter((n) => {
    if (state.tab === 'archived') {
      if (!n.archived) return false
    } else {
      if (n.archived) return false
      if (state.tab === 'open' && !isOpen(state, n)) return false
      if (state.tab === 'pinned' && !n.pinned) return false
    }
    if (state.hostFilter !== 'all' && noteHost(n) !== state.hostFilter) return false
    if (label && state.keptInLabelId !== n.id && !labelsOf(state, n.id).includes(label)) return false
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
    tab === 'open'
      ? 'No open notes'
      : tab === 'pinned'
        ? 'No pinned notes'
        : tab === 'archived'
          ? 'Archive is empty'
          : 'Inbox is empty'
  const description =
    tab === 'open'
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

/** Not when the sender asks for none, and not for an agent alert: its agent may be at a terminal prompt, which the text and Enter would answer. */
export function takesApproval(note: InboxNote): boolean {
  return note.source !== 'agent-event' && note.approval !== 'none'
}

export function offersApprove(state: PanelState, note: InboxNote): boolean {
  return takesApproval(note) && !state.replyDraft.trim()
}

export function pullRequestKey(note: InboxNote): string | null {
  const ref = takesApproval(note) ? findOnlyPullRequest(note) : null
  return ref && `${pullRequestLabel(ref)} ${senderLastSaidAt(note)}`
}

export function isApproved(note: InboxNote): boolean {
  const replies = note.replies ?? []
  const sinceAnswer = replies.slice(replies.findLastIndex((r) => r.from === 'ai') + 1)
  return sinceAnswer.some((r) => r.text.trim().toLowerCase() === APPROVAL)
}
