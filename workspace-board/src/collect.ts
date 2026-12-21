import { basename, isAbsolute } from 'node:path'
import { checkState, checks, classify } from './classify.ts'
import { code, execute, limited, type Runner } from './io.ts'
import { folder, ledger } from './ledger.ts'
import { causes, cleanMessage, clean, empty, type Agent, type Ledger, type Pr, type Row, type Target } from './model.ts'
import { environmentName, type Config } from './settings.ts'

type Sources = {
  unchecked?: boolean
  pr?: Pr
  ledger?: Ledger
  truncated?: string
  prFailed?: boolean
  errors: string[]
  missing?: boolean
}
export type Cache = Map<string, Sources>
type Options = {
  run?: Runner
  folder?: typeof folder
  cache?: Cache
  rowKeys?: Map<string, string>
  slugCache?: Map<string, string>
  allowed?: () => boolean
  now?: () => number
}
type Tree = {
  id: string
  selector: string
  path: string
  name: string
  repo: string
  repoId?: string
  branch: string
  env?: string
  agents: any[]
  main: boolean
  lastOutput?: number
  outputUnknown?: boolean
  parent?: string
  title?: string
}
const limit = 300
const titleLimit = 100
// Agent titles that only say which step a worker is on name no work.
const stepTitle = /^(?:worker-|executor r\d)|^[A-Z][a-z]+(?: (?:the|your|this))?(?: (?:task|worker))? (?:task|instructions|worker|title)s?$/
const plain = (s: string) => s.replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim()
function workTitle(w: any, rawName: string) {
  const name = plain(rawName)
  const candidates = [w.comment, ...(w.agents ?? []).flatMap((a: any) => [a?.taskTitle, a?.conversationName])]
  for (const value of candidates) {
    if (typeof value !== 'string') continue
    const whole = plain(value)
    const title = whole.slice(0, titleLimit)
    if (value === w.comment && whole) return whole === name ? undefined : title
    if (whole && whole !== name && !stepTitle.test(title)) return title
  }
}
const validNumber = (n: any) => Number.isSafeInteger(n) && n > 0
// GitHub and Orca send ISO 8601 times. Date.parse alone also accepts text that merely holds a year, rolls
// 2026-02-30 over into March, and turns an array such as [2027] into text first.
const isoTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/
function dateText(v: unknown) {
  const m = typeof v === 'string' ? isoTime.exec(v) : null
  if (!m) return NaN
  const [year, month, day, hour, minute, second] = m.slice(1).map((part) => Number(part ?? 0))
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59)
    return NaN
  return Date.parse(v as string)
}
// Orca sends null only for the fields that can be empty (parentWorktreeId, lastAssistantMessage, lastOutputAt).
const optional = (v: unknown, type: string) => v === undefined || typeof v === type
const nullable = (v: unknown, type: string) => v === null || optional(v, type)
const validAgent = (a: any) =>
  a != null &&
  typeof a === 'object' &&
  !Array.isArray(a) &&
  optional(a.hasLivePty, 'boolean') &&
  ['address', 'state'].every((k) => optional(a[k], 'string')) &&
  nullable(a.lastAssistantMessage, 'string') &&
  (a.programStatus === undefined ||
    (a.programStatus !== null && typeof a.programStatus === 'object' && !Array.isArray(a.programStatus) && optional(a.programStatus.state, 'string')))
const validSlug = (s: any) =>
  typeof s === 'string' && /^[\w-]+\/[\w.-]+$/.test(s) && !['.', '..'].includes(s.split('/')[1])
function omittedEnvironment(selector: unknown) {
  if (typeof selector !== 'string') return ''
  const word = selector.replace(/^--environment\s+/, '')
  if (!word.includes("'")) return word
  if (word.length < 2 || !word.startsWith("'") || !word.endsWith("'")) return ''
  // Orca's quotePosixShell escapes an apostrophe by closing and reopening the quoted word.
  const parts = word.slice(1, -1).split("'\\''")
  return parts.some((part) => part.includes("'")) ? '' : parts.join("'")
}
function requireData(test: unknown): asserts test {
  if (!test) throw Error('parse')
}
function memo<T>(fn: (key: string) => Promise<T>) {
  const pending = new Map<string, Promise<T>>()
  return (key: string) => {
    if (!pending.has(key)) pending.set(key, fn(key))
    return pending.get(key)!
  }
}

function github(run: Runner, slugCache?: Map<string, string>) {
  const localSlug = memo(async (path) => {
    const result = await run('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd: path })
    requireData(validSlug(result?.nameWithOwner))
    return result.nameWithOwner as string
  })
  async function slug(tree: Tree) {
    const key = JSON.stringify([tree.path, tree.id, tree.repo])
    const cached = slugCache?.get(key)
    if (cached) return cached
    const result = await localSlug(tree.path)
    slugCache?.set(key, result)
    return result
  }
  const list = memo(async (repo) => {
    const data = await run('gh', [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'all',
      '--limit',
      String(limit),
      '--json',
      'number,state,headRefName,updatedAt,headRepository,mergedAt,closedAt'
    ])
    requireData(
      Array.isArray(data) &&
        data.every(
          (p) =>
            validNumber(p?.number) &&
            ['OPEN', 'MERGED', 'CLOSED'].includes(p.state) &&
            typeof p.headRefName === 'string' &&
            Number.isFinite(dateText(p.updatedAt))
        )
    )
    const order = ['OPEN', 'MERGED', 'CLOSED']
    return data.sort(
      (a, b) =>
        order.indexOf(a.state) - order.indexOf(b.state) ||
        dateText(b.updatedAt) - dateText(a.updatedAt) ||
        b.number - a.number
    )
  })
  const annotations = memo(async (endpoint) => {
    for (let page = 1; page <= 10; page++) {
      const items = await run('gh', ['api', endpoint + '?per_page=100&page=' + page])
      requireData(Array.isArray(items) && items.every((item) => typeof item?.message === 'string'))
      if (items.some((item) => /payments have failed|spending limit/i.test(item.message))) return true
      if (items.length < 100) return false
    }
    throw Error('oversize')
  })
  const view = memo(async (key) => {
    const [repo, n] = key.split(':')
    const data = await run('gh', [
      'pr',
      'view',
      n,
      '--repo',
      repo,
      '--json',
      'number,state,mergeStateStatus,baseRefName,isDraft,statusCheckRollup'
    ])
    requireData(
      data?.number === Number(n) &&
        data.state === 'OPEN' &&
        typeof data.isDraft === 'boolean' &&
        ['BEHIND', 'BLOCKED', 'CLEAN', 'DIRTY', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', 'UNSTABLE'].includes(
          data.mergeStateStatus
        )
    )
    const ci = checks(data.statusCheckRollup)
    let billing = false
    const errors: string[] = []
    for (const check of data.statusCheckRollup) {
      if (checkState(check) !== 'red' || !check.status) continue
      try {
        const prefix = 'https://github.com/' + repo + '/actions/runs/'
        requireData(typeof check.detailsUrl === 'string' && check.detailsUrl.startsWith(prefix))
        const job = /^[1-9]\d*\/job\/([1-9]\d*)(?:[?#].*)?$/.exec(check.detailsUrl.slice(prefix.length))?.[1]
        requireData(job && validNumber(Number(job)))
        if (await annotations('repos/' + repo + '/check-runs/' + job + '/annotations')) billing = true
      } catch (error) {
        errors.push('注記 ' + code(error))
      }
    }
    const baseRefName = typeof data.baseRefName === 'string' ? data.baseRefName : undefined
    return { detail: { ci, billing, dirty: data.mergeStateStatus === 'DIRTY', baseRefName, draft: data.isDraft }, errors }
  })
  async function lookup(repo: string, branch: string, s: Sources) {
    const items = await list(repo.toLowerCase())
    if (items.length >= limit) s.truncated = repo.toLowerCase()
    // A PR on this branch whose head repository is unknown could be this row's, so no other PR may stand in for it.
    const same = items.filter((item) => item.headRefName === branch)
    requireData(same.every((item) => validSlug(item.headRepository?.nameWithOwner)))
    const match = same.find((item) => item.headRepository.nameWithOwner.toLowerCase() === repo.toLowerCase())
    if (!match) return
    const end = dateText(match.state === 'MERGED' ? match.mergedAt : match.closedAt)
    requireData(match.state === 'OPEN' || Number.isFinite(end))
    repo = match.headRepository.nameWithOwner
    s.pr = { slug: repo, number: match.number, state: match.state }
    if (match.state !== 'OPEN') s.pr.endedAt = end
    else {
      try {
        const { detail, errors } = await view(repo + ':' + match.number)
        Object.assign(s.pr, detail)
        s.errors.push(...errors)
      } catch (error) {
        s.pr.ci = 'failed'
        s.errors.push('PR 詳細 ' + code(error))
      }
    }
  }
  return { slug, lookup }
}

const onScreen = new Set(['resume', 'approval', 'input', 'custom-waiting'])
// A worker whose coordinator is on the board and still active waits for the coordinator, not for the user.
function delegate(trees: Tree[], rows: Row[]) {
  const groups = new Map(trees.map((t, i) => [JSON.stringify([t.env, t.id]), rows[i].group]))
  trees.forEach((t, i) => {
    const row = rows[i]
    if (row.group !== 'yours' || onScreen.has(row.cause) || !t.parent) return
    const parent = groups.get(JSON.stringify([t.env, t.parent]))
    if (parent !== 'yours' && parent !== 'running') return
    row.group = 'delegated'
    row.cause = 'coordinated'
    row.reason = causes.coordinated[1]
    delete row.lastAssistantMessage
  })
}

export async function collect(config: Config, options: Options = {}) {
  const board = empty()
  board.failures = [...config.failures]
  const rowFailures: string[] = []
  const run = limited(options.run ?? execute, options.allowed)
  const gh = github(run, options.slugCache)
  const now = options.now ?? Date.now
  const rowKeys = options.rowKeys ?? new Map<string, string>()
  const targets = new Map<string, Target>()
  const cache: Cache = new Map()
  const names = new Set(config.names)
  const scope = (env?: string) => (env ? ['--environment', env] : [])
  async function ps(env?: string) {
    const trees: Tree[] = []
    const machine = env ?? 'local'
    const seen = new Set<string>()
    try {
      const response = await run('orca', [
        'worktree',
        'ps',
        ...scope(env),
        '--limit',
        String(config.limit),
        '--json'
      ])
      if (response?.ok === false) throw Error('denied')
      const data = response?.result
      requireData(response?.ok === true && Array.isArray(data?.worktrees))
      if (!env && config.auto) {
        const scope = data.hostScope
        requireData(scope === undefined || (scope !== null && typeof scope === 'object' && !Array.isArray(scope)))
        const omitted = scope?.omittedHostSelectors === undefined ? [] : scope.omittedHostSelectors
        requireData(Array.isArray(omitted))
        for (const item of omitted) {
          const name = omittedEnvironment(item?.selector)
          if (environmentName(name)) names.add(name)
          else if (name !== 'local') board.failures.push('local · 環境指定が無効です')
        }
      }
      if (data.worktrees.length >= config.limit) board.notes.push(machine + ' · ワークスペースの上限に達しました')
      for (const w of data.worktrees) {
        const id = w?.worktreeId
        if (
          typeof id !== 'string' ||
          !id ||
          /^[-\s]|[\x00-\x1f]/.test(id) ||
          typeof w.path !== 'string' ||
          !isAbsolute(w.path) ||
          (w.agents !== undefined && !(Array.isArray(w.agents) && w.agents.every(validAgent))) ||
          !['branch', 'repo', 'repoId', 'displayName'].every((k) => optional(w[k], 'string')) ||
          !nullable(w.parentWorktreeId, 'string') ||
          !optional(w.isMainWorktree, 'boolean')
        ) {
          board.failures.push(machine + ' · ワークスペースの解析失敗')
          continue
        }
        if (seen.has(id)) continue
        seen.add(id)
        const reported = w.lastOutputAt
        const at = typeof reported === 'number' ? reported : dateText(reported)
        const last = Number.isFinite(new Date(at).getTime()) ? at : NaN
        const address = w.address?.worktree
        const selector =
          typeof address === 'string' && address && !/^[-\s]|[\x00-\x1f]/.test(address)
            ? address
            : id.startsWith('folder:')
              ? id
              : 'id:' + id
        const rawName = (typeof w.displayName === 'string' && plain(w.displayName) && w.displayName) || basename(w.path)
        const name = clean(plain(rawName))
        trees.push({
          id,
          selector,
          path: w.path,
          env,
          name,
          title: workTitle(w, rawName),
          parent: typeof w.parentWorktreeId === 'string' && w.parentWorktreeId ? w.parentWorktreeId : undefined,
          repoId: typeof w.repoId === 'string' ? w.repoId : undefined,
          repo: typeof w.repo === 'string' ? w.repo : '',
          branch: typeof w.branch === 'string' ? w.branch.replace(/^refs\/heads\//, '') : '',
          main: w.isMainWorktree === true,
          agents: w.agents ?? [],
          lastOutput: Number.isFinite(last) ? last : undefined,
          outputUnknown: w.lastOutputAt != null && !Number.isFinite(last)
        })
      }
    } catch (error) {
      board.failures.push(machine + ' · 一覧 ' + code(error))
    }
    return trees
  }
  const local = await ps()
  board.machines = ['local', ...names]
  const trees = local.concat(...(await Promise.all([...names].map(ps))))
  const identity = (t: Tree) => JSON.stringify([t.env, t.id, t.path, t.repo, t.repoId, t.branch])
  const pairedRepos = memo(async (env) => {
    const response = await run('orca', ['repo', 'list', ...scope(env), '--json'])
    if (response?.ok === false) throw Error('denied')
    const repos = response?.result?.repos
    requireData(response?.ok === true && Array.isArray(repos))
    const byId = new Map<string, string>()
    const prefix = 'github.com/'
    for (const repo of repos) {
      const key = repo?.gitRemoteIdentity?.canonicalKey
      if (typeof repo?.id !== 'string' || !repo.id || typeof key !== 'string' || !key.startsWith(prefix)) continue
      const slug = key.slice(prefix.length)
      if (validSlug(slug)) byId.set(repo.id, slug)
    }
    return byId
  })
  const slugs = new Map<Tree, string>()
  const sources = new Map<Tree, Sources>()
  await Promise.all(
    trees.map(async (t) => {
      const s: Sources = options.cache?.get(identity(t)) ?? { errors: [], unchecked: !!options.cache }
      sources.set(t, s)
      if (options.cache || t.env) return
      if (options.allowed && !options.allowed()) throw Error('denied')
      try {
        s.missing = !(await (options.folder ?? folder)(t.path))
      } catch (error) {
        s.errors.push('フォルダ ' + code(error))
        return
      }
      if (s.missing || !t.repo) return
      try {
        slugs.set(t, await gh.slug(t))
      } catch (error) {
        if (t.main) return
        s.prFailed = true
        s.errors.push('リポジトリ ' + code(error))
      }
    })
  )
  const notes = new Set<string>()
  const read = memo(async (key) => {
    const [env, address] = JSON.parse(key)
    return run('orca', ['terminal', 'read', '--terminal', address, '--screen', ...scope(env), '--json'])
  })
  const rows = await Promise.all(
    trees.map(async (t) => {
      const scopeKey = JSON.stringify([t.env, t.id])
      let key = rowKeys.get(scopeKey)
      if (key === undefined) {
        key = String(rowKeys.size)
        rowKeys.set(scopeKey, key)
      }
      const s = sources.get(t)!
      const errors: string[] = t.outputUnknown ? ['最終出力 解析失敗'] : []
      const machine = t.env ?? 'local'
      const candidates = t.agents.map((agent) => ({
        agent,
        message: cleanMessage(agent?.lastAssistantMessage)
      }))
      const agents: Agent[] = await Promise.all(
        candidates
          .filter(
            ({ agent: a }) => a?.hasLivePty === true && typeof a.address === 'string' && /^term_[\w.-]+$/.test(a.address)
          )
          .map(async ({ agent: a, message }) => {
            const agent: Agent = {
              address: a.address,
              lastAssistantMessage: message,
              state: typeof a.state === 'string' ? clean(a.state) : undefined,
              program: a.programStatus?.state,
              tail: []
            }
            try {
              const data = await read(JSON.stringify([t.env, a.address]))
              const terminal = data?.result?.terminal
              requireData(
                data?.ok === true &&
                  typeof terminal?.status === 'string' &&
                  Array.isArray(terminal.tail) &&
                  terminal.tail.every((v: any) => typeof v === 'string')
              )
              agent.status = terminal.status
              agent.tail = terminal.tail.slice(-40).map(clean)
            } catch (error) {
              errors.push('画面 ' + code(error))
            }
            return agent
          })
      )
      if (!options.cache && !t.main) {
        if (t.branch && !s.missing && !s.prFailed) {
          try {
            const slug = t.env ? (await pairedRepos(t.env)).get(t.repoId ?? '') : slugs.get(t)
            if (!slug) throw Error('ambiguous')
            await gh.lookup(slug, t.branch, s)
          } catch (error) {
            s.prFailed = true
            s.errors.push('PR ' + code(error))
          }
        }
        if (options.allowed && !options.allowed()) throw Error('denied')
        try {
          s.ledger = await ledger(config, basename(t.path), t.env, run)
        } catch (error) {
          s.errors.push('台帳 ' + code(error))
        }
      }
      cache.set(identity(t), s)
      if (s.truncated) notes.add(s.truncated + ' · 直近の PR ' + limit + '件のみ')
      errors.push(...s.errors)
      rowFailures.push(...errors.map((msg) => machine + ' · ' + t.name + ' · ' + msg))
      const { target, ...decision } = classify(
        {
          name: basename(t.path),
          main: t.main,
          environment: t.env,
          agents,
          firstAssistantMessage: candidates.find((c) => c.message)?.message,
          lastOutput: t.lastOutput,
          outputUnknown: t.outputUnknown,
          pr: s.pr,
          unchecked: s.unchecked,
          prFailed: s.prFailed,
          ledger: s.ledger,
          missing: s.missing,
          truncated: !!s.truncated,
          failed: !!errors.length,
          patterns: config.patterns,
          cleanup: config.cleanup,
          freshHours: config.freshHours
        },
        now()
      )
      targets.set(key, { environment: t.env, id: t.id, selector: t.selector, path: t.path, terminal: target })
      return { ...decision, key, machine, name: t.name, ...(t.title ? { title: t.title } : {}) }
    })
  )
  delegate(trees, rows)
  board.rows = rows
  board.failures = [...rowFailures, ...board.failures]
  board.rowFailures = rowFailures.length
  board.notes.push(...notes)
  board.collectedAt = now()
  return { ...board, targets, cache }
}
