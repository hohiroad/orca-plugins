import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { WorkspaceEntry } from '../core/workspace-match.ts'

const execFileAsync = promisify(execFile)

export type OrcaCliRunner = (args: readonly string[], timeoutMs: number) => Promise<string>

export interface PairedEnvironmentRef {
  hostId: string
  environment: string
}

export interface PairedJumpOutcome {
  ok: boolean
  action: 'terminal' | 'file' | 'workspace' | 'none'
  message: string
}

function resolveOrcaCandidates(): string[] {
  const explicit = process.env.ORCA_CLI_COMMAND?.trim()
  if (explicit) return [explicit]
  if (process.platform === 'win32') {
    const candidates = ['orca.exe', 'orca']
    const localAppData = process.env.LOCALAPPDATA?.trim()
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    }
    return candidates
  }
  return ['orca']
}

function formatExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err)
  const e = err as { message?: string; stderr?: string; stdout?: string; code?: string | number }
  const detail = [e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join(' | ')
  if (detail) return detail.slice(0, 300)
  return (e.message ?? String(err)).split('\n')[0]
}

export const defaultOrcaCliRunner: OrcaCliRunner = async (args, timeoutMs) => {
  const candidates = resolveOrcaCandidates()
  let lastErr: unknown
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, [...args], {
        cwd: os.homedir(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      })
      return stdout
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') continue
      throw new Error(formatExecError(err))
    }
  }
  throw new Error(formatExecError(lastErr ?? 'orca CLI not found'))
}

function parseJsonSafe(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function extractOmittedEnvironments(psJson: Record<string, unknown>): PairedEnvironmentRef[] {
  const result = psJson.result as Record<string, unknown> | undefined
  const scope = result?.hostScope as Record<string, unknown> | undefined
  const selectors = Array.isArray(scope?.omittedHostSelectors)
    ? (scope.omittedHostSelectors as Record<string, unknown>[])
    : []

  const seen = new Set<string>()
  const out: PairedEnvironmentRef[] = []

  for (const entry of selectors) {
    const hostId = typeof entry.hostId === 'string' ? entry.hostId.trim() : ''
    const rawSelector = typeof entry.selector === 'string' ? entry.selector.trim() : ''
    const envName = rawSelector.replace(/^--environment\s+/, '').trim()
    if (!envName || envName === 'local') continue
    if (seen.has(envName)) continue
    seen.add(envName)
    out.push({ hostId: hostId || `runtime:${envName}`, environment: envName })
  }

  return out
}

export function parseWorktreePsEntries(
  psJson: Record<string, unknown>,
  envRef: PairedEnvironmentRef
): WorkspaceEntry[] {
  const result = psJson.result as Record<string, unknown> | undefined
  const rows = Array.isArray(result?.worktrees) ? (result.worktrees as Record<string, unknown>[]) : []
  const out: WorkspaceEntry[] = []

  for (const row of rows) {
    const id = typeof row.worktreeId === 'string' ? row.worktreeId.trim() : ''
    const wsPath = typeof row.path === 'string' ? row.path.trim() : ''
    if (!id || !wsPath) continue

    const addr = row.address as Record<string, unknown> | undefined
    const addrEnv = typeof addr?.environment === 'string' ? addr.environment.trim() : ''
    const addrWorktree = typeof addr?.worktree === 'string' ? addr.worktree.trim() : ''

    const kindRaw = typeof row.workspaceKind === 'string' ? row.workspaceKind : ''
    const kind: 'worktree' | 'folder' = kindRaw.includes('folder') ? 'folder' : 'worktree'
    const name =
      (typeof row.displayName === 'string' && row.displayName.trim()) ||
      (typeof row.repo === 'string' && row.repo.trim()) ||
      wsPath.split(/[\\/]/).filter(Boolean).pop() ||
      id
    const branch = typeof row.branch === 'string' && row.branch.trim() ? row.branch.trim() : null
    const project = typeof row.repo === 'string' && row.repo.trim() ? row.repo.trim() : null
    const projectId = typeof row.repoId === 'string' && row.repoId.trim() ? row.repoId.trim() : null
    const rawHostId = typeof row.hostId === 'string' && row.hostId.trim() ? row.hostId.trim() : ''
    const hostId = rawHostId && rawHostId !== 'local' ? rawHostId : envRef.hostId

    let defaultTerminalId: string | undefined
    if (Array.isArray(row.agents)) {
      for (const ag of row.agents as Record<string, unknown>[]) {
        const addrStr = typeof ag?.address === 'string' ? ag.address.trim() : ''
        if (addrStr.startsWith('term_')) {
          defaultTerminalId = addrStr
          break
        }
      }
    }

    out.push({
      id,
      kind,
      name,
      project,
      projectId,
      path: wsPath,
      branch,
      hostId,
      environment: addrEnv && addrEnv !== 'local' ? addrEnv : envRef.environment,
      worktreeSelector: addrWorktree || (id.startsWith('folder:') ? id : `id:${id}`),
      defaultTerminalId
    })
  }

  return out
}

/**
 * Discover workspaces across all paired Orca runtime environments (e.g. WSL, remote Macs/Linux servers)
 * that are omitted from the local-only `workspace.list` Host API response.
 */
export async function discoverPairedWorkspaces(
  runner: OrcaCliRunner = defaultOrcaCliRunner,
  timeoutMs = 8000
): Promise<{ workspaces: WorkspaceEntry[]; errors: string[] }> {
  const errors: string[] = []
  let localPsStdout: string
  try {
    localPsStdout = await runner(['worktree', 'ps', '--limit', '1', '--json'], timeoutMs)
  } catch (err) {
    return {
      workspaces: [],
      errors: [`orca worktree ps: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`]
    }
  }

  const localPs = parseJsonSafe(localPsStdout)
  if (!localPs || localPs.ok !== true) return { workspaces: [], errors }

  const envs = extractOmittedEnvironments(localPs)
  if (envs.length === 0) return { workspaces: [], errors }

  const workspaces: WorkspaceEntry[] = []
  await Promise.all(
    envs.map(async (envRef) => {
      try {
        const stdout = await runner(
          ['worktree', 'ps', '--environment', envRef.environment, '--limit', '200', '--json'],
          timeoutMs
        )
        const parsed = parseJsonSafe(stdout)
        if (!parsed || parsed.ok !== true) return
        workspaces.push(...parseWorktreePsEntries(parsed, envRef))
      } catch (err) {
        errors.push(
          `${envRef.environment}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`
        )
      }
    })
  )

  return { workspaces, errors }
}

async function resolveTerminalHandle(
  environment: string,
  worktreeSelector: string,
  preferredAgent: string | undefined,
  runner: OrcaCliRunner,
  timeoutMs: number
): Promise<string | undefined> {
  try {
    const stdout = await runner(
      [
        'terminal',
        'list',
        '--environment',
        environment,
        '--worktree',
        worktreeSelector,
        '--limit',
        '20',
        '--json'
      ],
      timeoutMs
    )
    const parsed = parseJsonSafe(stdout)
    const result = parsed?.result as Record<string, unknown> | undefined
    const terminals = Array.isArray(result?.terminals)
      ? (result.terminals as Record<string, unknown>[])
      : []
    if (terminals.length === 0) return undefined

    if (preferredAgent) {
      const want = preferredAgent.toLowerCase()
      const matched = terminals.find(
        (t) =>
          typeof t.agentIdentity === 'string' &&
          t.agentIdentity.toLowerCase() === want &&
          typeof t.handle === 'string'
      )
      if (matched && typeof matched.handle === 'string') return matched.handle
    }

    const first = terminals.find((t) => typeof t.handle === 'string')
    return typeof first?.handle === 'string' ? first.handle : undefined
  } catch {
    return undefined
  }
}

/**
 * Jump to a workspace / terminal / file hosted on a paired Orca environment via the local Orca CLI.
 */
export async function jumpViaPairedCli(
  target: {
    environment: string
    worktreeSelector: string
    workspaceName?: string
    terminalId?: string
    agent?: string
    filePath?: string
    openFile?: boolean
  },
  runner: OrcaCliRunner = defaultOrcaCliRunner,
  timeoutMs = 8000
): Promise<PairedJumpOutcome> {
  if (target.openFile && target.filePath) {
    try {
      const stdout = await runner(
        [
          'file',
          'open',
          target.filePath,
          '--environment',
          target.environment,
          '--worktree',
          target.worktreeSelector,
          '--focus',
          '--json'
        ],
        timeoutMs
      )
      const parsed = parseJsonSafe(stdout)
      if (parsed?.ok === true) {
        return { ok: true, action: 'file', message: `Opened ${target.filePath}` }
      }
    } catch {
      // Headless paired servers return renderer_unavailable for file open; fall through to terminal switch
    }
  }

  // `orca terminal switch --environment <env>` actually switches Orca Desktop's window to that workspace/terminal.
  const handle =
    target.terminalId ||
    (await resolveTerminalHandle(
      target.environment,
      target.worktreeSelector,
      target.agent,
      runner,
      timeoutMs
    ))

  if (handle) {
    try {
      const stdout = await runner(
        [
          'terminal',
          'switch',
          '--environment',
          target.environment,
          '--terminal',
          handle,
          '--json'
        ],
        timeoutMs
      )
      const parsed = parseJsonSafe(stdout)
      const res = parsed?.result as Record<string, unknown> | undefined
      if (parsed?.ok === true && res?.navigated !== false) {
        return {
          ok: true,
          action: 'terminal',
          message: `Switched to ${target.workspaceName ?? target.environment}`
        }
      }
    } catch {
      // Fall back to worktree activate if terminal closed meanwhile
    }
  }

  try {
    const stdout = await runner(
      [
        'worktree',
        'activate',
        '--environment',
        target.environment,
        '--worktree',
        target.worktreeSelector,
        '--json'
      ],
      timeoutMs
    )
    const parsed = parseJsonSafe(stdout)
    if (parsed?.ok === true) {
      const label = target.workspaceName ?? target.worktreeSelector
      const suffix =
        target.openFile && target.filePath
          ? ` (open ${target.filePath} inside this workspace)`
          : ''
      return {
        ok: true,
        action: 'workspace',
        message: `Activated ${label} on ${target.environment}${suffix}`
      }
    }
    const errMsg =
      typeof (parsed?.error as Record<string, unknown> | undefined)?.message === 'string'
        ? String((parsed?.error as Record<string, unknown>).message)
        : 'activate failed'
    return { ok: false, action: 'none', message: errMsg }
  } catch (err) {
    return {
      ok: false,
      action: 'none',
      message: err instanceof Error ? err.message.split('\n')[0] : String(err)
    }
  }
}
