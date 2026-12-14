/**
 * Everything the panel does. Each action goes through the plugin bridge (`orca.plugin.request`) or
 * `orca.shell.openExternal`; the frame itself makes no network request. Tested in Node with a
 * stand-in bridge.
 */
import type { InboxNote, InboxSnapshot, NoteLevel } from '../protocol.ts'
import { isSafeHref } from './vdom.ts'
import type { PanelState, Store, Tab } from './state.ts'

export interface Bridge {
  request(name: string, input?: unknown): Promise<unknown>
  /** Undefined where Orca gives the frame no way to open links. */
  openExternal?: (url: string) => Promise<unknown>
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface Actions {
  load(): Promise<void>
  received(snapshot: InboxSnapshot): void
  sync(): Promise<void>
  setTab(tab: Tab): void
  setSearch(value: string): void
  setHostFilter(value: string): void
  toggleCompose(): void
  closeCompose(): void
  setDraftTitle(value: string): void
  setDraftBody(value: string): void
  setDraftLevel(value: NoteLevel): void
  addDraft(): Promise<void>
  jump(note: InboxNote, openFile: boolean): Promise<void>
  openReply(note: InboxNote): Promise<void>
  closeReply(): void
  setReplyDraft(value: string): void
  sendReply(note: InboxNote): Promise<void>
  copy(note: InboxNote, field: 'id' | 'dedupeKey'): Promise<void>
  setRead(note: InboxNote, read: boolean): Promise<void>
  setPinned(note: InboxNote, pinned: boolean): Promise<void>
  setArchived(note: InboxNote, archived: boolean): Promise<void>
  remove(note: InboxNote): Promise<void>
  markAllRead(): Promise<void>
  clearArchived(): Promise<void>
  toggleStatus(): void
  openLink(url: string): Promise<void>
  tick(now: number): void
}

const LEVELS: readonly NoteLevel[] = ['info', 'warn', 'blocker', 'done']

export function createActions(bridge: Bridge, store: Store): Actions {
  const get = (): PanelState => store.get()
  const set = (patch: Partial<PanelState>): void => store.set(patch)

  /** A request that answers with the new snapshot; a failure is shown as the notice. */
  async function run(name: string, input?: unknown): Promise<void> {
    try {
      set({ feedback: null })
      const snapshot = (await bridge.request(name, input)) as InboxSnapshot
      set({ snapshot })
    } catch (err) {
      set({ feedback: message(err) })
    }
  }

  const actions: Actions = {
    async load() {
      try {
        const snapshot = (await bridge.request('inbox.snapshot')) as InboxSnapshot
        set({ snapshot })
      } catch (err) {
        set({ feedback: message(err) })
      } finally {
        set({ loading: false })
      }
    },
    received(snapshot) {
      set({ snapshot, loading: false })
    },
    async sync() {
      if (get().syncing) return
      set({ syncing: true })
      try {
        await run('inbox.sync')
      } finally {
        set({ syncing: false })
      }
    },
    setTab(tab) {
      set({ tab })
    },
    setSearch(search) {
      set({ search })
    },
    setHostFilter(hostFilter) {
      set({ hostFilter })
    },
    toggleCompose() {
      set({ composeOpen: !get().composeOpen })
    },
    closeCompose() {
      set({ composeOpen: false })
    },
    setDraftTitle(draftTitle) {
      set({ draftTitle })
    },
    setDraftBody(draftBody) {
      set({ draftBody })
    },
    setDraftLevel(value) {
      set({ draftLevel: LEVELS.includes(value) ? value : 'info' })
    },
    async addDraft() {
      const title = get().draftTitle.trim()
      const body = get().draftBody.trim()
      if (!title && !body) return
      await run('inbox.add', {
        title: title || body.split('\n')[0].slice(0, 80),
        body,
        level: get().draftLevel,
        source: 'manual',
        hostId: 'local',
        hostLabel: 'local'
      })
      set({ draftTitle: '', draftBody: '', composeOpen: false })
    },
    async jump(note, openFile) {
      try {
        const res = (await bridge.request('inbox.jump', { id: note.id, openFile })) as { ok: boolean; message: string }
        set({ feedback: res.ok ? null : res.message })
      } catch (err) {
        set({ feedback: message(err) })
      }
    },
    async openReply(note) {
      set({ feedback: null, replyNoteId: note.id, replyTarget: null, replyDraft: '' })
      try {
        const target = (await bridge.request('inbox.replyTarget', { id: note.id })) as PanelState['replyTarget']
        // The person may have opened another note's reply meanwhile.
        if (get().replyNoteId === note.id) set({ replyTarget: target })
      } catch (err) {
        if (get().replyNoteId === note.id) set({ replyTarget: { ok: false, message: message(err) } })
      }
    },
    closeReply() {
      set({ replyNoteId: null, replyTarget: null, replyDraft: '' })
    },
    setReplyDraft(replyDraft) {
      set({ replyDraft })
    },
    async sendReply(note) {
      const state = get()
      const text = state.replyDraft.trim()
      const target = state.replyTarget
      if (!text || state.replyBusy || state.replyNoteId !== note.id || !target?.ok || !target.terminalId) return
      set({ replyBusy: true })
      try {
        const res = (await bridge.request('inbox.reply', {
          id: note.id,
          text,
          terminalId: target.terminalId,
          ...(target.environment ? { environment: target.environment } : {})
        })) as { ok: boolean; message: string; snapshot?: InboxSnapshot }
        if (res.ok) {
          set({
            ...(res.snapshot ? { snapshot: res.snapshot } : {}),
            replyNoteId: null,
            replyTarget: null,
            replyDraft: '',
            feedback: null
          })
        } else {
          set({ feedback: res.message })
        }
      } catch (err) {
        set({ feedback: message(err) })
      } finally {
        set({ replyBusy: false })
      }
    },
    async copy(note, field) {
      try {
        const res = (await bridge.request('inbox.copy', { id: note.id, field })) as { ok: boolean; message: string }
        set({ feedback: res.ok ? null : res.message, copied: res.ok ? `${note.id}:${field}` : null })
      } catch (err) {
        set({ feedback: message(err) })
      }
    },
    setRead: (note, read) => run('inbox.setRead', { id: note.id, read }),
    setPinned: (note, pinned) => run('inbox.setPinned', { id: note.id, pinned }),
    setArchived: (note, archived) => run('inbox.setArchived', { id: note.id, archived }),
    remove: (note) => run('inbox.delete', { id: note.id }),
    markAllRead: () => run('inbox.markAllRead', {}),
    clearArchived: () => run('inbox.clearArchived', {}),
    toggleStatus() {
      set({ statusOpen: !get().statusOpen })
    },
    async openLink(url) {
      // Checked again here: only a link the Markdown renderer allowed can reach this, but the
      // click handler reads it back from the page.
      if (!isSafeHref(url)) return
      if (!bridge.openExternal) {
        set({ feedback: 'Links open only in the Orca desktop app.' })
        return
      }
      try {
        await bridge.openExternal(url)
      } catch (err) {
        set({ feedback: message(err) })
      }
    },
    tick(now) {
      set({ now })
    }
  }
  return actions
}
