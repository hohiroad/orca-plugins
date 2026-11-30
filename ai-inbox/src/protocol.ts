export type NoteLevel = 'info' | 'warn' | 'blocker' | 'done'

export type NoteSource = 'http' | 'file' | 'ssh' | 'marker' | 'agent-event' | 'manual'

export type NotifyThreshold = 'none' | 'blocker' | 'warn' | 'all'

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
  createdAt?: number
}

export interface SyncStatus {
  httpListening: boolean
  httpUrl: string | null
  httpError: string | null
  sshTargetCount: number
  lastSyncAt: number | null
  lastError: string | null
  remoteWorkspaceCount: number
  localWorkspaceCount: number
}

export interface InboxSnapshot {
  notes: InboxNote[]
  unreadCount: number
  blockerCount: number
  status: SyncStatus
}

export interface JumpResult {
  ok: boolean
  action: 'terminal' | 'file' | 'workspace' | 'none'
  message: string
}

export interface PluginSettings {
  localInboxFile: string
  httpEnabled: boolean
  httpHost: string
  httpPort: number
  httpToken: string
  sshTargets: string
  discoverPairedEnvironments: boolean
  pollIntervalSec: number
  autoCaptureAgentAlerts: boolean
  captureDoneAlerts: boolean
  scanTerminalMarkers: boolean
  notifyOnPriority: NotifyThreshold
  maxItems: number
}

export const DEFAULT_SETTINGS: PluginSettings = {
  localInboxFile: '~/.orca/ai-inbox.jsonl',
  httpEnabled: true,
  httpHost: '127.0.0.1',
  httpPort: 39421,
  httpToken: '',
  sshTargets: '',
  discoverPairedEnvironments: true,
  pollIntervalSec: 15,
  autoCaptureAgentAlerts: true,
  captureDoneAlerts: false,
  scanTerminalMarkers: true,
  notifyOnPriority: 'warn',
  maxItems: 200
}

export const STORAGE_KEY_NOTES = 'inbox.notes.v1'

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
  }

  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
