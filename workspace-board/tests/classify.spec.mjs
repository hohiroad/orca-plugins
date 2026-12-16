import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, checks } from '../src/classify.ts'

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
  expect({ ...gone, main: true }, 'R0', 'Permanent', /Main/, /^$/)
  expect(gone, 'R0', 'Done', /Folder/, /Remove/)
  assert.equal(row({ ...gone, environment: 'dev-box' }).rule, 'R2')
})
for (const [line, state, reason, next] of [
  ['Resume from summary', 'Waiting', /Resume/, /1 or 2/],
  ['Do you want to proceed?', 'Waiting', /Approval/, /Review/],
  ['❯ 1. Yes', 'Waiting', /Approval/, /Review/],
  ...['rate-limit-options', 'usage limit reached', '7d 100%'].map((s) => [s, 'Stopped', /limit/, /account/]),
  ['Continuing shortly', 'Stopped', /5-hour/, /Wait/],
  ['HOLD-XYZ', 'Waiting', /Hold/, /Ask/]
])
  test('screenRules ' + line, () => {
    const r = expect(
      {
        agents: [{ ...agent, tail: [line] }],
        pr: open,
        patterns: [{ regex: /HOLD-XYZ/, state: 'Waiting', reason: 'Hold', next: 'Ask' }]
      },
      'R1',
      state,
      reason,
      next
    )
    assert.match(r.terminal, reason)
    assert.match(r.pr, /#7 OPEN/)
  })
test('classifyRules/R1', () => {
  const old = { ...agent, tail: ['7d 100%', '7d 99%'] }
  assert.equal(row({ agents: [old] }).rule, 'R2')
  const resume = { ...agent, address: 'term_z', tail: ['Resume from summary'] }
  assert.equal(row({ agents: [{ ...agent, tail: ['❯ 1. Yes'] }, resume] }).target, 'term_z')
})
test('classifyRules/R2', () => {
  for (const a of [agent, { ...agent, state: 'done', program: 'working' }])
    expect({ agents: [a], pr: { ...open, state: 'MERGED' } }, 'R2', 'Running', /working/, /^$/)
  for (const state of ['blocked', 'waiting'])
    expect({ agents: [{ ...agent, state }] }, 'R2', 'Waiting', /Orca/, /terminal/)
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
    [{ billing: true, dirty: true, ci: 'red' }, 'Stopped', /billing/, /Retry/],
    [{ dirty: true, ci: 'red' }, 'Stopped', /conflict/, /main/],
    [{ ci: 'red' }, 'Stopped', /failed/, /logs/],
    [{ ci: 'pending' }, 'Running', /running/, /Wait/],
    [{}, 'Waiting', /passed/, /Merge/],
    [{ ci: 'none' }, 'Waiting', /No checks/, /acceptance/],
    [{ ci: 'failed' }, 'Stopped', /Fetch failed/, /Refresh/]
  ])
    expect({ pr: { ...open, ...extra } }, 'R3', state, reason, next)
  assert.equal(row({ pr: open }).copyText, 'gh pr view 7 --repo example/app --web')
})
test('classifyRules/R3finished', () => {
  const pr = { ...open, state: 'MERGED' }
  expect({ pr, agents: [{ ...agent, state: 'done' }] }, 'R3', 'Done', /Merged.*terminal/, /Clean/)
  const r = expect({ pr, cleanup: 'tidy <name>' }, 'R3', 'Done', /^Merged$/, /Clean/)
  assert.equal(r.copyText, "tidy 'topic'")
  assert.equal(row({ pr, cleanup: 'tidy "<name>"' }).copyText, undefined)
  expect({ pr: { ...pr, state: 'CLOSED' } }, 'R3', 'Done', /without merge/, /Review/)
})
test('classifyRules/ledgerFallback', () => {
  const ledger = { mtime: now - 7200000, last: 'ready' }
  expect({ ledger: { ...ledger, closed: true, mtime: now - 60000 } }, 'R4', 'Done', /closed/, /Clean/)
  expect({ ledger }, 'R4', 'Running', /ready/, /^$/)
  ledger.mtime -= 1000
  expect({ ledger }, 'R6', 'Stopped', /ready.*09:59:59/, /resume/)
  const idle = { ...agent, state: 'done', program: 'idle', tail: ['⏺ waiting for the coordinator.', '❯ '] }
  expect({ ledger, agents: [idle] }, 'R5', 'Stopped', /instructions/, /last message/)
  assert.equal(row({ agents: [{ ...idle, tail: [] }] }).rule, 'R5')
  assert.equal(row({ agents: [{ ...idle, status: undefined }] }).rule, 'R6')
  assert.equal(expect({ lastOutput: now - 1800000 }, 'R6', 'Stopped', /Unknown/, /history/).age, '30m')
  expect({ failed: true }, 'R6', 'Stopped', /Fetch failed/, /Refresh/)
})

test('screenRegex lastIndex', () => {
  for (const line of [
    'Resume from summary',
    'Do you want to proceed?',
    'usage limit reached',
    'Continuing shortly'
  ]) {
    const data = { agents: [{ ...agent, tail: [line] }] }
    assert.equal(row(data).rule, 'R1')
    assert.equal(row(data).rule, 'R1')
  }
})

test('extra limit prompts and cleanup quoting', () => {
  for (const line of ['weekly limit', 'hit your limit', 'limit reached'])
    assert.equal(row({ agents: [{ ...agent, tail: [line] }] }).rule, 'R1')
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
