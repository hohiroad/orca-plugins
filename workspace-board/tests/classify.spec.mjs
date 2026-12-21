import test from 'node:test'
import assert from 'node:assert/strict'
import { causes } from '../src/model.ts'
import { brief, classify, checks, lastWords } from '../src/classify.ts'

const now = Date.parse('2026-01-01T12:00Z')
const agent = { address: 'term_a', state: 'working', status: 'running', tail: [] }
const open = { number: 7, state: 'OPEN', slug: 'example/app', ci: 'green' }
const row = (data = {}) => classify({ agents: [], name: 'topic', ...data }, now)
function expect(data, rule, state, reason, next) {
  const result = row(data)
  assert.deepEqual([result.rule, result.state], [rule, state])
  assert.match(result.reason, reason)
  assert.match(result.next, next)
  return result
}
test('classifyRules/R0', () => {
  const gone = { missing: true, agents: [agent] }
  expect({ ...gone, main: true }, 'R0', 'Permanent', /メイン/, /常設/)
  expect(gone, 'R0', 'Done', /フォルダ/, /削除/)
  assert.equal(row({ ...gone, environment: 'dev-box' }).rule, 'R2')
})
for (const [line, state, reason, next] of [
  ['Resume from summary', 'Waiting', /再開/, /1 か 2/],
  ['Do you want to proceed?', 'Waiting', /承認/, /確認/],
  ['❯ 1. Yes', 'Waiting', /承認/, /確認/],
  ...['rate-limit-options', 'usage limit reached', '7d 100%'].map((s) => [s, 'Stopped', /上限/, /アカウント/]),
  ['Continuing shortly', 'Stopped', /5 時間/, /待つ/],
  ['HOLD-XYZ', 'Waiting', /Hold/, /Ask/]
])
  test('screenRules ' + line, () => {
    const r = expect(
      {
        agents: [{ ...agent, state: 'done', tail: [line] }],
        pr: open,
        patterns: [{ regex: /HOLD-XYZ/, state: 'Waiting', reason: 'Hold', next: 'Ask' }]
      },
      'R1',
      state,
      reason,
      next
    )
    assert.match(r.terminal, reason)
    assert.match(r.pr, /#7 オープン/)
  })
test('classifyRules/R1', () => {
  const old = { ...agent, state: 'done', tail: ['7d 100%', '7d 99%'] }
  assert.equal(row({ agents: [old] }).rule, 'R5')
  const resume = { ...agent, address: 'term_z', tail: ['Resume from summary'] }
  assert.equal(row({ agents: [{ ...agent, tail: ['❯ 1. Yes'] }, resume] }).target, 'term_z')
})
test('classifyRules/R2', () => {
  for (const a of [agent, { ...agent, state: 'done', program: 'working' }])
    expect({ agents: [a], pr: { ...open, state: 'MERGED' } }, 'R2', 'Running', /作業中/, /待つ/)
  for (const state of ['blocked', 'waiting'])
    expect({ agents: [{ ...agent, state }] }, 'R2', 'Waiting', /Orca/, /端末/)
})
test('prChecks', () => {
  for (const [expected, states] of [
    ['green', ['SUCCESS']],
    ['pending', ['PENDING', 'EXPECTED']],
    ['red', ['ERROR', 'FAILURE']]
  ]) {
    for (const state of states) assert.equal(checks([{ state }]), expected, state)
  }
  for (const status of ['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED'])
    assert.equal(checks([{ status }]), 'pending', status)
  for (const [expected, conclusions] of [
    ['green', ['SUCCESS', 'SKIPPED', 'NEUTRAL']],
    ['red', ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']]
  ]) {
    for (const conclusion of conclusions)
      assert.equal(checks([{ status: 'COMPLETED', conclusion }]), expected, conclusion)
  }
  for (const conclusion of ['FAILURE', 'TIMED_OUT', 'CANCELLED'])
    assert.equal(checks([{ status: 'COMPLETED', conclusion }, { state: 'PENDING' }]), 'red')
  assert.equal(checks([{ state: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }]), 'green')
  assert.equal(checks([]), 'none')
  for (const bad of [undefined, [{}], [{ state: 'NEW' }]]) assert.throws(() => checks(bad))
})
test('classifyRules/R3', () => {
  for (const [extra, state, reason, next] of [
    [{ billing: true, dirty: true, ci: 'red' }, 'Stopped', /課金/, /再試行/],
    [{ dirty: true, ci: 'red' }, 'Stopped', /マージ先と衝突/, /マージ先を取り込む/],
    [{ ci: 'red' }, 'Stopped', /失敗/, /ログ/],
    [{ ci: 'pending' }, 'Running', /実行中/, /待つ/],
    [{}, 'Waiting', /通過/, /マージ/],
    [{ ci: 'none' }, 'Waiting', /チェックなし/, /受け入れ/],
    [{ ci: 'failed' }, 'Stopped', /取得失敗/, /更新/]
  ])
    expect({ pr: { ...open, ...extra } }, 'R3', state, reason, next)
  assert.equal(row({ pr: open }).copyText, 'gh pr view 7 --repo example/app --web')
})
test('classifyRules/R3finished', () => {
  const pr = { ...open, state: 'MERGED' }
  expect({ pr, agents: [{ ...agent, state: 'done' }] }, 'R3', 'Done', /マージ済み.*端末/, /片付け/)
  const r = expect({ pr, cleanup: 'tidy <name>' }, 'R3', 'Done', /^マージ済み$/, /片付け/)
  assert.equal(r.copyText, "tidy 'topic'")
  assert.equal(row({ pr, cleanup: 'tidy "<name>"' }).copyText, undefined)
  expect({ pr: { ...pr, state: 'CLOSED' } }, 'R3', 'Done', /マージせず/, /確認/)
})
test('classifyRules/ledgerFallback', () => {
  const ledger = { mtime: now - 7200000, last: 'ready' }
  expect({ ledger: { ...ledger, closed: true, mtime: now - 60000 } }, 'R4', 'Done', /終了/, /片付け/)
  expect({ ledger }, 'R4', 'Running', /ready/, /待つ/)
  ledger.mtime -= 1000
  expect({ ledger }, 'R6', 'Stopped', /ready.*09:59:59/, /再開/)
  const idle = { ...agent, state: 'done', program: 'idle', tail: ['⏺ waiting for the coordinator.', '❯ '] }
  expect({ ledger, agents: [idle] }, 'R5', 'Stopped', /指示/, /最後の発言/)
  assert.equal(row({ agents: [{ ...idle, tail: [] }] }).rule, 'R5')
  assert.equal(row({ agents: [{ ...idle, status: undefined }] }).rule, 'R6')
  assert.equal(expect({ lastOutput: now - 1800000 }, 'R6', 'Stopped', /理由不明/, /履歴/).age, '30分前')
  expect({ failed: true }, 'R6', 'Stopped', /取得失敗/, /更新/)
})

test('screenRegex lastIndex', () => {
  for (const line of [
    'Resume from summary',
    'Do you want to proceed?',
    'usage limit reached',
    'Continuing shortly'
  ]) {
    const data = { agents: [{ ...agent, state: 'done', tail: [line] }] }
    assert.equal(row(data).rule, 'R1')
    assert.equal(row(data).rule, 'R1')
  }
})

test('extra limit prompts and cleanup quoting', () => {
  for (const line of ['weekly limit', 'hit your limit', 'limit reached'])
    assert.equal(row({ agents: [{ ...agent, state: 'done', tail: [line] }] }).rule, 'R1')
  const data = { cleanup: 'tidy <name>', pr: { ...open, state: 'MERGED' } }
  assert.equal(row({ ...data, name: "a'b" }).copyText, "tidy 'a'\\''b'")
  for (const name of ['-bad', 'a\nb']) assert.equal(row({ ...data, name }).copyText, undefined)
})

test('terminal tie and screen bounds', () => {
  const first = { ...agent, tail: ['Resume from summary'] }
  const last = { ...first, address: 'term_z' }
  for (const agents of [
    [first, last],
    [last, first]
  ])
    assert.equal(row({ agents }).target, 'term_a')
  for (const tail of [
    ['Resume from summary', ...Array(40).fill('line')],
    ['x'.repeat(500) + 'Resume from summary']
  ])
    assert.equal(row({ agents: [{ ...agent, tail }] }).rule, 'R2')
})

test('target priority across rules', () => {
  const first = { ...agent, state: 'done', status: undefined }
  const live = { ...first, address: 'term_b', status: 'running' }
  const wait = { ...first, address: 'term_c', program: 'waiting' }
  const resume = { ...first, address: 'term_d', tail: ['Resume from summary'] }
  assert.equal(row({ agents: [agent] }).target, 'term_a')
  assert.equal(row({ agents: [first], pr: open }).target, 'term_a')
  assert.equal(row({ agents: [first, live], pr: open }).target, 'term_b')
  const pick = (r) => [r.rule, r.state, r.cause, r.target]
  assert.deepEqual(pick(row({ agents: [agent, wait] })), ['R2', 'Running', 'working', 'term_c'])
  assert.deepEqual(pick(row({ agents: [wait, agent] })), ['R2', 'Running', 'working', 'term_c'])
  assert.deepEqual(pick(row({ main: true, agents: [first, live, wait, resume] })), ['R0', 'Permanent', 'main', 'term_d'])
  assert.deepEqual(pick(row({ missing: true, agents: [resume] })), ['R0', 'Done', 'folder-missing', 'term_d'])
  assert.equal(row().target, undefined)
})

test('理由が重なったときは、規則の順で前のものを選ぶ', () => {
  const reused = { pr: { ...open, state: 'MERGED', endedAt: now - 5 * 3600000 }, lastOutput: now }
  const old = { ledger: { mtime: 0, last: '確認' } }
  for (const [data, cause] of [
    [{ ...reused, prFailed: true }, 'after-merge'],
    [{ ...old, failed: true, unchecked: true }, 'ledger-old'],
    [{ failed: true, unchecked: true }, 'fetch-failed'],
    [{ agents: [{ ...agent, state: 'waiting' }], pr: { ...open, ci: 'red' } }, 'input'],
    [{ agents: [{ ...agent, state: 'idle' }], ledger: { mtime: now, last: '作業中' } }, 'ledger-fresh'],
    [{ agents: [{ ...agent, state: 'idle', tail: ['Continuing shortly'] }],
      patterns: [{ regex: /Continuing/, state: 'Stopped', reason: '理由', next: '確認' }] }, 'five-hour']
  ])
    assert.equal(row(data).cause, cause, JSON.stringify(data))
})

test('同じ画面に複数の型が出たら、承認・利用上限・5 時間の順で選ぶ', () => {
  const idle = { ...agent, state: 'idle', status: undefined }
  for (const [tail, cause, next] of [
    [['7d 100%', '❯ 1. Yes'], 'approval', /承認内容/],
    [['Continuing shortly', 'usage limit'], 'usage-limit', /アカウント/],
    [['Resume from summary', 'Do you want to proceed?'], 'resume', /1 か 2/]
  ]) {
    const r = row({ agents: [{ ...idle, tail }] })
    assert.deepEqual([r.rule, r.cause], ['R1', cause], tail.join(' / '))
    assert.match(r.next, next)
  }
})

test('細かな表示と片付けの指定', () => {
  assert.throws(() => checks('x'), /^Error: parse$/)
  const merged = { ...open, state: 'MERGED' }
  assert.equal(row({ pr: merged, cleanup: 'tidy <name>' }).copyText, "tidy 'topic'")
  assert.equal(row({ name: '', pr: merged, cleanup: 'tidy <name>' }).copyText, undefined)
  assert.match(row({ pr: { ...open, draft: true } }).pr, /下書き/)
  assert.doesNotMatch(row({ pr: open }).pr, /下書き/)
  const idle = { ...agent, state: 'idle', status: 'running', program: undefined }
  const said = (address, words) => ({ ...idle, address, state: 'idle', tail: ['⏺ ' + words] })
  const waiting = { ...said('term_w', '選んでください'), state: 'waiting' }
  assert.equal(row({ agents: [said('term_a', '前の端末'), waiting] }).lastAssistantMessage, '選んでください')
})

test('待ちも起動中の端末も無いときの移動先は、端末の並びによらない', () => {
  const quiet = (address) => ({ address, state: 'done', tail: [] })
  for (const agents of [[quiet('term_a'), quiet('term_z')], [quiet('term_z'), quiet('term_a')]])
    assert.equal(row({ agents }).target, 'term_a')
})

test('working agents ignore only stopped patterns', () => {
  const patterns = [{ regex: /PAUSE/, state: 'Stopped', reason: '停止', next: '確認' }]
  for (const a of [agent, { ...agent, state: 'done', program: 'working' }]) {
    for (const line of ['7d 100%', 'usage limit', 'rate-limit-options', 'Continuing shortly', 'PAUSE'])
      assert.equal(row({ agents: [{ ...a, tail: [line] }], patterns }).rule, 'R2', line)
    for (const line of ['Resume from summary', '❯ 1. Yes'])
      assert.equal(row({ agents: [{ ...a, tail: [line] }] }).rule, 'R1')
  }
  const other = { ...agent, address: 'term_z', state: 'idle', tail: ['7d 100%'] }
  assert.equal(row({ agents: [{ ...agent, tail: other.tail }, other] }).target, 'term_z')
})

test('group and cause contract', () => {
  const screen = (line) => ({ agents: [{ ...agent, state: 'idle', tail: [line] }] })
  const custom = (state) => ({ ...screen('XYZ'), patterns: [{ regex: /XYZ/, state, reason: '理由', next: '確認' }] })
  const pull = (extra) => ({ pr: { ...open, ...extra } })
  const expected = {
    yours: {
      resume: screen('Resume from summary'), approval: screen('❯ 1. Yes'),
      input: { agents: [{ ...agent, state: 'waiting' }] }, review: pull({}),
      'no-checks': pull({ ci: 'none' }), instructions: screen(''), 'custom-waiting': custom('Waiting')
    },
    stopped: {
      billing: pull({ billing: true }), conflict: pull({ dirty: true }), 'ci-failed': pull({ ci: 'red' }),
      'usage-limit': screen('7d 100%'), 'five-hour': screen('Continuing shortly'),
      'custom-stopped': custom('Stopped'), 'ledger-old': { ledger: { mtime: 0, last: '確認' } },
      'fetch-failed': { failed: true }, unchecked: { unchecked: true },
      'after-merge': { pr: { ...open, state: 'MERGED', endedAt: now - 5 * 3600000 }, lastOutput: now }
    },
    running: { working: { agents: [agent] }, 'ci-running': pull({ ci: 'pending' }),
      'ledger-fresh': { ledger: { mtime: now, last: '確認' } } },
    cleanup: { merged: pull({ state: 'MERGED' }), closed: pull({ state: 'CLOSED' }),
      'ledger-closed': { ledger: { closed: true } }, 'folder-missing': { missing: true }, unknown: {} },
    permanent: { main: { main: true } }
  }
  // Only collect knows the coordinator, so classify never decides this cause itself.
  assert.deepEqual(causes.coordinated[0], 'delegated')
  assert.deepEqual(Object.keys(causes).sort(), [...Object.values(expected).flatMap(Object.keys), 'coordinated'].sort())
  for (const [group, cases] of Object.entries(expected)) {
    for (const [cause, data] of Object.entries(cases)) {
      const result = row(data)
      assert.deepEqual([result.group, result.cause], [group, cause])
    }
  }
  const failed = row(pull({ ci: 'failed' }))
  assert.deepEqual([failed.group, failed.cause], ['stopped', 'fetch-failed'])
})

test('画面から最後の発言を拾い、道具の呼び出しと入力欄の前で止める', () => {
  const screen = [
    '⏺ 前の報告です。',
    '⏺ Bash(pnpm test)',
    '  ⎿  ok',
    '⏺ 検査はすべて通りました。次は',
    '  レビューを待ちます。',
    '',
    '❯ ',
    '⏺ sample - list_items (MCP)'
  ]
  assert.equal(lastWords(screen), '検査はすべて通りました。次はレビューを待ちます。')
  assert.equal(lastWords(['⏺ The checks', 'passed.', '✻ Thinking']), 'The checks passed.')
  assert.equal(lastWords(['⏺ Read(src/a.ts)', '⏺ Update(src/a.ts)', 'plain output']), undefined)
  assert.equal(lastWords([]), undefined)
  const question = ['⏺ 調査を始めます。', '⏺ 調査が終わりました。', '', '  修正案は A と B のどちらにしますか？', '', '❯ ']
  assert.equal(lastWords(question), '修正案は A と B のどちらにしますか？')
  assert.equal(lastWords(['⏺ Starting checks.', '⏺ Read the report and choose a release date.', '❯ ']),
    'Read the report and choose a release date.')
  assert.equal(lastWords(['⏺ Starting checks.', '⏺ Read(report.md)', '❯ ']), 'Starting checks.')
  assert.equal(lastWords(['⏺ Starting checks.', '⏺ Read 2 files (ctrl+o to expand)', '❯ ']), 'Starting checks.')
  assert.equal(lastWords(['⏺ Starting checks.', '⏺ Searched for 3 patterns (ctrl+o to expand)', '❯ ']), 'Starting checks.')
  assert.equal(lastWords(['⏺ Starting checks.', '⏺ sample - list_items (MCP)(limit: 5)', '❯ ']), 'Starting checks.')
  for (const said of ['Read 2 proposals and choose one.', 'Should we enable Model Context Protocol (MCP) for this project?'])
    assert.equal(lastWords(['⏺ Starting checks.', '⏺ ' + said, '❯ ']), said)
  for (const said of ['Read(report.md) returned no rows. Should I retry?', 'sample - list_items (MCP) is disabled. Should I enable it?'])
    assert.equal(lastWords(['⏺ Starting checks.', '⏺ ' + said, '❯ ']), said)
  for (const call of [
    ['⏺ Bash(pnpm test --filter', '  web)'],
    ['⏺ Bash(echo $(date) &&', '  echo done)'],
    ['⏺ sample - list_items (MCP)'],
    ['⏺ sample - list_items (MCP)(limit: 5)'],
    ['⏺ sample - list_items (MCP)(query: "a",', '  limit: 5)'],
    ['⏺ Bash(echo ")")'],
    ['⏺ sample - list_items (MCP)(query: ")")'],
    ['⏺ Bash(echo "a\\")")'],
    ['⏺ Bash(echo "it\'s', '  done")'],
    ["⏺ Bash(grep -e')' file)"],
    ['⏺ Bash(echo \\))'],
    ['⏺ sample - list_items (MCP)(query: `)`)'],
    ['⏺ Bash(echo "it\'s)")'],
    ["⏺ Bash(grep -e'foo)' file)"],
    ["⏺ Bash(echo 'foo)')"],
    ["⏺ Bash(echo ') and", "  more')"],
    ["⏺ Bash(sed -e's/a/)/' file)"],
    ["⏺ Bash(echo 'a)')"],
    ["⏺ Bash(echo '\\' ')')"],
    ["⏺ Bash(echo 'foo) and", "  more')"],
    ["⏺ Bash(grep -e') and", "  more')"],
    ["⏺ Bash(grep -e'foo) and", "  more' file)"],
    ["⏺ Bash(grep -e'a)b' file)"],
    ["⏺ Bash(grep --regexp'a)b' file)"],
    ["⏺ Bash(echo a')')"],
    ["⏺ Bash(-e'a)b')"],
    ['⏺ sample - list_items (MCP)(query: `\\`)`)']
  ])
    assert.equal(lastWords(['⏺ Starting checks.', ...call, '  ⎿  ok', '❯ ']), 'Starting checks.', call[0])
  for (const said of [
    'sample - list_items (MCP)(limit: 5) returned no rows. Should I retry?',
    'sample - list_items (MCP) returned no rows. Should I retry?',
    'Read(report.md) returned no rows (see log)',
    'Bash(echo $(date)) finished. Retry?',
    'sample - list_items (MCP)(query: "(") returned no rows. Retry?',
    "Bash(echo '(') finished. Retry?",
    "Read(the user's notes) is empty. Retry?",
    "Bash(grep -e'(' file) finished. Retry?",
    'Bash(echo \\() finished. Retry?',
    'sample - list_items (MCP)(query: `(`) returned no rows. Retry?',
    'Bash(echo "it\'s(") finished. Retry?',
    "Bash(grep -e'foo(' file) finished. Retry?",
    "Read(l'équipe) is empty. Retry?",
    "Read(the user's notes) can't be read. Retry?",
    "Read(USER'S notes) is empty. Retry?",
    "Read(𠮷's notes) is empty. Retry?",
    "Read(the user's notes) returned 'none'. Retry?",
    'Read(the user\'s notes) returned "empty \'row\'". Retry?',
    "Read(the user's notes) can't open 'a.md'. Retry?",
    "Read('a', user's notes) is empty. Retry?",
    "Read(re-user's notes) is empty. Retry?",
    "Read(the -v option in user's notes) failed. Retry?",
    "Bash(grep -e'a(b' file) finished. Retry?",
    "Read(l'𠮷 notes) is empty. Retry?",
    "Bash(sed -e's/a/(/' file) finished. Retry?",
    "Bash(echo 'a(') finished. Retry?",
    "Bash(echo '\\') finished. Retry?"
  ])
    assert.equal(lastWords(['⏺ Starting checks.', '⏺ ' + said, '❯ ']), said)
  const choices = ['⏺ Starting checks.', '⏺ Here are the choices:', '', '- A', '- B', '', 'Which should I deploy?', '❯ ']
  assert.equal(lastWords(choices), 'Which should I deploy?')
  assert.equal(lastWords(['⏺ 変更点:', '  * foo を直した', '  * bar を直した', '', '  このまま進めてよいですか？', '❯ ']),
    'このまま進めてよいですか？')
  assert.equal(lastWords(['⏺ 選択肢:', '  1. A案', '  2. B案', '', '  どちらにしますか？', '❯ ']), 'どちらにしますか？')
})

test('発言は先頭の 2 文までにし、印と端末の番号を除いて 160 字で切る', () => {
  assert.equal(brief('**終わりました**。`main` に入れました。次を待ちます。'), '終わりました。main に入れました。')
  assert.equal(brief('Done. Merged it. Next one.'), 'Done. Merged it.')
  assert.equal(brief('端末 term_abc-1.2 に送りました。'), '端末 端末 に送りました。')
  assert.equal(brief('長'.repeat(160)), '長'.repeat(160))
  assert.equal(brief('長'.repeat(161)), '長'.repeat(159) + '…')
})

test('あなた待ちの行だけ、Orca に発言がなければ画面の発言で補う', () => {
  const words = ['⏺ 結果を報告します。', '']
  const waiting = row({ agents: [{ ...agent, state: 'done', tail: words }] })
  assert.deepEqual([waiting.group, waiting.lastAssistantMessage], ['yours', '結果を報告します。'])
  const told = row({ agents: [{ ...agent, state: 'done', tail: words, lastAssistantMessage: 'Orca の発言です。' }] })
  assert.equal(told.lastAssistantMessage, 'Orca の発言です。')
  const busy = row({ agents: [{ ...agent, tail: words }] })
  assert.deepEqual([busy.group, busy.lastAssistantMessage], ['running', undefined])
})

test('マージ後に出力がある branch は、台帳が終了でも片付けを勧めない', () => {
  const pr = { ...open, state: 'MERGED', endedAt: now - 5 * 3600000 }
  const ledger = { mtime: now - 60000, closed: true, last: 'ok' }
  const r = expect({ pr, lastOutput: now, ledger, cleanup: 'tidy <name>' }, 'R3', 'Stopped', /マージ後/, /続きか片付け/)
  assert.equal(r.copyText, undefined)
  expect({ pr: { ...pr, state: 'CLOSED' }, lastOutput: now, ledger }, 'R3', 'Stopped', /マージ後/, /続きか片付け/)
})

test('文末の端末の番号を除いても、句点を残して 2 文で切る', () => {
  assert.equal(brief('Sent to term_7. Done. Next.'), 'Sent to 端末. Done.')
})

test('PR を読めなかった行は、台帳が終了でも片付けを勧めない', () => {
  const r = expect({ prFailed: true, ledger: { mtime: now - 60000, closed: true, last: 'ok' }, cleanup: 'tidy <name>' },
    'R3', 'Stopped', /取得失敗/, /更新/)
  assert.equal(r.copyText, undefined)
})

test('最終出力の時刻を読めない行は、マージ済みでも片付けを勧めない', () => {
  for (const state of ['MERGED', 'CLOSED']) {
    const r = expect({ pr: { ...open, state, endedAt: now - 5 * 3600000 }, outputUnknown: true, cleanup: 'tidy <name>' },
      'R3', 'Stopped', /取得失敗/, /更新/)
    assert.equal(r.copyText, undefined)
  }
})
