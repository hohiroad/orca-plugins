import { constants } from 'node:fs'
import { lstat, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { clean, controls, lineLimit, type Ledger } from './model.ts'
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

const ledgerWindow = 65536

export const remoteLedgerReader = String.raw`import base64,json,os,stat,sys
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
 n=min(info.st_size,${ledgerWindow + 1})
 start=info.st_size-n
 os.lseek(fd,start,0)
 print(json.dumps(dict(text=base64.b64encode(os.read(fd,n)).decode(),cut=start>0,mtime=info.st_mtime*1000)))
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
      const buffer = Buffer.alloc(Math.min(info.size, ledgerWindow + 1))
      const start = info.size - buffer.length
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      return { mtime: info.mtimeMs, bytes: buffer.subarray(0, bytesRead), cut: start > 0 }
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
  if (env && typeof data?.text === 'string') {
    const bytes = Buffer.from(data.text, 'base64')
    // Node skips characters it cannot decode, so only text that encodes back to itself is accepted.
    if (bytes.toString('base64') === data.text) data = { ...data, bytes }
  }
  if (
    !Buffer.isBuffer(data?.bytes) ||
    data.bytes.length > ledgerWindow + 1 ||
    typeof data.cut !== 'boolean' ||
    !Number.isFinite(data.mtime) ||
    !Number.isFinite(new Date(data.mtime).getTime())
  )
    throw Error('parse')
  // Both readers send the raw tail of the file, one byte longer than the window when the file is larger, so
  // that the line cut by the window's start can be dropped; everything else is decided here, once.
  const all = data.bytes.toString('utf8').split(/\r?\n/).slice(data.cut ? 1 : 0).filter((s: string) => s.trim())
  const recent = all.slice(-8)
  // A line longer than the limit could end differently from what is shown, and a window holding fewer than
  // eight lines of a larger file hides the lines before it; either way the ledger never marks the work closed.
  const unsure = recent.some((s: string) => s.length > lineLimit) || (data.cut && all.length < 8)
  const lines = recent.map((s: string) => clean(s) || '…')
  // A ledger whose lines are all longer than the window still shows when it was last written.
  if (lines.length || data.cut)
    return {
      mtime: data.mtime,
      last: lines.at(-1) ?? '（長い行）',
      // Control characters become spaces for the match: removing them, as the display does, joins "Clo\tsed" into "Closed".
      closed: !unsure && config.closed?.test(recent.map((s: string) => s.replace(controls, ' ').trim()).join('\n'))
    }
}
