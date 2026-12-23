import type { NoteLevel } from '../protocol.ts'
import { NOTE_MARKER_PREFIX } from './parser.ts'

export type AgentKind = 'Claude' | 'Codex' | 'Gemini'

/** What an agent needs from a person, as read from its screen. */
export type AgentNeed =
  | { kind: 'permission'; action: string; target?: string; asked: string }
  | { kind: 'limit'; limit: 'weekly' | 'other'; until?: string; restart: boolean }
  /** A menu is open, but not one of the known questions. */
  | { kind: 'choice'; asked?: string }
// `asked` is the question as it stands on the screen, because the alert's own words do not always tell
// two requests apart. It is only compared, never shown or stored.

export type ScreenReading = AgentNeed | { kind: 'working' } | { kind: 'signing-in' } | { kind: 'unknown' }

interface Row {
  text: string
  /** The column its text ends at. */
  end: number
  /** The width of the widest line of the screen, which is the terminal's when a line is drawn across it. */
  width: number
  /** A line drawn across the screen: it separates one dialog from what is above it. */
  rule: boolean
}

const SCREEN_ROWS = 80
const LIMIT_NOTICE_ROWS = 15
const MENU_ROWS = 25
const MAX_TARGET_LEN = 160

// Box drawing, block elements, braille spinners and the corner Claude Code puts before a tool result.
const DRAWING = /[\u2500-\u259f\u2800-\u28ff\u23bf]/g
const RULE = /^\s*[\u2500-\u259f]{3,}/

/** Only the full form of a hint: a command can start with the name of a key. */
const HINT = /^\(?(?:tip: |[↑↓](?:\/[↑↓])?\s|(?:esc|(?:press )?enter|tab|ctrl\+\w|shift\+tab) to |\? for )/i
const PERMISSION =
  /^(?:allow access to this (?:file|folder|directory)|do you want to (?:proceed|(?:make|create|overwrite|edit|write|delete)\b.*|allow claude to fetch this content)|would you like to (?:run the following command|make the following edits?))\?/i
const LIMIT_NOTICE = /^\W*you(?:['’]ve| have) (?:hit|reached) your ([\w-]+ )?limit\b/i
/** When a limit ends, in the words of Claude Code ("resets", "automatically at") and of Codex ("try again at"). */
const HOUR = String.raw`\d{1,2}(?::\d\d(?:\s*[ap]\.?m\b)?|\s*[ap]\.?m\b)`
const DAY =
  String.raw`(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?` +
  String.raw`|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?)\b`
const LIMIT_END = new RegExp(String.raw`\b(?:resets?(?: at)?|(?:automatically|try again) at) (${DAY}(?:,?(?: at)? ${HOUR})?|${HOUR})`, 'gi')
const LIMIT_MENU = /^[❯›>]?\s*\d+\.\s*switch to usage credits/i
const SIGNING_IN = /\bnot signed in\b|^\W*signing in\b/i
const WORKING = /\bworking \(|\besc to interrupt\b/i

/** One option of a numbered menu; the sign marks where the cursor is. */
const OPTION = /^[❯›>]?\s*\d+\.\s/
const OPTION_AT_CURSOR = /^[❯›>]\s*\d+\.\s/
/** The mark Claude Code and Codex put before what they say or do. */
const REPLY = /^[⏺●•]\s/
const FIRST_OPTION = /^[❯›>]?\s*1\.\s/
/** The input box: a prompt sign with nothing after it, or with text that is not a numbered option. */
const INPUT_BOX = /^[❯›>](?:\s*$|\s+(?!\d+\.\s))/
const MENU_CURSOR = /^(?:[❯›>]\s*\d+\.\s|❯\s*\S)/
const MENU_HINT = /\b(?:enter to (?:confirm|select)|esc to cancel)\b/i

function toRows(lines: readonly string[]): Row[] {
  const shown = lines.map((line) => line.trimEnd())
  const width = shown.reduce((max, line) => Math.max(max, line.length), 0)
  const rows = shown.map((line) => {
    const plain = line.replace(DRAWING, ' ').trimEnd()
    return { text: plain.replace(/\s+/g, ' ').trim(), end: plain.length, width, rule: RULE.test(line) }
  })
  while (rows.length > 0 && !rows[rows.length - 1].text) rows.pop()
  return rows.slice(-SCREEN_ROWS)
}

function cleanTarget(text: string | undefined): string | undefined {
  const target = text?.trim()
  if (!target || HINT.test(target)) return undefined
  return target.length > MAX_TARGET_LEN ? `${target.slice(0, MAX_TARGET_LEN - 1)}…` : target
}

const PATH_AT_END = /(?:^|[\s"'`(])((?:~|…|\.{1,2})?\/\S*)$/

/** The path that ends just above row `end`; a narrow terminal breaks a long one over several rows. */
function pathAbove(rows: readonly Row[], end: number): string | undefined {
  let tail = ''
  while (end > 0 && !rows[end - 1].text && !rows[end - 1].rule) end -= 1
  for (let i = end - 1; i >= 0 && i >= end - 8; i -= 1) {
    const { text, rule } = rows[i]
    if (!text || rule) return undefined
    // Two short rows are two things, not one path.
    if (tail && !breaksInto(rows[i], rows[i + 1])) return undefined
    const start = PATH_AT_END.exec(text)
    if (start) {
      // A row broken right before a slash looks like a path of its own; the row above it tells.
      const above = i > 0 && !rows[i - 1].rule ? rows[i - 1] : undefined
      const continues = start[1] === text && above && PATH_AT_END.test(above.text) && breaksInto(above, rows[i])
      if (!continues) {
        const path = start[1] + tail
        return path.endsWith(')') && !path.includes('(') ? path.slice(0, -1) : path
      }
    } else if (/\s/.test(text)) return undefined
    tail = text + tail
  }
  return undefined
}

/** Whether the text of `row` goes on in `next`: the next word would not have fitted, frame and margin included. */
function breaksInto(row: Row, next: Row): boolean {
  return row.end + next.text.split(' ', 1)[0].length > row.width - 4
}

/** The path under a heading, joined when it is broken over rows. */
function pathUnder(block: readonly Row[]): string | undefined {
  if (block.length === 0) return undefined
  let target = block[0].text
  for (let i = 1; i < block.length && breaksInto(block[i - 1], block[i]); i += 1) {
    if (/\s/.test(target + block[i].text)) return `${target}…`
    target += block[i].text
  }
  return target
}

/**
 * The rows of a command as they stand, because the screen does not tell a broken row from a new line or
 * from the description below the command. "…" says that the terminal shows more.
 */
function commandRows(rows: readonly Row[]): string | undefined {
  const shown = rows.filter((row) => row.text && !row.rule && !APPROVAL_NOTE.test(row.text)).map((row) => row.text)
  const texts = shown.filter((text) => !HINT.test(text)).slice(0, 2)
  if (texts.length === 0) return undefined
  return texts.join(' ⏎ ') + (shown.length > texts.length ? '…' : '')
}

/** The dialog above a question: its heading, and what it names under the heading. */
function dialogAbove(rows: readonly Row[], question: number): { top: number; heading: string; first?: string } | null {
  let top = question - 1
  while (top >= 0 && !rows[top].rule) top -= 1
  // An edit shows its diff between two more rules, so the heading can be above the nearest one.
  for (let tries = 0; top >= 0 && tries < 3; tries += 1) {
    const inside = rows.slice(top + 1, question)
    const heading = inside.findIndex((row) => row.text && !row.rule)
    if (heading >= 0 && actionOf(inside[heading].text)) {
      const under = inside.slice(heading + 1)
      if (!NAMES_FILE.test(inside[heading].text)) return { top, heading: inside[heading].text, first: commandRows(under) }
      const block = under.slice(Math.max(0, under.findIndex((row) => row.text && !row.rule)))
      const end = block.findIndex((row) => !row.text || row.rule)
      return { top, heading: inside[heading].text, first: pathUnder(end < 0 ? block : block.slice(0, end)) }
    }
    top -= 1
    while (top >= 0 && !rows[top].rule) top -= 1
  }
  return null
}

const NAMES_FILE = /^(?:read|search|list|edit|create|write|overwrite|update|delete)\b/i
const APPROVAL_NOTE = /^this command requires approval\.?$/i

function actionOf(heading: string): string | undefined {
  if (/^(?:bash|shell|powershell) command\b/i.test(heading)) return 'コマンドの実行'
  if (/^(?:read|search|list) (?:file|files|directory)\b/i.test(heading)) return 'ファイルの読み取り'
  if (/^(?:edit|create|write|overwrite|update|delete) (?:file|notebook)\b/i.test(heading)) return 'ファイルの書き込み'
  if (/^fetch\b/i.test(heading)) return 'Web ページの読み取り'
  if (/^tool use\b/i.test(heading)) return 'ツールの実行'
  return undefined
}

/** The command Codex shows after `$`, which goes on down to the options. */
function commandBelow(rows: readonly Row[], question: number): string | undefined {
  const start = rows.findIndex((row, i) => i > question && /^\$\s+\S/.test(row.text))
  if (start < 0) return undefined
  const length = rows.slice(start).findIndex((row) => FIRST_OPTION.test(row.text))
  return commandRows(rows.slice(start, length < 0 ? undefined : start + length))?.replace(/^\$\s+/, '')
}

/** The question as it stands on the screen, without the cursor a person moves over its options. */
function askedAt(rows: readonly Row[], from: number, to: number): string {
  return rows
    .slice(Math.max(0, from), to + 1)
    .map((row) => row.text.replace(/^[❯›>]\s*/, ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * The first row of the question above `at`: up to the line that frames it or, without one, the nearest
 * paragraph. Rows further up are not a part of it and can change while it stands.
 */
function questionTop(rows: readonly Row[], at: number): number {
  for (let i = at - 1; i >= 0 && i >= at - MENU_ROWS; i -= 1) if (rows[i].rule) return i
  let top = at
  while (top > 0 && !rows[top - 1].text) top -= 1
  while (top > 0 && rows[top - 1].text) top -= 1
  return top
}

function readPermission(rows: readonly Row[], at: number): ScreenReading {
  const question = PERMISSION.exec(rows[at].text)?.[0] ?? ''
  const sameRow = FIRST_OPTION.test(rows[at].text.slice(question.length).trim())
  const below = rows.slice(at + 1)
  // An answered question stays in the scrollback; the open one has its options, and no input box.
  if (!sameRow && !below.some((row) => FIRST_OPTION.test(row.text))) return { kind: 'unknown' }
  // Above the last option, a row that starts with ">" is a part of the command being asked about.
  let lastOption = at
  for (let i = at + 1; i < rows.length; i += 1) if (OPTION.test(rows[i].text)) lastOption = i
  if (inputBoxBelow(rows, lastOption)) return { kind: 'unknown' }

  const dialog = dialogAbove(rows, at)
  const need = (action: string, target?: string, from = dialog?.top ?? questionTop(rows, at)): ScreenReading => {
    const cleaned = cleanTarget(target)
    return { kind: 'permission', action, ...(cleaned ? { target: cleaned } : {}), asked: askedAt(rows, from, lastOption) }
  }
  if (/^allow access/i.test(question)) {
    const path = pathAbove(rows, at)
    return need('ファイルの読み書き', path, path ? at : undefined)
  }
  if (/^would you like to run/i.test(question)) return need('コマンドの実行', commandBelow(rows, at), at)
  // Codex shows the edit above its question, without a frame.
  if (/^would you like to make/i.test(question)) return need('ファイルの書き込み', undefined, at - MENU_ROWS)

  const named = /^do you want to (?:make this edit to|create|overwrite|edit|write|delete) (.+)\?$/i.exec(question)?.[1]
  if (named) {
    const shown = dialog?.first
    return need('ファイルの書き込み', shown && (shown.endsWith(named) || shown.endsWith('…')) ? shown : named)
  }
  if (/^do you want to make/i.test(question)) return need('ファイルの書き込み', dialog?.first)
  return need((dialog && actionOf(dialog.heading)) ?? '操作の実行', dialog?.first)
}

/** Whether the row stands between a question and its first option, where Codex shows the command it asks about. */
function partOfCommand(rows: readonly Row[], at: number): boolean {
  for (let i = at; i > 0 && !FIRST_OPTION.test(rows[i].text); i -= 1) {
    if (PERMISSION.test(rows[i - 1].text)) return rows.slice(at).some((row) => FIRST_OPTION.test(row.text))
  }
  return false
}

function inputBoxBelow(rows: readonly Row[], at: number): boolean {
  return rows.slice(at + 1).some((row) => INPUT_BOX.test(row.text))
}

function readLimit(rows: readonly Row[], at: number): ScreenReading {
  const menu = LIMIT_MENU.test(rows[at].text)
  if (menu && inputBoxBelow(rows, at)) return { kind: 'unknown' }
  if (!menu && rows.slice(at + 1).filter((row) => row.text).length > LIMIT_NOTICE_ROWS) return { kind: 'unknown' }
  // The agent has answered since: the limit is over.
  if (!menu && rows.slice(at + 1).some((row) => REPLY.test(row.text))) return { kind: 'unknown' }

  const near = rows.slice(Math.max(0, at - LIMIT_NOTICE_ROWS)).map((row) => row.text)
  const notice = near.map((text) => LIMIT_NOTICE.exec(text)).filter((match) => match !== null).pop()
  const which = notice?.[1]?.trim().toLowerCase()
  // The sentence can be broken over rows anywhere.
  const until = [...near.join(' ').replace(/\s+/g, ' ').matchAll(LIMIT_END)].pop()?.[1]
  return {
    kind: 'limit',
    // The menu alone is the one Claude Code opens at the weekly limit.
    limit: !notice || which === 'weekly' ? 'weekly' : 'other',
    ...(until ? { until } : {}),
    // "Usage limit" is how Codex words it, and Codex has no /restart.
    restart: which !== 'usage'
  }
}

/**
 * Tells what the agent on this screen needs. The newest clue decides: what is above it is scrollback.
 */
export function readAgentScreen(lines: readonly string[]): ScreenReading {
  const rows = toRows(lines)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const { text } = rows[i]
    // A note marker carries words for a person, not the state of the screen.
    if (partOfCommand(rows, i) || text.includes(NOTE_MARKER_PREFIX)) continue
    if (WORKING.test(text)) return { kind: 'working' }
    if (PERMISSION.test(text)) return readPermission(rows, i)
    if (LIMIT_MENU.test(text) || LIMIT_NOTICE.test(text)) return readLimit(rows, i)
    // With an input box below, these words are what the agent or a person wrote earlier.
    if (inputBoxBelow(rows, i)) continue
    if (SIGNING_IN.test(text)) return { kind: 'signing-in' }
    const hint = MENU_HINT.test(text)
    // Some menus, such as the approval of a plan, show no hint.
    if (hint || (OPTION_AT_CURSOR.test(text) && [rows[i - 1], rows[i + 1]].some((row) => row && OPTION.test(row.text)))) {
      const from = Math.max(0, i - MENU_ROWS)
      const above = rows.slice(from, i)
      // A known question belongs to this menu only when no other menu starts below it.
      const known = rows.slice(from).some((row, at, shown) => {
        const menusBelow = shown.slice(at + 1).filter((below) => FIRST_OPTION.test(below.text)).length
        return (PERMISSION.test(row.text) && menusBelow <= 1) || (LIMIT_MENU.test(row.text) && menusBelow === 0)
      })
      if (!known && (!hint || above.some((row) => MENU_CURSOR.test(row.text)))) {
        let end = i
        for (let j = i + 1; j < rows.length; j += 1) if (OPTION.test(rows[j].text)) end = j
        let first = end
        while (first > from && !(first <= i && FIRST_OPTION.test(rows[first].text))) first -= 1
        if (first === from && !FIRST_OPTION.test(rows[from].text)) {
          first = rows.findIndex((row, at) => at >= from && MENU_CURSOR.test(row.text))
        }
        return { kind: 'choice', asked: askedAt(rows, questionTop(rows, first), end) }
      }
    }
  }
  return { kind: 'unknown' }
}

export function agentKindOf(agent: string | null | undefined, lines: readonly string[] = []): AgentKind | undefined {
  const name = agent?.toLowerCase() ?? ''
  if (name.includes('claude')) return 'Claude'
  if (name.includes('codex')) return 'Codex'
  if (name.includes('gemini') || name.includes('antigravity')) return 'Gemini'
  if (name) return undefined
  const screen = lines.slice(-SCREEN_ROWS).join('\n')
  if (/Antigravity CLI|· Gemini /.test(screen)) return 'Gemini'
  if (/\bGPT-\d|tell Codex|Ask Codex/.test(screen)) return 'Codex'
  if (/Claude Code|auto mode on \(shift\+tab|· ctx \d+%/.test(screen)) return 'Claude'
  return undefined
}

/** A title Orca or a tool gave the terminal, which tells a person nothing about the work in it. */
const DEFAULT_TITLE = /^(?:terminal(?: \d+)?|worker-task_\S*|agent|claude(?: code)?|codex|gemini|antigravity|zsh|bash|fish|sh|node)$/i

/** The sign or spinner an agent puts before its title. */
const TITLE_SIGN = /^\s*[·*\u2700-\u27bf\u2800-\u28ff]\s+/

export interface AlertPlace {
  title?: string
  workspaceName?: string
  agent?: AgentKind
}

export interface AlertText {
  title: string
  body: string
  level: NoteLevel
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Words an automatic alert for a person. Of the screen, only the target of a permission is quoted. */
export function describeAlert(
  need: AgentNeed | { kind: 'login' } | { kind: 'done' },
  place: AlertPlace,
  state: 'blocked' | 'waiting' | 'done'
): AlertText {
  const terminal = place.title?.replace(TITLE_SIGN, '').replace(/\s+/g, ' ').trim() ?? ''
  const agent = place.agent ?? 'エージェント'
  const workspace = place.workspaceName ? clip(place.workspaceName, 60) : ''
  const named = terminal !== '' && !DEFAULT_TITLE.test(terminal) && terminal !== place.workspaceName
  const who = named ? clip(terminal, 80) : workspace ? `${workspace} の ${agent}` : agent
  const alert = (label: string, body: string, level: NoteLevel): AlertText => ({ title: `${who}: ${label}`, body, level })

  switch (need.kind) {
    case 'permission':
      return alert(
        `${need.action}の許可待ち`,
        need.target
          ? `${need.action}の許可を求めている: ${need.target}`
          : `${need.action}の許可を求めている。対象は端末で確かめて`,
        'blocker'
      )
    case 'limit': {
      const label = need.limit === 'weekly' ? '週の上限' : '利用の上限'
      const until = need.until ? `（${need.until} に戻る）` : ''
      const next = need.restart ? '。/restart で別のアカウントへ' : ''
      return alert(`${label}で止まった`, `${label}で止まった${until}${next}`, 'blocker')
    }
    case 'login':
      return alert('ログイン待ち', 'ログインが要る', 'blocker')
    case 'choice': {
      const name = named ? clip(terminal, 80) : agent
      return alert(
        '止まっている',
        `${workspace ? `${workspace} の ` : ''}${name} が止まっている。端末を見て`,
        state === 'blocked' ? 'blocker' : 'warn'
      )
    }
    case 'done':
      return alert('作業が終わった', `${who} の作業が終わった`, 'done')
  }
}
