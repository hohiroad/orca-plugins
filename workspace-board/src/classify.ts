import type { Agent, Cause, Decision, Evidence, Pattern, State } from './model.ts'
import { causes, clean } from './model.ts'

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

const screens: (Pattern & { cause: Cause })[] = [
  { regex: /Resume from summary/i, state: 'Waiting', cause: 'resume', next: '1 か 2 を選ぶ', reason: causes.resume[1] },
  {
    regex: /Do you want to\b|❯\s*1\.\s*Yes/i,
    state: 'Waiting', cause: 'approval', reason: causes.approval[1], next: '承認内容を確認'
  },
  {
    regex: /rate-limit-options|usage limit|hit your (weekly )?limit|weekly limit|limit reached/i,
    state: 'Stopped', cause: 'usage-limit', reason: causes['usage-limit'][1], next: 'アカウントを替えて再開'
  },
  {
    regex: /Continuing shortly/i,
    state: 'Stopped', cause: 'five-hour', reason: causes['five-hour'][1], next: '枠の回復を待つ'
  }
]

// Claude Code marks what the agent says, and each tool call, with ⏺ at the start of a line.
// A call puts its arguments in parentheses right after the tool name, an MCP call reads "server - tool (MCP)",
// and a folded group of calls ends with the "(ctrl+o to expand)" hint.
const callHead = /^⏺ (?:[\w-]+(?=\()|[\w.-]+ - [\w.-]+ \(MCP\))/

// The arguments of a call either close at the end of the line or are still open because the call wraps.
// Parentheses inside quoted strings or escaped with a backslash do not count; as in the shell, a backslash
// escapes nothing inside single quotes.
// An apostrophe between two letters (user's) opens no string unless a quote that is not between letters
// closes it later on the line, as in grep -e'foo)'.
const inWord = (s: string, i: number) => /^\p{L}'\p{L}$/u.test(s.slice(i - 1, i + 2))
function opensQuote(s: string, i: number) {
  if (!inWord(s, i)) return true
  for (let j = i + 1; j < s.length; j++) if (s[j] === "'" && !inWord(s, j)) return true
  return false
}

function argumentsFillLine(rest: string) {
  if (!rest) return true
  if (rest[0] !== '(') return false
  let depth = 0
  let quote = ''
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i]
    if (c === '\\' && quote !== "'") i++
    else if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === '`' || (c === "'" && opensQuote(rest, i))) quote = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i === rest.length - 1
  }
  return true
}

function toolCall(line: string) {
  if (line.endsWith('(ctrl+o to expand)')) return true
  const head = callHead.exec(line)
  return !!head && argumentsFillLine(line.slice(head[0].length))
}
const blockEnd = /^[⎿✻❯─✳·⏺]/
const ascii = /[\x21-\x7e]/

export function lastWords(tail: string[]) {
  const lines = tail.map((line) => line.trim())
  let start = -1
  for (let i = lines.length - 1; i >= 0 && start < 0; i--)
    if (lines[i].startsWith('⏺ ') && !toolCall(lines[i])) start = i
  if (start < 0) return undefined
  let text = lines[start].slice(2)
  let paragraph = text
  for (const line of lines.slice(start + 1)) {
    if (blockEnd.test(line)) break
    if (!line) {
      paragraph = ''
      continue
    }
    paragraph += (ascii.test(paragraph.at(-1) ?? '') && ascii.test(line[0]) ? ' ' : '') + line
    text = paragraph
  }
  return text
}

const briefLimit = 160
export function brief(text: string) {
  const plain = text.replace(/\*\*|`/g, '').replace(/\bterm_[\w-]+(?:\.[\w-]+)*/g, '端末').replace(/\s+/g, ' ').trim()
  const two = plain.split(/(?<=[。！？])|(?<=[.!?])\s+/).slice(0, 2).join(plain.includes('。') ? '' : ' ')
  return two.length > briefLimit ? two.slice(0, briefLimit - 1) + '…' : two
}

const isWorking = (a: Agent) => a.state === 'working' || a.program === 'working'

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
  const working = agents.find(isWorking)
  const waiting = agents.find((a) => [a.state, a.program].some((s) => s === 'blocked' || s === 'waiting'))
  const live = agents.find((a) => a.status === 'running')
  const p = e.pr
  const reused = p?.endedAt != null && e.lastOutput != null && e.lastOutput - p.endedAt > branchReuseGraceMs
  const idle = agents[0]?.state === 'done' ? '完了' : agents[0]?.state === 'idle' ? '待機中' : '—'
  let terminal = working ? '作業中' : waiting ? '入力待ち' : live ? '起動中' : idle
  const pr = p
    ? '#' + p.number + ' ' + { OPEN: 'オープン', MERGED: 'マージ済み', CLOSED: '終了' }[p.state] +
      (reused ? '（最新の出力より前）' : '') +
      (p.draft ? ' 下書き' : '') +
      (p.ci === 'failed' ? '（取得失敗）' : '')
    : e.prFailed ? '取得失敗' : e.truncated ? '直近300件に該当なし' : e.unchecked ? '未確認' : '—'
  const age = e.lastOutput == null ? '—' : Math.max(0, Math.floor((now - e.lastOutput) / 60000)) + '分前'
  let selected = waiting ?? live ?? e.agents[0]
  function result(rule: string, state: State, cause: Cause, next: string, reason: string = causes[cause][1]): Decision {
    const copyText =
      state === 'Done' && !e.missing
        ? cleanupCommand(e.cleanup, e.name)
        : rule === 'R3' && p?.state === 'OPEN' && p.ci !== 'failed'
          ? 'gh pr view ' + p.number + ' --repo ' + p.slug + ' --web'
          : undefined
    const group = causes[cause][0]
    const words =
      group === 'yours' &&
      (selected?.lastAssistantMessage ||
        e.firstAssistantMessage ||
        lastWords(selected?.tail ?? []) ||
        agents.map((a) => lastWords(a.tail)).find(Boolean))
    const lastAssistantMessage = words ? brief(words) : undefined
    return {
      rule, state, group, cause, reason, next, terminal, pr, age,
      target: selected?.address,
      ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
      ...(copyText ? { copyText } : {})
    }
  }
  let match: Decision | undefined
  const patterns: (Pattern & { cause?: Cause })[] = [...screens, ...(e.patterns ?? [])]
  for (const pattern of patterns) {
    const cause = pattern.cause ?? (pattern.state === 'Waiting' ? 'custom-waiting' : 'custom-stopped')
    const index = texts.findIndex((text, i) => {
      if (pattern.state === 'Stopped' && isWorking(agents[i])) return false
      return pattern.regex.test(text) ||
        (cause === 'usage-limit' && [...text.matchAll(/\b7d\s+(\d+)%/g)].at(-1)?.[1] === '100')
    })
    if (index < 0) continue
    selected = agents[index]
    terminal = pattern.reason
    match = result('R1', pattern.state, cause, pattern.next, pattern.reason)
    break
  }
  if (e.main) return result('R0', 'Permanent', 'main', '常設のままにする')
  if (!e.environment && e.missing)
    return result('R0', 'Done', 'folder-missing', 'Orca の一覧から削除', 'フォルダが消えて Orca にだけ残っています')
  if (match) return match
  if (working) return result('R2', 'Running', 'working', '完了を待つ')
  if (waiting) return result('R2', 'Waiting', 'input', '端末を確認', 'Orca で入力待ち')
  if (p?.state === 'OPEN') {
    if (p.billing) return result('R3', 'Stopped', 'billing', '支払いを確認して再試行')
    if (p.dirty) {
      const base = p.baseRefName ? clean(p.baseRefName) : ''
      const target = base ? base + ' ' : 'マージ先'
      return result('R3', 'Stopped', 'conflict', target + 'を取り込む', target + 'と衝突')
    }
    switch (p.ci) {
      case 'red':
        return result('R3', 'Stopped', 'ci-failed', 'ログを確認')
      case 'pending':
        return result('R3', 'Running', 'ci-running', 'CI を待つ')
      case 'green':
        return result('R3', 'Waiting', 'review', 'マージか受け入れを確認')
      case 'none':
        return result('R3', 'Waiting', 'no-checks', '受け入れを確認')
      default:
        return result('R3', 'Stopped', 'fetch-failed', '更新')
    }
  }
  // Without a readable last output time a reused branch cannot be told apart, so it must not become a cleanup candidate.
  if (e.outputUnknown && (p?.state === 'MERGED' || p?.state === 'CLOSED')) return result('R3', 'Stopped', 'fetch-failed', '更新')
  if (!reused && p?.state === 'MERGED')
    return result('R3', 'Done', 'merged', '片付ける', agents.length ? 'マージ済み・端末あり' : undefined)
  if (!reused && p?.state === 'CLOSED') return result('R3', 'Done', 'closed', '中身を確認して片付ける')
  if (reused) return result('R3', 'Stopped', 'after-merge', '続きか片付けかを確かめる')
  if (e.prFailed) return result('R3', 'Stopped', 'fetch-failed', '更新')
  const l = e.ledger
  if (l?.closed) return result('R4', 'Done', 'ledger-closed', '片付ける')
  if (l && now - l.mtime <= (e.freshHours ?? 2) * 3600000)
    return result('R4', 'Running', 'ledger-fresh', '完了を待つ', l.last)
  if (live) return result('R5', 'Stopped', 'instructions', '最後の発言を確認')
  if (l) return result('R6', 'Stopped', 'ledger-old', '終了か再開を確認', l.last + ' · ' + new Date(l.mtime).toISOString())
  if (e.failed) return result('R6', 'Stopped', 'fetch-failed', '更新')
  if (e.unchecked) return result('R6', 'Stopped', 'unchecked', '更新', 'PR と台帳は未確認')
  return result('R6', 'Stopped', 'unknown', '履歴を確認', '理由不明・最終出力 ' + age)
}
