import type { NewNoteInput } from '../protocol.ts'

export interface WorkspaceEntry {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
  status?: {
    state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '')
}

function hostMatches(wsHostId: string | null, noteHostId?: string, noteHostLabel?: string): boolean {
  if (!wsHostId) return false
  if (noteHostId && wsHostId.toLowerCase() === noteHostId.toLowerCase()) return true
  if (!noteHostLabel) return false
  const label = noteHostLabel.toLowerCase()
  const lower = wsHostId.toLowerCase()
  return lower === label || lower === `ssh:${label}` || lower === `runtime:${label}` || lower.endsWith(`:${label}`)
}

/**
 * Match an incoming note (from local or remote host) to a known Orca workspace
 * so clicking the note in the sidebar can open the exact workspace/file/terminal.
 */
export function matchWorkspace(
  note: Pick<NewNoteInput, 'workspaceId' | 'workspacePath' | 'workspaceName' | 'branch' | 'hostId' | 'hostLabel'>,
  workspaces: readonly WorkspaceEntry[]
): WorkspaceEntry | null {
  if (workspaces.length === 0) return null

  // 1. Exact workspaceId match
  if (note.workspaceId) {
    const exact = workspaces.find((w) => w.id === note.workspaceId)
    if (exact) return exact
  }

  // 2. Path match (exact or nested subdirectory, preferring matching host and deepest path)
  if (note.workspacePath) {
    const targetPath = normalizePath(note.workspacePath)
    let best: WorkspaceEntry | null = null
    let bestScore = -1
    for (const w of workspaces) {
      const wsPath = normalizePath(w.path)
      if (!wsPath) continue
      const isExact = targetPath === wsPath
      const isNested = !isExact && targetPath.startsWith(`${wsPath}/`)
      if (!isExact && !isNested) continue

      let score = wsPath.length
      if (isExact) score += 10000
      if (hostMatches(w.hostId, note.hostId, note.hostLabel)) score += 5000
      if (note.branch && w.branch === note.branch) score += 1000

      if (score > bestScore) {
        bestScore = score
        best = w
      }
    }
    if (best) return best
  }

  // 3. Branch + host or workspaceName match
  if (note.branch || note.workspaceName) {
    const candidates = workspaces.filter((w) => {
      const branchOk = !note.branch || w.branch === note.branch
      const nameOk =
        !note.workspaceName ||
        w.name.toLowerCase() === note.workspaceName.toLowerCase() ||
        (w.project?.toLowerCase() === note.workspaceName.toLowerCase())
      return branchOk && nameOk
    })
    if (candidates.length === 1) return candidates[0]
    if (candidates.length > 1) {
      const hostMatch = candidates.find((w) => hostMatches(w.hostId, note.hostId, note.hostLabel))
      if (hostMatch) return hostMatch
    }
  }

  return null
}

export function enrichNoteWithWorkspace(
  note: NewNoteInput,
  workspaces: readonly WorkspaceEntry[]
): NewNoteInput {
  const matched = matchWorkspace(note, workspaces)
  if (!matched) return note

  return {
    ...note,
    workspaceId: note.workspaceId ?? matched.id,
    workspaceName: note.workspaceName ?? matched.name,
    workspacePath: note.workspacePath ?? matched.path,
    branch: note.branch ?? matched.branch ?? undefined,
    hostId: note.hostId ?? matched.hostId ?? undefined,
    hostLabel: note.hostLabel ?? formatHostLabel(matched.hostId)
  }
}

export function formatHostLabel(hostId: string | null | undefined): string {
  if (!hostId || hostId === 'local') return 'local'
  return hostId
}
