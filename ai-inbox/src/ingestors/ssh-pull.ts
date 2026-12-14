import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { NewNoteInput, NewReplyInput } from '../protocol.ts'
import { parseJsonlRecords } from '../core/parser.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_REMOTE_INBOX_PATH = '~/.orca/ai-inbox.jsonl'

export interface SshPullTarget {
  host: string
  remotePath: string
}

export type SshCommandRunner = (
  host: string,
  remoteCommand: string,
  timeoutMs: number
) => Promise<string>

const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/
const SAFE_PATH_RE = /^(~\/|\/)[A-Za-z0-9._/@ -]{1,256}$/

export function parseSshTargets(raw: string): SshPullTarget[] {
  const targets: SshPullTarget[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    let host = line
    let remotePath = DEFAULT_REMOTE_INBOX_PATH

    const colonIdx = line.indexOf(':')
    if (colonIdx > 0) {
      const candidatePath = line.slice(colonIdx + 1).trim()
      if (candidatePath.startsWith('/') || candidatePath.startsWith('~/')) {
        host = line.slice(0, colonIdx).trim()
        remotePath = candidatePath
      }
    }

    if (!SAFE_HOST_RE.test(host) || host.startsWith('-')) continue
    if (!SAFE_PATH_RE.test(remotePath) || remotePath.includes('..')) continue

    const key = `${host}:${remotePath}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push({ host, remotePath })
  }

  return targets
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildRemoteReadCommand(remotePath: string, maxLines = 200): string {
  const safeLines = Math.max(10, Math.min(1000, Math.floor(maxLines)))
  if (remotePath.startsWith('~/')) {
    const rel = shellQuoteSingle(remotePath.slice(2))
    return `f="$HOME"/${rel}; [ -f "$f" ] && tail -n ${safeLines} -- "$f" || true`
  }
  const abs = shellQuoteSingle(remotePath)
  return `[ -f ${abs} ] && tail -n ${safeLines} -- ${abs} || true`
}

export const defaultSshRunner: SshCommandRunner = async (host, remoteCommand, timeoutMs) => {
  const { stdout } = await execFileAsync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      '-o',
      'StrictHostKeyChecking=accept-new',
      host,
      remoteCommand
    ],
    {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024
    }
  )
  return stdout
}

export interface SshPullResult {
  notes: NewNoteInput[]
  replies: NewReplyInput[]
  errors: string[]
}

export async function pullSshTargets(
  targets: readonly SshPullTarget[],
  runner: SshCommandRunner = defaultSshRunner,
  timeoutMs = 8000
): Promise<SshPullResult> {
  const notes: NewNoteInput[] = []
  const replies: NewReplyInput[] = []
  const errors: string[] = []

  await Promise.all(
    targets.map(async (target) => {
      try {
        const cmd = buildRemoteReadCommand(target.remotePath, 200)
        const stdout = await runner(target.host, cmd, timeoutMs)
        if (!stdout.trim()) return
        const parsed = parseJsonlRecords(
          stdout,
          'ssh',
          {
            hostId: `ssh:${target.host}`,
            hostLabel: `ssh:${target.host}`
          },
          `ssh:${target.host}`
        )
        notes.push(...parsed.notes)
        replies.push(...parsed.replies)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        errors.push(`${target.host}: ${msg.split('\n')[0]}`)
      }
    })
  )

  return { notes, replies, errors }
}
