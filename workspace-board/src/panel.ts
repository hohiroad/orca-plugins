import { causes, type Row, type Snapshot } from './model.ts'

type Bridge = {
  request: (method: string, input: object) => Promise<any>
  on: (event: string, callback: (board: Snapshot) => void) => unknown
}

const styles = `
:root {
  color-scheme: light dark;
  --fg: var(--orca-foreground, light-dark(#1f1f1f, #e6e6e6));
  --muted: var(--orca-muted-foreground, light-dark(#666, #9a9a9a));
  --card: var(--orca-muted, light-dark(#f0f0f0, #2a2a2a));
  --line: var(--orca-border, light-dark(#0002, #fff2));
  --ask: light-dark(#1a5fb4, #8ab4f8);
  --urgent: light-dark(#9a5b00, #f5b556);
}
html.light { color-scheme: light }
html.dark { color-scheme: dark }
body { margin:0; font:13px/1.5 var(--orca-font-sans, system-ui); color:var(--fg) }
main { padding:12px; overflow-wrap:anywhere }
button { font:inherit; color:inherit; background:none; border:0; padding:0; cursor:pointer; text-align:left }
button:disabled { opacity:.6 }
.top { display:flex; align-items:baseline; gap:6px; margin-bottom:10px }
.top b { font-size:26px; line-height:1 }
.top em { margin-left:auto; font-style:normal; color:var(--muted); font-size:12px }
.top button, footer button { color:var(--muted); font-size:12px; border:1px solid var(--line); border-radius:5px; padding:1px 7px }
article { cursor:pointer; border-radius:6px }
.card { padding:9px 10px; margin-bottom:8px; background:var(--card) }
.card:hover { outline:1px solid var(--line) }
.ask { font-size:12px; font-weight:600; color:var(--ask) }
.urgent .ask { color:var(--urgent) }
.t { display:block; width:100%; font-weight:600; font-size:14px; line-height:1.4 }
p { margin:3px 0 0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; opacity:.85 }
small { display:block; color:var(--muted); font-size:11px; margin-top:2px }
.meta { display:flex; gap:8px; align-items:baseline }
.meta small { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.more { color:var(--muted); font-size:11px; flex:none }
h3 { font-size:12px; color:var(--muted); font-weight:500; margin:16px 0 2px }
.fold { display:flex; gap:8px; width:100%; padding:4px 2px; align-items:baseline; border-radius:4px }
.fold:hover, .item:hover { background:var(--card) }
.fold b { min-width:22px; text-align:right; font-variant-numeric:tabular-nums }
.fold i { margin-left:auto; font-style:normal; color:var(--muted); font-size:12px }
.item { padding:3px 2px 3px 32px }
.item .t { font-size:13px; font-weight:400 }
footer { margin:4px 0; font-size:12px }
footer button { margin-top:4px }
aside { border-left:2px solid var(--urgent); padding-left:6px; margin:6px 0 }
.foot { margin-top:14px }
textarea { width:95%; font:12px var(--orca-font-mono, monospace) }
`

const asks: Partial<Record<Row['cause'], string>> = {
  resume: '再開のしかたを選ぶ（1 か 2）',
  approval: '承認するか決める',
  input: '入力する',
  review: 'マージするか決める',
  'no-checks': '受け入れるか決める',
  instructions: '返事をする',
  'custom-waiting': '確かめる'
}
const urgent = new Set<Row['cause']>(['resume', 'approval', 'input', 'custom-waiting'])
const rank = (row: Row) => (urgent.has(row.cause) ? 0 : row.cause === 'review' || row.cause === 'no-checks' ? 1 : 2)
const quiet = { delegated: 'coordinator が見ている', running: '走っている', cleanup: '片付けてよい', permanent: '常設' }
// Per-row failures start with their row's "machine · workspace · "; anything else is about the whole board.
const aboutRow = (rows: Row[]) => (failure: string) =>
  rows.some((row) => failure.startsWith(row.machine + ' · ' + row.name + ' · '))

export function mount(root: HTMLElement, doc: Document, plugin: Bridge, clipboard?: Clipboard) {
  let current: Snapshot | undefined
  const expanded = new Set<string>()
  const details = new Set<string>()
  let feedbackByRow = new Map<string, HTMLDivElement>()
  const element = <T extends keyof HTMLElementTagNameMap>(tag: T, text = '', className = '') => {
    const el = doc.createElement(tag)
    el.textContent = text
    if (className) el.className = className
    return el
  }
  function button(text: string, action: () => unknown, className = '') {
    const b = element('button', text, className)
    b.onclick = action
    return b
  }
  function legacyCopy(field: HTMLTextAreaElement): boolean {
    try {
      field.select()
      return doc.execCommand('copy')
    } catch {
      return false
    }
  }
  function render(board: Snapshot) {
    if (current && current.workerId === board.workerId && board.generation < current.generation) return
    const previous = current?.workerId === board.workerId ? feedbackByRow : undefined
    if (!previous) {
      expanded.clear()
      details.clear()
    }
    const keys = new Set(board.rows.map((row) => row.key))
    for (const key of details) if (!keys.has(key)) details.delete(key)
    feedbackByRow = new Map()
    const active = doc.activeElement
    current = board
    const machineName = (name: string) => (name === 'local' ? 'この機械' : name)
    const local = (text: string) => text.replace(/^local · /, 'この機械 · ')
    const message = element('div')
    message.role = 'status'
    const refresh = button('更新', async () => {
      refresh.disabled = true
      try {
        const result = await plugin.request('board.refresh', {})
        if (result.refreshing) message.textContent = '更新中…'
        else render(await plugin.request('board.get', {}))
      } catch {
        message.textContent = '更新できませんでした'
        refresh.disabled = false
      }
    })
    refresh.disabled = board.refreshing
    function fold(key: string, count: number, label: string, hint = '') {
      const control = button('', () => {
        if (!expanded.delete(key)) expanded.add(key)
        render(board)
      }, 'fold')
      control.ariaExpanded = String(expanded.has(key))
      control.append(element('b', String(count)), element('span', label), element('i', hint))
      root.append(control)
      return expanded.has(key)
    }

    const yours = board.rows.filter((row) => row.group === 'yours').sort((a, b) => rank(a) - rank(b))
    const ofRow = aboutRow(board.rows)
    const whole = board.failures.filter((f) => !ofRow(f))
    const perRow = board.failures.filter(ofRow)
    const top = element('div', '', 'top')
    if (board.collectedAt === null || (!board.rows.length && whole.length)) {
      top.append(element('span', board.refreshing ? '読み込み中…' : 'まだ読めていません'))
    } else top.append(element('b', String(yours.length)), element('span', whole.length ? '件があなた待ち（読めた範囲）' : '件があなた待ち'))
    const stamp = board.collectedAt === null ? '' : new Date(board.collectedAt).toTimeString().slice(0, 5)
    top.append(element('em', stamp + (board.refreshing ? ' 更新中…' : '')), refresh)
    root.replaceChildren(element('style', styles), top, message)
    for (const failure of whole) root.append(element('aside', local(failure)))

    function showRow(row: Row, card: boolean) {
      const item = element('article', '', card ? 'card' + (urgent.has(row.cause) ? ' urgent' : '') : 'item')
      const identity = JSON.stringify([row.key, row.machine, row.name, row.copyText])
      const feedback = previous?.get(identity) ?? element('div')
      feedbackByRow.set(identity, feedback)
      feedback.role = 'status'
      async function jump() {
        try {
          const result = await plugin.request('board.jump', {
            workerId: board.workerId,
            key: row.key,
            generation: board.generation
          })
          feedback.textContent = result.message
        } catch {
          feedback.textContent = 'ワークスペースを開けませんでした'
        }
      }
      item.onclick = (event) => {
        if ((event.target as HTMLElement).closest('button,textarea')) return
        void jump()
      }
      const open = details.has(row.key)
      const detail = button(open ? '詳細を閉じる' : '詳細', () => {
        if (!details.delete(row.key)) details.add(row.key)
        render(board)
      }, 'more')
      detail.ariaExpanded = String(open)
      const title = row.title ?? row.name
      const sub = [
        row.title ? row.name : '',
        row.machine === 'local' ? '' : machineName(row.machine),
        row.group === 'cleanup' || row.group === 'permanent' ? causes[row.cause][1] : ''
      ].filter(Boolean).join(' · ')
      const meta = element('div', '', 'meta')
      const subline = element('small', sub)
      subline.title = sub
      meta.append(subline, detail)
      if (card) item.append(element('div', asks[row.cause] ?? row.next, 'ask'))
      item.append(button(title, jump, 't'))
      if (card && row.lastAssistantMessage) {
        const text = element('p', row.lastAssistantMessage)
        text.title = row.lastAssistantMessage
        item.append(text)
      }
      item.append(meta)
      root.append(item)
      if (!open) {
        if (feedback.querySelector('textarea')) feedback.replaceChildren()
        item.append(feedback)
        return
      }
      const footer = element('footer')
      footer.append(
        element('span', row.reason + ' · ' + row.next),
        element('small', '端末 · ' + row.terminal + '   PR · ' + row.pr + '   最終出力 · ' + row.age)
      )
      const command = row.copyText
      if (command) {
        const copy = button('コピー', async () => {
          feedback.replaceChildren()
          try {
            if (!clipboard) throw Error('Unavailable')
            await clipboard.writeText(command)
            feedback.textContent = 'コピーしました'
            return
          } catch {
            const field = element('textarea')
            field.value = command
            field.readOnly = true
            field.style.cssText = 'position:fixed;left:-10000px'
            feedback.append(field)
            if (legacyCopy(field)) {
              field.remove()
              feedback.textContent = 'コピーしました'
              return
            }
            field.style.cssText = ''
            feedback.append(element('small', '⌘C / Ctrl+C でコピー'))
            field.select()
          }
        })
        copy.title = command
        footer.append(copy)
      }
      item.append(footer, feedback)
    }

    if (board.collectedAt !== null && board.rows.length && !yours.length)
      root.append(element('small', whole.length ? '読めた範囲には、あなた待ちの workspace はありません' : 'あなた待ちの workspace はありません'))
    for (const row of yours) showRow(row, true)

    const stopped = new Map<Row['cause'], Row[]>()
    for (const row of board.rows.filter((r) => r.group === 'stopped')) stopped.set(row.cause, [...(stopped.get(row.cause) ?? []), row])
    if (stopped.size) root.append(element('h3', '止まっている'))
    for (const [cause, list] of [...stopped].sort((a, b) => b[1].length - a[1].length)) {
      const hint = list.every((row) => row.next === list[0].next) ? list[0].next : ''
      if (fold(cause, list.length, causes[cause][1], hint)) for (const row of list) showRow(row, false)
    }

    const rest = (Object.keys(quiet) as (keyof typeof quiet)[]).map((group) => [group, board.rows.filter((r) => r.group === group)] as const)
    if (rest.some(([, list]) => list.length)) root.append(element('h3', '見なくてよい'))
    for (const [group, list] of rest) {
      if (list.length && fold(group, list.length, quiet[group])) for (const row of list) showRow(row, false)
    }

    const foot = element('div', '', 'foot')
    root.append(foot)
    if (perRow.length && fold('failures', perRow.length, '読めなかったもの'))
      for (const failure of perRow) root.append(element('small', local(failure)))
    for (const note of board.notes) root.append(element('small', local(note)))
    if (board.machines.length > 1) {
      const totals = board.machines
        .map((machine) => machineName(machine) + ' ' + board.rows.filter((r) => r.machine === machine).length)
        .join(' · ')
      root.append(element('small', totals))
    }
    if (active?.tagName === 'TEXTAREA' && root.contains(active)) {
      const field = active as HTMLTextAreaElement
      field.focus({ preventScroll: true })
      field.select()
    }
  }
  plugin.on('board.changed', render)
  void plugin.request('board.get', {}).then(render, () => {
    if (!current) root.append(element('aside', 'パネルを開き直してください。'))
  })
}

if (typeof document !== 'undefined' && typeof orca !== 'undefined') {
  const root = document.createElement('main')
  document.body.append(root)
  mount(root, document, orca.plugin as unknown as Bridge, navigator.clipboard)
}
