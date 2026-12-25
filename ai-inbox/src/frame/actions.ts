/**
 * Everything the panel does. Each action goes through the plugin bridge (`orca.plugin.request`) or
 * `orca.shell.openExternal`; the frame itself makes no network request. Tested in Node with a
 * stand-in bridge.
 */
import type { InboxNote, InboxSnapshot, NoteLevel, ReplyChoice } from '../protocol.ts'
import { isSafeHref } from './vdom.ts'
import { APPROVAL, canReply, isApproved, isSeen, offersApprove, visibleNotes, type PanelState, type Store, type Tab } from './state.ts'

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
  /** Opens a note (and checks where a reply would go), or closes it when it is the open one. */
  toggleNote(note: InboxNote): Promise<void>
  toggleEarlier(): void
  toggleBody(): void
  toggleDetails(): void
  openReply(note: InboxNote): Promise<void>
  setReplyDraft(value: string): void
  chooseReplyTerminal(note: InboxNote, choice: ReplyChoice): void
  sendReply(note: InboxNote): Promise<void>
  approve(note: InboxNote): Promise<void>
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

  /**
   * After a refused reply, where it would go now: the terminals to choose from when several could
   * take the closed one's place, or the note's new destination. The draft stays.
   */
  async function refreshReplyTarget(note: InboxNote): Promise<void> {
    if (get().replyNoteId !== note.id) return
    try {
      const target = (await bridge.request('inbox.replyTarget', { id: note.id })) as PanelState['replyTarget']
      if (get().replyNoteId === note.id) set({ replyTarget: target })
    } catch {
      // The refusal is already shown; the old target stays until the note is opened again.
    }
  }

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

  async function markSeen(notes: readonly InboxNote[]): Promise<void> {
    for (const note of notes) {
      const seenAnswerIds = (note.replies ?? []).filter((r) => r.from === 'ai').map((r) => r.id)
      try {
        set({ snapshot: (await bridge.request('inbox.opened', { id: note.id, seenUpdatedAt: note.updatedAt, seenAnswerIds })) as InboxSnapshot })
      } catch (err) {
        set({ feedback: message(err) })
      }
    }
  }

  /** The drafts with the reply box's text put away under its note; empty text leaves no entry. */
  function putAwayDraft(): Record<string, string> {
    const { replyNoteId, replyDraft, savedDrafts } = get()
    const drafts = { ...savedDrafts }
    if (!replyNoteId) return drafts
    if (replyDraft.trim()) drafts[replyNoteId] = replyDraft
    else delete drafts[replyNoteId]
    return drafts
  }

  async function sendText(note: InboxNote, text: string): Promise<void> {
    const state = get()
    const target = state.replyTarget
    if (!text || state.replyBusy || state.replyNoteId !== note.id || !target?.ok || !target.terminalId) return
    set({ replyBusy: true })
    try {
      const res = (await bridge.request('inbox.reply', {
        id: note.id,
        text,
        terminalId: target.terminalId,
        ...(target.environment ? { environment: target.environment } : {}),
        ...(target.chosen ? { chosen: true } : {})
      })) as { ok: boolean; message: string; warning?: string; snapshot?: InboxSnapshot }
      if (res.ok) {
        // The box stays, empty, for the next reply. The person may have opened another note
        // meanwhile; that note's draft is not this one's to clear.
        const savedDrafts = { ...get().savedDrafts }
        delete savedDrafts[note.id]
        // The note now points at the terminal it was sent to, so the line about a replacement goes.
        const sentTarget = get().replyNoteId === note.id ? get().replyTarget : null
        const { notice: _notice, chosen: _chosen, ...settled } = sentTarget ?? { ok: false, message: '' }
        set({
          ...(res.snapshot ? { snapshot: res.snapshot } : {}),
          ...(get().replyNoteId === note.id ? { replyDraft: '', keepUnread: false } : {}),
          ...(sentTarget && (sentTarget.notice || sentTarget.chosen) ? { replyTarget: settled } : {}),
          savedDrafts,
          feedback: res.warning ?? null
        })
      } else {
        set({ feedback: res.message })
        await refreshReplyTarget(note)
      }
    } catch (err) {
      set({ feedback: message(err) })
    } finally {
      set({ replyBusy: false })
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
    async toggleNote(note) {
      const { openNoteId, keepUnread, snapshot } = get()
      const closing = openNoteId === note.id
      const ids = snapshot.notes.map((n) => n.id)
      const leftOnScreen = keepUnread ? undefined : visibleNotes(get()).find((n) => n.id === openNoteId)
      const seen = [leftOnScreen, closing ? undefined : note].filter((n) => n !== undefined && !isSeen(n)) as InboxNote[]
      set({
        openNoteId: closing ? null : note.id,
        aboveOpened: closing || note.read ? null : ids.slice(0, ids.indexOf(note.id)),
        keepUnread: false,
        earlierOpen: false,
        bodyOpen: false,
        detailsOpen: false,
        savedDrafts: putAwayDraft(),
        replyNoteId: null,
        replyTarget: null,
        replyDraft: ''
      })
      const target = !closing && canReply(get(), note) ? actions.openReply(note) : undefined
      await Promise.all([target, markSeen(seen)])
    },
    toggleEarlier() {
      set({ earlierOpen: !get().earlierOpen })
    },
    toggleBody() {
      set({ bodyOpen: !get().bodyOpen })
    },
    toggleDetails() {
      set({ detailsOpen: !get().detailsOpen })
    },
    async openReply(note) {
      const savedDrafts = putAwayDraft()
      set({ feedback: null, replyNoteId: note.id, replyTarget: null, replyDraft: savedDrafts[note.id] ?? '', savedDrafts })
      try {
        const target = (await bridge.request('inbox.replyTarget', { id: note.id })) as PanelState['replyTarget']
        // The person may have opened another note's reply meanwhile.
        if (get().replyNoteId === note.id) set({ replyTarget: target })
      } catch (err) {
        if (get().replyNoteId === note.id) set({ replyTarget: { ok: false, message: message(err) } })
      }
    },
    setReplyDraft(replyDraft) {
      set({ replyDraft })
    },
    chooseReplyTerminal(note, choice) {
      const state = get()
      const target = state.replyTarget
      if (state.replyNoteId !== note.id || !target || target.ok || !target.choices?.includes(choice)) return
      const chosen = {
        route: target.route,
        terminalId: choice.terminalId,
        environment: target.environment,
        workspaceName: target.workspaceName,
        terminalTitle: choice.title
      }
      // The worker checks again on send that this terminal is still one of the choices.
      const terminal = choice.title ? `${choice.title} (${choice.terminalId})` : choice.terminalId
      set({
        replyTarget: {
          ok: true,
          ...chosen,
          verified: true,
          chosen: true,
          notice: "The note's own terminal is closed. The reply goes to the terminal you chose.",
          message: [target.workspaceName ?? 'unknown workspace', terminal, target.environment ?? 'local'].join(' · ')
        }
      })
    },
    sendReply: (note) => sendText(note, get().replyDraft.trim()),
    async approve(note) {
      const current = get().snapshot.notes.find((n) => n.id === note.id)
      if (current && offersApprove(get(), current) && !isApproved(current)) await sendText(note, APPROVAL)
    },
    async copy(note, field) {
      try {
        const res = (await bridge.request('inbox.copy', { id: note.id, field })) as { ok: boolean; message: string }
        set({ feedback: res.ok ? null : res.message, copied: res.ok ? `${note.id}:${field}` : null })
      } catch (err) {
        set({ feedback: message(err) })
      }
    },
    setRead(note, read) {
      if (get().openNoteId === note.id) set({ keepUnread: !read })
      return run('inbox.setRead', { id: note.id, read })
    },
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
