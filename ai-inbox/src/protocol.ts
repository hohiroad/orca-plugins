export type NoteLevel = 'info' | 'warn' | 'blocker' | 'done'

export type NoteSource = 'http' | 'file' | 'ssh' | 'marker' | 'agent-event' | 'manual'

export type NotifyThreshold = 'none' | 'blocker' | 'warn' | 'all'

export const MAX_REPLY_LENGTH = 2000

export interface NoteReply {
  id: string
  at: number
  text: string
  terminalId: string
  target: string
  by: string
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
  filePath?: string
  agent?: string
  tags: string[]
  pinned: boolean
  read: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  /** Send time (sender's clock) of the last sender read flag applied; stops polled lines re-applying it. */
  senderReadAt?: number
  replies?: NoteReply[]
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
  filePath?: string
  agent?: string
  tags?: string[]
  pinned?: boolean
  /** Sender says no action is needed: create or mark the note read. Never un-reads; `reopen` wins. */
  read?: boolean
  reopen?: boolean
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
  status: SyncStatus
}

export interface JumpResult {
  ok: boolean
  action: 'terminal' | 'file' | 'workspace' | 'none'
  message: string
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
}

export interface ReplyResult {
  ok: boolean
  message: string
  snapshot?: InboxSnapshot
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
  replyAuthorLabel: '',
  notifyOnPriority: 'warn',
  maxItems: 200
}

export const STORAGE_KEY_NOTES = 'inbox.notes.v1'
export const STORAGE_KEY_DELETED = 'inbox.deleted.v1'

declare module 'orca' {
  interface PluginRequests {
    'inbox.snapshot': { input?: {}; output: InboxSnapshot }
    'inbox.sync': { input?: {}; output: InboxSnapshot }
    'inbox.add': { input: NewNoteInput; output: InboxSnapshot }
    'inbox.setRead': { input: { id: string; read: boolean }; output: InboxSnapshot }
    'inbox.setPinned': { input: { id: string; pinned: boolean }; output: InboxSnapshot }
    'inbox.setArchived': { input: { id: string; archived: boolean }; output: InboxSnapshot }
    'inbox.delete': { input: { id: string }; output: InboxSnapshot }
    'inbox.markAllRead': { input?: { hostId?: string }; output: InboxSnapshot }
    'inbox.clearArchived': { input?: {}; output: InboxSnapshot }
    'inbox.jump': {
      input: { id: string; openFile?: boolean }
      output: JumpResult
    }
    'inbox.replyTarget': { input: { id: string }; output: ReplyTarget }
    'inbox.reply': {
      input: { id: string; text: string; terminalId: string; environment?: string }
      output: ReplyResult
    }
    'inbox.copy': { input: { id: string; field: 'id' | 'dedupeKey' }; output: CopyResult }
  }

  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
