import { constants } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { clean, lineLimit, type Ledger } from './model.ts'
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
 n=min(info.st_size,65537)
 start=info.st_size-n
 os.lseek(fd,start,0)
 lines=[x[:-1] if x.endswith("\r") else x for x in os.read(fd,n).decode("utf8","replace").split("\n")]
 lines=[x for x in lines[1 if start else 0:] if x.strip()]
 recent=lines[-8:]
 print(json.dumps(dict(lines=[x[:500] for x in recent],long=any(len(x)>500 for x in recent) or (start>0 and len(lines)<8),cut=start>0,mtime=info.st_mtime*1000)))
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
      // One byte more than the window is read so that a line cut by the window's start can be told and dropped.
      const buffer = Buffer.alloc(Math.min(info.size, 65537))
      const start = info.size - buffer.length
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      const lines = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/).slice(start ? 1 : 0).filter((s) => s.trim())
      const recent = lines.slice(-8)
      return {
        mtime: info.mtimeMs,
        lines: recent,
        long: recent.some((s) => s.length > lineLimit) || (start > 0 && lines.length < 8),
        cut: start > 0
      }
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
    ![undefined, true, false].includes(data.long) ||
    ![undefined, true, false].includes(data.cut) ||
    !Number.isFinite(data.mtime) ||
    !Number.isFinite(new Date(data.mtime).getTime())
  )
    throw Error('parse')
  // Both readers send the last eight nonempty lines. "long" means one of them is longer than the limit, or the
  // window starts inside the file with fewer than eight lines, so a line before it is unknown; either way the
  // ledger never marks the work closed. "cut" keeps the update time of a ledger whose lines are all longer
  // than the window.
  const lines = data.lines.slice(-8).map((s: string) => clean(s) || '…')
  if (lines.length || data.cut === true)
    return {
      mtime: data.mtime,
      last: lines.at(-1) ?? '（長い行）',
      closed: data.long !== true && config.closed?.test(lines.join('\n'))
    }
}
