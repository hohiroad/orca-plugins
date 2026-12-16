import type { Snapshot } from './model.ts'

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
h2 { font-size:12px; letter-spacing:.04em; margin:16px 0 2px; border-bottom:1px solid #8885; padding-bottom:5px }
article { padding:9px 4px; border-bottom:1px solid #8883; cursor:pointer }
article button:first-child { border:none; font-weight:600; padding:0; text-align:left; overflow-wrap:anywhere }
footer { margin-top:5px; font-size:12px }
footer span { flex:1 }
textarea { width:95%; font:12px monospace }
aside { border-left:2px solid #cd9131; padding-left:6px; margin:6px 0 }
`

export function mount(root: HTMLElement, doc: Document, plugin: Bridge, clipboard?: Clipboard) {
  let current: Snapshot | undefined
  let permanent = false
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
    feedbackByRow = new Map()
    const active = doc.activeElement
    current = board
    const header = element('header')
    const message = element('div')
    message.role = 'status'
    const refresh = button('Refresh', async () => {
      refresh.disabled = true
      try {
        const result = await plugin.request('board.refresh', {})
        if (result.refreshing) message.textContent = 'Refreshing…'
        else render(await plugin.request('board.get', {}))
      } catch {
        message.textContent = 'Refresh failed'
        refresh.disabled = false
      }
    })
    refresh.disabled = board.refreshing
    header.append(
      refresh,
      button(permanent ? 'Hide permanent' : 'Show permanent', () => {
        permanent = !permanent
        render(board)
      })
    )
    root.replaceChildren(element('style', styles), header, message)
    const stamp =
      board.collectedAt === null
        ? 'No snapshot'
        : new Date(board.collectedAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
    root.append(element('small', stamp + (board.refreshing ? ' · Refreshing…' : '')))
    for (const machine of board.machines) {
      const rows = board.rows.filter((r) => r.machine === machine)
      root.append(
        element(
          'div',
          machine +
            ' · ' +
            rows.length +
            ' (' +
            rows.filter((r) => r.state === 'Permanent').length +
            ' permanent)'
        )
      )
    }
    for (const note of board.notes) root.append(element('small', note))
    for (const failure of board.failures) root.append(element('aside', failure))
    for (const state of ['Waiting', 'Stopped', 'Done', 'Running', 'Permanent']) {
      if (state === 'Permanent' && !permanent) continue
      const group = board.rows.filter((r) => r.state === state)
      if (!group.length) continue
      root.append(element('h2', state + ' · ' + group.length))
      for (const row of group) {
        const item = element('article')
        // Row keys are positional. Never carry a selected command to a replacement row.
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
            feedback.textContent = 'Cannot open workspace'
          }
        }
        const name = button(row.name, jump)
        item.onclick = (event) => {
          if ((event.target as HTMLElement).closest('button,textarea')) return
          void jump()
        }
        const footer = element('footer')
        footer.append(element('span', row.next || '—'))
        const command = row.copyText
        if (command) {
          const copy = button('Copy', async () => {
            feedback.replaceChildren()
            try {
              if (!clipboard) throw Error('Unavailable')
              await clipboard.writeText(command)
              feedback.textContent = 'Copied'
              return
            } catch {
              const field = element('textarea')
              field.value = command
              field.readOnly = true
              field.style.cssText = 'position:fixed;left:-10000px'
              feedback.append(field)
              if (legacyCopy(field)) {
                field.remove()
                feedback.textContent = 'Copied'
                return
              }
              field.style.cssText = ''
              feedback.append(element('small', 'Press ⌘C / Ctrl+C'))
              field.select()
            }
          })
          copy.title = command
          footer.append(copy)
        }
        item.append(
          name,
          element('small', row.machine + ' · Last output ' + row.age),
          element('div', row.reason),
          element('small', 'Terminal · ' + row.terminal + '   PR · ' + row.pr),
          footer,
          feedback
        )
        root.append(item)
      }
    }
    if (active?.tagName === 'TEXTAREA' && root.contains(active)) {
      const field = active as HTMLTextAreaElement
      field.focus({ preventScroll: true })
      field.select()
    }
  }
  plugin.on('board.changed', render)
  void plugin.request('board.get', {}).then(render, () => {
    if (!current) root.append(element('aside', 'Board unavailable. Reopen this panel.'))
  })
}

if (typeof document !== 'undefined' && typeof orca !== 'undefined') {
  const root = document.createElement('main')
  document.body.append(root)
  mount(root, document, orca.plugin as unknown as Bridge, navigator.clipboard)
}
