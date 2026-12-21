import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, rm, utimes, chmod, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { collect } from '../src/collect.ts'
import { settings } from '../src/settings.ts'
import { execute, limited } from '../src/io.ts'
import { remoteLedgerReader } from '../src/ledger.ts'

const agent = { address: 'term_a', hasLivePty: true, state: 'done' }
const sshLedger = (text, mtime, cut = false) => ({ text: Buffer.from(text).toString('base64'), cut, mtime })
const work = {
  worktreeId: 'key-a',
  repo: 'app',
  repoId: 'repo-a',
  branch: 'refs/heads/topic',
  path: '/home/dev/work/topic-coord',
  agents: []
}
const pair = { selector: '--environment dev-box' }
const ok = (result) => ({ ok: true, result })
const pr = {
  headRepository: { nameWithOwner: 'example/app' },
  number: 7,
  state: 'OPEN',
  headRefName: 'topic',
  updatedAt: '2026-01-01T00:00Z',
  mergedAt: '2026-01-01T00:00Z',
  closedAt: '2026-01-01T00:00Z'
}
const detail = {
  state: 'OPEN',
  number: 7,
  isDraft: false,
  mergeStateStatus: 'DIRTY',
  statusCheckRollup: [
    {
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/example/app/actions/runs/5/job/11'
    }
  ]
}
function fixture(overrides = {}) {
  const calls = []
  const responses = {
    'worktree ps': ok({ worktrees: [work], hostScope: { omittedHostSelectors: [pair, pair] } }),
    'terminal read': ok({ terminal: { status: 'running', tail: ['sample'] } }),
    'repo list': ok({ repos: [{ id: 'repo-a', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } }] }),
    'repo view': { nameWithOwner: 'example/app' },
    'pr list': [],
    ...overrides
  }
  const run = async (file, args, options) => {
    calls.push({ file, args, options })
    const value = responses[file === 'ssh' ? 'ssh' : args[0] === 'api' ? 'api' : args.slice(0, 2).join(' ')]
    if (value === undefined) throw Error('Unexpected operation')
    return typeof value === 'function' ? value(args, options) : value
  }
  const get = (raw = {}, extra = {}) => collect(settings(raw), { run, folder: async () => true, ...extra })
  const find = (op) => calls.filter((c) => c.args.join(' ').startsWith(op))
  return { get, find, calls, responses }
}
test('Orca が作業中・入力待ちと伝える端末は、状態の値がそれ以外でも作業中・入力待ちとして分ける', async () => {
  for (const [program, screen, cause] of [['working', '5h 3% · 7d 100%', 'working'], ['waiting', 'sample', 'input']]) {
    const f = fixture({
      'worktree ps': ok({ worktrees: [{ ...work, agents: [{ ...agent, state: 'idle', programStatus: { state: program } }] }] }),
      'terminal read': ok({ terminal: { status: 'running', tail: [screen] } })
    })
    const r = (await f.get()).rows[0]
    assert.deepEqual([r.rule, r.cause], ['R2', cause], program)
  }
})
test('受け取った値が崩れていたら、その段の取得失敗として出し、先へ進まない', async () => {
  const red = (extra) => ({ ...detail, statusCheckRollup: [{ ...detail.statusCheckRollup[0], ...extra }] })
  const cases = [
    ['repo view', { 'repo view': { nameWithOwner: 'example app' } }, 'local · topic-coord · リポジトリ 解析失敗'],
    ['pr list not array', { 'pr list': 'x' }, 'local · topic-coord · PR 解析失敗'],
    ['pr number', { 'pr list': [{ ...pr, number: 0 }] }, 'local · topic-coord · PR 解析失敗'],
    ['pr state', { 'pr list': [{ ...pr, state: 'DRAFT' }] }, 'local · topic-coord · PR 解析失敗'],
    ['pr head', { 'pr list': [{ ...pr, headRefName: 7 }] }, 'local · topic-coord · PR 解析失敗'],
    ['view number', { 'pr list': [pr], 'pr view': { ...detail, number: 8 } }, 'local · topic-coord · PR 詳細 解析失敗'],
    ['view state', { 'pr list': [pr], 'pr view': { ...detail, state: 'MERGED' } }, 'local · topic-coord · PR 詳細 解析失敗'],
    ['view draft', { 'pr list': [pr], 'pr view': { ...detail, isDraft: undefined } }, 'local · topic-coord · PR 詳細 解析失敗'],
    ['annotation message', { 'pr list': [pr], 'pr view': detail, api: [{ message: 7 }] }, 'local · topic-coord · 注記 解析失敗'],
    ['details url', { 'pr list': [pr], 'pr view': red({ detailsUrl: 'https://example.org/' + 'a'.repeat(24) + '5/job/11' }), api: [] }, 'local · topic-coord · 注記 解析失敗'],
    ['job', { 'pr list': [pr], 'pr view': red({ detailsUrl: 'https://github.com/example/app/actions/runs/5/x' }), api: [] }, 'local · topic-coord · 注記 解析失敗'],
    ['ps worktrees', { 'worktree ps': ok({ worktrees: {} }) }, 'local · 一覧 解析失敗'],
    ['ps omitted', { 'worktree ps': ok({ worktrees: [work], hostScope: { omittedHostSelectors: {} } }) }, 'local · 一覧 解析失敗'],
    ['ps scope text', { 'worktree ps': ok({ worktrees: [work], hostScope: 'bad' }) }, 'local · 一覧 解析失敗'],
    ['ps scope list', { 'worktree ps': ok({ worktrees: [work], hostScope: [] }) }, 'local · 一覧 解析失敗'],
    ['ps scope null', { 'worktree ps': ok({ worktrees: [work], hostScope: null }) }, 'local · 一覧 解析失敗'],
    ['ps omitted null', { 'worktree ps': ok({ worktrees: [work], hostScope: { omittedHostSelectors: null } }) }, 'local · 一覧 解析失敗'],
    ['ps denied', { 'worktree ps': { ok: false } }, 'local · 一覧 アクセス拒否'],
    ['omitted selector', { 'worktree ps': ok({ worktrees: [work], hostScope: { omittedHostSelectors: [{ selector: 7 }] } }) }, 'local · 環境指定が無効です'],
    ['terminal ok', { 'worktree ps': ok({ worktrees: [{ ...work, agents: [agent] }] }), 'terminal read': { ok: false, result: { terminal: { status: 'running', tail: [] } } } }, 'local · topic-coord · 画面 解析失敗'],
    ['terminal status', { 'worktree ps': ok({ worktrees: [{ ...work, agents: [agent] }] }), 'terminal read': ok({ terminal: { tail: [] } }) }, 'local · topic-coord · 画面 解析失敗'],
    ['terminal tail', { 'worktree ps': ok({ worktrees: [{ ...work, agents: [agent] }] }), 'terminal read': ok({ terminal: { status: 'running', tail: 'x' } }) }, 'local · topic-coord · 画面 解析失敗']
  ]
  for (const [name, overrides, failure] of cases) {
    const f = fixture(overrides)
    const board = await f.get()
    assert.deepEqual(board.failures.filter((x) => x.startsWith('local')), [failure], name)
    if (name.startsWith('terminal')) assert.equal(board.rows[0].cause, 'fetch-failed', name)
    assert.equal(f.find('api').length, name === 'annotation message' ? 1 : 0, name)
  }
})
test('収集の各段は、読めた値だけで次へ進み、読めなければ止まる', async () => {
  const local = (board) => board.failures.filter((x) => x.startsWith('local'))
  const paired = (board) => board.failures.filter((x) => x.startsWith('dev-box'))
  let f = fixture({ 'pr list': [pr], 'pr view': detail, api: [] })
  assert.deepEqual(local(await f.get()), [])
  assert.equal(f.find('api').length, 1)
  assert.deepEqual(f.find('worktree ps')[0].args, ['worktree', 'ps', '--limit', '100', '--json'])
  f = fixture({ 'pr list': [pr], 'pr view': { ...detail, mergeStateStatus: 'CLEAN', statusCheckRollup: [{ state: 'FAILURE', detailsUrl: 'x' }] }, api: [] })
  const red = await f.get()
  assert.deepEqual([red.rows[0].cause, local(red)], ['ci-failed', []])
  assert.equal(f.find('api').length, 0)
  f = fixture({ 'worktree ps': ok({ worktrees: [work, work] }) })
  assert.equal((await f.get()).rows.length, 1)
  for (const [repos, failure] of [
    [{ ok: false }, 'dev-box · topic-coord · PR アクセス拒否'],
    [ok({ repos: {} }), 'dev-box · topic-coord · PR 解析失敗'],
    [ok({ repos: [{ id: 'repo-a', gitRemoteIdentity: { canonicalKey: 7 } }, { id: 'repo-b', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } }] }), 'dev-box · topic-coord · PR リポジトリを特定できません'],
    [ok({ repos: [{ id: 'repo-a', gitRemoteIdentity: { canonicalKey: 7 } }, { id: 'repo-a', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } }] })]
  ]) {
    f = fixture({ 'repo list': repos })
    assert.deepEqual(paired(await f.get()), failure ? [failure] : [])
  }
  let allowed = true
  f = fixture({ 'worktree ps': () => ((allowed = false), ok({ worktrees: [work] })) })
  let folders = 0
  await assert.rejects(f.get({}, { allowed: () => allowed, folder: async () => (folders++, true) }), /denied/)
  assert.equal(folders, 0)
  for (const [folder, failures, cause] of [
    [async () => { throw Error('timeout') }, ['local · topic-coord · フォルダ タイムアウト', 'local · topic-coord · PR リポジトリを特定できません'], 'fetch-failed'],
    [async () => false, [], 'folder-missing']
  ]) {
    f = fixture()
    const board = await f.get({}, { folder })
    assert.equal(f.find('repo view').length, 0)
    assert.deepEqual([local(board), board.rows[0].cause], [failures, cause])
  }
  f = fixture({ 'repo view': () => { throw Error('timeout') } })
  assert.deepEqual(local(await f.get()), ['local · topic-coord · リポジトリ タイムアウト'])
  const parent = { ...work, worktreeId: 'p', path: '/home/dev/work/p', agents: [{ ...agent, address: 'term_p', state: 'working' }] }
  f = fixture({ 'worktree ps': ok({ worktrees: [parent, { ...work, parentWorktreeId: 'p', agents: [agent] }] }) })
  const child = (await f.get()).rows.find((r) => r.name === 'topic-coord')
  assert.deepEqual([child.cause, child.group, child.reason], ['coordinated', 'delegated', 'coordinator が見ている'])
})
test('scopedEvidence', async () => {
  const f = fixture({
    'worktree ps': ok({
      worktrees: [
        {
          ...work,
          agents: [
            agent,
            { ...agent, address: 'term_b', hasLivePty: false },
            { ...agent, address: 'session' }
          ]
        }
      ],
      hostScope: { omittedHostSelectors: [pair, pair] }
    })
  })
  const board = await f.get()
  assert.equal(board.rows.length, 2)
  assert.notEqual(board.rows[0].key, board.rows[1].key)
  assert.deepEqual(
    f.find('terminal read').map((c) => c.args),
    [
      ['terminal', 'read', '--terminal', 'term_a', '--screen', '--json'],
      ['terminal', 'read', '--terminal', 'term_a', '--screen', '--environment', 'dev-box', '--json']
    ]
  )
  assert.equal(f.find('worktree ps').length, 2)
  f.calls.length = 0
  await f.get({ environments: '["dev-two"]' })
  assert.ok(f.calls.every((c) => !c.args.includes('dev-box')))
  const ps = f.responses['worktree ps']
  f.responses['worktree ps'] = (args) =>
    args.includes('dev-box') ? { ok: false, error: 'private-marker' } : ps
  f.responses['terminal read'] = () => {
    throw Error('timeout')
  }
  const retry = await f.get()
  assert.equal(retry.rows.length, 1)
  assert.equal(retry.rows[0].rule, 'R6')
  assert.equal(retry.failures.length, 2)
  assert.doesNotMatch(
    JSON.stringify(retry.rows) + JSON.stringify(retry.failures),
    /private-marker|\/home\/dev/
  )
  ps.result.worktrees[0].agents[0] = { ...agent, state: 'working' }
  assert.equal((await f.get()).rows[0].state, 'Running')
})
test('main checkouts skip PR and ledger reads', async () => {
  const main = { ...work, worktreeId: 'key-m', branch: 'refs/heads/main', path: '/home/dev/work/app', isMainWorktree: true }
  const f = fixture({
    'worktree ps': (args) =>
      ok({
        worktrees: args.includes('--environment') ? [{ ...main, worktreeId: 'key-p' }] : [main],
        hostScope: { omittedHostSelectors: [pair] }
      }),
    'repo view': () => {
      throw Error('no GitHub remote')
    },
    ssh: sshLedger('Closed', 2000)
  })
  const board = await f.get({ sshHosts: '{"dev-box":"dev-ssh"}', ledgerPath: '~/notes/<name>/ledger.md' })
  assert.deepEqual(board.rows.map((r) => [r.machine, r.state, r.rule]), [
    ['local', 'Permanent', 'R0'],
    ['dev-box', 'Permanent', 'R0']
  ])
  assert.deepEqual(board.failures, [])
  assert.equal(f.find('pr list').length, 0)
  assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
})
test('scopedPr', async () => {
  const f = fixture({
    'pr list': [{ ...pr, number: 4, state: 'CLOSED' }, pr, { ...pr, number: 9, headRefName: 'other' }],
    'pr view': detail,
    api: [{ message: 'payments have failed' }]
  })
  const board = await f.get()
  assert.equal(board.rows.length, 2)
  assert.deepEqual(
    f.find('pr list').map((c) => c.args),
    [
      [
        'pr',
        'list',
        '--repo',
        'example/app',
        '--state',
        'all',
        '--limit',
        '300',
        '--json',
        'number,state,headRefName,updatedAt,headRepository,mergedAt,closedAt'
      ]
    ]
  )
  assert.deepEqual(
    f.find('pr view').map((c) => c.args),
    [
      [
        'pr',
        'view',
        '7',
        '--repo',
        'example/app',
        '--json',
        'number,state,mergeStateStatus,baseRefName,isDraft,statusCheckRollup'
      ]
    ]
  )
  assert.equal(f.find('api repos/example/app/check-runs/11/annotations').length, 1)
  assert.match(board.rows[0].reason, /課金/)
  f.responses.api = [{ message: 'Spending limit' }]
  assert.match((await f.get()).rows[0].reason, /課金/)
  f.responses.api = () => {
    throw Error('denied')
  }
  f.responses['pr view'] = { ...detail, mergeStateStatus: 'CLEAN' }
  const red = await f.get()
  assert.match(red.rows[0].reason, /失敗/)
  assert.match(red.failures.join(), /注記/)
  f.responses['pr view'] = () => {
    throw Error('timeout')
  }
  assert.equal((await f.get()).rows[0].reason, '取得失敗')
  f.responses['pr list'] = () => {
    throw Error('403 private-marker')
  }
  const denied = await f.get()
  assert.equal(denied.rows[0].pr, '取得失敗')
  assert.doesNotMatch(JSON.stringify(denied.rows) + JSON.stringify(denied.failures), /#7|private-marker/)
  f.responses['pr list'] = []
  assert.equal((await f.get()).rows[0].pr, '—')
})
test('listLimit', async () => {
  const list = Array.from({ length: 300 }, (_, i) => ({ ...pr, number: i + 1, headRefName: 'other' }))
  const f = fixture({ 'pr list': list })
  const board = await f.get()
  assert.deepEqual(board.notes, ['example/app · 直近の PR 300件のみ'])
  assert.equal(board.rows[0].pr, '直近300件に該当なし')
  assert.match(board.rows[0].reason, /理由不明/)
  assert.deepEqual(board.failures, [])
  list.pop()
  assert.equal((await f.get()).notes.length, 0)
})
test('scopedLedger', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'topic')
  await mkdir(dir)
  const path = join(dir, 'ledger.md')
  await writeFile(path, 'old\nready\n\n')
  await utimes(path, 1, 1)
  const raw = {
    ledgerPath: root + '/<name>/ledger.md',
    ledgerName: '^(.+)-coord$',
    sshHosts: '{"dev-box":"dev-ssh"}'
  }
  const f = fixture({ ssh: sshLedger('remote ready', 2000) })
  const paths = []
  const board = await f.get(raw, {
    folder: async (p) => {
      paths.push(p)
      return true
    }
  })
  assert.deepEqual(paths, [work.path])
  assert.match(board.rows[0].reason, /ready.*00:00:01/)
  assert.match(board.rows[1].reason, /remote ready.*00:00:02/)
  const remote = f.calls.find((c) => c.file === 'ssh')
  assert.ok(!remoteLedgerReader.includes("'"))
  assert.deepEqual(remote.args, [
    '-oBatchMode=yes',
    '-oStrictHostKeyChecking=yes',
    '-oRequestTTY=no',
    '-oClearAllForwardings=yes',
    '-oForwardAgent=no',
    '-oForwardX11=no',
    '--',
    'dev-ssh',
    "python3 -c '" + remoteLedgerReader + "'"
  ])
  assert.ok(!remote.args.join(' ').includes(root))
  assert.equal(JSON.parse(remote.options.input).name, 'topic')
  const read = () =>
    JSON.parse(execFileSync('python3', ['-c', remoteLedgerReader], { input: remote.options.input }))
  assert.deepEqual(read(), sshLedger('old\nready\n\n', 1000))
  await rm(path)
  assert.equal((await f.get(raw)).rows[0].rule, 'R6')
  assert.equal(read().missing, true)
  await symlink('/dev/null', path)
  assert.ok(read().failed)
  assert.match((await f.get(raw)).failures.join(), /台帳/)
  await rm(path)
  await mkdir(path)
  assert.ok(read().failed)
  f.calls.length = 0
  const denied = await f.get(
    { ...raw, sshHosts: '{}' },
    {
      folder: async () => {
        throw Object.assign(Error(), { code: 'EACCES' })
      }
    }
  )
  assert.match(denied.failures.join(), /フォルダ/)
  assert.match(denied.failures.join(), /台帳/)
  assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
  assert.equal((await f.get({}, { folder: async () => false })).rows[0].rule, 'R0')
})
test('無効な設定は、項目ごとに 1 回だけ知らせ、その項目を使わない', () => {
  const only = (raw, key) => {
    const config = settings(raw)
    assert.deepEqual(config.failures, ['設定 · ' + key + ' が無効です'], JSON.stringify(raw))
    return config
  }
  assert.deepEqual(only({ environments: '[["dev-box"]]' }, 'environments').names, [])
  assert.deepEqual(only({ environments: '["local"]' }, 'environments').names, [])
  for (const key of ['interval', 'limit', 'freshHours'])
    assert.equal(only({ [key]: 'x' }, key)[key], settings({})[key])
  only({ ledgerName: '(' }, 'ledgerName')
  for (const sshHosts of ['[]', '[["dev-box","dev-ssh"]]', '"dev-ssh"']) assert.equal(only({ sshHosts }, 'sshHosts').hosts.size, 0)
  const pattern = { pattern: 'x', state: 'Waiting', reason: '理由', next: '確認' }
  assert.equal(settings({ patterns: JSON.stringify([pattern]) }).patterns.length, 1)
  for (const change of [{ state: 'Done' }, { reason: 7 }, { next: 7 }, { reason: '\u0007' }, { next: ' ' }])
    assert.equal(only({ patterns: JSON.stringify([{ ...pattern, ...change }]) }, 'patterns').patterns.length, 0)
  assert.equal(only({ ledgerPath: ['/<name>/ledger.md'] }, 'ledgerPath').path, '')
  assert.deepEqual(settings({ sshHosts: '{"a":"-x","b":"-y"}', patterns: '[{},{}]' }).failures,
    ['設定 · sshHosts が無効です', '設定 · patterns が無効です'])
})

test('settingsContract', async () => {
  const defaults = settings({})
  assert.equal(defaults.interval, 300)
  assert.equal(defaults.limit, 100)
  assert.equal(defaults.freshHours, 2)
  assert.equal(settings({ interval: 1 }).interval, 30)
  const f = fixture({
    'worktree ps': ok({
      worktrees: [{ ...work, agents: [agent] }],
      hostScope: { omittedHostSelectors: [pair] }
    }),
    'terminal read': ok({ terminal: { status: 'running', tail: ['HOLD-XYZ'] } })
  })
  const board = await f.get({
    environments: 'bad',
    limit: 120,
    patterns: '[{"pattern":"HOLD-XYZ","state":"Waiting","reason":"Hold","next":"Ask"}]'
  })
  assert.deepEqual(board.failures, ['設定 · environments が無効です'])
  assert.equal(f.find('worktree ps').length, 1)
  assert.ok(f.calls[0].args.includes('120'))
  assert.equal(board.rows[0].reason, 'Hold')
  f.responses['terminal read'] = ok({ terminal: { status: 'running', tail: ['Resume from summary'] } })
  const invalid = await f.get({
    patterns: '[{"pattern":"["}]',
    sshHosts: '{"dev-box":"-bad"}',
    ledgerPath: '../<name>/x'
  })
  assert.ok(invalid.failures.length >= 3)
  assert.equal(invalid.rows[0].rule, 'R1')
  assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
})
test('runnerContract', async () => {
  for (const [output, err, pattern] of [
    ['{}', null, null],
    ['invalid', null, /parse/],
    ['', { killed: true }, /timeout/],
    ['', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, /oversize/]
  ]) {
    let options
    const args = ['worktree', 'ps', '--json']
    const promise = execute('orca', args, {}, (file, argv, opts, cb) => {
      options = opts
      assert.deepEqual(argv, args)
      cb(err, output)
      return {}
    })
    if (pattern) await assert.rejects(promise, pattern)
    else assert.deepEqual(await promise, {})
    assert.equal(options.shell, false)
    assert.equal(options.timeout, 60000)
    assert.ok(options.maxBuffer > 0)
  }
})

test('prOrder', async () => {
  const newer = { ...pr, state: 'MERGED', updatedAt: '2026-01-02T00:00Z' }
  const older = { ...pr, state: 'MERGED', number: 20 }
  for (const items of [
    [{ ...newer, state: 'CLOSED', number: 9 }, { ...pr, state: 'MERGED' }],
    [older, newer],
    [newer, older],
    [{ ...newer, number: 6 }, newer],
    [newer, { ...newer, number: 6 }]
  ]) {
    const board = await fixture({ 'pr list': items }).get()
    assert.equal(board.rows[0].pr, '#7 マージ済み')
  }
  const board = await fixture({
    'pr list': [newer, { ...pr, number: 1 }],
    'pr view': { ...detail, number: 1 },
    api: []
  }).get()
  assert.equal(board.rows[0].pr, '#1 オープン')
})
test('ledgerBoundaries', async () => {
  const f = fixture({
    ssh: sshLedger('Closed\nready', 1000),
    'worktree ps': (args) =>
      ok({
        worktrees: args.includes('dev-box') ? [work] : [{ ...work, path: '/home/dev/work/app' }],
        hostScope: { omittedHostSelectors: [pair] }
      })
  })
  const raw = {
    ledgerName: '^(.+)-coord$',
    ledgerClosed: '^Closed',
    ledgerPath: '~/notes/<name>/ledger.md',
    sshHosts: '{"dev-box":"dev-ssh"}'
  }
  assert.equal((await f.get(raw)).rows[1].state, 'Done')
  f.responses.ssh = sshLedger('old\nClosed', 1000)
  const closed = (await f.get({ ...raw, ledgerClosed: '^Closed$' })).rows[1]
  assert.equal(closed.rule, 'R4')
  assert.equal(closed.state, 'Done')
  const command = f.calls.find((c) => c.file === 'ssh').args
  f.responses.ssh = sshLedger(['Closed', ...Array(7).fill('x'), 'Resume from summary'].join('\n'), 1000)
  const result = await f.get({ ...raw, ledgerPath: '~/other/<name>/entry.md' })
  assert.equal(result.rows[1].rule, 'R6')
  assert.deepEqual(f.calls.filter((c) => c.file === 'ssh').at(-1).args, command)
  f.responses.ssh = () => {
    throw Error('timeout')
  }
  assert.match((await f.get(raw)).failures.join(), /台帳 タイムアウト/)
  for (const alias of ['-bad', 'x\n', 'x y', 'x;', '"x"']) {
    f.calls.length = 0
    const denied = await f.get({ ...raw, sshHosts: JSON.stringify({ 'dev-box': alias }) })
    assert.match(denied.failures.join(), /sshHosts/)
    assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
  }
  for (const segment of ['..', '%2e%2e', '%252e%252e', 'a:b', 'a\n', 'x y']) {
    assert.equal(settings({ ledgerPath: '~/' + segment + '/<name>/file' }).path, '')
  }
})

test('手元と SSH の台帳の読み手は、同じ置き方に同じ答えを返す', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const raw = { ledgerPath: root + '/<name>/ledger.md', ledgerName: '^(.+)-coord$', sshHosts: '{"dev-box":"dev-ssh"}' }
  const python = (input) => JSON.parse(execFileSync('python3', ['-c', remoteLedgerReader], { input }))
  const f = fixture({ ssh: (_args, options) => python(options.input) })
  const layouts = [
    ['missing', async () => mkdir(join(root, 'topic')), [], 'unknown'],
    ['empty', async () => (await mkdir(join(root, 'topic')), writeFile(join(root, 'topic', 'ledger.md'), '')), [], 'unknown'],
    ['linked folder', async () => (await mkdir(join(root, 'real')), await writeFile(join(root, 'real', 'ledger.md'), 'x'),
      symlink(join(root, 'real'), join(root, 'topic'))), ['台帳 アクセス拒否'], 'fetch-failed'],
    ['linked file', async () => (await mkdir(join(root, 'topic')), await writeFile(join(root, 'other.md'), 'x'),
      symlink(join(root, 'other.md'), join(root, 'topic', 'ledger.md'))), ['台帳 アクセス拒否'], 'fetch-failed'],
    ['folder', async () => mkdir(join(root, 'topic', 'ledger.md'), { recursive: true }), ['台帳 アクセス拒否'], 'fetch-failed'],
    ['fifo', async () => (await mkdir(join(root, 'topic')), execFileSync('mkfifo', [join(root, 'topic', 'ledger.md')])), ['台帳 アクセス拒否'], 'fetch-failed'],
    ['unreadable', async () => (await mkdir(join(root, 'topic')), await writeFile(join(root, 'topic', 'ledger.md'), 'x'),
      chmod(join(root, 'topic', 'ledger.md'), 0)), ['台帳 アクセス拒否'], 'fetch-failed']
  ]
  for (const [name, make, failures, cause] of layouts) {
    for (const entry of await readdir(root)) await rm(join(root, entry), { recursive: true, force: true })
    await make()
    const board = await f.get(raw)
    for (const [i, machine] of ['local', 'dev-box'].entries()) {
      assert.deepEqual(board.failures.filter((x) => x.startsWith(machine)), failures.map((x) => machine + ' · topic-coord · ' + x), name + ' ' + machine)
      assert.equal(board.rows[i].cause, cause, name + ' ' + machine)
    }
  }
  for (const input of [{ name: '..' }, { name: 'a/b' }, { name: '' }, { name: 'topic', template: root + '/<name>//ledger.md' }])
    assert.deepEqual(python(JSON.stringify({ template: root + '/<name>/ledger.md', ...input })), { failed: true }, JSON.stringify(input))
  f.calls.length = 0
  for (const [path, failure] of [['/home/dev/work/app', undefined], ['/home/dev/work/..-coord', '台帳 アクセス拒否']]) {
    f.responses['worktree ps'] = ok({ worktrees: [{ ...work, path }], hostScope: { omittedHostSelectors: [pair] } })
    const board = await f.get(raw)
    assert.equal(board.failures.some((x) => x.endsWith('台帳 アクセス拒否')), !!failure, path)
  }
  assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
  f.responses['worktree ps'] = ok({ worktrees: [work], hostScope: { omittedHostSelectors: [pair] } })
  assert.ok((await f.get({ ...raw, sshHosts: '{}' })).failures.includes('dev-box · topic-coord · 台帳 SSH の接続先が未設定です'))
})

test('psScopeAndSelector', async () => {
  const f = fixture({
    'worktree ps': ok({ worktrees: [{ ...work, address: { environment: 'Dev Box', worktree: 'id:key-a' } }] })
  })
  const b = await f.get({ environments: '["dev-box"]' })
  assert.equal(b.rows.length, 2)
  assert.equal(b.targets.get('1').selector, 'id:key-a')
  assert.equal(b.targets.get('1').environment, 'dev-box')
  assert.equal(b.targets.get('0').environment, undefined)
})

test('読めないワークスペースは失敗として出し、移動先には安全な指定だけを使う', async () => {
  const bad = [
    { ...work, worktreeId: '-bad' },
    { ...work, worktreeId: ' bad' },
    { ...work, worktreeId: 'a\u0007' },
    { ...work, worktreeId: 7 },
    { ...work, worktreeId: 'rel', path: 'work/topic' },
    { ...work, worktreeId: 'agents', agents: {} },
    { ...work, worktreeId: 'agents-null', agents: null },
    { ...work, worktreeId: '' },
    { ...work, worktreeId: 'path', path: 7 },
    ...['branch', 'repo', 'repoId', 'displayName', 'parentWorktreeId'].map((k) => ({ ...work, worktreeId: k, [k]: ['x'] })),
    ...['branch', 'repo', 'repoId', 'displayName'].map((k) => ({ ...work, worktreeId: k + '-null', [k]: null })),
    { ...work, worktreeId: 'main', isMainWorktree: 'true' },
    { ...work, worktreeId: 'main-null', isMainWorktree: null },
    ...[null, 'term_a', [], { hasLivePty: 'true' }, { address: 7 }, { state: ['waiting'] }, { lastAssistantMessage: 7 },
      { programStatus: 'working' }, { programStatus: [] }, { programStatus: { state: ['working'] } },
      { hasLivePty: null }, { address: null }, { state: null }, { programStatus: null }, { programStatus: { state: null } }]
      .map((a, i) => ({ ...work, worktreeId: 'agent' + i, agents: [agent, a && typeof a === 'object' && !Array.isArray(a) ? { ...agent, ...a } : a, agent] }))
  ]
  const f = fixture({ 'worktree ps': ok({ worktrees: [...bad, work] }) })
  const board = await f.get()
  assert.equal(board.rows.length, 1)
  const empty = { ...work, parentWorktreeId: null, agents: [{ ...agent, lastAssistantMessage: null }] }
  const kept = await fixture({ 'worktree ps': ok({ worktrees: [empty] }) }).get()
  assert.deepEqual([kept.rows.length, kept.failures], [1, []])
  assert.equal(board.failures.filter((x) => x === 'local · ワークスペースの解析失敗').length, bad.length)
  for (const [worktree, selector] of [
    ['topic-alias', 'topic-alias'],
    ['--help', 'id:key-a'],
    [' topic', 'id:key-a'],
    ['topic\n', 'id:key-a'],
    [7, 'id:key-a']
  ]) {
    f.responses['worktree ps'] = ok({ worktrees: [{ ...work, address: { worktree } }] })
    assert.equal((await f.get()).targets.get('0').selector, selector, JSON.stringify(worktree))
  }
  f.responses['worktree ps'] = ok({ worktrees: [{ ...work, worktreeId: 'folder:/home/dev/work/topic-coord' }] })
  assert.equal((await f.get()).targets.get('0').selector, 'folder:/home/dev/work/topic-coord')
})
test('failureAndResume', async () => {
  const f = fixture({
    'worktree ps': ok({ worktrees: [{ ...work, agents: [agent] }] }),
    'terminal read': ok({ terminal: { status: 'running', tail: ['Resume from summary'] } }),
    'pr list': () => {
      throw Error('502 private-marker')
    }
  })
  const b = await f.get()
  assert.equal(b.rows[0].state, 'Waiting')
  assert.equal(b.rows[0].pr, '取得失敗')
  assert.deepEqual(b.failures, ['local · topic-coord · PR 利用不可'])
  f.responses['pr list'] = [pr]
  f.responses['pr view'] = { ...detail, statusCheckRollup: undefined }
  assert.equal((await f.get()).rows[0].pr, '#7 オープン（取得失敗）')
})

test('cachedSources', async () => {
  const f = fixture({ 'pr list': [{ ...pr, state: 'MERGED' }] })
  const board = await f.get()
  f.calls.length = 0
  const options = { cache: board.cache, folder: async () => assert.fail('event folder read') }
  const reused = await f.get({}, options)
  assert.equal(reused.rows[1].pr, '#7 マージ済み')
  assert.equal(f.calls.filter((c) => c.file !== 'orca').length, 0)
  f.responses['worktree ps'] = ok({ worktrees: [{ ...work, branch: 'new' }] })
  const changed = (await f.get({}, options)).rows[0]
  assert.equal(changed.pr, '未確認')
  assert.equal(changed.reason, 'PR と台帳は未確認')
  assert.equal(changed.next, '更新')
  assert.equal(f.calls.filter((c) => c.file !== 'orca').length, 0)
})
test('Orca の知らせで読み直すときは台帳を読まず、次の全体の更新で読む', async () => {
  const raw = { ledgerName: '^(.+)-coord$', ledgerPath: '~/notes/<name>/ledger.md', ledgerClosed: '^Closed$',
    sshHosts: '{"dev-box":"dev-ssh"}' }
  const f = fixture({ ssh: sshLedger('ready', Date.now()) })
  const full = await f.get(raw)
  assert.equal(full.rows[1].cause, 'ledger-fresh')
  f.responses.ssh = sshLedger('Closed', Date.now())
  f.calls.length = 0
  const event = await f.get(raw, { cache: full.cache })
  assert.equal(f.calls.filter((c) => c.file === 'ssh').length, 0)
  assert.equal(event.rows[1].cause, 'ledger-fresh')
  assert.equal((await f.get(raw)).rows[1].cause, 'ledger-closed')
})
test('annotationsScope', async () => {
  const f = fixture({
    'pr list': [pr],
    'pr view': detail,
    api: (args) =>
      args[1].endsWith('page=1') ? Array(100).fill({ message: 'failed' }) : [{ message: 'spending limit' }]
  })
  assert.match((await f.get()).rows[0].reason, /課金/)
  assert.equal(f.find('api').length, 2)
  f.calls.length = 0
  f.responses['pr view'] = {
    ...detail,
    statusCheckRollup: [
      { ...detail.statusCheckRollup[0], detailsUrl: 'https://example.com/actions/runs/5/job/11' }
    ]
  }
  assert.match((await f.get()).failures.join(), /注記 解析失敗/)
  assert.equal(f.find('api').length, 0)
})

test('environment names', async () => {
  const name = 'Ubuntu (WSL)'
  for (const environments of ['[]', JSON.stringify([name])]) {
    const f = fixture({
      'worktree ps': (args) =>
        ok({
          worktrees: args.includes('--environment') ? [{ ...work, branch: '' }] : [],
          hostScope: {
            omittedHostSelectors: environments === '[]' ? [{ selector: "--environment 'Ubuntu (WSL)'" }] : [pair]
          }
        }),
      ssh: sshLedger('remote ready', 2000)
    })
    const board = await f.get({
      environments,
      sshHosts: '{"Ubuntu (WSL)":"dev-ssh"}',
      ledgerPath: '~/notes/<name>/ledger.md'
    })
    assert.equal(f.find('worktree ps').length, 2)
    assert.deepEqual(f.find('worktree ps')[1].args.slice(2, 4), ['--environment', name])
    assert.deepEqual(board.machines, ['local', name])
    assert.deepEqual(f.calls.filter((c) => c.file === 'ssh').map((c) => c.args.at(-2)), ['dev-ssh'])
    assert.match(board.rows[0].reason, /remote ready/)
    assert.deepEqual(board.failures, [])
  }
  assert.equal(settings({ sshHosts: JSON.stringify({ [name]: 'dev-ssh' }) }).hosts.get(name), 'dev-ssh')
  for (const bad of ['-flag', ' x', 'x ', 'x\ny', 'a'.repeat(121)]) {
    const config = settings({ environments: JSON.stringify([bad]) })
    assert.deepEqual(config.names, [])
    assert.equal(config.auto, false)
    assert.equal(config.failures.length, 1)
  }
})
test('environment names decode POSIX apostrophes and reject malformed selectors', async () => {
  const f = fixture({
    'worktree ps': ok({
      worktrees: [],
      hostScope: {
        omittedHostSelectors: [
          pair,
          { selector: "--environment 'dev'\\''s box'" },
          { selector: "--environment 'open" },
          { selector: "--environment 'bad'quote'" },
          { selector: "--environment '-flag'" }
        ]
      }
    })
  })
  const board = await f.get()
  assert.deepEqual(board.machines, ['local', 'dev-box', "dev's box"])
  assert.deepEqual(f.find('worktree ps').map((c) => c.args.slice(2, 4)).slice(1), [
    ['--environment', 'dev-box'],
    ['--environment', "dev's box"]
  ])
  assert.deepEqual(board.failures, Array(3).fill('local · 環境指定が無効です'))
})
test('blank JSON', () => {
  for (const blank of ['', '  ']) {
    const config = settings({ environments: blank, patterns: blank, sshHosts: blank })
    assert.equal(config.auto, true)
    assert.deepEqual(config.failures, [])
  }
})
test('configured evidence', async () => {
  const f = fixture({
    'worktree ps': (args) =>
      ok({ worktrees: args.includes('dev-box') ? [work] : [{ ...work, path: '/home/dev/work/app' }] }),
    ssh: sshLedger('ready', 1000)
  })
  const b = await f.get({
    environments: '["dev-box"]',
    sshHosts: '{"dev-box":"dev-ssh"}',
    ledgerName: '^(.+)-coord$',
    ledgerPath: '~/notes/<name>/ledger.md',
    freshHours: 3
  }, { now: () => 1000 + 9000000 })
  assert.equal(b.rows[1].rule, 'R4')
  assert.equal(b.rows[1].state, 'Running')
  const merged = await fixture({ 'pr list': [{ ...pr, state: 'MERGED' }] }).get({ cleanup: 'tidy <name>' })
  assert.equal(merged.rows[0].copyText, "tidy 'topic-coord'")
})
test('runner streams', async () => {
  let sent
  function spawn(file, args, options, done) {
    return {
      stdin: {
        on(event, reject) {
          assert.equal(event, 'error')
          this.fail = reject
          return this
        },
        end(input) {
          sent = input
          if (file === 'ssh') this.fail(Error('pipe'))
          else done({ code: 1 }, '{"ok":false}')
        }
      }
    }
  }
  await assert.rejects(execute('ssh', [], { input: 'payload' }, spawn), /unavailable/)
  assert.equal(sent, 'payload')
  assert.deepEqual(await execute('orca', [], {}, spawn), { ok: false })
  await assert.rejects(execute('gh', [], {}, spawn), /unavailable/)
})
test('runner queue', async () => {
  const starts = []
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers())
  let allowed = true
  const run = limited(async (file, [id]) => {
    starts.push(id)
    return gates[id].promise
  }, () => allowed)
  const jobs = gates.map((_, id) => run('gh', [String(id)]))
  assert.deepEqual(starts, ['0', '1', '2', '3'])
  gates[2].resolve()
  await jobs[2]
  assert.deepEqual(starts, ['0', '1', '2', '3', '4'])
  allowed = false
  gates[1].resolve()
  await assert.rejects(jobs[5], /denied/)
  assert.equal(starts.length, 5)
  for (const id of [0, 3, 4]) gates[id].resolve()
  await Promise.all(jobs.slice(0, 5))
})
test('ps and annotation limits', async () => {
  const f = fixture({
    'worktree ps': ok({ worktrees: [work] }),
    'pr list': [pr],
    'pr view': detail,
    api: Array(100).fill({ message: 'failed' })
  })
  const board = await f.get({ limit: 1 })
  assert.deepEqual(board.notes, ['local · ワークスペースの上限に達しました'])
  assert.equal(f.find('api').length, 10)
  assert.match(board.failures.join(), /注記 サイズ超過/)
  assert.deepEqual((await f.get({ limit: 2 })).notes, [])
})

test('fork branch is not a cleanup candidate', async () => {
  const board = await fixture({
    'pr list': [{ ...pr, state: 'MERGED', headRepository: { nameWithOwner: 'fork/app' } }]
  }).get()
  assert.equal(board.rows[0].pr, '—')
  assert.equal(board.rows[0].rule, 'R6')
})

for (const state of ['MERGED', 'CLOSED']) {
  test('branch reuse ' + state, async () => {
    const end = '2026-01-01T00:00Z'
    const f = fixture({
      'pr list': [{ ...pr, state, mergedAt: null, closedAt: null, [state === 'MERGED' ? 'mergedAt' : 'closedAt']: end }]
    })
    const ended = state === 'MERGED' ? 'merged' : 'closed'
    for (const [minutes, cause] of [[30, ended], [120, ended], [180, 'after-merge']]) {
      f.responses['worktree ps'] = ok({ worktrees: [{ ...work, lastOutputAt: Date.parse(end) + minutes * 60000 }] })
      const [row] = (await f.get({ cleanup: 'tidy <name>' })).rows
      const reused = cause === 'after-merge'
      assert.deepEqual([row.rule, row.cause, row.group], ['R3', cause, reused ? 'stopped' : 'cleanup'])
      assert.equal(row.state, reused ? 'Stopped' : 'Done')
      assert.equal(row.copyText, reused ? undefined : "tidy 'topic-coord'")
      assert.equal(row.pr, '#7 ' + (state === 'MERGED' ? 'マージ済み' : '終了') + (reused ? '（最新の出力より前）' : ''))
    }
  })
}

test('assistant text follows target and stays out of diagnostics and once', async () => {
  const first = { ...agent, lastAssistantMessage: '別の発言' }
  const target = { ...agent, address: 'term_z', state: 'waiting',
    lastAssistantMessage: '作業を\r\n終えました\x00' + 'あ'.repeat(500) }
  const f = fixture({ 'worktree ps': ok({ worktrees: [{ ...work, agents: [first, target] }] }),
    'pr list': () => { throw Error('timeout') } })
  const board = await f.get({ limit: 1 })
  const message = board.rows[0].lastAssistantMessage
  assert.equal(message, ('作業を 終えました' + 'あ'.repeat(500)).slice(0, 159) + '…')
  assert.ok(board.failures.length && board.notes.length)
  assert.doesNotMatch(JSON.stringify([board.failures, board.notes]), /作業を|別の発言/)
  const { printBoard } = await import('../once.mjs')
  const lines = []
  printBoard(board, (line) => lines.push(line))
  assert.equal(JSON.parse(lines[0]).total, 1)
  assert.doesNotMatch(lines.join(), /作業を|別の発言/)
  target.lastAssistantMessage = null
  assert.equal((await f.get()).rows[0].lastAssistantMessage, '別の発言')
})

test('端末がない agent の発言も補い、移動先には選ばない', async () => {
  const inactive = { ...agent, hasLivePty: false, lastAssistantMessage: '前の報告' }
  const live = { ...agent, address: 'term_z', state: 'waiting', lastAssistantMessage: '  ' }
  const f = fixture({ 'worktree ps': ok({ worktrees: [{ ...work, agents: [inactive, live] }] }) })

  const board = await f.get()
  assert.equal(board.targets.get('0').terminal, 'term_z')
  assert.equal(board.rows[0].lastAssistantMessage, '前の報告')
  assert.equal(f.find('terminal read').length, 1)
  for (const [length, shown] of [[159, '文'.repeat(159)], [160, '文'.repeat(160)], [161, '文'.repeat(159) + '…']]) {
    live.lastAssistantMessage = '文'.repeat(length)
    assert.equal((await f.get()).rows[0].lastAssistantMessage, shown)
  }
})

test('あなたの番の行だけに発言を含める', async () => {
  const message = '作業を終えました'
  const cases = [
    ['resume', 'done', true, 'Resume from summary', message],
    ['input', 'waiting', true, '', message],
    ['instructions', 'done', true, '', message],
    ['merged', 'done', true, '', undefined],
    ['working', 'working', true, '', undefined],
    ['unknown', 'done', false, '', undefined]
  ]
  for (const [cause, state, hasLivePty, line, expected] of cases) {
    const agents = [{ ...agent, state, hasLivePty, lastAssistantMessage: message }]
    const f = fixture({
      'worktree ps': ok({ worktrees: [{ ...work, agents }] }),
      'terminal read': ok({ terminal: { status: 'running', tail: [line] } }),
      'pr list': cause === 'merged' ? [{ ...pr, state: 'MERGED' }] : []
    })
    const [row] = (await f.get()).rows
    assert.equal(row.cause, cause)
    assert.equal(row.lastAssistantMessage, expected, cause)
  }
})

test('import.meta.main がなくても once を直接起動すると集計を出す', () => {
  const preload = `
    import { registerHooks } from 'node:module'
    registerHooks({
      load(url, context, next) {
        if (url.endsWith('/src/collect.ts')) return {
          shortCircuit: true, format: 'module',
          source: 'export const collect = () => ({ machines: [], failures: [], notes: [] })'
        }
        const result = next(url, context)
        if (url.endsWith('/once.mjs')) result.source = 'delete import.meta.main;\\n' + result.source
        return result
      }
    })
  `
  const output = execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'once.mjs'],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8' })
  assert.deepEqual(JSON.parse(output || 'null'), { failures: 0, notes: 0 })
})

test('paired PR は同名でも環境内の repoId で選び、event では再取得しない', async () => {
  const f = fixture({
    'worktree ps': (args) => ok({ worktrees: args.includes('--environment')
      ? [work, { ...work, worktreeId: 'key-b' }] : [work] }),
    'repo list': ok({ repos: [
      { id: 'repo-b', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } },
      { id: 'repo-a', gitRemoteIdentity: { canonicalKey: 'github.com/other/app' } }
    ] }),
    'pr list': (args) => args.includes('example/app') ? [{ ...pr, state: 'MERGED' }]
      : [{ ...pr, headRepository: { nameWithOwner: 'other/app' } }],
    'pr view': { ...detail, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }
  })
  const config = { environments: '["dev-box"]' }
  const board = await f.get(config)
  assert.deepEqual(board.rows.map((r) => r.cause), ['merged', 'no-checks', 'no-checks'])
  assert.equal(f.find('pr list --repo other/app').length, 1)
  assert.deepEqual(f.find('repo list').map((c) => [c.file, ...c.args]),
    [['orca', 'repo', 'list', '--environment', 'dev-box', '--json']])
  f.calls.length = 0
  const event = await f.get(config, { cache: board.cache })
  assert.equal(event.rows[1].cause, 'no-checks')
  assert.equal(f.find('repo list').length, 0)
  f.responses['worktree ps'] = () => ok({ worktrees: [{ ...work, repoId: 'repo-b' }] })
  assert.equal((await f.get(config, { cache: board.cache })).rows[1].pr, '未確認')
})

test('remote の大文字と小文字が違っても PR を GitHub の正式名で使う', async () => {
  const f = fixture({
    'pr list': [{ ...pr, headRepository: { nameWithOwner: 'Example/App' } }],
    'pr view': {
      ...detail,
      mergeStateStatus: 'CLEAN',
      statusCheckRollup: [{ ...detail.statusCheckRollup[0], detailsUrl: 'https://github.com/Example/App/actions/runs/5/job/11' }]
    },
    api: [{ message: 'The job was not started because recent account payments have failed' }]
  })
  const board = await f.get()

  assert.deepEqual(board.rows.map((r) => r.cause), ['billing', 'billing'])
  assert.deepEqual(board.failures, [])
  assert.equal(f.find('pr view 7 --repo Example/App').length, 1)
  assert.equal(f.find('api repos/Example/App/check-runs/11/annotations').length, 1)
})

for (const [label, response] of [
  ['一覧失敗', { ok: false }],
  ['repoId 欠落', undefined],
  ['ID 不一致', ok({ repos: [{ id: 'repo-b', gitRemoteIdentity: { canonicalKey: 'github.com/example/app' } }] })],
  ...[undefined, 'other.example.com/example/app', 'github.com/a/b/c', 'github.com/a/..'].map((canonicalKey) =>
    [String(canonicalKey), ok({ repos: [{ id: 'repo-a', gitRemoteIdentity: { canonicalKey } }] })])
]) {
  test('paired PR を取得失敗にする ' + label, async () => {
    const f = fixture({ 'pr list': [{ ...pr, state: 'MERGED' }] })
    if (response) f.responses['repo list'] = response
    else f.responses['worktree ps'] = (args) => ok({
      worktrees: args.includes('--environment') ? [{ ...work, repoId: undefined }] : [work],
      hostScope: { omittedHostSelectors: [pair] }
    })

    const board = await f.get()
    assert.equal(board.rows[0].cause, 'merged')
    assert.equal(board.rows[1].pr, '取得失敗')
    assert.equal(board.rows[1].reason, '取得失敗')
    assert.equal(f.find('pr list').length, 1)
  })
}

for (const [baseRefName, reason, next] of [
  [' develop ', 'develop と衝突', 'develop を取り込む'],
  [undefined, 'マージ先と衝突', 'マージ先を取り込む']
]) {
  test('衝突先を表示する ' + reason, async () => {
    const f = fixture({ 'pr list': [pr], 'pr view': { ...detail, baseRefName, statusCheckRollup: [] } })
    const [row] = (await f.get()).rows
    assert.equal(row.reason, reason)
    assert.equal(row.next, next)
  })
}

for (const change of [{ worktreeId: 'key-b', repo: 'other' }, { worktreeId: 'key-b' }, { repo: 'other' }, { path: '/other' }]) {
  test('slug を取り直す変更 ' + Object.keys(change).join(' '), async () => {
    const f = fixture({ 'worktree ps': ok({ worktrees: [work] }) })
    const slugCache = new Map()
    await f.get({}, { slugCache })
    f.responses['worktree ps'] = ok({ worktrees: [{ ...work, ...change }] })
    f.responses['repo view'] = { nameWithOwner: 'other/app' }
    await f.get({}, { slugCache })
    assert.equal(f.find('repo view').length, 2)
    assert.equal(f.find('pr list --repo other/app').length, 1)
  })
}

test('作業名は Orca のコメント、作業の題、会話の名前の順に採り、段取りだけの題は使わない', async () => {
  const titled = (extra, agents = []) =>
    fixture({ 'worktree ps': ok({ worktrees: [{ ...work, ...extra, agents }] }) }).get().then((b) => b.rows[0].title)
  assert.equal(await titled({ comment: ' 注文の取消\n（#12） ' }, [{ ...agent, taskTitle: '別の題' }]), '注文の取消 （#12）')
  assert.equal(await titled({}, [{ ...agent, taskTitle: 'worker-3', conversationName: '在庫の同期' }]), '在庫の同期')
  assert.equal(await titled({}, [{ ...agent, conversationName: 'Read task instructions' }]), undefined)
  assert.equal(await titled({ displayName: 'topic-coord', comment: 'topic-coord' }), undefined)
  assert.equal((await titled({ comment: '題'.repeat(120) })).length, 100)
})

test('動いている coordinator の下の worker は、coordinator が見ている側に畳む', async () => {
  const parent = { ...work, worktreeId: 'parent', path: '/home/dev/work/coord' }
  const child = { ...work, worktreeId: 'child', path: '/home/dev/work/child', parentWorktreeId: 'parent' }
  const said = { ...agent, address: 'term_c', lastAssistantMessage: '報告します。' }
  async function rows(parentAgent, screens = {}, trees = [parent, child]) {
    const agents = { parent: [parentAgent], child: [said] }
    const f = fixture({
      'worktree ps': ok({ worktrees: trees.map((t) => ({ ...t, agents: agents[t.worktreeId] })) }),
      'terminal read': (args) => ok({ terminal: { status: 'running', tail: [screens[args[3]] ?? 'sample'] } })
    })
    return Object.fromEntries((await f.get()).rows.map((r) => [r.name, r]))
  }
  const busy = await rows({ ...agent, state: 'working' })
  assert.deepEqual([busy.coord.group, busy.child.group, busy.child.cause], ['running', 'delegated', 'coordinated'])
  assert.equal(busy.child.lastAssistantMessage, undefined)

  const asked = await rows({ ...agent, state: 'done' })
  assert.deepEqual([asked.coord.group, asked.child.group], ['yours', 'delegated'])

  const limit = await rows({ ...agent, state: 'done' }, { term_a: 'usage limit reached' })
  assert.deepEqual([limit.coord.cause, limit.child.group], ['usage-limit', 'yours'])
  assert.equal(limit.child.lastAssistantMessage, '報告します。')

  const resume = await rows({ ...agent, state: 'working' }, { term_c: 'Resume from summary' })
  assert.deepEqual([resume.child.group, resume.child.cause], ['yours', 'resume'])

  const own = await (async () => {
    const f = fixture({
      'worktree ps': ok({ worktrees: [{ ...parent, agents: [{ ...agent, state: 'working' }] }, { ...child, agents: [said] }] }),
      'terminal read': (args) => ok({ terminal: { status: 'running', tail: [args[3] === 'term_c' ? 'HOLD-XYZ' : 'sample'] } })
    })
    const board = await f.get({ patterns: '[{"pattern":"HOLD-XYZ","state":"Waiting","reason":"Hold","next":"Ask"}]' })
    return Object.fromEntries(board.rows.map((r) => [r.name, r]))
  })()
  assert.deepEqual([own.child.group, own.child.cause], ['yours', 'custom-waiting'])

  const orphan = await rows(undefined, {}, [child])
  assert.equal(orphan.child.group, 'yours')
})

for (const state of ['MERGED', 'CLOSED']) {
  test('終わった日時を読めない ' + state + ' の PR は、片付けの候補にせず読めなかったと出す', async () => {
    const f = fixture({ 'pr list': [{ ...pr, state, mergedAt: 'invalid', closedAt: null }] })
    const board = await f.get({ cleanup: 'tidy <name>' })
    assert.ok(board.rows.every((r) => r.state !== 'Done' && r.copyText === undefined))
    assert.ok(board.failures.length > 0)
  })
}

test('大文字と小文字だけが違う repository の PR 一覧は 1 回だけ読む', async () => {
  const f = fixture({
    'worktree ps': ok({ worktrees: [work, { ...work, worktreeId: 'key-b', path: '/home/dev/work/other' }] }),
    'repo view': (args, options) => ({ nameWithOwner: options.cwd.endsWith('other') ? 'Example/App' : 'example/app' }),
    'pr list': [pr],
    'pr view': { ...detail, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }
  })
  await f.get()
  assert.equal(f.find('pr list').length, 1)
  f.responses['pr list'] = Array.from({ length: 300 }, (_, i) => ({ ...pr, number: i + 1, headRefName: 'other' }))
  assert.deepEqual((await f.get()).notes, ['example/app · 直近の PR 300件のみ'])
})

test('フォルダの有無は実物で見て、無いときだけ消えたとみなす', async (t) => {
  const { folder } = await import('../src/ledger.ts')
  const dir = await mkdtemp(join(tmpdir(), 'wb-folder-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'file')
  await writeFile(file, '')
  assert.equal(await folder(dir), true)
  assert.equal(await folder(join(dir, 'missing')), false)
  await assert.rejects(folder(file), /unavailable/)
})

test('終わった日時を読めないのが別の branch の PR なら、この行の判定は変えない', async () => {
  const good = { ...pr, state: 'MERGED' }
  const bad = { ...good, mergedAt: 'invalid' }
  const later = { ...work, lastOutputAt: '2026-01-02T00:00Z' }
  const ledger = sshLedger('Closed', 1)
  const raw = { environments: '["dev-box"]', sshHosts: '{"dev-box":"dev-ssh"}', ledgerPath: '/notes/<name>/ledger',
    ledgerClosed: '^Closed$', cleanup: 'tidy <name>' }
  const scan = (list) => fixture({
    'worktree ps': (a) => ok({ worktrees: a.includes('--environment') ? [later] : [] }), 'pr list': list, ssh: ledger
  }).get(raw)
  for (const list of [[good], [good, { ...bad, number: 8, headRefName: 'other' }]]) {
    const b = await scan(list)
    assert.deepEqual([b.rows[0].cause, b.rows[0].copyText, b.failures], ['after-merge', undefined, []])
  }
  const b = await scan([bad])
  assert.deepEqual([b.rows[0].cause, b.rows[0].copyText], ['fetch-failed', undefined])
  assert.equal(b.failures.length, 1)
})

test('人が書いた Orca のコメントは、段取りに似た語を含んでも題に使う', async () => {
  const w = { ...work, comment: 'Fix duplicate task notifications', agents: [{ ...agent, state: 'waiting', taskTitle: 'Fallback' }] }
  const b = await fixture({ 'worktree ps': ok({ worktrees: [w] }) }).get()
  assert.equal(b.rows[0].title, 'Fix duplicate task notifications')
  const v = { ...work, agents: [{ ...agent, state: 'waiting', taskTitle: 'Fix duplicate task notifications' }] }
  assert.equal((await fixture({ 'worktree ps': ok({ worktrees: [v] }) }).get()).rows[0].title, 'Fix duplicate task notifications')
})

test('行の失敗を先に並べて数を添え、全体の失敗と分ける', async () => {
  const f = fixture({ 'terminal read': () => { throw Error('timeout') } })
  f.responses['worktree ps'] = (a) => a.includes('--environment') ? { ok: false }
    : ok({ worktrees: [{ ...work, agents: [agent] }], hostScope: { omittedHostSelectors: [pair] } })
  const b = await f.get()
  assert.equal(b.rowFailures, 1)
  assert.match(b.failures[0], /^local · topic-coord · /)
  assert.match(b.failures[1], /^dev-box · 一覧/)
})

test('Orca のコメントは、段取りに似ていても agent の題より先に使い、名前と同じなら題を付けない', async () => {
  const titled = (comment) => fixture({ 'worktree ps': ok({ worktrees: [{ ...work, comment,
    agents: [{ ...agent, state: 'waiting', taskTitle: 'Fallback' }] }] }) }).get().then((b) => b.rows[0].title)
  assert.equal(await titled('Read task instructions'), 'Read task instructions')
  assert.equal(await titled('topic-coord'), undefined)
})

test('once は設定ファイルを読めないとき、中身を出さずに失敗で終わる', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-once-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'settings.json')
  const once = new URL('../once.mjs', import.meta.url).pathname
  for (const text of ['{"sshHosts":"PRIVATE_MARKER",}', 'null', '["PRIVATE_MARKER"]']) {
    await writeFile(file, text)
    const result = (() => {
      try { execFileSync(process.execPath, [once, file], { encoding: 'utf8', stdio: 'pipe' }); return null }
      catch (error) { return error }
    })()
    assert.equal(result?.status, 1, text)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.trim(), '設定ファイルを読めませんでした')
  }
})

test('once は失敗を機械ごとに推し量らず、全体の件数だけを出す', async () => {
  const run = async (_, a) => (a.includes('--environment') ? { ok: false } : { ok: true, result: { worktrees: [] } })
  const board = await collect(settings({ environments: '["dev-box"]' }), { run })
  const { printBoard } = await import('../once.mjs')
  const lines = []
  printBoard(board, (line) => lines.push(JSON.parse(line)))
  assert.deepEqual(lines.map((l) => l.failures), [undefined, undefined, 1])
})

test('コメントと名前は、空白をそろえ、切る前の全体で比べる', async () => {
  const titled = (displayName, comment) => fixture({ 'worktree ps': ok({ worktrees: [{ ...work, displayName, comment }] }) })
    .get().then((b) => b.rows[0].title)
  const long = 'a'.repeat(100)
  assert.equal(await titled(long + 'b', long + 'b'), undefined)
  assert.equal(await titled(long, long + 'b'), long)
  assert.equal(await titled('a  b', 'a  b'), undefined)
})

test('同じ branch の PR の持ち主が読めないときは、古い PR で代えずに取得失敗にする', async () => {
  const merged = { ...pr, number: 1, state: 'MERGED' }
  const scan = (list) => fixture({ 'pr list': list, 'pr view': { ...detail, mergeStateStatus: 'CLEAN', statusCheckRollup: [] } })
    .get({ cleanup: 'tidy <name>' })
  const later = { ...pr, number: 2, updatedAt: '2026-02-01T00:00Z' }
  for (const other of [
    { ...later, headRepository: {} },
    { ...later, headRepository: null, state: 'CLOSED', mergedAt: null },
    { ...later, headRepository: { nameWithOwner: '' } },
    { ...later, headRepository: { nameWithOwner: 'app' } }
  ]) {
    const unknown = await scan([merged, other])
    assert.deepEqual(unknown.rows.map((r) => [r.cause, r.copyText]), unknown.rows.map(() => ['fetch-failed', undefined]))
    assert.equal(unknown.failures.length, unknown.rows.length)
  }
  const fork = await scan([merged, { ...pr, number: 2, headRepository: { nameWithOwner: 'fork/app' } }])
  assert.equal(fork.rows[0].pr, '#1 マージ済み')
  const elsewhere = await scan([merged, { ...pr, number: 2, headRefName: 'other', headRepository: {} }])
  assert.equal(elsewhere.rows[0].pr, '#1 マージ済み')
})

test('長い名前でも、コメントとの比較は 500 字で打ち切らない', async () => {
  const long = 'a'.repeat(500)
  const b = await fixture({ 'worktree ps': ok({ worktrees: [{ ...work, displayName: long, comment: long + 'b' }] }) }).get()
  assert.equal(b.rows[0].title, 'a'.repeat(100))
})

test('空白だけの表示名なら、フォルダの名前を使う', async () => {
  const b = await fixture({ 'worktree ps': ok({ worktrees: [{ ...work, displayName: '   ' }] }) }).get()
  assert.equal(b.rows[0].name, 'topic-coord')
})

test('追加の待機条件は、200 字と 20 件までを使い、超えた分は使わずに設定の失敗として出す', () => {
  const p = (pattern) => ({ pattern, state: 'Waiting', reason: 'Hold', next: 'Ask' })
  const of = (list) => settings({ patterns: JSON.stringify(list) })
  const base = settings({}).patterns.length
  assert.deepEqual([of([p('x'.repeat(200))]).patterns.length - base, of([p('x'.repeat(200))]).failures], [1, []])
  assert.deepEqual([of([p('x'.repeat(201))]).patterns.length - base, of([p('x'.repeat(201))]).failures],
    [0, ['設定 · patterns が無効です']])
  assert.deepEqual([of(Array(20).fill(p('x'))).patterns.length - base, of(Array(20).fill(p('x'))).failures], [20, []])
  assert.deepEqual([of(Array(21).fill(p('x'))).patterns.length - base, of(Array(21).fill(p('x'))).failures],
    [20, ['設定 · patterns が無効です']])
})

test('PR の時刻が文字列の日時でなければ、PR を読めなかったとして片付けを勧めない', async () => {
  const worktrees = [{ ...work, lastOutputAt: '2026-02-01T00:00Z' }]
  for (const state of ['MERGED', 'CLOSED'])
    for (const end of [[2027], 2027, 'invalid', 'not a date 2027', '2026-02-30T00:00:00Z', '2026-01-01', '2026-01-01T24:00Z']) {
      const p = { ...pr, state, mergedAt: null, closedAt: null, [state === 'MERGED' ? 'mergedAt' : 'closedAt']: end }
      const board = await fixture({ 'worktree ps': ok({ worktrees }), 'pr list': [p] }).get({ cleanup: 'tidy <name>' })
      assert.deepEqual([board.rows[0].cause, board.rows[0].copyText], ['fetch-failed', undefined], state + ' ' + JSON.stringify(end))
      assert.ok(board.failures.includes('local · topic-coord · PR 解析失敗'))
    }
  for (const updatedAt of [[2027], 2027, 'not a date 2027', '2026-02-30T00:00:00Z']) {
    const board = await fixture({ 'worktree ps': ok({ worktrees }), 'pr list': [{ ...pr, state: 'MERGED', updatedAt }, { ...pr, state: 'MERGED', number: 8 }] })
      .get({ cleanup: 'tidy <name>' })
    assert.deepEqual([board.rows[0].pr, board.rows[0].copyText], ['取得失敗', undefined], JSON.stringify(updatedAt))
  }
})

test('最終出力の時刻が読めないときは、行の失敗として出し、片付けを勧めない', async () => {
  for (const state of ['MERGED', 'CLOSED']) {
    const scan = (lastOutputAt) => fixture({ 'worktree ps': ok({ worktrees: [{ ...work, lastOutputAt }] }), 'pr list': [{ ...pr, state }] })
      .get({ cleanup: 'tidy <name>' })
    for (const value of ['invalid', -1e20, 1e20, [2020], {}, true, '2025-02-29T00:00Z', 'Dec 1 2025']) {
      const bad = await scan(value)
      assert.deepEqual([bad.rows[0].cause, bad.rows[0].copyText], ['fetch-failed', undefined], state + ' ' + JSON.stringify(value))
      assert.ok(bad.failures.includes('local · topic-coord · 最終出力 解析失敗'), state + ' ' + JSON.stringify(value))
    }
    for (const value of [Date.parse('2025-12-01T00:00Z'), '2025-12-01T00:00Z', '2025-12-01T09:00:00.5+09:00', '2024-02-29T23:59:59Z']) {
      const good = await scan(value)
      assert.deepEqual([good.rows[0].cause, good.failures], [state === 'MERGED' ? 'merged' : 'closed', []], JSON.stringify(value))
    }
  }
  const scan = (lastOutputAt) => fixture({ 'worktree ps': ok({ worktrees: [{ ...work, lastOutputAt }] }), 'pr list': [{ ...pr, state: 'MERGED' }] })
    .get({ cleanup: 'tidy <name>' })
  for (const value of [undefined, null]) {
    const none = await scan(value)
    assert.equal(none.rows[0].cause, 'merged')
    assert.deepEqual(none.failures, [])
  }
})

test('台帳の読み取り範囲の先頭で切れた行は、終わりの判定に使わない', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'topic'))
  const path = join(root, 'topic', 'ledger.md')
  const raw = { ledgerPath: root + '/<name>/ledger.md', ledgerName: '^(.+)-coord$', ledgerClosed: '^Closed$',
    sshHosts: '{"dev-box":"dev-ssh"}' }
  const f = fixture({ ssh: (_args, options) => JSON.parse(execFileSync('python3', ['-c', remoteLedgerReader], { input: options.input })) })
  for (const [data, cause, reason = /./, extra = {}] of [
    ['Not Closed' + '\n'.repeat(65530), 'ledger-fresh'],
    ['x\nClosed' + '\n'.repeat(65530), 'ledger-fresh'],
    ['Closed' + '\n'.repeat(65530), 'ledger-closed'],
    ['Closed' + '\n'.repeat(65531), 'ledger-closed'],
    ['Closed' + ' '.repeat(494) + '\nx', 'ledger-closed'],
    ['Closed' + ' '.repeat(493) + 'pending', 'ledger-fresh'],
    ['Closed' + ' '.repeat(494) + 'pending', 'ledger-fresh'],
    ['Closed\n' + ' '.repeat(500) + 'pending', 'ledger-fresh'],
    [' '.repeat(500) + 'pending', 'ledger-fresh', /…/],
    ['x'.repeat(65537), 'ledger-fresh'],
    ['x'.repeat(65538), 'ledger-fresh', /（長い行）/],
    ['x'.repeat(65538), 'ledger-fresh', /（長い行）/, { ledgerClosed: '^$' }],
    ['x'.repeat(65538) + '\nClosed', 'ledger-fresh'],
    ['x'.repeat(65538) + '\nClosed' + '\nx'.repeat(7), 'ledger-closed'],
    ['x'.repeat(65538) + '\nClosed' + '\nx'.repeat(6), 'ledger-fresh'],
    ['Closed' + '😀'.repeat(247) + 'pending', 'ledger-fresh', /./, { ledgerClosed: '^Closed(?!.*pending)' }],
    ['Closed' + ' '.repeat(494) + '\r', 'ledger-fresh'],
    ['🚀'.repeat(7) + ' Closed' + ' '.repeat(479) + 'pending', 'ledger-fresh', /./, { ledgerClosed: 'Closed$' }],
    ['Closed\n' + '\uFEFF\n'.repeat(8), 'ledger-closed'],
    ['Closed\n' + (' '.repeat(500) + 'working\n').repeat(8), 'ledger-fresh', /…/],
    ['Closed\rpending\r\n', 'ledger-fresh'],
    ['x\r\nClosed\r\n', 'ledger-closed'],
    ['Closed' + ' '.repeat(494) + '\r\n', 'ledger-closed']
  ]) {
    await writeFile(path, data)
    const board = await f.get({ ...raw, ...extra })
    const label = JSON.stringify(data.slice(0, 12)) + data.length
    assert.deepEqual(board.rows.map((r) => r.cause), [cause, cause], label)
    for (const row of board.rows) assert.match(row.reason, reason, label)
  }
  for (const bad of [{ cut: 'yes' }, { text: 'not base64!' }, { text: sshLedger('x'.repeat(65538)).text }, { text: undefined },
    { text: 'Q2xvc2VkA' }, { text: 'Q2xvc2Vk==' }, { text: 'A' }, { text: undefined, bytes: 'Closed' }, { mtime: 'x' }, { mtime: '2026-01-01' }, { mtime: -1e20 }, { mtime: 1e20 }, { ...sshLedger('Closed'), mtime: 1e20 }]) {
    f.responses.ssh = { ...sshLedger('ready', 1000), ...bad }
    const board = await f.get({ ...raw, cleanup: 'tidy <name>' })
    assert.match(board.failures.join(), /台帳 解析失敗/, JSON.stringify(bad))
    assert.equal(board.rows[1].copyText, undefined)
  }
  f.responses.ssh = sshLedger('Closed', Date.now())
  assert.equal((await f.get(raw)).rows[1].cause, 'ledger-closed')
})
