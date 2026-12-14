import {
  atom,
  derived,
  read,
  set,
  plugin,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  RelativeTime,
  Row,
  Select,
  Separator,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import {
  MAX_REPLY_LENGTH,
  shortNoteId,
  type InboxNote,
  type InboxSnapshot,
  type NoteLevel,
  type ReplyTarget
} from './protocol.ts'

const EMPTY_SNAPSHOT: InboxSnapshot = {
  notes: [],
  unreadCount: 0,
  blockerCount: 0,
  replyEnabled: false,
  status: {
    httpListening: false,
    httpUrl: null,
    httpError: null,
    sshTargetCount: 0,
    peerCount: 0,
    lastSyncAt: null,
    lastError: null,
    remoteWorkspaceCount: 0,
    localWorkspaceCount: 0
  }
}

const snapshotAtom = atom<InboxSnapshot>('snapshot', EMPTY_SNAPSHOT)
const loadingAtom = atom<boolean>('loading', true)
const syncingAtom = atom<boolean>('syncing', false)
const feedbackAtom = atom<string | null>('feedback', null)
const tabAtom = atom<string>('tab', 'unread')
const hostFilterAtom = atom<string>('hostFilter', 'all')
const searchAtom = atom<string>('search', '')

const composeOpenAtom = atom<boolean>('composeOpen', false)
const draftTitleAtom = atom<string>('draftTitle', '')
const draftBodyAtom = atom<string>('draftBody', '')
const draftLevelAtom = atom<string>('draftLevel', 'info')

const replyNoteIdAtom = atom<string | null>('replyNoteId', null)
const replyTargetAtom = atom<ReplyTarget | null>('replyTarget', null)
const replyDraftAtom = atom<string>('replyDraft', '')
const replyBusyAtom = atom<boolean>('replyBusy', false)
const copiedAtom = atom<string | null>('copied', null)

const hostOptionsAtom = derived(() => {
  const { notes } = read(snapshotAtom)
  const hosts = new Set<string>()
  for (const n of notes) {
    if (n.hostLabel) hosts.add(n.hostLabel)
    else if (n.hostId) hosts.add(n.hostId)
  }
  const sorted = [...hosts].sort((a, b) => a.localeCompare(b))
  return [
    { value: 'all', label: 'All hosts' },
    ...sorted.map((h) => ({ value: h, label: h }))
  ]
})

const filteredNotesAtom = derived(() => {
  const { notes } = read(snapshotAtom)
  const tab = read(tabAtom)
  const hostFilter = read(hostFilterAtom)
  const q = read(searchAtom).trim().toLowerCase()

  return notes.filter((n) => {
    if (tab === 'archived') {
      if (!n.archived) return false
    } else {
      if (n.archived) return false
      if (tab === 'unread' && n.read) return false
      if (tab === 'pinned' && !n.pinned) return false
    }

    if (hostFilter !== 'all') {
      const host = n.hostLabel ?? n.hostId ?? 'local'
      if (host !== hostFilter) return false
    }

    if (q) {
      const haystack = [
        n.title,
        n.body,
        n.workspaceName ?? '',
        n.branch ?? '',
        n.hostLabel ?? '',
        n.agent ?? '',
        n.dedupeKey ?? '',
        n.id,
        ...n.tags
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(q)) return false
    }

    return true
  })
})

function levelTone(level: NoteLevel): 'danger' | 'warning' | 'success' | 'accent' {
  if (level === 'blocker') return 'danger'
  if (level === 'warn') return 'warning'
  if (level === 'done') return 'success'
  return 'accent'
}

function levelLabel(level: NoteLevel): string {
  if (level === 'blocker') return 'Blocker'
  if (level === 'warn') return 'Review'
  if (level === 'done') return 'Done'
  return 'Info'
}

function sourceLabel(source: InboxNote['source']): string {
  if (source === 'http') return 'HTTP'
  if (source === 'ssh') return 'SSH'
  if (source === 'file') return 'File'
  if (source === 'marker') return 'Marker'
  if (source === 'agent-event') return 'Agent'
  return 'Manual'
}

async function runAction(work: () => Promise<InboxSnapshot>): Promise<void> {
  try {
    set(feedbackAtom, null)
    const snap = await work()
    set(snapshotAtom, snap)
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleSync(): Promise<void> {
  if (read(syncingAtom)) return
  set(syncingAtom, true)
  try {
    await runAction(() => plugin.request('inbox.sync'))
  } finally {
    set(syncingAtom, false)
  }
}

async function handleAddDraft(): Promise<void> {
  const title = read(draftTitleAtom).trim()
  const body = read(draftBodyAtom).trim()
  if (!title && !body) return

  const level = read(draftLevelAtom) as NoteLevel
  await runAction(() =>
    plugin.request('inbox.add', {
      title: title || body.split('\n')[0].slice(0, 80),
      body,
      level,
      source: 'manual',
      hostId: 'local',
      hostLabel: 'local'
    })
  )
  set(draftTitleAtom, '')
  set(draftBodyAtom, '')
  set(composeOpenAtom, false)
}

async function handleJump(note: InboxNote, openFile = false): Promise<void> {
  try {
    const res = await plugin.request('inbox.jump', { id: note.id, openFile })
    if (!res.ok) {
      set(feedbackAtom, res.message)
    } else {
      set(feedbackAtom, null)
    }
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err))
  }
}

function closeReply(): void {
  set(replyNoteIdAtom, null)
  set(replyTargetAtom, null)
  set(replyDraftAtom, '')
}

async function handleOpenReply(note: InboxNote): Promise<void> {
  set(feedbackAtom, null)
  set(replyNoteIdAtom, note.id)
  set(replyTargetAtom, null)
  set(replyDraftAtom, '')
  try {
    const target = await plugin.request('inbox.replyTarget', { id: note.id })
    if (read(replyNoteIdAtom) === note.id) set(replyTargetAtom, target)
  } catch (err) {
    if (read(replyNoteIdAtom) === note.id) {
      set(replyTargetAtom, {
        ok: false,
        message: err instanceof Error ? err.message : String(err)
      })
    }
  }
}

async function handleSendReply(note: InboxNote, submitted?: string): Promise<void> {
  // Enter hands over what is on screen, which can be newer than the last onChange.
  if (submitted !== undefined) set(replyDraftAtom, submitted)
  const text = (submitted ?? read(replyDraftAtom)).trim()
  const target = read(replyTargetAtom)
  if (!text || read(replyBusyAtom) || !target?.ok || !target.terminalId) return
  set(replyBusyAtom, true)
  try {
    const res = await plugin.request('inbox.reply', {
      id: note.id,
      text,
      terminalId: target.terminalId,
      ...(target.environment ? { environment: target.environment } : {})
    })
    if (res.ok) {
      if (res.snapshot) set(snapshotAtom, res.snapshot)
      closeReply()
      set(feedbackAtom, null)
    } else {
      set(feedbackAtom, res.message)
    }
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(replyBusyAtom, false)
  }
}

async function handleCopy(note: InboxNote, field: 'id' | 'dedupeKey'): Promise<void> {
  try {
    const res = await plugin.request('inbox.copy', { id: note.id, field })
    set(feedbackAtom, res.ok ? null : res.message)
    set(copiedAtom, res.ok ? `${note.id}:${field}` : null)
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err))
  }
}

function truncateEnd(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/**
 * The note's conversation, oldest first. The user's replies are what was typed into the agent's
 * terminal (plain text); the agent's answers are Markdown, drawn by the same sanitized renderer as
 * the note body.
 */
function renderThread(note: InboxNote) {
  const replies = note.replies ?? []
  if (replies.length === 0) return null
  return (
    <Stack gap="xs">
      {replies.map((r) =>
        r.from === 'ai' ? (
          <Box key={r.id} direction="column" gap="xs" padding="sm" border="accent" radius="sm" background="card">
            <Text size="xs" muted>
              <Badge tone="accent">AI</Badge>
              {` ${r.by ?? note.agent ?? 'Agent'} · `}
              <RelativeTime at={r.at} muted />
            </Text>
            <Markdown content={r.text} />
          </Box>
        ) : (
          <Box key={r.id} direction="column" gap="xs" paddingX="sm" paddingY="xs" background="muted" radius="sm">
            <Text size="xs" muted>
              <Badge tone="neutral">You</Badge>
              {` ${r.by ?? 'You'}${r.target ? ` → ${r.target}` : ''} · `}
              <RelativeTime at={r.at} muted />
            </Text>
            <Text size="sm">{r.text}</Text>
          </Box>
        )
      )}
    </Stack>
  )
}

function renderReplyForm(note: InboxNote) {
  const target = read(replyTargetAtom)
  const draft = read(replyDraftAtom)
  const busy = read(replyBusyAtom)

  if (!target) {
    return <Spinner label="Checking reply destination" />
  }

  if (!target.ok) {
    return (
      <Callout tone="warning" title="Cannot reply" icon="warning">
        <Stack gap="xs">
          <Text size="xs">{target.message}</Text>
          <Row justify="end">
            <Button size="xs" variant="ghost" onPress={() => closeReply()}>
              Close
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }

  const length = [...draft].length
  return (
    <Stack gap="xs">
      <Text size="xs" muted>
        {`To: ${target.message}${target.verified === false ? ' (not verified)' : ''}`}
      </Text>
      {note.source === 'agent-event' ? (
        <Text size="xs" tone="warning">
          This agent may be waiting at an approval prompt; the reply and its Enter would answer that prompt.
        </Text>
      ) : null}
      {/* One line on purpose: the terminal gets one line anyway, and Orca's Input sends on Enter
          but not on the Enter that confirms an IME conversion. */}
      <Input
        label="Reply"
        placeholder="Enter to send · typed into the agent's terminal"
        maxLength={MAX_REPLY_LENGTH}
        value={draft}
        disabled={busy}
        onChange={(v) => set(replyDraftAtom, v)}
        onSubmit={(v) => void handleSendReply(note, v)}
      />
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" muted>{`${length} / ${MAX_REPLY_LENGTH}`}</Text>
        <Row gap="xs">
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => closeReply()}>
            Cancel
          </Button>
          <Button
            size="xs"
            variant="solid"
            tone="accent"
            icon="next"
            disabled={busy || !draft.trim()}
            tooltip="Enter"
            onPress={() => void handleSendReply(note)}
          >
            Send Reply
          </Button>
        </Row>
      </Row>
    </Stack>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('inbox.updated', (snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
    })
  )

  void plugin
    .request('inbox.snapshot', undefined, { signal: ctx.signal })
    .then((snap) => {
      set(snapshotAtom, snap)
    })
    .catch((err) => {
      if (!ctx.signal.aborted) {
        set(feedbackAtom, err instanceof Error ? err.message : String(err))
      }
    })
    .finally(() => {
      set(loadingAtom, false)
    })
}

function renderNoteCard(note: InboxNote, replyEnabled: boolean) {
  const canReply = replyEnabled && Boolean(note.terminalId)
  const replyOpen = read(replyNoteIdAtom) === note.id
  const copied = read(copiedAtom)
  const hostText = note.hostLabel ?? note.hostId ?? 'local'
  const canJump = Boolean(note.workspaceId || note.terminalId || note.workspacePath)
  const canOpenFile = Boolean(note.filePath && (note.workspaceId || note.workspacePath))
  const tone = levelTone(note.level)
  const metaParts: string[] = []
  if (note.workspaceName) {
    metaParts.push(note.branch ? `${note.workspaceName} (${note.branch})` : note.workspaceName)
  } else if (note.branch) {
    metaParts.push(note.branch)
  }
  if (note.agent) metaParts.push(note.agent)
  metaParts.push(`via ${sourceLabel(note.source)}`)

  return (
    <Box
      key={note.id}
      direction="column"
      gap="xs"
      padding="sm"
      border={!note.read ? tone : true}
      radius="md"
      background="card"
    >
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={tone}>{levelLabel(note.level)}</Badge>
          <Code>{hostText}</Code>
        </Row>
        <RelativeTime at={note.createdAt} muted />
      </Row>

      <Text weight="semibold" muted={note.read}>
        {!note.read && !note.archived ? <Text tone={tone}>{'● '}</Text> : null}
        {note.title}
      </Text>

      <Text size="xs" muted truncate>
        {metaParts.join(' · ')}
      </Text>

      {note.body ? <Markdown content={note.body} /> : null}

      {renderThread(note)}

      {replyOpen ? renderReplyForm(note) : null}

      <Row gap="xs" align="center" wrap>
        <Button
          size="xs"
          variant="ghost"
          icon={copied === `${note.id}:id` ? 'check' : 'copy'}
          tooltip={`Copy note ID: ${note.id}`}
          onPress={() => void handleCopy(note, 'id')}
        >
          {`id ${shortNoteId(note.id)}`}
        </Button>
        {note.dedupeKey ? (
          <Button
            size="xs"
            variant="ghost"
            icon={copied === `${note.id}:dedupeKey` ? 'check' : 'copy'}
            tooltip={`Copy key: ${note.dedupeKey}`}
            onPress={() => void handleCopy(note, 'dedupeKey')}
          >
            {`key ${truncateEnd(note.dedupeKey, 32)}`}
          </Button>
        ) : null}
      </Row>

      {note.tags.length > 0 ? (
        <Row gap="xs" wrap>
          {note.tags.map((tag) => (
            <Badge key={tag} tone="neutral">
              {`#${tag}`}
            </Badge>
          ))}
        </Row>
      ) : null}

      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" wrap>
          {canJump ? (
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="next"
              onPress={() => void handleJump(note, false)}
            >
              Jump
            </Button>
          ) : null}
          {canReply ? (
            <Button
              size="xs"
              variant={replyOpen ? 'solid' : 'outline'}
              icon="edit"
              tooltip="Reply to the agent's terminal"
              onPress={() => (replyOpen ? closeReply() : void handleOpenReply(note))}
            >
              Reply
            </Button>
          ) : null}
          {canOpenFile ? (
            <Button
              size="xs"
              variant="outline"
              icon="file"
              tooltip={note.filePath}
              onPress={() => void handleJump(note, true)}
            >
              Open File
            </Button>
          ) : null}
        </Row>

        <Row gap="xs">
          <IconButton
            size="xs"
            variant="ghost"
            icon="check"
            label={note.read ? 'Mark unread' : 'Mark read'}
            tooltip={note.read ? 'Mark unread' : 'Mark read'}
            tone={note.read ? 'neutral' : 'success'}
            onPress={() =>
              void runAction(() =>
                plugin.request('inbox.setRead', { id: note.id, read: !note.read })
              )
            }
          />
          <IconButton
            size="xs"
            variant={note.pinned ? 'outline' : 'ghost'}
            icon="star"
            label={note.pinned ? 'Unpin' : 'Pin'}
            tooltip={note.pinned ? 'Pinned (click to unpin)' : 'Pin note'}
            tone={note.pinned ? 'warning' : 'neutral'}
            onPress={() =>
              void runAction(() =>
                plugin.request('inbox.setPinned', { id: note.id, pinned: !note.pinned })
              )
            }
          />
          <IconButton
            size="xs"
            variant="ghost"
            icon={note.archived ? 'refresh' : 'close'}
            label={note.archived ? 'Restore' : 'Archive'}
            tooltip={note.archived ? 'Restore from archive' : 'Archive note'}
            onPress={() =>
              void runAction(() =>
                plugin.request('inbox.setArchived', { id: note.id, archived: !note.archived })
              )
            }
          />
          {note.archived ? (
            <IconButton
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              label="Delete permanently"
              tooltip="Delete permanently"
              onPress={() =>
                void runAction(() => plugin.request('inbox.delete', { id: note.id }))
              }
            />
          ) : null}
        </Row>
      </Row>
    </Box>
  )
}

function renderNoteList(notes: readonly InboxNote[], activeTab: string, replyEnabled: boolean) {
  if (notes.length === 0) {
    const emptyTitle =
      activeTab === 'unread'
        ? 'No unread AI notes'
        : activeTab === 'pinned'
          ? 'No pinned notes'
          : activeTab === 'archived'
            ? 'Archive is empty'
            : 'Inbox is empty'
    const emptyDesc =
      activeTab === 'unread'
        ? 'Notes from local/remote AI agents and blocked-agent alerts will appear here.'
        : 'Adjust your filter or add a quick note.'
    return <EmptyState title={emptyTitle} description={emptyDesc} icon="bell" />
  }

  return (
    <Stack gap="sm">
      {notes.map((note) => renderNoteCard(note, replyEnabled))}
    </Stack>
  )
}

export default function AIInboxPanel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const syncing = read(syncingAtom)
  const feedback = read(feedbackAtom)
  const activeTab = read(tabAtom)
  const hostFilter = read(hostFilterAtom)
  const search = read(searchAtom)
  const composeOpen = read(composeOpenAtom)
  const hostOptions = read(hostOptionsAtom)
  const filtered = read(filteredNotesAtom)

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>AI Inbox</Heading>
          {snap.unreadCount > 0 ? (
            <Badge tone={snap.blockerCount > 0 ? 'danger' : 'warning'}>
              {`${snap.unreadCount} unread`}
            </Badge>
          ) : (
            <Badge tone="success">All caught up</Badge>
          )}
        </Row>
        <Row gap="xs">
          <IconButton
            icon="add"
            label="New note"
            tooltip="Add manual note"
            size="sm"
            variant={composeOpen ? 'solid' : 'outline'}
            tone={composeOpen ? 'accent' : 'neutral'}
            onPress={() => set(composeOpenAtom, !composeOpen)}
          />
          <IconButton
            icon="refresh"
            label="Sync now"
            tooltip="Sync local file, SSH targets, and terminal markers"
            size="sm"
            variant="outline"
            disabled={syncing}
            onPress={() => void handleSync()}
          />
          {snap.unreadCount > 0 ? (
            <IconButton
              icon="check"
              label="Mark all read"
              tooltip="Mark all unread notes as read"
              size="sm"
              variant="outline"
              onPress={() => void runAction(() => plugin.request('inbox.markAllRead', {}))}
            />
          ) : null}
        </Row>
      </Row>

      {feedback ? (
        <Callout tone="warning" title="Notice" icon="warning">
          <Text size="xs">{feedback}</Text>
        </Callout>
      ) : null}

      {snap.status.httpError || snap.status.lastError ? (
        <Callout tone="danger" title="Sync issue" icon="error">
          <Text size="xs">{snap.status.httpError ?? snap.status.lastError ?? ''}</Text>
        </Callout>
      ) : null}

      {composeOpen ? (
        <Card title="Add Note">
          <Stack gap="xs">
            <Input
              label="Title"
              placeholder="Short summary..."
              value={read(draftTitleAtom)}
              onChange={(v) => set(draftTitleAtom, v)}
              onSubmit={() => void handleAddDraft()}
            />
            <Textarea
              label="Details"
              placeholder="Optional details or checklist (Markdown supported)"
              rows={3}
              value={read(draftBodyAtom)}
              onChange={(v) => set(draftBodyAtom, v)}
            />
            <Row justify="between" align="center" gap="xs">
              <Select
                label="Priority"
                labelHidden
                value={read(draftLevelAtom)}
                options={[
                  { value: 'info', label: 'Info' },
                  { value: 'warn', label: 'Review' },
                  { value: 'blocker', label: 'Blocker' },
                  { value: 'done', label: 'Done' }
                ]}
                onChange={(v) => set(draftLevelAtom, v)}
              />
              <Row gap="xs">
                <Button size="sm" variant="ghost" onPress={() => set(composeOpenAtom, false)}>
                  Cancel
                </Button>
                <Button size="sm" variant="solid" tone="accent" onPress={() => void handleAddDraft()}>
                  Save Note
                </Button>
              </Row>
            </Row>
          </Stack>
        </Card>
      ) : null}

      <Row gap="xs" align="center">
        <Input
          label="Search notes"
          labelHidden
          type="search"
          placeholder="Filter by text, workspace, tag..."
          value={search}
          onChange={(v) => set(searchAtom, v)}
        />
        <Select
          label="Host"
          labelHidden
          value={hostFilter}
          options={hostOptions}
          onChange={(v) => set(hostFilterAtom, v)}
        />
      </Row>

      {loading ? (
        <Row gap="xs" align="center">
          <Spinner label="Loading AI Inbox" />
          <Text size="sm" muted>
            Loading notes...
          </Text>
        </Row>
      ) : (
        <Tabs
          label="Inbox view"
          value={activeTab}
          onChange={(v) => set(tabAtom, v)}
        >
          <Tab value="unread" label={`Unread (${snap.unreadCount})`} icon="bell">
            {activeTab === 'unread' ? renderNoteList(filtered, 'unread', snap.replyEnabled) : null}
          </Tab>
          <Tab value="all" label="All" icon="layers">
            {activeTab === 'all' ? renderNoteList(filtered, 'all', snap.replyEnabled) : null}
          </Tab>
          <Tab value="pinned" label="Pinned" icon="star">
            {activeTab === 'pinned' ? renderNoteList(filtered, 'pinned', snap.replyEnabled) : null}
          </Tab>
          <Tab value="archived" label="Archived" icon="folder">
            {activeTab === 'archived' ? (
              <Stack gap="sm">
                {filtered.length > 0 ? (
                  <Row justify="end">
                    <Button
                      size="xs"
                      variant="outline"
                      tone="danger"
                      icon="delete"
                      onPress={() => void runAction(() => plugin.request('inbox.clearArchived', {}))}
                    >
                      Clear Archived
                    </Button>
                  </Row>
                ) : null}
                {renderNoteList(filtered, 'archived', snap.replyEnabled)}
              </Stack>
            ) : null}
          </Tab>
        </Tabs>
      )}

      <Separator />

      <Collapsible
        title="Sync & Receivers"
        description={
          snap.status.httpListening
            ? `HTTP active · ${snap.status.remoteWorkspaceCount} remote WS`
            : `${snap.status.remoteWorkspaceCount} remote WS`
        }
      >
        <Stack gap="xs">
          <Row justify="between">
            <Text size="xs" muted>
              HTTP Push
            </Text>
            <Text size="xs">
              {snap.status.httpListening && snap.status.httpUrl
                ? snap.status.httpUrl
                : 'Disabled'}
            </Text>
          </Row>
          <Row justify="between">
            <Text size="xs" muted>
              SSH Pull Targets
            </Text>
            <Text size="xs">{`${snap.status.sshTargetCount} configured`}</Text>
          </Row>
          <Row justify="between">
            <Text size="xs" muted>
              Sync Peers
            </Text>
            <Text size="xs">{`${snap.status.peerCount} configured`}</Text>
          </Row>
          <Row justify="between">
            <Text size="xs" muted>
              Workspaces
            </Text>
            <Text size="xs">
              {`${snap.status.localWorkspaceCount} local · ${snap.status.remoteWorkspaceCount} remote`}
            </Text>
          </Row>
          {snap.status.lastSyncAt ? (
            <Row justify="between">
              <Text size="xs" muted>
                Last Sync
              </Text>
              <RelativeTime at={snap.status.lastSyncAt} muted />
            </Row>
          ) : null}
        </Stack>
      </Collapsible>
    </Stack>
  )
}
