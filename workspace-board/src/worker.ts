import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import type { OrcaWorkerApi } from 'orca/worker'
import { collect, type Cache } from './collect.ts'
import { execute, type Runner, code } from './io.ts'
import { empty, type Snapshot, type Target } from './model.ts'
import { settings, type Config } from './settings.ts'

const panelEventLimit = 256 * 1024
const envelopeReserve = 12144
const missingTerminals = new Set([
  'terminal_not_found',
  'terminal_handle_stale',
  'terminal_exited',
  'terminal_gone'
])

async function navigate(api: OrcaWorkerApi, t: Target, run: Runner, guard: () => void) {
  guard()
  if (t.environment) {
    const scope = ['--environment', t.environment]
    if (t.terminal) {
      const r = await run('orca', ['terminal', 'switch', ...scope, '--terminal', t.terminal, '--json'])
      if (r?.ok === true) return r.result?.focus?.navigated === true
      if (!missingTerminals.has(r?.error?.code)) throw Error('denied')
    }
    guard()
    const r = await run('orca', ['worktree', 'activate', ...scope, '--worktree', t.selector, '--json'])
    return r?.ok === true && r.result?.hostWindow !== 'none' && r.result?.hostWindow !== 'unavailable'
  }
  const { workspaces } = await api.host.call('workspace.list', {})
  const candidates = workspaces.filter(
    (w) => (w.hostId === 'local' || w.hostId === null) && w.path === t.path
  )
  const workspace =
    candidates.find((w) => w.id === t.id) ?? (candidates.length === 1 ? candidates[0] : undefined)
  if (!workspace) throw Error('ambiguous')
  const input = { workspaceId: workspace.id }
  if (t.terminal) {
    guard()
    const { terminals } = await api.host.call('terminal.list', input)
    const terminal = terminals.find((item) => item.id === t.terminal)
    if (terminal) {
      guard()
      return (await api.host.call('terminal.focus', { terminalId: terminal.id })).focused === true
    }
  }
  guard()
  return (await api.host.call('workspace.open', input)).opened === true
}

function validate(input: unknown, keys: string[] = []) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(input, k))
  )
    throw Error('Invalid request')
}
export function start(api: OrcaWorkerApi, options: Parameters<typeof collect>[1] = {}) {
  const workerId = randomUUID()
  let board = { ...empty(), workerId }
  let targets = new Map<string, Target>()
  const rowKeys = new Map<string, string>()
  const slugCache = new Map<string, string>()
  let cache: Cache | undefined
  let config: Config | undefined
  let epoch = 0
  let disposed = false
  let running: 'event' | 'full' | undefined
  let queued: 'full' | 'event' | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  const canRead = () =>
    ['workspace:read', 'terminal:read', 'agent:read', 'settings:own'].every((kind) =>
      api.grantedCapabilities.includes(kind)
    )
  function publish(snapshot: Snapshot) {
    if (Buffer.byteLength(JSON.stringify(snapshot)) > panelEventLimit - envelopeReserve) {
      targets.clear()
      cache = undefined
      snapshot = { ...empty(), failures: ['収集結果が大きすぎます。ワークスペース数の上限を下げてください。'] }
    }
    board = { ...snapshot, workerId, generation: board.generation + 1 }
    const yours = board.rows.filter((r) => r.group === 'yours').length
    const stopped = board.rows.filter((r) => r.group === 'stopped').length
    const text = 'あなた待ち ' + yours + (stopped ? '・止まっている ' + stopped : '')
    void api.host.call('statusBar.update', { id: 'counts', text }).catch(() => {
      if (!disposed) api.log('ステータスバーを更新できませんでした')
    })
    api.panels.post('board.changed', board)
  }
  const denied = '読み取りが拒否されました'
  function clear(reason?: string) {
    targets.clear()
    cache = undefined
    const snapshot = empty()
    if (reason) snapshot.failures.push(reason)
    publish(snapshot)
  }
  async function refresh(mode: 'event' | 'full' = 'full') {
    if (disposed || !config) return
    if (running) {
      if (mode === 'event') queued = queued ?? mode
      else if (running === 'event') queued = 'full'
      return
    }
    // Keep the oversize diagnostic until a full scan can rebuild the evidence.
    if (mode === 'event' && !cache) return
    const version = epoch
    const current = () => !disposed && version === epoch
    const allowed = () => current() && canRead()
    running = mode
    board = { ...board, refreshing: true }
    if (mode === 'full') clearTimeout(timer)
    try {
      if (!canRead()) {
        clear(denied)
        return
      }
      const {
        targets: next,
        cache: sources,
        ...snapshot
      } = await collect(config, { ...options, allowed, rowKeys, slugCache, cache: mode === 'event' ? cache : undefined })
      if (!current()) return
      if (!canRead()) {
        clear(denied)
        return
      }
      targets = next
      // An event scan sees only the rows listed right now; keep the full scan's evidence for rows that drop out briefly.
      cache = mode === 'event' && cache ? new Map([...cache, ...sources]) : sources
      publish(snapshot)
    } catch (error) {
      if (current()) clear('収集 ' + code(error))
    } finally {
      running = undefined
      if (!disposed && config) {
        if (current() && mode === 'full')
          timer = setTimeout(() => {
            if (running) queued = 'full'
            else void refresh()
          }, config.interval * 1000)
        const next = queued
        queued = undefined
        if (next) void refresh(next)
      }
    }
  }
  async function configure() {
    const version = ++epoch
    clearTimeout(timer)
    clearTimeout(debounce)
    queued = undefined
    config = undefined
    if (version > 1) clear()
    try {
      if (!canRead()) throw Error('denied')
      board = { ...board, refreshing: true }
      const raw = await api.settings.get()
      if (disposed || epoch !== version) return
      config = settings(raw as Record<string, unknown>)
      if (running) queued = 'full'
      else void refresh()
    } catch (error) {
      if (!disposed && epoch === version) clear('設定 ' + code(error))
    }
  }
  function manual() {
    if (config) void refresh()
    else if (!disposed && !board.refreshing) void configure()
    return { generation: board.generation, refreshing: board.refreshing }
  }
  const subscriptions = [
    api.panels.handle('board.get', (input) => {
      validate(input)
      // Without read access nothing from an earlier scan may be returned, not even machine names or failures;
      // only a board already cleared for the denial is kept, so the panel is not told again.
      if (!canRead() && board.failures.join() !== denied) clear(denied)
      return board
    }),
    api.panels.handle('board.refresh', (input) => {
      validate(input)
      return manual()
    }),
    api.panels.handle('board.jump', async (input) => {
      try {
        validate(input, ['workerId', 'key', 'generation'])
        const { workerId: source, key, generation } = input as Pick<Snapshot, 'workerId' | 'generation'> & {
          key: string
        }
        if (generation !== board.generation) throw Error('denied')
        const guard = () => {
          if (
            disposed ||
            source !== workerId ||
            !canRead() ||
            !api.grantedCapabilities.includes('workspace:write')
          )
            throw Error('denied')
        }
        const target = targets.get(key)
        if (!target) return { ok: false, message: '移動先がありません。更新してください。' }
        const ok = await navigate(api, target, options.run ?? execute, guard)
        guard()
        return { ok, message: ok ? 'ワークスペースを開きました' : 'Orca で移動できませんでした' }
      } catch (error) {
        return { ok: false, message: 'ワークスペースを開けませんでした · ' + code(error) }
      }
    }),
    api.commands.register('workspace-board.refresh', () => {
      manual()
      return 'Workspace Board を更新中'
    }),
    api.settings.onDidChange(configure),
    api.events.on('agent.status.changed', () => {
      clearTimeout(debounce)
      debounce = setTimeout(() => void refresh('event'), 500)
    })
  ]
  void configure()
  return () => {
    if (disposed) return
    disposed = true
    clearTimeout(timer)
    clearTimeout(debounce)
    for (const sub of subscriptions) sub.dispose()
  }
}
let stop: (() => void) | undefined
export default function activate(api: OrcaWorkerApi) {
  stop = start(api)
}
export function deactivate() {
  stop?.()
  stop = undefined
}
