import { constants } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { clean, type Ledger } from './model.ts'
import type { Config } from './settings.ts'
import type { Runner } from './io.ts'

export async function folder(path: string) {
  try {
    if (!(await stat(path)).isDirectory()) throw Error('unavailable')
    return true
  } catch (error: any) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export const remoteLedgerReader = String.raw`import json,os,stat,sys
try:
 d=json.load(sys.stdin)
 root,suffix=d["template"].split("<name>/")
 fd=os.open(os.path.expanduser(root),os.O_DIRECTORY)
 parts=[d["name"]]+suffix.split("/")
 for i,p in enumerate(parts):
  if p in ("",".","..") or "/" in p: raise ValueError()
  mode=os.stat(p,dir_fd=fd,follow_symlinks=False).st_mode
  if not (stat.S_ISREG(mode) if i==len(parts)-1 else stat.S_ISDIR(mode)): raise ValueError()
  fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
 info=os.fstat(fd)
 os.lseek(fd,max(0,info.st_size-65536),0)
 lines=os.read(fd,65536).decode("utf8","replace").splitlines()
 print(json.dumps(dict(lines=[x[:500] for x in lines if x.strip()][-8:],mtime=info.st_mtime*1000)))
except FileNotFoundError: print(json.dumps(dict(missing=True)))
except Exception: print(json.dumps(dict(failed=True)))`

async function local(template: string, name: string) {
  const [root, suffix] = template.split('<name>/')
  let path = root.startsWith('~/') ? join(homedir(), root.slice(2)) : root
  const parts = [name, ...suffix.split('/')]
  try {
    for (const [i, part] of parts.entries()) {
      path = join(path, part)
      const info = await lstat(path)
      if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) throw Error('denied')
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) throw Error('denied')
      const buffer = Buffer.alloc(Math.min(info.size, 65536))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, info.size - buffer.length)
      return { mtime: info.mtimeMs, lines: buffer.toString('utf8', 0, bytesRead).split(/\r?\n/) }
    } finally {
      await file.close()
    }
  } catch (error: any) {
    if (error.code === 'ENOENT') return { missing: true }
    throw error
  }
}

export async function ledger(
  config: Config,
  dir: string,
  env: string | undefined,
  run: Runner
): Promise<Ledger | undefined> {
  if (!config.path || !config.capture) return
  const name = config.capture.exec(dir)?.[1]
  if (name === undefined) return
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw Error('denied')
  let data
  if (env) {
    const host = config.hosts.get(env)
    if (!host) throw Error('unmapped')
    data = await run(
      'ssh',
      [
        '-oBatchMode=yes',
        '-oStrictHostKeyChecking=yes',
        '-oRequestTTY=no',
        '-oClearAllForwardings=yes',
        '-oForwardAgent=no',
        '-oForwardX11=no',
        '--',
        host,
        "python3 -c '" + remoteLedgerReader + "'"
      ],
      { input: JSON.stringify({ template: config.path, name }) }
    )
  } else data = await local(config.path, name)
  if (data?.missing === true) return
  if (data?.failed) throw Error('denied')
  if (
    !Array.isArray(data?.lines) ||
    !data.lines.every((s: unknown) => typeof s === 'string') ||
    !Number.isFinite(data.mtime) ||
    !Number.isFinite(new Date(data.mtime).getTime())
  )
    throw Error('parse')
  const lines = data.lines.map(clean).filter(Boolean).slice(-8)
  if (lines.length)
    return { mtime: data.mtime, last: lines.at(-1), closed: config.closed?.test(lines.join('\n')) }
}
