/**
 * The panel as a tree (`vdom.ts`), drawn from the state. Handlers only call actions; what a key
 * does comes from `keys.ts`. No DOM access here beyond reading the event that a handler gets.
 */
import { isSeen, MAX_REPLY_LENGTH, shortNoteId, type InboxNote, type NoteLevel, type NoteReply, type PullRequestTarget, type ReplyTarget } from '../protocol.ts'
import type { Actions } from './actions.ts'
import { replyKeyAction, titleKeyAction } from './keys.ts'
import { foldBody, markdownLine, oneLine, renderMarkdownCached } from './markdown.ts'
import {
  canReply,
  isApproved,
  isOpen,
  openDoneNotes,
  offersApprove,
  takesApproval,
  emptyText,
  foldThread,
  hostOptions,
  labelOptions,
  levelLabel,
  levelTone,
  noteHost,
  relativeTime,
  sourceLabel,
  TABS,
  truncateEnd,
  visibleNotes,
  type PanelState,
  type Tab
} from './state.ts'
import { h, type VElement, type VNode } from './vdom.ts'

/** What the worker signs a reply with when no Reply Author Label is set. */
const DEFAULT_AUTHOR = 'Orca Desktop'

/** Fields in the middle of an IME composition, from their compositionstart/compositionend. */
const composing = new WeakSet<object>()

const compositionHandlers = {
  compositionstart: (e: Event) => {
    if (e.target) composing.add(e.target)
  },
  compositionend: (e: Event) => {
    if (e.target) composing.delete(e.target)
  }
}

function fieldValue(e: Event): string {
  const t = e.target as { value?: unknown } | null
  return typeof t?.value === 'string' ? t.value : ''
}

/** A click on a Markdown link (with any modifier) opens it through Orca, never in the frame. */
function onMarkdownClick(e: Event, actions: Actions): void {
  const target = e.target as { closest?: (s: string) => { getAttribute(n: string): string | null } | null } | null
  const link = target?.closest?.('a[href]')
  if (!link) return
  e.preventDefault()
  const href = link.getAttribute('href')
  if (href) void actions.openLink(href)
}

function markdownBlock(source: string | VElement, actions: Actions): VElement {
  return h(
    'div',
    {
      class: 'md-host',
      on: {
        click: (e: Event) => onMarkdownClick(e, actions),
        // A middle click would otherwise ask the frame to open a new window. auxclick also fires for
        // the right, back and forward buttons; those must not open anything.
        auxclick: (e: Event) => {
          if ((e as MouseEvent).button === 1) onMarkdownClick(e, actions)
        }
      }
    },
    typeof source === 'string' ? renderMarkdownCached(source) : source
  )
}

function button(
  label: string,
  onClick: (e: Event) => void,
  options: { class?: string; title?: string; disabled?: boolean; pressed?: boolean; key?: string; ariaLabel?: string } = {}
): VElement {
  return h(
    'button',
    {
      key: options.key,
      class: ['btn', options.class],
      attrs: {
        type: 'button',
        title: options.title,
        disabled: options.disabled === true,
        'aria-pressed': options.pressed === undefined ? undefined : String(options.pressed),
        'aria-label': options.ariaLabel
      },
      on: { click: (e: Event) => onClick(e) }
    },
    label
  )
}

/** The second click of a double click counts even when the first one put another button under the pointer. */
function endsDoubleClick(e: Event): boolean {
  return (e as MouseEvent).detail > 1
}

function time(at: number, now: number): VElement {
  return h('time', { class: 'muted', attrs: { datetime: new Date(at).toISOString(), title: new Date(at).toISOString() } }, relativeTime(at, now))
}

/** The name on a message: "You" for every reply typed in a panel, with its label when one is set. */
function speaker(reply: NoteReply, note: InboxNote): string {
  if (reply.from === 'ai') return reply.by ?? note.agent ?? 'Agent'
  return reply.by && reply.by !== DEFAULT_AUTHOR ? `You (${reply.by})` : 'You'
}

/** One message: who and when on one short line, then the text. Where it was sent is in Details. */
function renderEntry(reply: NoteReply, note: InboxNote, state: PanelState, actions: Actions): VElement {
  return h(
    'div',
    { key: reply.id, class: ['entry', `entry-${reply.from}`], attrs: { 'data-from': reply.from } },
    h('div', { class: 'entry-meta' }, h('strong', null, speaker(reply, note)), ' ', time(reply.at, state.now)),
    reply.from === 'ai' ? markdownBlock(reply.text, actions) : h('div', { class: 'entry-text' }, reply.text)
  )
}

function renderThread(note: InboxNote, state: PanelState, actions: Actions): VElement | null {
  const replies = note.replies ?? []
  if (replies.length === 0) return null
  const { earlier, newest } = foldThread(replies)
  return h(
    'div',
    { key: 'thread', class: 'thread' },
    earlier.length > 0
      ? disclosure('earlier', 'divider', state.earlierOpen, `${state.earlierOpen ? 'Hide ' : ''}${earlier.length} earlier replies`, () => actions.toggleEarlier())
      : null,
    (state.earlierOpen ? [...earlier, ...newest] : newest).map((r) => renderEntry(r, note, state, actions))
  )
}

function disclosure(key: string, kind: string, open: boolean, label: string, onClick: () => void): VElement {
  return h('button', { key, class: kind, attrs: { type: 'button', 'aria-expanded': String(open) }, on: { click: () => onClick() } }, label)
}

/**
 * The body, in full when nothing follows it: reading it is why the note was opened. Above a thread
 * the middle of a long one folds, so the newest replies stay near.
 */
function renderBody(note: InboxNote, state: PanelState, actions: Actions): VElement | null {
  if (!note.body) return null
  const fold = (note.replies ?? []).length > 0 ? foldBody(note.body) : null
  if (!fold) return h('div', { key: 'body', class: 'body' }, markdownBlock(note.body, actions))
  const toggle = disclosure('body-toggle', 'more', state.bodyOpen, state.bodyOpen ? 'Show less' : '⋯ Show more', () => actions.toggleBody())
  return h(
    'div',
    { key: 'body', class: 'body' },
    state.bodyOpen ? [markdownBlock(note.body, actions), toggle] : [markdownBlock(fold.start, actions), toggle, markdownBlock(fold.end, actions)]
  )
}

/** Where a reply goes, without the terminal's id when it has a name (the id is in the tooltip). */
function destination(target: ReplyTarget): string {
  const terminal = target.terminalTitle || target.terminalId
  if (!target.workspaceName || !terminal) return target.message
  return [target.workspaceName, terminal, target.environment].filter(Boolean).join(' · ')
}

function renderPullRequest(pr: PullRequestTarget | null): VElement | null {
  if (pr?.state === 'none') return null
  const line = (text: string, kind = 'muted') => h('div', { key: 'pull-request', class: ['small', kind], attrs: { role: 'status' } }, text)
  if (!pr) return line('Checking the pull request…')
  if (pr.state === 'unavailable') return line(`Approve only tells the agent: ${pr.message}.`)
  if (pr.state === 'approved') return line(`You approved ${pr.label} on GitHub.`)
  if (pr.state === 'stale') return line(`${pr.label} has commits newer than this note (${pr.head.slice(0, 7)}). Ask the agent about them before you approve.`, 'warn-text')
  return line(`Approves ${pr.label} (${pr.head.slice(0, 7)}) on GitHub as ${pr.login}: ${pr.title}`)
}

function approveButton(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const pr = state.pullRequest
  const onGitHub = pr?.state === 'ready' || pr?.state === 'stale'
  const offered = offersApprove(state, note)
  const approved = isApproved(note)
  const does = onGitHub ? `Approves ${pr.label} on GitHub, then sends "approved"` : 'Sends "approved" right away'
  return button(onGitHub ? 'PRをApprove' : note.approval === 'content' ? '内容をApprove' : 'Approve', (e) => {
    if (!endsDoubleClick(e)) void actions.approve(note)
  }, {
    key: 'approve',
    class: offered ? 'small' : 'small keeps-place',
    disabled: state.replyBusy || !state.replyTarget || !pr || pr.state === 'stale' || approved || !offered,
    title: approved ? 'Already approved' : does
  })
}

function renderReplyForm(note: InboxNote, state: PanelState, actions: Actions): VElement {
  // Keyed by note, so one note's box never becomes another's.
  const key = `reply-${note.id}`
  if (state.replyNoteId !== note.id) {
    // The note could not be answered when it was opened, and can now.
    return h('div', { key, class: 'reply' }, h('div', { class: 'row end' }, button('Reply', () => void actions.openReply(note))))
  }
  const target = state.replyTarget
  if (target && !target.ok && target.choices?.length) {
    return h(
      'div',
      { key, class: 'reply' },
      h('div', { class: 'small to', attrs: { role: 'status' } }, target.message),
      h(
        'div',
        { key: 'choices', class: 'row wrap' },
        // The suggested terminal (same title, else the only agent one) comes first and stands out,
        // but the reply waits until the person picks one.
        ...target.choices.map((choice) => {
          const label = choice.title ? `${choice.title} (${choice.terminalId})` : choice.terminalId
          const suggested = choice.terminalId === target.suggested
          return button(suggested ? `${label} — suggested` : label, () => actions.chooseReplyTerminal(note, choice), {
            key: `choice-${choice.terminalId}`,
            class: suggested ? 'primary small' : 'small'
          })
        }),
        button('Check again', () => void actions.openReply(note), { key: 'check-again', class: 'small nowrap' })
      )
    )
  }
  if (target && !target.ok) {
    return h(
      'div',
      { key, class: 'reply' },
      // A quiet line, not an alert: every note opens its box, and an old one's terminal is often gone.
      h(
        'div',
        { class: 'row between small muted' },
        h('span', { class: 'to', attrs: { role: 'status' } }, `Cannot reply: ${target.message}`),
        button('Check again', () => void actions.openReply(note), { class: 'small nowrap' })
      )
    )
  }
  const busy = state.replyBusy
  const draft = state.replyDraft
  const length = [...draft].length
  return h(
    'div',
    { key, class: 'reply' },
    target?.ok && target.notice ? h('div', { key: 'rebound', class: 'small', attrs: { role: 'status' } }, target.notice) : null,
    note.source === 'agent-event'
      ? h('div', { key: 'prompt-warning', class: 'small warn-text' }, 'This agent may be waiting at an approval prompt; the reply and its Enter would answer that prompt.')
      : null,
    takesApproval(note) && !isApproved(note) ? renderPullRequest(state.pullRequest) : null,
    h('textarea', {
      key: 'reply-text',
      class: 'field',
      attrs: {
        'aria-label': 'Reply',
        rows: 2,
        maxlength: MAX_REPLY_LENGTH,
        placeholder: 'Reply… Enter sends, Shift+Enter adds a line',
        // Not `disabled`: that would take the focus away from someone about to write the next one.
        readonly: busy,
        enterkeyhint: 'send'
      },
      props: { value: draft },
      on: {
        input: (e: Event) => actions.setReplyDraft(fieldValue(e)),
        ...compositionHandlers,
        keydown: (e: Event) => {
          const ev = e as KeyboardEvent
          const action = replyKeyAction(ev, ev.target ? composing.has(ev.target) : false)
          if (action !== 'send') return
          // Enter never adds a line here; an empty reply just does nothing.
          e.preventDefault()
          // Read the field itself: its last input event may not have reached the state yet.
          actions.setReplyDraft(fieldValue(e))
          void actions.sendReply(note)
        }
      }
    }),
    h(
      'div',
      { key: 'reply-foot', class: 'row wrap' },
      target
        ? h(
            'span',
            { class: 'muted small dest', attrs: { title: target.message } },
            h('span', { class: 'dest-name' }, `To: ${destination(target)}`),
            target.verified === false ? h('span', { class: 'nowrap' }, ' (not verified)') : null
          )
        : h('span', { class: 'muted small to', attrs: { 'aria-busy': 'true' } }, 'Checking reply destination…'),
      length > MAX_REPLY_LENGTH * 0.8 ? h('span', { class: 'muted small nowrap' }, `${length} / ${MAX_REPLY_LENGTH}`) : null,
      h(
        'div',
        { key: 'reply-buttons', class: 'row wrap end reply-buttons' },
        jumpButton(note, actions),
        takesApproval(note)
          ? approveButton(note, state, actions)
          : null,
        button(busy ? 'Sending…' : 'Send', () => void actions.sendReply(note), {
          key: 'send',
          class: 'primary small send',
          disabled: busy || !target || !draft.trim(),
          title: 'Enter'
        })
      )
    )
  )
}

function readButton(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const closed = !isOpen(state, note)
  const label = closed ? 'Reopen note' : 'Close note'
  return button('✓', () => void actions.setRead(note, !closed), { key: 'read', class: 'icon', ariaLabel: label, title: label, pressed: closed })
}

function archiveButton(note: InboxNote, actions: Actions): VElement {
  return button(note.archived ? '↺' : '✕', () => void actions.setArchived(note, !note.archived), {
    key: 'archive',
    class: 'icon',
    ariaLabel: note.archived ? 'Restore' : 'Archive',
    title: note.archived ? 'Restore from archive' : 'Archive note'
  })
}

function jumpButton(note: InboxNote, actions: Actions): VElement | null {
  if (!note.workspaceId && !note.terminalId && !note.workspacePath) return null
  return button('Jump', () => void actions.jump(note, false), { key: 'jump', class: 'small', title: "Go to this note's terminal or workspace" })
}

/** Whether the reply box is drawn, which then holds Jump next to Send. */
function hasReplyBox(note: InboxNote, state: PanelState): boolean {
  return canReply(state, note) && state.replyNoteId === note.id && state.replyTarget?.ok !== false
}

/** What can be done with the note itself, last and faint: the text comes first. */
function renderFooter(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const canOpenFile = Boolean(note.filePath && (note.workspaceId || note.workspacePath))
  return h(
    'div',
    { key: 'footer', class: 'footer row between wrap' },
    h(
      'div',
      { class: 'row' },
      hasReplyBox(note, state) ? null : jumpButton(note, actions),
      canOpenFile ? button('Open File', () => void actions.jump(note, true), { class: 'small', title: note.filePath }) : null,
      disclosure('details-toggle', 'btn small', state.detailsOpen, 'Details', () => actions.toggleDetails())
    ),
    h(
      'div',
      { class: 'row tight' },
      readButton(note, state, actions),
      button('★', () => void actions.setPinned(note, !note.pinned), {
        class: ['icon', note.pinned ? 'on' : ''].join(' '),
        ariaLabel: note.pinned ? 'Unpin' : 'Pin',
        title: note.pinned ? 'Pinned (click to unpin)' : 'Pin note',
        pressed: note.pinned
      }),
      archiveButton(note, actions),
      note.archived ? button('🗑', () => void actions.remove(note), { class: 'icon danger', ariaLabel: 'Delete permanently', title: 'Delete permanently' }) : null
    )
  )
}

/** Everything that identifies a note but is not needed to read it. */
function renderDetails(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const mark = (field: string) => (state.copied === `${note.id}:${field}` ? '✓' : '⧉')
  const line = (label: string, value: VNode | null | undefined) =>
    value ? h('div', { key: label, class: 'detail' }, h('span', { class: 'muted' }, label), h('span', null, value)) : null
  const sentTo = [...new Set((note.replies ?? []).flatMap((r) => (r.target ? [r.target] : [])))]
  return h(
    'div',
    { key: 'details', class: 'details small' },
    line('ID', button(`${mark('id')} ${shortNoteId(note.id)}`, () => void actions.copy(note, 'id'), { class: 'copy', title: `Copy note ID: ${note.id}` })),
    line(
      'Key',
      note.dedupeKey
        ? button(`${mark('dedupeKey')} ${truncateEnd(note.dedupeKey, 32)}`, () => void actions.copy(note, 'dedupeKey'), { class: 'copy', title: `Copy key: ${note.dedupeKey}` })
        : null
    ),
    line('From', [note.agent, `via ${sourceLabel(note.source)}`].filter(Boolean).join(' · ')),
    line('Host', noteHost(note)),
    line('Branch', note.branch),
    line('Tags', note.tags.map((tag) => `#${tag}`).join(' ')),
    line('Sent to', sentTo.join(', '))
  )
}

/** The newest reply, or the body's start when there is none, on one line. */
function renderPreview(note: InboxNote, now: number): VElement | null {
  const last = note.replies?.at(-1)
  if (last) {
    const text = last.from === 'ai' ? markdownLine(last.text) : oneLine(last.text)
    return h('span', { class: 'preview' }, h('strong', null, speaker(last, note)), ` ${relativeTime(last.at, now)}: ${text}`)
  }
  return note.body ? h('span', { class: 'preview' }, markdownLine(note.body)) : null
}

function renderUnseen(note: InboxNote): VElement | null {
  if (note.archived || isSeen(note)) return null
  if (note.unseen === 'reply') return h('span', { class: 'new-reply', attrs: { title: 'New reply' } }, '↩ 返信あり')
  const tone = levelTone(note.level)
  return note.read
    ? h('span', { class: 'dot hollow', attrs: { 'data-tone': tone, title: 'Not opened yet' } })
    : h('span', { class: 'dot', attrs: { 'data-tone': tone, title: 'Unread' } })
}

/** A note: one row with its state, title and newest reply, or the whole note when it is open. */
function renderNote(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const open = state.openNoteId === note.id
  const tone = levelTone(note.level)
  const host = noteHost(note)
  const count = note.replies?.length ?? 0
  const where = [note.workspaceName ?? note.branch ?? note.agent, host === 'local' ? null : host, count > 0 ? `${count} ${count === 1 ? 'reply' : 'replies'}` : null]

  return h(
    'article',
    { key: note.id, class: ['note', !isSeen(note) && 'unread', open && 'open'], attrs: { 'data-tone': tone, 'data-note': note.id } },
    h(
      'button',
      { key: 'head', class: 'note-head', attrs: { type: 'button', 'aria-expanded': String(open) }, on: { click: () => void actions.toggleNote(note) } },
      h(
        'span',
        { class: 'note-line' },
        renderUnseen(note),
        note.level === 'info' ? null : h('span', { class: 'level', attrs: { 'data-tone': tone } }, levelLabel(note.level)),
        (state.snapshot.labels.byNote[note.id] ?? []).map((name) => h('span', { key: `label-${name}`, class: `label label-${state.snapshot.labels.names.indexOf(name)}` }, name)),
        note.pinned ? h('span', { class: 'pin', attrs: { title: 'Pinned' } }, '★') : null,
        h('span', { class: 'where' }, where.filter(Boolean).join(' · ')),
        // The time the list is sorted by; a reply's own time is in the preview.
        time(note.createdAt, state.now)
      ),
      h('span', { class: 'title' }, note.title),
      open ? null : renderPreview(note, state.now)
    ),
    open ? null : h('div', { key: 'quick', class: 'quick row tight' }, readButton(note, state, actions), archiveButton(note, actions)),
    open
      ? h(
          'div',
          { key: 'open', class: 'note-open' },
          renderBody(note, state, actions),
          renderThread(note, state, actions),
          canReply(state, note)
            ? renderReplyForm(note, state, actions)
            : state.snapshot.replyEnabled
              ? h('div', { key: 'no-reply', class: 'small', attrs: { role: 'status' } }, 'This note has no terminal to reply to.')
              : null,
          renderFooter(note, state, actions),
          state.detailsOpen ? renderDetails(note, state, actions) : null
        )
      : null
  )
}

function renderCompose(state: PanelState, actions: Actions): VElement {
  return h(
    'section',
    { key: 'compose', class: 'card compose', attrs: { 'aria-label': 'Add Note' } },
    h('strong', null, 'Add Note'),
    h('input', {
      key: 'draft-title',
      class: 'field',
      attrs: { type: 'text', 'aria-label': 'Title', placeholder: 'Short summary...', enterkeyhint: 'done' },
      props: { value: state.draftTitle },
      on: {
        input: (e: Event) => actions.setDraftTitle(fieldValue(e)),
        ...compositionHandlers,
        keydown: (e: Event) => {
          const ev = e as KeyboardEvent
          if (titleKeyAction(ev, ev.target ? composing.has(ev.target) : false) !== 'save') return
          e.preventDefault()
          actions.setDraftTitle(fieldValue(e))
          void actions.addDraft()
        }
      }
    }),
    h('textarea', {
      key: 'draft-body',
      class: 'field',
      attrs: { 'aria-label': 'Details', rows: 3, placeholder: 'Optional details or checklist (Markdown supported)' },
      props: { value: state.draftBody },
      on: { input: (e: Event) => actions.setDraftBody(fieldValue(e)) }
    }),
    h(
      'div',
      { class: 'row between' },
      h(
        'select',
        {
          key: 'draft-level',
          class: 'field',
          attrs: { 'aria-label': 'Priority' },
          props: { value: state.draftLevel },
          on: { change: (e: Event) => actions.setDraftLevel(fieldValue(e) as NoteLevel) }
        },
        h('option', { attrs: { value: 'info' } }, 'Info'),
        h('option', { attrs: { value: 'warn' } }, 'Review'),
        h('option', { attrs: { value: 'blocker' } }, 'Blocker'),
        h('option', { attrs: { value: 'done' } }, 'Done')
      ),
      h('div', { class: 'row' }, button('Cancel', () => actions.closeCompose()), button('Save Note', () => void actions.addDraft(), { class: 'primary' }))
    )
  )
}

const TAB_LABELS: Record<Tab, string> = { open: 'Open', all: 'All', pinned: 'Pinned', archived: 'Archived' }

function renderStatus(state: PanelState, actions: Actions): VElement {
  const s = state.snapshot.status
  const summary = s.httpListening ? `HTTP active · ${s.remoteWorkspaceCount} remote WS` : `${s.remoteWorkspaceCount} remote WS`
  const line = (label: string, value: VNode) => h('div', { class: 'row between small' }, h('span', { class: 'muted' }, label), value)
  return h(
    'section',
    { key: 'status', class: 'status' },
    h(
      'button',
      {
        class: 'btn ghost status-toggle',
        attrs: { type: 'button', 'aria-expanded': String(state.statusOpen) },
        on: { click: () => actions.toggleStatus() }
      },
      `${state.statusOpen ? '▾' : '▸'} Sync & Receivers`,
      h('span', { class: 'muted small' }, ` ${summary}`)
    ),
    state.statusOpen
      ? h(
          'div',
          { class: 'status-body' },
          line('HTTP Push', s.httpListening && s.httpUrl ? s.httpUrl : 'Disabled'),
          line('SSH Pull Targets', `${s.sshTargetCount} configured`),
          line('Sync Peers', `${s.peerCount} configured`),
          line('Workspaces', `${s.localWorkspaceCount} local · ${s.remoteWorkspaceCount} remote`),
          s.lastSyncAt ? line('Last Sync', time(s.lastSyncAt, state.now)) : null
        )
      : null
  )
}

export function view(state: PanelState, actions: Actions): VElement {
  const snap = state.snapshot
  const notes = visibleNotes(state)
  const done = openDoneNotes(state)
  const labels = labelOptions(state)
  const empty = emptyText(state.tab)
  const syncIssue = snap.status.httpError ?? snap.status.lastError

  return h(
    'main',
    { class: 'panel' },
    h(
      'header',
      { class: 'row between wrap' },
      h(
        'div',
        { class: 'row' },
        h('h2', null, 'AI Inbox'),
        snap.unreadCount > 0
          ? h('span', { class: 'badge', attrs: { 'data-tone': snap.blockerCount > 0 ? 'danger' : 'warning' } }, `${snap.unreadCount} unread`)
          : h('span', { class: 'badge', attrs: { 'data-tone': 'success' } }, 'All caught up')
      ),
      h(
        'div',
        { class: 'row' },
        button('+', () => actions.toggleCompose(), { class: 'icon', ariaLabel: 'New note', title: 'Add manual note', pressed: state.composeOpen }),
        button('↻', () => void actions.sync(), {
          class: 'icon',
          ariaLabel: 'Sync now',
          title: 'Sync local file, SSH targets, and terminal markers',
          disabled: state.syncing
        }),
        snap.notes.some((n) => !n.archived && !isSeen(n))
          ? button('✓', () => void actions.markAllRead(), { class: 'icon', ariaLabel: 'Mark all read', title: 'Mark all notes as read; open ones stay open' })
          : null
      )
    ),
    state.feedback
      ? h('div', { key: 'feedback', class: 'callout notice', attrs: { 'data-tone': 'warning', role: 'status' } }, h('strong', null, 'Notice'), h('div', null, state.feedback))
      : null,
    syncIssue
      ? h('div', { key: 'sync-issue', class: 'callout', attrs: { 'data-tone': 'danger', role: 'alert' } }, h('strong', null, 'Sync issue'), h('div', null, syncIssue))
      : null,
    state.composeOpen ? renderCompose(state, actions) : null,
    h(
      'div',
      { key: 'filters', class: 'row' },
      h('input', {
        key: 'search',
        class: 'field grow',
        attrs: { type: 'search', 'aria-label': 'Search notes', placeholder: 'Filter by text, workspace, tag...' },
        props: { value: state.search },
        on: { input: (e: Event) => actions.setSearch(fieldValue(e)) }
      }),
      h(
        'select',
        {
          key: 'host',
          class: 'field',
          attrs: { 'aria-label': 'Host' },
          props: { value: state.hostFilter },
          on: { change: (e: Event) => actions.setHostFilter(fieldValue(e)) }
        },
        hostOptions(snap.notes).map((o) => h('option', { key: o.value, attrs: { value: o.value } }, o.label))
      )
    ),
    state.loading
      ? h('div', { key: 'loading', class: 'muted', attrs: { 'aria-busy': 'true' } }, 'Loading notes...')
      : h(
          'div',
          { key: 'tabs' },
          h(
            'div',
            { class: 'tabs', attrs: { role: 'tablist', 'aria-label': 'Inbox view' } },
            TABS.map((tab) =>
              h(
                'button',
                {
                  key: tab,
                  class: ['tab', state.tab === tab && 'selected'],
                  attrs: { type: 'button', role: 'tab', 'aria-selected': String(state.tab === tab) },
                  on: { click: () => actions.setTab(tab) }
                },
                tab === 'open' ? `Open (${snap.notes.filter((n) => isOpen(state, n)).length})` : TAB_LABELS[tab]
              )
            )
          ),
          h(
            'div',
            { class: ['list', notes.some((n) => n.id === state.openNoteId) && 'has-open'], attrs: { role: 'tabpanel' } },
            state.tab === 'archived' && notes.length > 0
              ? h('div', { class: 'row end' }, button('Clear Archived', () => void actions.clearArchived(), { class: 'danger small' }))
              : null,
            labels.length > 0 || done.length > 0
              ? h(
                  'div',
                  { key: 'list-tools', class: 'row wrap' },
                  labels.map((l) =>
                    button(`${l.name} ${l.count}`, () => actions.toggleLabelFilter(l.name), {
                      key: `filter-${l.name}`,
                      class: 'small',
                      pressed: l.picked,
                      title: l.picked ? 'Show all again' : `Show only ${l.name}`
                    })
                  ),
                  done.length > 0
                    ? button(`Done を閉じる（${done.length}）`, () => void actions.closeDone(), {
                        key: 'close-done',
                        class: 'small to-end',
                        title: 'Close the Done notes in this list; those you have not looked at stay marked in All'
                      })
                    : null
                )
              : null,
            notes.length === 0
              ? h('div', { key: 'empty', class: 'empty' }, h('strong', null, empty.title), h('div', { class: 'muted small' }, empty.description))
              : notes.map((n) => renderNote(n, state, actions))
          )
        ),
    renderStatus(state, actions)
  )
}
