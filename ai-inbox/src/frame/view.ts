/**
 * The panel as a tree (`vdom.ts`), drawn from the state. Handlers only call actions; what a key
 * does comes from `keys.ts`. No DOM access here beyond reading the event that a handler gets.
 */
import { MAX_REPLY_LENGTH, shortNoteId, type InboxNote, type NoteLevel } from '../protocol.ts'
import type { Actions } from './actions.ts'
import { replyKeyAction, titleKeyAction } from './keys.ts'
import { renderMarkdownCached } from './markdown.ts'
import {
  emptyText,
  hostOptions,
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

function markdownBlock(source: string, actions: Actions): VElement {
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
    renderMarkdownCached(source)
  )
}

function button(
  label: string,
  onClick: () => void,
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
      on: { click: () => onClick() }
    },
    label
  )
}

function time(at: number, now: number): VElement {
  return h('time', { class: 'muted', attrs: { datetime: new Date(at).toISOString(), title: new Date(at).toISOString() } }, relativeTime(at, now))
}

function renderThread(note: InboxNote, state: PanelState, actions: Actions): VElement | null {
  const replies = note.replies ?? []
  if (replies.length === 0) return null
  return h(
    'div',
    { class: 'thread' },
    replies.map((r) =>
      r.from === 'ai'
        ? h(
            'div',
            { key: r.id, class: 'entry entry-ai', attrs: { 'data-from': 'ai' } },
            h('div', { class: 'entry-meta' }, h('span', { class: 'badge', attrs: { 'data-tone': 'accent' } }, 'AI'), ` ${r.by ?? note.agent ?? 'Agent'} · `, time(r.at, state.now)),
            markdownBlock(r.text, actions)
          )
        : h(
            'div',
            { key: r.id, class: 'entry entry-user', attrs: { 'data-from': 'user' } },
            h(
              'div',
              { class: 'entry-meta' },
              h('span', { class: 'badge', attrs: { 'data-tone': 'neutral' } }, 'You'),
              ` ${r.by ?? 'You'}${r.target ? ` → ${r.target}` : ''} · `,
              time(r.at, state.now)
            ),
            h('div', { class: 'entry-text' }, r.text)
          )
    )
  )
}

function renderReplyForm(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const target = state.replyTarget
  if (!target) {
    return h('div', { key: `reply-${note.id}`, class: 'reply muted', attrs: { 'aria-busy': 'true' } }, 'Checking reply destination…')
  }
  if (!target.ok) {
    return h(
      'div',
      { key: `reply-${note.id}`, class: 'callout', attrs: { 'data-tone': 'warning', role: 'alert' } },
      h('strong', null, 'Cannot reply'),
      h('div', null, target.message),
      h('div', { class: 'row end' }, button('Close', () => actions.closeReply()))
    )
  }
  const busy = state.replyBusy
  const draft = state.replyDraft
  return h(
    'div',
    { key: `reply-${note.id}`, class: 'reply' },
    h('div', { class: 'muted small' }, `To: ${target.message}${target.verified === false ? ' (not verified)' : ''}`),
    note.source === 'agent-event'
      ? h('div', { class: 'small warn-text' }, 'This agent may be waiting at an approval prompt; the reply and its Enter would answer that prompt.')
      : null,
    h('textarea', {
      key: 'reply-text',
      class: 'field',
      attrs: {
        'aria-label': 'Reply',
        rows: 3,
        maxlength: MAX_REPLY_LENGTH,
        placeholder: "Enter to send · Shift+Enter for a new line · typed into the agent's terminal",
        disabled: busy,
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
      { class: 'row between' },
      h('span', { class: 'muted small' }, `${[...draft].length} / ${MAX_REPLY_LENGTH}`),
      h(
        'div',
        { class: 'row' },
        button('Cancel', () => actions.closeReply(), { disabled: busy }),
        button('Send Reply', () => void actions.sendReply(note), {
          class: 'primary',
          disabled: busy || !draft.trim(),
          title: 'Enter'
        })
      )
    )
  )
}

function renderNoteCard(note: InboxNote, state: PanelState, actions: Actions): VElement {
  const canReply = state.snapshot.replyEnabled && Boolean(note.terminalId)
  const replyOpen = state.replyNoteId === note.id
  const canJump = Boolean(note.workspaceId || note.terminalId || note.workspacePath)
  const canOpenFile = Boolean(note.filePath && (note.workspaceId || note.workspacePath))
  const tone = levelTone(note.level)
  const meta: string[] = []
  if (note.workspaceName) meta.push(note.branch ? `${note.workspaceName} (${note.branch})` : note.workspaceName)
  else if (note.branch) meta.push(note.branch)
  if (note.agent) meta.push(note.agent)
  meta.push(`via ${sourceLabel(note.source)}`)
  const copied = (field: string) => state.copied === `${note.id}:${field}`

  return h(
    'article',
    { key: note.id, class: ['card', !note.read && 'unread'], attrs: { 'data-tone': tone, 'data-note': note.id } },
    h(
      'div',
      { class: 'row between' },
      h('div', { class: 'row wrap' }, h('span', { class: 'badge', attrs: { 'data-tone': tone } }, levelLabel(note.level)), h('code', { class: 'host' }, noteHost(note))),
      time(note.createdAt, state.now)
    ),
    h(
      'div',
      { class: ['title', note.read && 'muted'] },
      !note.read && !note.archived ? h('span', { class: 'dot', attrs: { 'data-tone': tone } }, '● ') : null,
      note.title
    ),
    h('div', { class: 'meta muted small' }, meta.join(' · ')),
    note.body ? markdownBlock(note.body, actions) : null,
    renderThread(note, state, actions),
    replyOpen ? renderReplyForm(note, state, actions) : null,
    h(
      'div',
      { class: 'row wrap' },
      button(`${copied('id') ? '✓' : '⧉'} id ${shortNoteId(note.id)}`, () => void actions.copy(note, 'id'), {
        class: 'ghost small',
        title: `Copy note ID: ${note.id}`
      }),
      note.dedupeKey
        ? button(`${copied('dedupeKey') ? '✓' : '⧉'} key ${truncateEnd(note.dedupeKey, 32)}`, () => void actions.copy(note, 'dedupeKey'), {
            class: 'ghost small',
            title: `Copy key: ${note.dedupeKey}`
          })
        : null
    ),
    note.tags.length > 0 ? h('div', { class: 'row wrap' }, note.tags.map((tag) => h('span', { key: tag, class: 'badge', attrs: { 'data-tone': 'neutral' } }, `#${tag}`))) : null,
    h(
      'div',
      { class: 'row between wrap' },
      h(
        'div',
        { class: 'row wrap' },
        canJump ? button('Jump', () => void actions.jump(note, false), { class: 'primary small' }) : null,
        canReply
          ? button('Reply', () => (replyOpen ? actions.closeReply() : void actions.openReply(note)), {
              class: 'small',
              pressed: replyOpen,
              title: "Reply to the agent's terminal"
            })
          : null,
        canOpenFile ? button('Open File', () => void actions.jump(note, true), { class: 'small', title: note.filePath }) : null
      ),
      h(
        'div',
        { class: 'row' },
        button('✓', () => void actions.setRead(note, !note.read), {
          class: 'icon',
          ariaLabel: note.read ? 'Mark unread' : 'Mark read',
          title: note.read ? 'Mark unread' : 'Mark read'
        }),
        button('★', () => void actions.setPinned(note, !note.pinned), {
          class: ['icon', note.pinned ? 'on' : ''].join(' '),
          ariaLabel: note.pinned ? 'Unpin' : 'Pin',
          title: note.pinned ? 'Pinned (click to unpin)' : 'Pin note',
          pressed: note.pinned
        }),
        button(note.archived ? '↺' : '✕', () => void actions.setArchived(note, !note.archived), {
          class: 'icon',
          ariaLabel: note.archived ? 'Restore' : 'Archive',
          title: note.archived ? 'Restore from archive' : 'Archive note'
        }),
        note.archived
          ? button('🗑', () => void actions.remove(note), { class: 'icon danger', ariaLabel: 'Delete permanently', title: 'Delete permanently' })
          : null
      )
    )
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

const TAB_LABELS: Record<Tab, string> = { unread: 'Unread', all: 'All', pinned: 'Pinned', archived: 'Archived' }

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
        snap.unreadCount > 0
          ? button('✓', () => void actions.markAllRead(), { class: 'icon', ariaLabel: 'Mark all read', title: 'Mark all unread notes as read' })
          : null
      )
    ),
    state.feedback
      ? h('div', { key: 'feedback', class: 'callout', attrs: { 'data-tone': 'warning', role: 'status' } }, h('strong', null, 'Notice'), h('div', null, state.feedback))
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
                tab === 'unread' ? `Unread (${snap.unreadCount})` : TAB_LABELS[tab]
              )
            )
          ),
          h(
            'div',
            { class: 'list', attrs: { role: 'tabpanel' } },
            state.tab === 'archived' && notes.length > 0
              ? h('div', { class: 'row end' }, button('Clear Archived', () => void actions.clearArchived(), { class: 'danger small' }))
              : null,
            notes.length === 0
              ? h('div', { key: 'empty', class: 'empty' }, h('strong', null, empty.title), h('div', { class: 'muted small' }, empty.description))
              : notes.map((n) => renderNoteCard(n, state, actions))
          )
        ),
    renderStatus(state, actions)
  )
}
