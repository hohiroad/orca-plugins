export type NoteLevel = 'info' | 'warn' | 'blocker' | 'done'

export type NoteSource = 'http' | 'file' | 'ssh' | 'marker' | 'agent-event' | 'manual'

/**
 * What the sender asks the person to approve: a pull request, what the note says (a design, a plan),
 * or nothing. Without one, a note that links to a single pull request is taken to ask for that.
 */
export type ApprovalKind = 'pr' | 'content' | 'none'

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return value === 'pr' || value === 'content' || value === 'none'
}

export type NotifyThreshold = 'none' | 'blocker' | 'warn' | 'all'

export const UNKNOWN_TIME = 1
export const MAX_TITLE_LENGTH = 200
export const MAX_REPLY_LENGTH = 2000
/** AI replies carry Markdown like a note body, so they share the body's limit. */
export const MAX_AI_REPLY_LENGTH = 4000

export type ReplyAuthor = 'user' | 'ai'

/**
 * One entry of a note's thread. `user` entries were typed into the agent's terminal from the panel
 * (`terminalId`/`target` say where); `ai` entries were posted back by the agent.
 */
export interface NoteReply {
  id: string
  from: ReplyAuthor
  at: number
  text: string
  terminalId?: string
  target?: string
  by?: string
}

/** An agent's answer in a note's thread, addressed by note id or by the note's dedupe key. */
export interface NewReplyInput {
  /** Reply id; the sender mints it so a replayed line is recognised. */
  id?: string
  noteId?: string
  noteKey?: string
  text: string
  at?: number
  by?: string
  /** Where it came from; file, ssh and marker lines are read again on every poll. */
  source?: NoteSource
}

export type ReplyOutcome = 'added' | 'duplicate' | 'not_found' | 'invalid'

export interface ReplyIngestResult {
  outcome: ReplyOutcome
  noteId?: string
  replyId?: string
}

export interface InboxNote {
  id: string
  dedupeKey?: string
  title: string
  body: string
  level: NoteLevel
  source: NoteSource
  hostId?: string
  hostLabel?: string
  workspaceId?: string
  workspaceName?: string
  workspacePath?: string
  branch?: string
  terminalId?: string
  /** The title the terminal had when the note was sent; finds it again after its handle changes. */
  terminalTitle?: string
  /**
   * The closed terminal the sender named, once a reply moved the note to the terminal that took
   * its place. The sender's line read again still names it and must not move the note back.
   */
  movedFrom?: string
  filePath?: string
  agent?: string
  tags: string[]
  pinned: boolean
  /** Closed: checked off or archived by the person, or sent as needing no action. Opening a note does not set it. */
  read: boolean
  /**
   * `note`: closed only because its sender said so (done, or sent with `read`), not by the person.
   * `reply`: an agent's answer the person has not seen, on an open note or one closed with **Done を閉じる**.
   * Absent otherwise.
   */
  unseen?: 'note' | 'reply'
  /**
   * When the person last looked at the note. Opening leaves `updatedAt` alone, so that looking
   * at an old copy never wins over a change made on another machine; this version of the note was
   * opened only if this is later than `updatedAt`.
   */
  openedAt?: number
  archived: boolean
  createdAt: number
  updatedAt: number
  /** Newest send time (sender's clock) seen from file, SSH or marker lines; older such lines are replays. */
  lastSentAt?: number
  /**
   * When the sender last wrote something new here, by its clock but not later than this machine
   * received it; `UNKNOWN_TIME` when a line read from a file does not say. Absent while `createdAt` holds.
   */
  saidAt?: number
  approval?: ApprovalKind
  replies?: NoteReply[]
  /**
   * Entries the thread cap dropped (the newest 200 by time, then id), so a re-read line or a peer
   * cannot bring them back.
   */
  droppedReplies?: DroppedReply[]
}

/** A thread entry the cap dropped: its id and the time it had in the thread. */
export interface DroppedReply {
  id: string
  at: number
}

export interface NewNoteInput {
  id?: string
  dedupeKey?: string
  title: string
  body?: string
  level?: NoteLevel
  source?: NoteSource
  hostId?: string
  hostLabel?: string
  workspaceId?: string
  workspaceName?: string
  workspacePath?: string
  branch?: string
  terminalId?: string
  terminalTitle?: string
  filePath?: string
  agent?: string
  tags?: string[]
  pinned?: boolean
  /** Sender says no action is needed: create or mark the note read. Never un-reads; `reopen` wins. */
  read?: boolean
  reopen?: boolean
  approval?: ApprovalKind
  createdAt?: number
}

export type IngestOutcome =
  | 'added'
  | 'updated'
  | 'deduplicated'
  | 'suppressed_read'
  | 'suppressed_archived'
  | 'invalid'

export interface IngestItemResult {
  outcome: IngestOutcome
  id?: string
  existingId?: string
  title?: string
}

export interface IngestSummary {
  added: number
  updated: number
  deduplicated: number
  suppressed: number
  results: IngestItemResult[]
}

export type NoteQueryStatus = 'active' | 'unread' | 'read' | 'pinned' | 'archived' | 'all'

export interface NoteQueryOptions {
  status?: NoteQueryStatus
  workspace?: string
  workspacePath?: string
  branch?: string
  host?: string
  q?: string
  limit?: number
}

export interface SyncStatus {
  httpListening: boolean
  httpUrl: string | null
  httpError: string | null
  sshTargetCount: number
  peerCount: number
  lastSyncAt: number | null
  lastError: string | null
  remoteWorkspaceCount: number
  localWorkspaceCount: number
}

export interface PeerSyncPayload {
  notes: InboxNote[]
  deleted: Record<string, number>
}

export interface InboxSnapshot {
  notes: InboxNote[]
  unreadCount: number
  blockerCount: number
  replyEnabled: boolean
  labels: SnapshotLabels
  status: SyncStatus
}

export interface SnapshotLabels {
  names: string[]
  byNote: Record<string, string[]>
}

export interface JumpResult {
  ok: boolean
  action: 'terminal' | 'file' | 'workspace' | 'none'
  message: string
}

export function isSeen(note: Pick<InboxNote, 'read' | 'unseen' | 'openedAt' | 'updatedAt'>): boolean {
  return !note.unseen && (note.read || (note.openedAt ?? 0) > note.updatedAt)
}

export interface ReplyTarget {
  ok: boolean
  route?: 'local' | 'paired'
  terminalId?: string
  environment?: string
  workspaceName?: string
  terminalTitle?: string
  verified?: boolean
  message: string
  /** Set when the note's own terminal is gone and the reply goes to a terminal the person picked. */
  notice?: string
  /** Set when the note's terminal is gone: the terminals open in its workspace, to pick one from. */
  choices?: ReplyChoice[]
  /** The choice offered first: the only one with the note's terminal title, else the only agent terminal. */
  suggested?: string
  /** The person picked this terminal from `choices`; only such a target may go to one of several. */
  chosen?: boolean
}

export interface ReplyChoice {
  terminalId: string
  title?: string
}

export interface ReplyResult {
  ok: boolean
  message: string
  snapshot?: InboxSnapshot
  /** Sent, but something after the delivery failed; shown to the person. */
  warning?: string
}

/**
 * Whether **Approve** can also approve the note's pull request on GitHub, as the person `gh` is
 * signed in as. `stale`: commits came after the sender last wrote. `none`: no single pull request.
 * `unanswered`: GitHub could not be asked, so asking again may help.
 */
export type PullRequestTarget =
  | { state: 'none' }
  | { state: 'unavailable'; message: string; unanswered?: boolean }
  | { state: 'ready' | 'stale' | 'approved'; label: string; title: string; head: string; login: string }

export interface ApprovePullRequestResult {
  ok: boolean
  message: string
  target: PullRequestTarget
}

export interface CopyResult {
  ok: boolean
  message: string
}

export function shortNoteId(id: string): string {
  return id.length <= 12 ? id : `…${id.slice(-8)}`
}

export interface PluginSettings {
  localInboxFile: string
  stateSnapshotFile: string
  httpEnabled: boolean
  httpHost: string
  httpPort: number
  httpToken: string
  sshTargets: string
  syncPeers: string
  syncPeerToken: string
  discoverPairedEnvironments: boolean
  pollIntervalSec: number
  autoCaptureAgentAlerts: boolean
  captureDoneAlerts: boolean
  scanTerminalMarkers: boolean
  replyEnabled: boolean
  approvePullRequests: boolean
  pullRequestLabels: string
  replyAuthorLabel: string
  notifyOnPriority: NotifyThreshold
  maxItems: number
}

export const DEFAULT_SETTINGS: PluginSettings = {
  localInboxFile: '~/.orca/ai-inbox.jsonl',
  stateSnapshotFile: '~/.orca/ai-inbox-state.json',
  httpEnabled: true,
  httpHost: '127.0.0.1',
  httpPort: 39421,
  httpToken: '',
  sshTargets: '',
  syncPeers: '',
  syncPeerToken: '',
  discoverPairedEnvironments: true,
  pollIntervalSec: 15,
  autoCaptureAgentAlerts: true,
  captureDoneAlerts: false,
  scanTerminalMarkers: true,
  replyEnabled: true,
  approvePullRequests: true,
  pullRequestLabels: 'frontend=UI\nbackend=API\ninfra=Infra',
  replyAuthorLabel: '',
  notifyOnPriority: 'warn',
  maxItems: 200
}

export const STORAGE_KEY_NOTES = 'inbox.notes.v1'
export const STORAGE_KEY_DELETED = 'inbox.deleted.v1'
export const STORAGE_KEY_GONE = 'inbox.gone.v1'

declare module 'orca' {
  interface PluginRequests {
    'inbox.snapshot': { input?: {}; output: InboxSnapshot }
    'inbox.sync': { input?: {}; output: InboxSnapshot }
    'inbox.add': { input: NewNoteInput; output: InboxSnapshot }
    'inbox.setRead': { input: { id: string; read: boolean }; output: InboxSnapshot }
    'inbox.opened': { input: { id: string; seenUpdatedAt: number; seenAnswerIds: string[] }; output: InboxSnapshot }
    'inbox.setPinned': { input: { id: string; pinned: boolean }; output: InboxSnapshot }
    'inbox.setArchived': { input: { id: string; archived: boolean }; output: InboxSnapshot }
    'inbox.delete': { input: { id: string }; output: InboxSnapshot }
    'inbox.markAllRead': { input?: { hostId?: string }; output: InboxSnapshot }
    'inbox.closeDone': { input: { ids: string[] }; output: InboxSnapshot }
    'inbox.clearArchived': { input?: {}; output: InboxSnapshot }
    'inbox.jump': {
      input: { id: string; openFile?: boolean }
      output: JumpResult
    }
    'inbox.replyTarget': { input: { id: string }; output: ReplyTarget }
    'inbox.reply': {
      /** `chosen`: the person picked `terminalId` from the target's `choices`. */
      input: { id: string; text: string; terminalId: string; environment?: string; chosen?: boolean }
      output: ReplyResult
    }
    'inbox.pullRequest': { input: { id: string }; output: PullRequestTarget }
    /** `label` and `head`: the pull request and commit the person was shown. */
    'inbox.approvePullRequest': { input: { id: string; label: string; head: string }; output: ApprovePullRequestResult }
    'inbox.copy': { input: { id: string; field: 'id' | 'dedupeKey' }; output: CopyResult }
  }

  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
