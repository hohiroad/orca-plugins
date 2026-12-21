import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { settings } from '../src/settings.ts'
import { start } from '../src/worker.ts'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('orca-plugin.json', root)))
const work = {
  worktreeId: 'key-a',
  path: '/home/dev/work/app',
  repo: 'app',
  repoId: 'repo-a',
  branch: 'topic',
  agents: [{ address: 'term_a', hasLivePty: true, state: 'waiting' }]
}
const local = { id: 'key-a', hostId: 'local', path: work.path }
const ok = (result) => ({ ok: true, result })

async function setup(t, overrides = {}) {
  const requests = {},
    commands = {},
    events = {},
    calls = [],
    changes = []
  const register = (map) => (name, fn) => {
    map[name] = fn
    return {
      dispose() {
        delete map[name]
      }
    }
  }
  const opts = {
    workspaces: [local],
    terminals: [{ id: 'term_a' }],
    focused: true,
    settings: { environments: '["dev-box"]' },
    switch: ok({ focus: { navigated: true } }),
    activate: ok({ worktreeId: 'id:key-a', hostWindow: 'requested' }),
    local: [work],
    paired: [work],
    ...overrides
  }
  const api = {
    log: (...args) => calls.push(['log', ...args]),
    grantedCapabilities: ['workspace:read', 'terminal:read', 'workspace:write', 'agent:read', 'settings:own'],
    panels: { handle: register(requests), post: (event, data) => changes.push([event, data]) },
    events: { on: register(events) },
    commands: { register: register(commands) },
    settings: {
      get: async () => {
        if (opts.settingsError) throw Error('unavailable')
        return opts.settings
      },
      onDidChange: (fn) => register(events)('settings', fn)
    },
    host: {
      call: async (name, args) => {
        calls.push([name, args])
        if (opts.denied === name) throw Error('private-marker')
        return opts
      }
    }
  }
  let active = 0,
    max = 0
  const run = async (file, args) => {
    calls.push([file, ...args])
    if (file === 'ssh') return opts.remote
    switch (args[0] + ' ' + args[1]) {
      case 'worktree ps': {
        const rows = args.includes('dev-box') ? opts.paired : opts.local
        active++
        max = Math.max(max, active)
        await opts.wait
        active--
        return rows ? ok({ worktrees: rows }) : { ok: false }
      }
      case 'terminal read':
        return ok({ terminal: { status: 'running', tail: ['private-marker'] } })
      case 'terminal switch':
        await opts.onSwitch?.()
        return opts.switch
      case 'worktree activate':
        return opts.activate
      case 'repo list':
        return ok({ repos: [{ id: 'repo-a', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } }] })
      case 'repo view':
        if (opts.repoError) throw Error('unavailable')
        return { nameWithOwner: 'example/app' }
      case 'pr list':
        await opts.listWait
        return opts.prs ?? []
      default:
        throw Error('unexpected')
    }
  }
  const stop = start(api, { run, folder: async (p) => p !== '/gone' })
  t.after(stop)
  const get = () => requests['board.get']({})
  const jump = (key, generation = get().generation) =>
    requests['board.jump']({ workerId: get().workerId, key, generation })
  const refresh = () => requests['board.refresh']({})
  const count = (prefix) => calls.filter((c) => c.join(' ').startsWith(prefix)).length
  await tick()
  return {
    requests,
    commands,
    events,
    changes,
    opts,
    api,
    get,
    refresh,
    jump,
    calls,
    count,
    stop,
    max: () => max
  }
}
test('manifestContract', () => {
  const fields = manifest.contributes.settings
  assert.deepEqual(settings(Object.fromEntries(fields.map((f) => [f.key, f.default]))), settings({}))
  for (const key of ['limit', 'interval', 'freshHours']) {
    const { minimum, maximum, default: value } = fields.find((f) => f.key === key)
    assert.equal(settings({})[key], value)
    assert.equal(settings({ [key]: minimum - 1 })[key], minimum)
    assert.equal(settings({ [key]: maximum + 1 })[key], maximum)
  }
  assert.equal(manifest.contributes.commands[0].title, 'Workspace Board を更新')
  assert.equal(manifest.id, 'workspace-board')
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.engines.orca, '>=1.4.291')
  for (const key of ['panels', 'commands', 'statusBarItems'])
    assert.equal(manifest.contributes[key].length, 1)
  for (const path of [manifest.main, manifest.contributes.panels[0].entry])
    assert.ok(existsSync(new URL(path, root)))
})
test('workerRequests', async (t) => {
  const f = await setup(t)
  const before = f.get()
  assert.ok(Array.isArray(before.rows))
  let release
  f.opts.wait = new Promise((resolve) => {
    release = resolve
  })
  const result = await Promise.race([f.refresh(), tick().then(() => null)])
  assert.deepEqual(result, { generation: before.generation, refreshing: true })
  assert.equal(f.get().refreshing, true)
  release()
  await tick()
  assert.ok(f.get().generation > before.generation)
  assert.equal(f.changes.at(-1)[0], 'board.changed')
  assert.doesNotMatch(JSON.stringify(f.changes), /private-marker|\/home\/dev|term_a/)
  assert.equal((await f.jump('bad')).ok, false)
  f.opts.paired = null
  f.refresh()
  await tick()
  assert.equal(f.get().rows.length, 1)
  assert.equal(f.get().failures.length, 1)
})
test('localJump', async (t) => {
  const f = await setup(t)
  f.calls.length = 0
  assert.equal((await f.jump('0')).ok, true)
  assert.deepEqual(f.calls.slice(-2), [
    ['terminal.list', { workspaceId: 'key-a' }],
    ['terminal.focus', { terminalId: 'term_a' }]
  ])
  f.opts.terminals = []
  f.opts.opened = true
  assert.equal((await f.jump('0')).ok, true)
  assert.deepEqual(f.calls.at(-1), ['workspace.open', { workspaceId: 'key-a' }])
  f.opts.terminals = [{ id: 'term_a' }]
  f.opts.focused = false
  assert.equal((await f.jump('0')).ok, false)
  f.opts.denied = 'terminal.focus'
  assert.equal((await f.jump('0')).ok, false)
  f.opts.workspaces = [{ ...local, hostId: 'runtime:dev-box' }]
  f.opts.focused = true
  f.opts.denied = ''
  assert.equal((await f.jump('0')).ok, false)
  assert.equal(f.count('orca'), 0)
})
test('pairedJump', async (t) => {
  const f = await setup(t)
  const g = f.get().generation
  f.calls.length = 0
  assert.equal((await f.jump('1')).ok, true)
  assert.deepEqual(f.calls, [
    ['orca', 'terminal', 'switch', '--environment', 'dev-box', '--terminal', 'term_a', '--json']
  ])
  f.opts.switch = { ok: false, error: { code: 'terminal_not_found' } }
  assert.equal((await f.jump('1')).ok, true)
  assert.deepEqual(f.calls.at(-1), [
    'orca',
    'worktree',
    'activate',
    '--environment',
    'dev-box',
    '--worktree',
    'id:key-a',
    '--json'
  ])
  f.opts.switch = { ok: false, error: { code: 'denied' } }
  assert.equal((await f.jump('1')).ok, false)
  assert.equal(f.count('orca worktree activate'), 1)
  f.refresh()
  await tick()
  f.calls.length = 0
  f.opts.switch = ok({ focus: { navigated: true } })
  assert.equal((await f.jump('1', g)).ok, false)
  f.api.grantedCapabilities = f.api.grantedCapabilities.filter((c) => c !== 'workspace:write')
  assert.equal((await f.jump('1')).ok, false)
  assert.deepEqual(f.calls, [])
})
test('読み取りの許可を 1 つでも外したら、移動の前も途中も Orca を動かさない', async (t) => {
  for (const drop of ['workspace:read', 'terminal:read', 'agent:read', 'settings:own'])
  for (const during of [false, true]) {
    const f = await setup(t)
    const input = { workerId: f.get().workerId, generation: f.get().generation, key: '1' }
    const withdraw = () => {
      f.api.grantedCapabilities = f.api.grantedCapabilities.filter((c) => c !== drop)
    }
    if (during) {
      f.opts.switch = { ok: false, error: { code: 'terminal_not_found' } }
      f.opts.onSwitch = withdraw
    } else withdraw()
    f.calls.length = 0
    const result = await f.requests['board.jump'](input)
    assert.equal(result.ok, false, drop)
    assert.equal(f.count('orca terminal switch'), during ? 1 : 0, drop)
    assert.equal(f.count('orca worktree activate'), 0, drop)
    f.stop()
  }
})
test('移動のどの段で読み取りの許可を外しても、プラグインを止めても、その後の呼び出しをせず失敗を返す', async (t) => {
  const cases = [
    { key: '0', at: 'workspace.list', calls: ['workspace.list'] },
    { key: '0', at: 'terminal.list', calls: ['workspace.list', 'terminal.list'] },
    { key: '0', at: 'terminal.list', terminals: [], calls: ['workspace.list', 'terminal.list'] },
    { key: '0', at: 'terminal.focus', calls: ['workspace.list', 'terminal.list', 'terminal.focus'] },
    { key: '1', at: 'terminal switch', calls: ['orca'] }
  ]
  for (const c of cases)
  for (const stop of [false, true]) {
    const f = await setup(t, { opened: true, ...(c.terminals && { terminals: c.terminals }) })
    const withdraw = stop
      ? () => f.stop()
      : () => {
          f.api.grantedCapabilities = f.api.grantedCapabilities.filter((k) => k !== 'agent:read')
        }
    const call = f.api.host.call
    f.api.host.call = async (name, args) => {
      const value = await call(name, args)
      if (name === c.at) withdraw()
      return value
    }
    if (c.at === 'terminal switch') f.opts.onSwitch = withdraw
    f.calls.length = 0
    const result = await f.jump(c.key)
    assert.equal(result.ok, false, JSON.stringify(c))
    assert.deepEqual(f.calls.map(([name]) => name), c.calls, JSON.stringify(c))
    f.stop()
  }
})
test('読み取りの許可が無ければ、更新でも設定の読み直しでも何も読まず拒否だけを知らせる', async (t) => {
  const f = await setup(t)
  let reads = 0
  const get = f.api.settings.get
  f.api.settings.get = async () => (reads++, get())
  f.api.grantedCapabilities = f.api.grantedCapabilities.filter((k) => k !== 'agent:read')
  for (const action of [() => f.refresh(), () => f.events.settings()]) {
    f.calls.length = 0
    f.changes.length = 0
    action()
    await tick()
    assert.deepEqual(f.calls.filter(([name]) => name !== 'statusBar.update'), [])
    assert.equal(reads, 0)
    assert.ok(f.changes.length > 0)
    assert.ok(f.changes.every(([, s]) => !s.rows.length && !s.machines.length))
    assert.match(f.changes.at(-1)[1].failures.join(), /拒否/)
    assert.doesNotMatch(f.changes.at(-1)[1].failures.join(), /収集/)
  }
})
test('snapshotIsolation', async (t) => {
  const f = await setup(t)
  assert.equal(f.get().rows.length, 2)
  let release
  f.opts.wait = new Promise((resolve) => {
    release = resolve
  })
  f.refresh()
  await tick()
  f.opts.settings = { environments: '[]' }
  f.opts.local = []
  f.events.settings()
  await tick()
  assert.deepEqual(f.get().rows, [])
  f.changes.length = 0
  release()
  await tick()
  assert.ok(f.changes.length > 0)
  assert.ok(f.changes.every(([, s]) => !s.rows.length))
  f.api.grantedCapabilities = []
  f.calls.length = 0
  f.refresh()
  await tick()
  assert.equal(f.count('orca'), 0)
  assert.match(f.get().failures.join(), /拒否/)
})
test('readOnlySurface', async (t) => {
  const f = await setup(t)
  assert.equal(f.count('orca terminal read'), 2)
  assert.deepEqual(manifest.capabilities.map((c) => c.kind).sort(), [
    'agent:read',
    'settings:own',
    'terminal:read',
    'workspace:read',
    'workspace:write'
  ])
  for (const [file, domain, op] of f.calls) {
    if (file === 'statusBar.update') continue
    assert.ok(
      ['orca worktree ps', 'orca terminal read', 'orca repo list', 'gh repo view', 'gh pr list'].includes(
        [file, domain, op].join(' ')
      )
    )
  }
  f.calls.length = 0
  assert.deepEqual(Object.keys(f.requests).sort(), ['board.get', 'board.jump', 'board.refresh'])
  for (const method of ['board.send', 'board.cleanup']) assert.equal(f.requests[method], undefined)
  const input = { workerId: f.get().workerId, generation: f.get().generation, key: '0', argv: ['anything'] }
  await f.requests['board.jump'](input)
  assert.deepEqual(f.calls, [])
  assert.throws(() => f.requests['board.refresh']({ path: 'other' }))
})
test('statusCounts', async (t) => {
  const f = await setup(t)
  assert.equal(f.calls.filter((c) => c[0] === 'statusBar.update').at(-1)[1].text, 'あなた待ち 2')
  f.opts.local = [
    work,
    { ...work, worktreeId: 'b', isMainWorktree: true },
    { ...work, worktreeId: 'c', agents: [], path: '/gone' }
  ]
  f.opts.paired = [
    { ...work, agents: [] },
    { ...work, worktreeId: 'd', agents: [{ ...work.agents[0], state: 'working' }] }
  ]
  assert.ok(f.commands['workspace-board.refresh'])
  assert.equal(manifest.contributes.statusBarItems[0].command, 'workspace-board.refresh')
  assert.equal(f.commands['workspace-board.refresh'](), 'Workspace Board を更新中')
  await tick()
  assert.equal(f.count('orca worktree ps'), 4)
  f.opts.paired.push({ ...work, worktreeId: 'second', agents: [{ ...work.agents[0], state: 'done' }] })
  f.opts.paired.push({ ...work, worktreeId: 'third', repo: 'other', repoId: 'repo-b', agents: [] })
  f.refresh()
  await tick()
  assert.equal(f.calls.filter((c) => c[0] === 'statusBar.update').at(-1)[1].text, 'あなた待ち 2・止まっている 1')
  f.opts.paired.pop()
  f.opts.paired.pop()
  f.refresh()
  await tick()
  assert.equal(f.calls.filter((c) => c[0] === 'statusBar.update').at(-1)[1].text, 'あなた待ち 1')
})
test('coalescedRefresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t)
  const advance = async (ms) => {
    t.mock.timers.tick(ms)
    await tick()
  }
  f.calls.length = 0
  await advance(299999)
  assert.equal(f.count('orca'), 0)
  await advance(1)
  assert.equal(f.count('gh pr list'), 1)
  f.calls.length = 0
  for (let i = 0; i < 50; i++) {
    f.events['agent.status.changed']()
    await advance(100)
  }
  await advance(399)
  assert.equal(f.count('orca'), 0)
  await advance(1)
  assert.equal(f.count('orca worktree ps'), 2)
  assert.equal(f.count('gh'), 0)
  await advance(300000)
  assert.equal(f.count('gh pr list'), 1)
  let release
  f.opts.wait = new Promise((resolve) => {
    release = resolve
  })
  f.calls.length = 0
  f.refresh()
  f.refresh()
  f.events['agent.status.changed']()
  await advance(500)
  f.events['agent.status.changed']()
  await advance(500)
  release()
  await tick()
  assert.equal(f.max(), 1)
  assert.equal(f.count('orca worktree ps'), 4)
  assert.equal(f.count('gh pr list'), 1)
  f.stop()
  await advance(300000)
  assert.equal(f.count('orca worktree ps'), 4)
})

test('docsContract', () => {
  const file = new URL('README.md', root)
  const docs = existsSync(file) ? readFileSync(file, 'utf8') : ''
  for (const heading of [
    'Features',
    'Read-only behavior',
    'Classification',
    'Settings',
    'Installation',
    'Limitations'
  ])
    assert.equal(docs.split('## ' + heading + '\n').length, 2)
  for (let i = 0; i <= 6; i++) assert.ok(docs.includes('R' + i))
  assert.match(docs, /Japanese/)
  assert.ok(docs.includes('node workspace-board/once.mjs'))
  assert.ok(existsSync(new URL('once.mjs', root)))
  assert.equal(existsSync(new URL('../README.md', root)), false)
})

test('manualDuringEvent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t)
  f.calls.length = 0
  let release
  f.opts.wait = new Promise((resolve) => {
    release = resolve
  })
  f.events['agent.status.changed']()
  t.mock.timers.tick(500)
  await tick()
  f.refresh()
  release()
  await tick()
  assert.equal(f.count('gh pr list'), 1)
  assert.equal(f.max(), 1)
})

test('disposeDuringScan', async (t) => {
  const f = await setup(t)
  let release
  f.opts.wait = new Promise((resolve) => {
    release = resolve
  })
  f.refresh()
  await tick()
  f.stop()
  f.calls.length = 0
  f.changes.length = 0
  release()
  await tick()
  assert.deepEqual(f.changes, [])
  assert.deepEqual(f.calls, [])
})

test('pairedJump focus result', async (t) => {
  const f = await setup(t, { switch: ok({ focus: { navigated: false } }) })
  assert.deepEqual(await f.jump('1'), { ok: false, message: 'Orca で移動できませんでした' })
  assert.equal(f.count('orca worktree activate'), 0)
})
test('pairedJump host window', async (t) => {
  const f = await setup(t, { switch: { ok: false, error: { code: 'terminal_not_found' } } })
  for (const hostWindow of ['none', 'unavailable']) {
    f.opts.activate = ok({ worktreeId: 'id:key-a', hostWindow })
    assert.deepEqual(await f.jump('1'), { ok: false, message: 'Orca で移動できませんでした' })
  }
  f.opts.activate = ok({ worktreeId: 'id:key-a' })
  assert.equal((await f.jump('1')).ok, true)
})
test('pairedJump missing handles', async (t) => {
  const f = await setup(t)
  for (const code of ['terminal_handle_stale', 'terminal_exited', 'terminal_gone']) {
    f.calls.length = 0
    f.opts.switch = { ok: false, error: { code } }
    assert.equal((await f.jump('1')).ok, true, code)
    assert.equal(f.count('orca worktree activate --environment dev-box --worktree id:key-a --json'), 1)
  }
})
test('refresh retries settings', async (t) => {
  const f = await setup(t, { settingsError: true })
  assert.match(f.get().failures.join(), /設定/)
  assert.equal(f.count('orca'), 0)
  f.opts.settingsError = false
  const result = f.refresh()
  await tick()
  assert.equal(f.get().rows.length, 2)
  assert.equal(result.refreshing, true)
  assert.deepEqual(f.get().failures, [])
})
test('configured interval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t, { settings: { interval: 60 } })
  f.calls.length = 0
  t.mock.timers.tick(59999)
  await tick()
  assert.equal(f.count('orca'), 0)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.count('orca worktree ps'), 1)
})
for (const change of ['settings', 'consent']) {
  test('snapshotIsolation final ledger ' + change, async (t) => {
    const f = await setup(t)
    const pending = Promise.withResolvers()
    f.opts.remote = pending.promise
    f.opts.local = []
    f.opts.settings = {
      environments: '["dev-box"]',
      ledgerPath: '~/notes/<name>/ledger.md',
      sshHosts: '{"dev-box":"dev-ssh"}'
    }
    await f.events.settings()
    await tick()
    assert.equal(f.count('ssh'), 1)
    f.changes.length = 0
    if (change === 'settings') {
      f.opts.settings = {}
      await f.events.settings()
    } else f.api.grantedCapabilities = []
    pending.resolve({ text: Buffer.from('stale').toString('base64'), cut: false, mtime: 1000 })
    await tick()
    assert.ok(f.changes.length)
    assert.ok(f.changes.every(([, board]) => !board.rows.length))
    if (change === 'consent') assert.deepEqual(f.changes.at(-1)[1].failures, ['読み取りが拒否されました'])
  })
}
test('snapshotIsolation local ledger after revocation', async (t) => {
  let reads = 0
  const spy = t.mock.method(fs, 'lstat', async () => {
    reads++
    throw Object.assign(Error(), { code: 'ENOENT' })
  })
  syncBuiltinESMExports()
  t.after(() => {
    spy.mock.restore()
    syncBuiltinESMExports()
  })
  const f = await setup(t, { settings: { ledgerPath: '~/notes/<name>/ledger.md' } })
  assert.equal(reads, 1)
  const pending = Promise.withResolvers()
  f.opts.listWait = pending.promise
  f.calls.length = 0
  f.refresh()
  await tick()
  assert.equal(f.count('gh pr list'), 1)
  f.api.grantedCapabilities = []
  pending.resolve()
  await tick()
  assert.equal(reads, 1)
  assert.deepEqual(f.changes.at(-1)[1].rows, [])
})
test('worker restart identity', async (t) => {
  const f = await setup(t)
  const id = f.get().workerId
  assert.ok(id)
  f.refresh()
  await tick()
  assert.equal(f.get().workerId, id)
  f.stop()
  assert.notEqual((await setup(t)).get().workerId, id)
})

test('jump requires current worker identity', async (t) => {
  const f = await setup(t)
  const { generation, workerId } = f.get()
  f.calls.length = 0
  for (const key of ['0', '1']) {
    for (const identity of [{ workerId: 'previous' }, {}]) {
      const result = await f.requests['board.jump']({ key, generation, ...identity })
      assert.equal(result.ok, false)
      assert.ok(result.message)
      assert.deepEqual(f.calls, [])
    }
  }
  for (const key of ['0', '1']) {
    assert.ok((await f.requests['board.jump']({ key, generation, workerId })).ok)
  }
})

test('oversize event skips external evidence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t, {
    settings: {
      environments: '["dev-box"]', limit: 1000,
      ledgerPath: '~/notes/<name>/ledger.md', sshHosts: '{"dev-box":"dev-ssh"}'
    },
    local: [{ ...work, isMainWorktree: true }],
    paired: Array.from({ length: 950 }, (_, i) => ({
      ...work, agents: [], displayName: 'w'.repeat(180), worktreeId: 'key-' + i
    }))
  })
  assert.match(f.get().failures.join(), /収集結果が大きすぎます/)
  assert.ok(f.count('gh pr list') && f.count('ssh'))
  f.calls.length = 0
  f.events['agent.status.changed']()
  t.mock.timers.tick(500)
  await tick()
  assert.deepEqual([f.count('gh'), f.count('ssh'), f.count('orca')], [0, 0, 0])
  assert.deepEqual(await f.jump('0'), { ok: false, message: '移動先がありません。更新してください。' })
})

test('successful slug survives full scans', async (t) => {
  const f = await setup(t)
  f.refresh()
  await tick()
  assert.equal(f.count('gh pr list'), 2)
  assert.equal(f.count('gh repo view'), 1)
})

test('failed slug retries on next scan', async (t) => {
  const f = await setup(t, { repoError: true, paired: [] })
  f.opts.repoError = false
  f.refresh()
  await tick()
  assert.equal(f.count('gh repo view'), 2)
  assert.equal(f.count('gh pr list'), 1)
})

test('working workspace focuses a live terminal on either machine', async (t) => {
  const rows = [{ ...work, agents: [{ ...work.agents[0], state: 'working' }] }]
  const f = await setup(t, { local: rows, paired: rows })
  assert.ok((await f.jump('1')).ok)
  assert.equal(f.count('orca terminal switch'), 1)
  assert.equal(f.count('orca worktree activate'), 0)
  assert.ok((await f.jump('0')).ok)
  assert.equal(f.count('terminal.focus'), 1)
})

test('端末がないペア環境はワークスペースを開く', async (t) => {
  const f = await setup(t, { paired: [{ ...work, agents: [] }] })
  assert.ok((await f.jump('1')).ok)
  assert.equal(f.count('orca terminal switch'), 0)
  assert.equal(f.count('orca worktree activate --environment dev-box --worktree id:key-a --json'), 1)
})

test('ステータスバー更新失敗時も発言はログに出さない', async (t) => {
  const local = [{ ...work, agents: [{ ...work.agents[0], lastAssistantMessage: '作業を終えました' }] }]
  const f = await setup(t, { local, denied: 'statusBar.update' })

  assert.equal(f.get().rows[0].lastAssistantMessage, '作業を終えました')
  const logs = f.calls.filter(([method]) => method === 'log')
  assert.ok(logs.length)
  assert.doesNotMatch(JSON.stringify(logs), /作業を終えました/)
})

test('環境と workspace ごとに移動キーを保ち、消えた行のキーを再利用しない', async (t) => {
  const b = { ...work, worktreeId: 'key-b', agents: [] }
  const f = await setup(t, { paired: [work, b] })
  const [local, aKey, bKey] = f.get().rows.map((row) => row.key)
  assert.notEqual(local, aKey)
  assert.notEqual(aKey, bKey)
  f.opts.paired = [b, work]
  await f.refresh()
  await tick()
  assert.deepEqual(f.get().rows.map((row) => row.key), [local, bKey, aKey])
  assert.ok((await f.jump(aKey)).ok)
  assert.equal(f.count('orca terminal switch --environment dev-box --terminal term_a'), 1)
  f.opts.paired = [{ ...b, worktreeId: 'key-c' }]
  await f.refresh()
  await tick()
  assert.ok(![local, aKey, bKey].includes(f.get().rows[1].key))
  assert.equal((await f.jump(aKey)).ok, false)
})

for (const stale of [false, true]) {
  test('pairedJump 中の再描画後も' + (stale ? '古い端末から移動し直す' : '成功を返す'), async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const f = await setup(t)
    const generation = f.get().generation
    if (stale) f.opts.switch = { ok: false, error: { code: 'terminal_not_found' } }
    f.opts.onSwitch = async () => {
      f.events['agent.status.changed']()
      t.mock.timers.tick(500)
      await tick()
    }
    const result = await f.jump('1', generation)
    assert.ok(f.get().generation > generation)
    assert.equal(f.count('orca terminal switch'), 1)
    assert.equal(f.count('orca worktree activate --environment dev-box --worktree id:key-a'), stale ? 1 : 0)
    assert.equal(result.ok, true)
  })
}

test('event で一度消えて戻った行も、前の全体の読み取りの PR を保つ', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const merged = { number: 7, state: 'MERGED', headRefName: 'topic', updatedAt: '2026-01-01T00:00Z',
    mergedAt: '2026-01-01T00:00Z', headRepository: { nameWithOwner: 'example/app' } }
  const f = await setup(t, { paired: [], prs: [merged] })
  assert.match(f.get().rows[0].pr, /#7/)
  for (const rows of [[], [work]]) {
    f.opts.local = rows
    f.events['agent.status.changed']()
    t.mock.timers.tick(500)
    await tick()
  }
  assert.match(f.get().rows[0].pr, /#7/)
})

test('読み取りの許可を外したら、行が無くても前の環境名と失敗を返さない', async (t) => {
  for (const local of [[], [work]])
  for (const drop of [undefined, 'workspace:read', 'terminal:read', 'agent:read', 'settings:own']) {
    const f = await setup(t, { local, paired: undefined })
    const before = f.get()
    assert.ok(before.machines.length && before.failures.length)
    f.api.grantedCapabilities = drop ? f.api.grantedCapabilities.filter((c) => c !== drop) : []
    f.changes.length = 0
    const after = f.get()
    assert.deepEqual([after.rows, after.machines, after.notes, after.failures], [[], [], [], ['読み取りが拒否されました']])
    assert.equal(f.changes.length, 1)
    f.get()
    assert.equal(f.changes.length, 1)
    f.stop()
  }
})

test('壊れた依頼は受け付けず、移動先の無い鍵や曖昧な作業場所には移動しない', async (t) => {
  const f = await setup(t)
  for (const input of [null, 'x', 5, true, [], { extra: 1 }]) {
    assert.throws(() => f.requests['board.get'](input), /Invalid request/, JSON.stringify(input))
    assert.throws(() => f.requests['board.refresh'](input), /Invalid request/, JSON.stringify(input))
  }
  assert.deepEqual(await f.jump('9'), { ok: false, message: '移動先がありません。更新してください。' })
  f.opts.workspaces = [{ ...local, id: 'other-1' }, { ...local, id: 'other-2' }]
  f.calls.length = 0
  assert.deepEqual(await f.jump('0'), { ok: false, message: 'ワークスペースを開けませんでした · リポジトリを特定できません' })
  assert.deepEqual(f.calls.map(([name]) => name), ['workspace.list'])
})

test('結果を捨てたら移動先と前の収集も捨て、設定が読めない間は知らせで読み直さない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t)
  const key = '0'
  f.opts.settingsError = true
  f.events.settings()
  await tick()
  assert.match(f.get().failures.join(), /設定/)
  assert.deepEqual(await f.jump(key), { ok: false, message: '移動先がありません。更新してください。' })
  f.calls.length = 0
  f.events['agent.status.changed']()
  t.mock.timers.tick(500)
  await tick()
  assert.equal(f.count('orca'), 0)
  assert.match(f.get().failures.join(), /設定/)
  f.opts.settingsError = false
  f.events.settings()
  await tick()
  assert.equal(f.get().rows.length, 2)
  f.api.grantedCapabilities = f.api.grantedCapabilities.filter((k) => k !== 'agent:read')
  f.get()
  f.api.grantedCapabilities.push('agent:read')
  f.calls.length = 0
  f.events['agent.status.changed']()
  t.mock.timers.tick(500)
  await tick()
  assert.equal(f.count('orca'), 0)
})

test('知らせでの読み直しは次の全体の読み取りの時刻を動かさず、止めたら知らせも依頼も受けない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t, { settings: { environments: '["dev-box"]', interval: 60 } })
  t.mock.timers.tick(50000)
  f.events['agent.status.changed']()
  t.mock.timers.tick(500)
  await tick()
  f.calls.length = 0
  t.mock.timers.tick(9500)
  await tick()
  assert.equal(f.count('orca worktree ps'), 2)
  f.calls.length = 0
  t.mock.timers.tick(59000)
  await tick()
  assert.equal(f.count('orca worktree ps'), 0)
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(f.count('orca worktree ps'), 2)
  f.calls.length = 0
  t.mock.timers.tick(30000)
  f.events.settings()
  await tick()
  assert.equal(f.count('orca worktree ps'), 2)
  t.mock.timers.tick(59000)
  await tick()
  assert.equal(f.count('orca worktree ps'), 2)
  f.events['agent.status.changed']()
  f.stop()
  f.calls.length = 0
  t.mock.timers.tick(60000)
  await tick()
  assert.deepEqual(f.calls, [])
  assert.equal(f.requests['board.get'], undefined)
})

test('設定を続けて変えたら、後の設定だけを使う', async (t) => {
  const f = await setup(t)
  const slow = Promise.withResolvers()
  const get = f.api.settings.get
  f.api.settings.get = () => slow.promise
  f.events.settings()
  f.api.settings.get = get
  f.opts.settings = { environments: '[]' }
  f.events.settings()
  await tick()
  slow.resolve({ environments: '["dev-box"]' })
  await tick()
  f.calls.length = 0
  f.refresh()
  await tick()
  assert.equal(f.count('orca worktree ps --environment dev-box'), 0)
  assert.equal(f.count('orca worktree ps'), 1)
})
