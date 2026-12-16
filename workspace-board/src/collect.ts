import { basename, isAbsolute } from 'node:path'
import { checkState, checks, classify } from './classify.ts'
import { code, execute, limited, type Runner } from './io.ts'
import { folder, ledger } from './ledger.ts'
import { clean, empty, type Agent, type Ledger, type Pr, type Target } from './model.ts'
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
  branch: string
  env?: string
  agents: any[]
  main: boolean
  lastOutput?: number
}
const limit = 300
const validNumber = (n: any) => Number.isSafeInteger(n) && n > 0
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
  const slug = memo(async (path) => {
    const cached = slugCache?.get(path)
    if (cached) return cached
    const result = await run('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd: path })
    requireData(validSlug(result?.nameWithOwner))
    slugCache?.set(path, result.nameWithOwner)
    return result.nameWithOwner as string
  })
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
            Number.isFinite(Date.parse(p.updatedAt))
        )
    )
    const order = ['OPEN', 'MERGED', 'CLOSED']
    return data.sort(
      (a, b) =>
        order.indexOf(a.state) - order.indexOf(b.state) ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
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
      'number,state,mergeStateStatus,isDraft,statusCheckRollup'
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
        errors.push('annotations ' + code(error))
      }
    }
    return { detail: { ci, billing, dirty: data.mergeStateStatus === 'DIRTY', draft: data.isDraft }, errors }
  })
  async function lookup(repo: string, branch: string, s: Sources) {
    const items = await list(repo)
    if (items.length >= limit) s.truncated = repo
    const match = items.find(
      (item) => item.headRefName === branch && item.headRepository?.nameWithOwner === repo
    )
    if (!match) return
    s.pr = { slug: repo, number: match.number, state: match.state }
    if (match.state !== 'OPEN') {
      const end = Date.parse(match.state === 'MERGED' ? match.mergedAt : match.closedAt)
      if (Number.isFinite(end)) s.pr.endedAt = end
    } else {
      try {
        const { detail, errors } = await view(repo + ':' + match.number)
        Object.assign(s.pr, detail)
        s.errors.push(...errors)
      } catch (error) {
        s.pr.ci = 'failed'
        s.errors.push('PR detail ' + code(error))
      }
    }
  }
  return { slug, lookup }
}

export async function collect(config: Config, options: Options = {}) {
  const board = empty()
  board.failures = [...config.failures]
  const run = limited(options.run ?? execute, options.allowed)
  const gh = github(run, options.slugCache)
  const now = options.now ?? Date.now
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
        const omitted = data.hostScope?.omittedHostSelectors ?? []
        requireData(Array.isArray(omitted))
        for (const item of omitted) {
          const name = omittedEnvironment(item?.selector)
          if (environmentName(name)) names.add(name)
          else if (name !== 'local') board.failures.push('local · selector invalid')
        }
      }
      if (data.worktrees.length >= config.limit) board.notes.push(machine + ' · workspace limit reached')
      for (const w of data.worktrees) {
        const id = w?.worktreeId
        if (
          typeof id !== 'string' ||
          !id ||
          /^[-\s]|[\x00-\x1f]/.test(id) ||
          typeof w.path !== 'string' ||
          !isAbsolute(w.path) ||
          (w.agents != null && !Array.isArray(w.agents))
        ) {
          board.failures.push(machine + ' · workspace parse')
          continue
        }
        if (seen.has(id)) continue
        seen.add(id)
        const last = typeof w.lastOutputAt === 'number' ? w.lastOutputAt : Date.parse(w.lastOutputAt)
        const address = w.address?.worktree
        const selector =
          typeof address === 'string' && address && !/^[-\s]|[\x00-\x1f]/.test(address)
            ? address
            : id.startsWith('folder:')
              ? id
              : 'id:' + id
        trees.push({
          id,
          selector,
          path: w.path,
          env,
          name: clean((typeof w.displayName === 'string' && w.displayName) || basename(w.path)),
          repo: typeof w.repo === 'string' ? w.repo : '',
          branch: typeof w.branch === 'string' ? w.branch.replace(/^refs\/heads\//, '') : '',
          main: w.isMainWorktree === true,
          agents: w.agents ?? [],
          lastOutput: Number.isFinite(last) ? last : undefined
        })
      }
    } catch (error) {
      board.failures.push(machine + ' · ps ' + code(error))
    }
    return trees
  }
  const local = await ps()
  board.machines = ['local', ...names]
  const trees = local.concat(...(await Promise.all([...names].map(ps))))
  const identity = (t: Tree) => JSON.stringify([t.env, t.id, t.path, t.repo, t.branch])
  const repos = new Map<string, Set<string>>()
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
        s.errors.push('folder ' + code(error))
        return
      }
      if (s.missing || !t.repo) return
      if (!repos.has(t.repo)) repos.set(t.repo, new Set())
      try {
        const slug = await gh.slug(t.path)
        slugs.set(t, slug)
        repos.get(t.repo)!.add(slug)
      } catch (error) {
        repos.get(t.repo)!.add('')
        if (t.main) return
        s.prFailed = true
        s.errors.push('repo ' + code(error))
      }
    })
  )
  const notes = new Set<string>()
  const read = memo(async (key) => {
    const [env, address] = JSON.parse(key)
    return run('orca', ['terminal', 'read', '--terminal', address, '--screen', ...scope(env), '--json'])
  })
  const rows = await Promise.all(
    trees.map(async (t, i) => {
      const s = sources.get(t)!
      const errors: string[] = []
      const machine = t.env ?? 'local'
      const agents: Agent[] = await Promise.all(
        t.agents
          .filter(
            (a) => a?.hasLivePty === true && typeof a.address === 'string' && /^term_[\w.-]+$/.test(a.address)
          )
          .map(async (a) => {
            const agent: Agent = {
              address: a.address,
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
              errors.push('screen ' + code(error))
            }
            return agent
          })
      )
      if (!options.cache && !t.main) {
        if (t.branch && !s.missing && !s.prFailed) {
          const choices = repos.get(t.repo)
          const slug = t.env ? (choices?.size === 1 ? [...choices][0] : undefined) : slugs.get(t)
          try {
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
          s.errors.push('ledger ' + code(error))
        }
      }
      cache.set(identity(t), s)
      if (s.truncated) notes.add(s.truncated + ' · latest ' + limit + ' PRs only')
      errors.push(...s.errors)
      board.failures.push(...errors.map((msg) => machine + ' · ' + t.name + ' · ' + msg))
      const { target, ...decision } = classify(
        {
          name: basename(t.path),
          main: t.main,
          environment: t.env,
          agents,
          lastOutput: t.lastOutput,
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
      const key = String(i)
      targets.set(key, { environment: t.env, id: t.id, selector: t.selector, path: t.path, terminal: target })
      return { ...decision, key, machine, name: t.name }
    })
  )
  board.rows = rows
  board.notes.push(...notes)
  board.collectedAt = now()
  return { ...board, targets, cache }
}
