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
  environment?: string
  worktreeSelector?: string
  defaultTerminalId?: string
  status?: {
    state: 'working' | 'permission' | 'done' | 'active' | 'inactive'
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  }
}

function normalizeSlashes(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

export function normalizePathVariants(raw: string): string[] {
  const norm = normalizeSlashes(raw)
  if (!norm) return []

  const variants = new Set<string>([norm.toLowerCase()])

  const wslUnc = norm.match(/^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)$/i)
  if (wslUnc && wslUnc[1]) {
    variants.add(wslUnc[1].toLowerCase())
  }

  const wslDrive = norm.match(/^\/mnt\/([a-z])(\/.*)$/i)
  if (wslDrive) {
    variants.add(`${wslDrive[1].toLowerCase()}:${wslDrive[2].toLowerCase()}`)
  }

  const winDrive = norm.match(/^([a-z]):(\/.*)$/i)
  if (winDrive) {
    variants.add(`/mnt/${winDrive[1].toLowerCase()}${winDrive[2].toLowerCase()}`)
  }

  return [...variants]
}

function hostMatches(
  wsHostId: string | null,
  wsEnvironment: string | undefined,
  noteHostId?: string,
  noteHostLabel?: string
): boolean {
  const candidates = [wsHostId, wsEnvironment].filter((v): v is string => Boolean(v))
  if (candidates.length === 0) return false
  for (const raw of candidates) {
    const lower = raw.toLowerCase()
    if (noteHostId && lower === noteHostId.toLowerCase()) return true
    if (noteHostLabel) {
      const label = noteHostLabel.toLowerCase()
      if (
        lower === label ||
        lower === `ssh:${label}` ||
        lower === `runtime:${label}` ||
        lower.endsWith(`:${label}`)
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * Whether `matched` is the note's workspace for certain: the note's own path lies in it, no other
 * workspace holds that path as closely, and it is on the machine the note names (if it names one). A match made only by branch or name is a guess, and
 * a guess must not decide which other terminal receives a reply.
 */
export function isWorkspaceCertain(
  note: Pick<NewNoteInput, 'workspacePath' | 'hostId' | 'hostLabel'>,
  workspaces: readonly WorkspaceEntry[],
  matched: WorkspaceEntry
): boolean {
  const notePath = note.workspacePath
  // A path that climbs out with `..` may point anywhere; matching it by prefix would be a guess.
  if (!notePath || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(notePath)) return false
  // A note that names another machine is certain only in a workspace of that machine, and only that
  // machine's workspaces compete for its path; the same path elsewhere is a different directory.
  // Only the sender's host id counts: the label may have been filled in from the guessed workspace.
  let rivals = workspaces
  if (note.hostId && note.hostId !== 'local') {
    const machine = (id: string): string => id.toLowerCase().replace(/^(?:ssh|runtime):/, '')
    const noteMachine = machine(note.hostId)
    const onNoteMachine = (w: WorkspaceEntry): boolean =>
      [w.hostId, w.environment].filter((v): v is string => Boolean(v)).map(machine).includes(noteMachine)
    if (!onNoteMachine(matched)) return false
    rivals = workspaces.filter(onNoteMachine)
  }
  const depth = (w: WorkspaceEntry): number => {
    let best = -1
    for (const tv of normalizePathVariants(notePath)) {
      for (const wv of normalizePathVariants(w.path)) {
        if (tv === wv || tv.startsWith(`${wv}/`)) best = Math.max(best, wv.length)
      }
    }
    return best
  }
  const own = depth(matched)
  if (own < 0) return false
  return rivals.every((w) => w === matched || depth(w) < own)
}

export function matchWorkspace(
  note: Pick<NewNoteInput, 'workspaceId' | 'workspacePath' | 'workspaceName' | 'branch' | 'hostId' | 'hostLabel'>,
  workspaces: readonly WorkspaceEntry[]
): WorkspaceEntry | null {
  if (workspaces.length === 0) return null

  if (note.workspaceId) {
    const exact = workspaces.find((w) => w.id === note.workspaceId)
    if (exact) return exact
  }

  if (note.workspacePath) {
    const targetVariants = normalizePathVariants(note.workspacePath)
    let best: WorkspaceEntry | null = null
    let bestScore = -1
    for (const w of workspaces) {
      const wsVariants = normalizePathVariants(w.path)
      if (wsVariants.length === 0) continue

      let matchedLen = -1
      let isExact = false
      for (const tv of targetVariants) {
        for (const wv of wsVariants) {
          if (tv === wv) {
            isExact = true
            matchedLen = Math.max(matchedLen, wv.length)
          } else if (tv.startsWith(`${wv}/`)) {
            matchedLen = Math.max(matchedLen, wv.length)
          }
        }
      }
      if (matchedLen < 0) continue

      let score = matchedLen
      if (isExact) score += 10000
      if (hostMatches(w.hostId, w.environment, note.hostId, note.hostLabel)) score += 5000
      if (note.branch && w.branch === note.branch) score += 1000

      if (score > bestScore) {
        bestScore = score
        best = w
      }
    }
    if (best) return best
  }

  if (note.branch && note.workspaceName) {
    const both = workspaces.filter(
      (w) =>
        w.branch === note.branch &&
        (w.name.toLowerCase() === note.workspaceName!.toLowerCase() ||
          w.project?.toLowerCase() === note.workspaceName!.toLowerCase())
    )
    if (both.length === 1) return both[0]
    if (both.length > 1) {
      const hostMatch = both.find((w) => hostMatches(w.hostId, w.environment, note.hostId, note.hostLabel))
      if (hostMatch) return hostMatch
    }
  }

  if (note.branch) {
    const byBranch = workspaces.filter((w) => w.branch === note.branch)
    if (byBranch.length === 1) return byBranch[0]
    if (byBranch.length > 1) {
      const hostMatch = byBranch.find((w) => hostMatches(w.hostId, w.environment, note.hostId, note.hostLabel))
      if (hostMatch) return hostMatch
    }
  }

  if (note.workspaceName) {
    const byName = workspaces.filter(
      (w) =>
        w.name.toLowerCase() === note.workspaceName!.toLowerCase() ||
        w.project?.toLowerCase() === note.workspaceName!.toLowerCase()
    )
    if (byName.length === 1) return byName[0]
    if (byName.length > 1) {
      const hostMatch = byName.find((w) => hostMatches(w.hostId, w.environment, note.hostId, note.hostLabel))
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
    // The path stays the sender's own: a path taken from a guessed workspace would later read as
    // proof of where the note came from (`isWorkspaceCertain`).
    branch: note.branch ?? matched.branch ?? undefined,
    hostId: note.hostId ?? matched.hostId ?? undefined,
    hostLabel: note.hostLabel ?? formatHostLabel(matched.hostId)
  }
}

export function formatHostLabel(hostId: string | null | undefined): string {
  if (!hostId || hostId === 'local') return 'local'
  return hostId
}
