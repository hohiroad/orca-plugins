import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { TerminalCandidate } from '../core/reply.ts'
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
  // The CLI's JSON error code goes first, so cutting a long message short never loses it.
  const code = e.stdout ? cliErrorCode(e.stdout) : undefined
  const lead = code ? JSON.stringify({ ok: false, error: { code } }) : undefined
  const detail = [lead, e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join(' | ')
  if (detail) return detail.slice(0, 300)
  // Node's message repeats the command line, which holds the reply text; it is never shown or logged.
  const signal = (err as { signal?: unknown }).signal
  if (typeof signal === 'string' && signal) return `orca CLI stopped by ${signal}`
  return e.code !== undefined ? `orca CLI failed (${String(e.code)})` : 'orca CLI failed'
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
      throw execFailure(err)
    }
  }
  throw execFailure(lastErr ?? 'orca CLI not found')
}

/** A failed CLI run; `cliCode` is the CLI's own error code, read from its JSON answer on stdout only. */
function execFailure(err: unknown): Error & { cliCode?: string } {
  const stdout = (err as { stdout?: unknown } | null)?.stdout
  const cliCode = typeof stdout === 'string' ? cliErrorCode(stdout) : undefined
  return Object.assign(new Error(formatExecError(err)), cliCode ? { cliCode } : {})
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

export interface PairedTerminalInfo {
  found: boolean
  /** The environment answered that the terminal no longer exists (not a failure to ask). */
  gone?: boolean
  title?: string
  writable?: boolean
  message: string
}

/**
 * The CLI's own error code: `error.code` of a whole JSON answer, never a code nested deeper or read
 * from an answer cut short.
 */
function cliErrorCode(raw: string): string | undefined {
  const parsed = parseJsonSafe(raw.trim())
  if (parsed?.ok !== false) return undefined
  const error = parsed.error as Record<string, unknown> | undefined
  return typeof error?.code === 'string' ? error.code : undefined
}

/** The CLI answered that the terminal no longer exists; words in a message do not count. */
function isGoneCode(code: unknown): boolean {
  return code === 'terminal_handle_stale' || code === 'terminal_not_found'
}

/** For the message shown only: a code that leads the text, as `formatExecError` puts it. */
function shownErrorCode(raw: string): string | undefined {
  return cliErrorCode(raw) ?? raw.trimStart().match(/^\{\s*"ok"\s*:\s*false\s*,\s*"error"\s*:\s*\{\s*"code"\s*:\s*"([A-Za-z0-9_.-]{1,60})"/)?.[1]
}

function describeCliFailure(raw: string, environment: string): string {
  if (isGoneCode(shownErrorCode(raw))) {
    return `Terminal not found on ${environment} (it may have been closed).`
  }
  // The CLI prints its error as JSON on stdout; a failed exec folds that into the message.
  const jsonMessage = raw.match(/"message":\s*"([^"]{1,300})"/)
  if (jsonMessage) return jsonMessage[1]
  return raw.split('\n')[0].slice(0, 300) || 'orca CLI failed'
}

export async function showPairedTerminal(
  target: { environment: string; terminalId: string },
  runner: OrcaCliRunner = defaultOrcaCliRunner,
  timeoutMs = 8000
): Promise<PairedTerminalInfo> {
  try {
    const stdout = await runner(
      ['terminal', 'show', '--environment', target.environment, '--terminal', target.terminalId, '--json'],
      timeoutMs
    )
    const parsed = parseJsonSafe(stdout)
    const terminal = (parsed?.result as Record<string, unknown> | undefined)?.terminal as
      | Record<string, unknown>
      | undefined
    if (parsed?.ok !== true || !terminal) {
      return { found: false, gone: isGoneCode(cliErrorCode(stdout)), message: describeCliFailure(stdout, target.environment) }
    }
    return {
      found: true,
      title: typeof terminal.title === 'string' && terminal.title.trim() ? terminal.title.trim() : undefined,
      writable: typeof terminal.writable === 'boolean' ? terminal.writable : undefined,
      message: 'ok'
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Only the CLI's own answer says the terminal is gone; words in an error message (stderr
    // included) do not.
    const gone = isGoneCode((err as { cliCode?: unknown } | null)?.cliCode)
    return { found: false, gone, message: describeCliFailure(msg, target.environment) }
  }
}

/**
 * The writable terminals open in one workspace of a paired environment, each marked when an agent
 * runs in it. `orca agent list` names an agent's pane as `<tabId>:<leafId>`, which is how the two
 * lists are joined.
 */
export async function listPairedTerminals(
  target: { environment: string; worktreeSelector: string },
  runner: OrcaCliRunner = defaultOrcaCliRunner,
  timeoutMs = 8000
): Promise<{ ok: true; terminals: TerminalCandidate[] } | { ok: false; message: string }> {
  const scope = ['--environment', target.environment, '--worktree', target.worktreeSelector]
  let terminalOut: string
  let agentOut: string
  try {
    ;[terminalOut, agentOut] = await Promise.all([
      runner(['terminal', 'list', ...scope, '--limit', '50', '--json'], timeoutMs),
      runner(['agent', 'list', ...scope, '--json'], timeoutMs).catch(() => '')
    ])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: describeCliFailure(msg, target.environment) }
  }
  const listed = parseJsonSafe(terminalOut)
  const result = listed?.result as Record<string, unknown> | undefined
  if (listed?.ok !== true) return { ok: false, message: describeCliFailure(terminalOut, target.environment) }
  if (!Array.isArray(result?.terminals)) {
    return { ok: false, message: `Could not list the terminals of this workspace on ${target.environment}.` }
  }
  if (result.truncated === true) {
    return { ok: false, message: `Too many terminals are open in this workspace on ${target.environment} to choose from.` }
  }
  // Only a complete agent list can show that a terminal is the only agent one; otherwise no
  // terminal counts as an agent, and the person chooses.
  const agentParsed = parseJsonSafe(agentOut)
  const agentResult = agentParsed?.result as Record<string, unknown> | undefined
  const agentsComplete = agentParsed?.ok === true && Array.isArray(agentResult?.agents) && agentResult.truncated !== true
  const agentPanes = new Set(
    (agentsComplete ? (agentResult!.agents as Record<string, unknown>[]) : [])
      .filter((a) => a.kind === 'terminal' && typeof a.paneKey === 'string')
      .map((a) => a.paneKey as string)
  )
  const terminals: TerminalCandidate[] = []
  for (const t of result.terminals as Record<string, unknown>[]) {
    if (typeof t.handle !== 'string' || t.writable === false) continue
    const title = typeof t.title === 'string' && t.title.trim() ? t.title.trim() : undefined
    terminals.push({
      terminalId: t.handle,
      ...(title ? { title } : {}),
      agent: agentPanes.has(`${String(t.tabId)}:${String(t.leafId)}`)
    })
  }
  return { ok: true, terminals }
}

/**
 * Sends once and never retries: after a timeout the text may already be in the terminal,
 * and a second send would type the reply twice.
 */
export async function sendViaPairedCli(
  target: { environment: string; terminalId: string; text: string },
  runner: OrcaCliRunner = defaultOrcaCliRunner,
  timeoutMs = 15000
): Promise<{ ok: boolean; message: string }> {
  try {
    const stdout = await runner(
      [
        'terminal',
        'send',
        '--environment',
        target.environment,
        '--terminal',
        target.terminalId,
        '--text',
        target.text,
        '--enter',
        '--json'
      ],
      timeoutMs
    )
    const parsed = parseJsonSafe(stdout)
    const send = (parsed?.result as Record<string, unknown> | undefined)?.send as
      | Record<string, unknown>
      | undefined
    if (parsed?.ok === true && send?.accepted === true) {
      return { ok: true, message: `Sent to ${target.terminalId} on ${target.environment}` }
    }
    return { ok: false, message: describeCliFailure(stdout, target.environment) }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('"ok": false') || msg.includes('terminal_handle_stale')) {
      return { ok: false, message: describeCliFailure(msg, target.environment) }
    }
    // A timeout or a lost reply does not tell us whether the text was typed.
    return {
      ok: false,
      message: `Could not confirm delivery to ${target.terminalId} on ${target.environment} (${msg.split('\n')[0].slice(0, 200)}). Check the terminal before sending again.`
    }
  }
}
