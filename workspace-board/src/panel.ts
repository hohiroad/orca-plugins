import { causes, type Row, type Snapshot } from './model.ts'

type Bridge = {
  request: (method: string, input: object) => Promise<any>
  on: (event: string, callback: (board: Snapshot) => void) => unknown
}

const styles = `
body { margin:0; font:13px/1.45 system-ui; color:var(--orca-foreground,inherit); }
main { padding:10px; overflow-wrap:anywhere }
header, footer { display:flex; gap:6px; align-items:center; flex-wrap:wrap }
button { color:inherit; background:transparent; border:1px solid #8886; border-radius:5px; padding:4px 8px; cursor:pointer; font:inherit }
button:hover,article:hover { background:#8882 }
button:disabled { opacity:.6 }
small { display:block; opacity:.8; font-size:11px; margin:4px 0 }
h2 { margin:12px 0 2px; font-size:13px; border-bottom:1px solid #8885 }
h2 button, .cause { width:100%; text-align:left; border:none; font-weight:600 }
button[aria-expanded]::before { content:'▸ '; opacity:.65 }
button[aria-expanded=true]::before { content:'▾ ' }
.cause { padding-left:16px; font-weight:400 }
article { padding:4px 0; border-bottom:1px solid #8883; cursor:pointer }
.line { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,.55fr) minmax(0,1.25fr) auto; gap:5px; align-items:center }
.line > *, p, .machines { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.line button { padding:2px 4px; font-size:11px }
.line button:first-child { border:none; font-size:13px; font-weight:600; text-align:left }
p { margin:0 4px; opacity:.85; font-size:12px }
footer { margin:5px 4px; font-size:12px }
textarea { width:95%; font:12px monospace }
aside { border-left:2px solid #cd9131; padding-left:6px; margin:6px 0 }
`

export function mount(root: HTMLElement, doc: Document, plugin: Bridge, clipboard?: Clipboard) {
  let current: Snapshot | undefined
  const expanded = new Set<string>()
  const details = new Set<string>()
  let feedbackByRow = new Map<string, HTMLDivElement>()
  const element = <T extends keyof HTMLElementTagNameMap>(tag: T, text = '') => {
    const el = doc.createElement(tag)
    el.textContent = text
    return el
  }
  function button(text: string, action: () => unknown) {
    const b = element('button', text)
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
      expanded.add('yours')
      details.clear()
    }
    const keys = new Set(board.rows.map((row) => row.key))
    for (const key of details) if (!keys.has(key)) details.delete(key)
    feedbackByRow = new Map()
    const active = doc.activeElement
    current = board
    const header = element('header')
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
    function toggle(label: string, key: string) {
      const control = button(label, () => {
        if (!expanded.delete(key)) expanded.add(key)
        render(board)
      })
      control.ariaExpanded = String(expanded.has(key))
      return control
    }
    header.append(refresh, toggle(expanded.has('permanent') ? '常設を隠す' : '常設を表示', 'permanent'))
    root.replaceChildren(element('style', styles), header, message)
    const stamp =
      board.collectedAt === null
        ? '未収集'
        : new Date(board.collectedAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    root.append(element('small', stamp + (board.refreshing ? ' · 更新中…' : '')))
    const machineName = (name: string) => name === 'local' ? 'この機械' : name
    const totals = board.machines.map((machine) =>
      machineName(machine) + ' ' + board.rows.filter((r) => r.machine === machine).length
    ).join(' · ')
    const machines = element('small', totals)
    machines.title = totals
    machines.className = 'machines'
    root.append(machines)
    for (const note of board.notes) root.append(element('small', note.replace(/^local · /, 'この機械 · ')))
    for (const failure of board.failures) root.append(element('aside', failure.replace(/^local · /, 'この機械 · ')))

    function showRow(row: Row) {
      const item = element('article')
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
      const name = button(row.name, jump)
      item.onclick = (event) => {
        if ((event.target as HTMLElement).closest('button,textarea')) return
        void jump()
      }
      const open = details.has(row.key)
      const detail = button(open ? '詳細を閉じる' : '詳細', () => {
        if (!details.delete(row.key)) details.add(row.key)
        render(board)
      })
      detail.ariaExpanded = String(open)
      const line = element('div')
      line.className = 'line'
      name.title = row.name
      const machine = element('small', machineName(row.machine))
      machine.title = machineName(row.machine)
      const action = element('span', row.next)
      action.title = row.next
      line.append(name, machine, action, detail)
      item.append(line)
      if (row.group === 'yours' && row.lastAssistantMessage) {
        const text = element('p', row.lastAssistantMessage)
        text.title = row.lastAssistantMessage
        item.append(text)
      }
      root.append(item)
      if (!open) {
        if (feedback.querySelector('textarea')) feedback.replaceChildren()
        item.append(feedback)
        return
      }
      const footer = element('footer')
      footer.append(
        element('span', row.reason),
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
    const labels = { yours: 'あなたの番', stopped: '止まっている', running: '走っている', cleanup: '片付け候補', permanent: '常設' }
    for (const group of Object.keys(labels) as Row['group'][]) {
      if (group === 'permanent' && !expanded.has(group)) continue
      const rows = board.rows.filter((row) => row.group === group)
      const heading = element('h2')
      heading.append(toggle(labels[group] + ' ' + rows.length, group))
      root.append(heading)
      if (!expanded.has(group)) continue
      if (group === 'yours' && !rows.length) root.append(element('small', 'あなたの番の workspace はありません'))
      if (group === 'stopped' || group === 'cleanup') {
        const byCause = new Map<Row['cause'], Row[]>()
        for (const row of rows) {
          const list = byCause.get(row.cause) ?? []
          list.push(row)
          byCause.set(row.cause, list)
        }
        for (const [cause, list] of byCause) {
          const control = toggle(causes[cause][1] + ' ' + list.length + '件', cause)
          control.className = 'cause'
          root.append(control)
          if (expanded.has(cause)) list.forEach(showRow)
        }
      } else rows.forEach(showRow)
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
