/**
 * The AI Inbox panel frame. Runs only in the Orca desktop app's isolated frame, where this module
 * loads from the plugin folder; elsewhere the page's static notice stays. Talks to the worker only
 * through `orca.plugin` and opens links only through `orca.shell`.
 */
import type { InboxSnapshot } from '../protocol.ts'
import { createActions, type Bridge } from './actions.ts'
import { createStore, initialState } from './state.ts'
import { patch, type MiniDocument, type MiniElement } from './vdom.ts'
import { view } from './view.ts'

const root = document.getElementById('root')
document.getElementById('fallback')?.remove()

if (root) {
  const store = createStore(initialState(Date.now()))
  const request = orca.plugin.request as unknown as (name: string, input?: unknown) => Promise<unknown>
  const shell = orca.shell
  const bridge: Bridge = {
    request: (name, input) => (input === undefined ? request(name) : request(name, input)),
    openExternal: shell ? (url) => shell.openExternal(url) : undefined
  }
  const actions = createActions(bridge, store)

  let scheduled = false
  let shownNoteId: string | null = null
  let shownDetails = false
  const render = (): void => {
    scheduled = false
    patch(document as unknown as MiniDocument, root as unknown as MiniElement, view(store.get(), actions))
    // Opening a note closes the one that was open, which may have been a long one above it.
    const { openNoteId } = store.get()
    if (openNoteId !== shownNoteId) {
      shownNoteId = openNoteId
      if (openNoteId) {
        root.querySelectorAll('[data-note]').forEach((el) => {
          if (el.getAttribute('data-note') === openNoteId) el.scrollIntoView({ block: 'nearest' })
        })
      }
    }
    // Details open under the note's last row, which may be at the bottom edge of the panel.
    const { detailsOpen } = store.get()
    if (detailsOpen && !shownDetails) root.querySelectorAll('.details').forEach((el) => el.scrollIntoView({ block: 'nearest' }))
    shownDetails = detailsOpen
  }
  store.subscribe(() => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(render)
  })

  orca.plugin.on('inbox.updated', (snapshot: InboxSnapshot) => actions.received(snapshot))
  void actions.load()
  // Relative times ("5m ago") move on without the worker sending anything.
  setInterval(() => actions.tick(Date.now()), 30_000)
  render()
}
