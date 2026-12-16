import type { Decision, Evidence, Pattern, State } from './model.ts'
import { clean } from './model.ts'

export function checkState(item: any) {
  if (item?.status == null && ['SUCCESS', 'PENDING', 'FAILURE', 'ERROR', 'EXPECTED'].includes(item?.state)) {
    if (item.state === 'SUCCESS') return 'green'
    return ['PENDING', 'EXPECTED'].includes(item.state) ? 'pending' : 'red'
  }
  if (['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED'].includes(item?.status)) return 'pending'
  if (item?.status === 'COMPLETED') {
    if (['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(item.conclusion)) return 'green'
    if (
      ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(
        item.conclusion
      )
    )
      return 'red'
  }
  throw Error('parse')
}

export function checks(items: unknown) {
  if (!Array.isArray(items)) throw Error('parse')
  const states = items.map(checkState)
  if (states.includes('red')) return 'red'
  if (states.includes('pending')) return 'pending'
  return states.length ? 'green' : 'none'
}

const screens: Pattern[] = [
  { regex: /Resume from summary/i, state: 'Waiting', reason: 'Resume choice', next: 'Choose 1 or 2' },
  {
    regex: /Do you want to\b|❯\s*1\.\s*Yes/i,
    state: 'Waiting',
    reason: 'Approval requested',
    next: 'Review the request'
  },
  {
    regex: /rate-limit-options|usage limit|hit your (weekly )?limit|weekly limit|limit reached/i,
    state: 'Stopped',
    reason: 'Usage limit',
    next: 'Switch account and resume'
  },
  { regex: /Continuing shortly/i, state: 'Stopped', reason: '5-hour window', next: 'Wait for reset' }
]

function cleanupCommand(template: string | undefined, name: string) {
  if (
    template &&
    /^[a-zA-Z0-9_./][\w./-]*(?: +[\w./-]+)* +<name>$/.test(template) &&
    name &&
    !name.startsWith('-') &&
    name === clean(name)
  ) {
    return template.slice(0, -6) + "'" + name.replaceAll("'", "'\\''") + "'"
  }
}

const branchReuseGraceMs = 2 * 60 * 60 * 1000

export function classify(e: Evidence, now: number): Decision {
  const agents = [...e.agents].sort((a, b) => a.address.localeCompare(b.address))
  const texts = agents.map((a) => a.tail.slice(-40).map(clean).join('\n'))
  const working = agents.find((a) => a.state === 'working' || a.program === 'working')
  const waiting = agents.find((a) => [a.state, a.program].some((s) => s === 'blocked' || s === 'waiting'))
  const live = agents.find((a) => a.status === 'running')
  const p = e.pr
  const reused = p?.endedAt != null && e.lastOutput != null && e.lastOutput - p.endedAt > branchReuseGraceMs
  let terminal = working ? 'working' : waiting ? 'waiting' : live ? 'running' : agents[0]?.state || '—'
  const pr = p
    ? '#' +
      p.number +
      ' ' +
      p.state +
      (reused ? ' (before latest output)' : '') +
      (p.draft ? ' draft' : '') +
      (p.ci === 'failed' ? ' (fetch failed)' : '')
    : e.prFailed
      ? 'Fetch failed'
      : e.truncated
        ? 'not in latest 300'
        : e.unchecked
          ? 'Not checked yet'
          : '—'
  const age = e.lastOutput == null ? '—' : Math.max(0, Math.floor((now - e.lastOutput) / 60000)) + 'm'
  function result(rule: string, state: State, reason: string, next = '', target?: string): Decision {
    const copyText =
      state === 'Done' && !e.missing
        ? cleanupCommand(e.cleanup, e.name)
        : rule === 'R3' && p?.state === 'OPEN' && p.ci !== 'failed'
          ? 'gh pr view ' + p.number + ' --repo ' + p.slug + ' --web'
          : undefined
    return { rule, state, reason, next, terminal, pr, age, target, ...(copyText ? { copyText } : {}) }
  }
  let match: Decision | undefined
  for (const pattern of [...screens, ...(e.patterns ?? [])]) {
    const index = texts.findIndex(
      (text) =>
        pattern.regex.test(text) ||
        (pattern === screens[2] && [...text.matchAll(/\b7d\s+(\d+)%/g)].at(-1)?.[1] === '100')
    )
    if (index < 0) continue
    terminal = pattern.reason
    match = result('R1', pattern.state, pattern.reason, pattern.next, agents[index].address)
    break
  }
  if (e.main) return result('R0', 'Permanent', 'Main checkout')
  if (!e.environment && e.missing)
    return result('R0', 'Done', 'Folder missing, only listed in Orca', 'Remove from Orca')
  if (match) return match
  if (working) return result('R2', 'Running', 'Agent working')
  if (waiting) return result('R2', 'Waiting', 'Orca waiting for input', 'Check terminal', waiting.address)
  if (p?.state === 'OPEN') {
    if (p.billing) return result('R3', 'Stopped', 'Actions billing issue', 'Retry after checking billing')
    if (p.dirty) return result('R3', 'Stopped', 'Merge conflict', 'Integrate main')
    switch (p.ci) {
      case 'red':
        return result('R3', 'Stopped', 'CI failed', 'Check logs')
      case 'pending':
        return result('R3', 'Running', 'CI running', 'Wait for CI')
      case 'green':
        return result('R3', 'Waiting', 'CI passed', 'Merge or confirm acceptance')
      case 'none':
        return result('R3', 'Waiting', 'No checks', 'Confirm acceptance')
      default:
        return result('R3', 'Stopped', 'Fetch failed', 'Refresh')
    }
  }
  if (!reused && p?.state === 'MERGED')
    return result('R3', 'Done', agents.length ? 'Merged, agent terminal open' : 'Merged', 'Clean up')
  if (!reused && p?.state === 'CLOSED') return result('R3', 'Done', 'Closed without merge', 'Review before cleanup')
  const l = e.ledger
  if (l?.closed) return result('R4', 'Done', 'Ledger closed', 'Clean up')
  if (l && now - l.mtime <= (e.freshHours ?? 2) * 3600000) return result('R4', 'Running', l.last)
  if (live)
    return result('R5', 'Stopped', 'Awaiting instructions or report', 'Read last message', live.address)
  if (l)
    return result(
      'R6',
      'Stopped',
      l.last + ' · ' + new Date(l.mtime).toISOString(),
      'Check whether to close or resume'
    )
  if (e.failed) return result('R6', 'Stopped', 'Fetch failed', 'Refresh')
  if (e.unchecked) return result('R6', 'Stopped', 'PR and ledger not checked yet', 'Refresh')
  return result('R6', 'Stopped', 'Unknown · last output ' + age, 'Check history')
}
