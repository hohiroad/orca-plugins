import { execFile } from 'node:child_process'
import os from 'node:os'
import { promisify } from 'node:util'
import { labelsQuery, readLabelsAnswer } from '../core/pull-request-labels.ts'
import { APPROVE_MUTATION, judgePullRequest, PULL_REQUEST_QUERY, type PullRequestRef } from '../core/pull-request.ts'
import type { PullRequestTarget } from '../protocol.ts'

const execFileAsync = promisify(execFile)
const TIMEOUT_MS = 10_000
const GH_EXIT_NOT_SIGNED_IN = 4

/** An app opened from the desktop may not have Homebrew on its PATH. `GH_PATH` is gh's own variable. */
function ghCandidates(): string[] {
  const explicit = process.env.GH_PATH?.trim()
  return explicit ? [explicit] : ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']
}

async function graphql(query: string, fields: readonly string[], options: { partial?: boolean } = {}): Promise<unknown> {
  for (const bin of ghCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`, ...fields], {
        cwd: os.homedir(),
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
        timeout: TIMEOUT_MS,
        windowsHide: true
      })
      return JSON.parse(stdout)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      // gh fails when any part of the answer does, and still prints the rest.
      const answer = options.partial ? parseJson((err as { stdout?: string }).stdout) : undefined
      if ((answer as { data?: unknown } | null | undefined)?.data) return answer
      throw new Error(describeFailure(err))
    }
  }
  throw new Error('the GitHub CLI (gh) was not found')
}

function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '')
  } catch {
    return undefined
  }
}

function describeFailure(err: unknown): string {
  const e = err as { stderr?: string; killed?: boolean; code?: unknown }
  if (e.killed) return 'GitHub did not answer in time'
  if (e.code === GH_EXIT_NOT_SIGNED_IN) return 'gh is not signed in (run gh auth login)'
  const line = e.stderr?.split('\n').find((l) => l.trim() && !l.startsWith('hint:'))
  return line ? line.replace(/^gh: /, '').slice(0, 200) : 'gh failed'
}

export async function lookUpPullRequest(ref: PullRequestRef, saidAt: number): Promise<{ target: PullRequestTarget; id?: string }> {
  try {
    const answer = await graphql(PULL_REQUEST_QUERY, ['-f', `owner=${ref.owner}`, '-f', `name=${ref.repo}`, '-F', `number=${ref.number}`])
    return judgePullRequest(answer, ref, saidAt)
  } catch (err) {
    return { target: { state: 'unavailable', message: (err as Error).message, unanswered: true } }
  }
}

export async function approvePullRequest(id: string, head: string): Promise<void> {
  await graphql(APPROVE_MUTATION, ['-f', `id=${id}`, '-f', `head=${head}`])
}

const LABELS_PER_QUERY = 50

export async function lookUpLabels(refs: readonly PullRequestRef[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>()
  let failure: unknown
  for (let i = 0; i < refs.length; i += LABELS_PER_QUERY) {
    const some = refs.slice(i, i + LABELS_PER_QUERY)
    try {
      for (const [key, names] of readLabelsAnswer(await graphql(labelsQuery(some), [], { partial: true }), some)) found.set(key, names)
    } catch (err) {
      failure = err
    }
  }
  if (failure && found.size === 0) throw failure
  return found
}
