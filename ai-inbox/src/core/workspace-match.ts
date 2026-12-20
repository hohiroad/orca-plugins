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
    if (noteHostId && machineName(lower) === machineName(noteHostId)) return true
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
  if (!notePath || !isPlainPath(notePath)) return false
  // A host id may have been filled in from a guessed workspace, so it can only rule a workspace out:
  // a note that names another machine is never certain in a workspace of a different one.
  if (note.hostId && note.hostId !== 'local') {
    const noteMachine = machineName(note.hostId)
    const wsMachines = [matched.hostId, matched.environment].filter((v): v is string => Boolean(v)).map(machineName)
    if (!wsMachines.includes(noteMachine)) return false
  }
  // The sender's own name for its machine (`--host`) rules out a workspace of another machine it
  // names. A label filled in from the matched workspace names that workspace's machine.
  if (note.hostLabel) {
    const label = machineName(note.hostLabel)
    const own = [matched.hostId, matched.environment].filter((v): v is string => Boolean(v)).map(machineName)
    const named = workspaces.some((w) => [w.hostId, w.environment].some((v) => v && machineName(v) === label))
    if (named && !own.includes(label)) return false
  }
  // Only the path exactly as written makes a workspace certain. The other forms of a path (a WSL
  // share without its distribution, a drive under /mnt) may name another directory; they still
  // count against certainty when another workspace holds them.
  const within = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)
  // Compared as written: on POSIX a backslash or a space is part of a name. Only a trailing separator
  // goes, and a Windows path keeps its own separator.
  const exactWithin = (path: string, root: string): boolean => {
    const windows = /^(?:[a-z]:\\|\\\\)/i.test(root)
    const sep = windows ? '\\' : '/'
    const trim = (p: string): string => (p.length > 1 && p.endsWith(sep) ? p.slice(0, -1) : p)
    const r = trim(root)
    return path === r || trim(path) === r || path.startsWith(`${r}${sep}`)
  }
  const ownRoot = normalizeSlashes(matched.path)
  if (!ownRoot || !exactWithin(notePath, matched.path)) return false
  const looseDepth = (w: WorkspaceEntry): number => {
    let best = -1
    for (const tv of normalizePathVariants(notePath)) {
      for (const wv of normalizePathVariants(w.path)) {
        if (within(tv, wv)) best = Math.max(best, wv.length)
      }
    }
    return best
  }
  return workspaces.every((w) => w === matched || looseDepth(w) < ownRoot.length)
}

/**
 * A path written the one plain way: no `.` or `..` part and no doubled separator (bar a leading `//`
 * share, or a trailing one). Another spelling of a directory could hide a closer workspace from the
 * prefix comparison, or climb out of the one it seems to be in.
 */
function isPlainPath(path: string): boolean {
  const body = path.replace(/^(?:\/\/|\\\\)/, '/').replace(/[\\/]$/, '')
  const parts = body.split(/[\\/]/)
  return parts.every((part, i) => (i === 0 ? true : part !== '' && part !== '.' && part !== '..'))
}

/** A machine's name without the `ssh:` / `runtime:` prefix Orca puts on paired and SSH hosts. */
function machineName(id: string): string {
  return id.toLowerCase().replace(/^(?:ssh|runtime):/, '')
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
