import { execFile } from 'node:child_process'

export type Runner = (
  file: 'orca' | 'gh' | 'ssh',
  args: string[],
  options?: { cwd?: string; input?: string }
) => Promise<any>
export function execute(
  file: string,
  args: string[],
  options: { cwd?: string; input?: string } = {},
  spawn = execFile
): Promise<any> {
  const operation = args.slice(0, 2).join(' ')
  const timeout = ['worktree ps', 'pr list'].includes(operation) ? 60000 : 20000
  return new Promise((resolve, reject) => {
    const child = spawn(
      file,
      args,
      { cwd: options.cwd, encoding: 'utf8', shell: false, timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        let data
        try {
          data = JSON.parse(stdout)
        } catch {
          if (!error) return reject(Error('parse'))
        }
        if (error) {
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(Error('oversize'))
          if (error.killed) return reject(Error('timeout'))
          if (file === 'orca' && data?.ok === false) return resolve(data)
          return reject(Error('unavailable'))
        }
        resolve(data)
      }
    )
    child.stdin?.on('error', () => reject(Error('unavailable'))).end(options.input)
  })
}
export function limited(run: Runner, allowed = () => true): Runner {
  let active = 0
  const queue: Array<() => void> = []
  return async (...args) => {
    if (active >= 4) await new Promise<void>((resolve) => queue.push(resolve))
    else active++
    try {
      if (!allowed()) throw Error('denied')
      return await run(...args)
    } finally {
      const next = queue.shift()
      if (next) next()
      else active--
    }
  }
}
const errorMessages = new Map([
  ['timeout', 'タイムアウト'],
  ['denied', 'アクセス拒否'],
  ['oversize', 'サイズ超過'],
  ['parse', '解析失敗'],
  ['ambiguous', 'リポジトリを特定できません'],
  ['unmapped', 'SSH の接続先が未設定です']
])

export function code(error: any) {
  const key = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'denied' : error?.message
  return errorMessages.get(key) ?? '利用不可'
}
