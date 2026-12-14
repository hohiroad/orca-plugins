import fs from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { NewNoteInput } from '../protocol.ts'
import { parseJsonlRecords, type ParsedRecords } from '../core/parser.ts'

const MAX_READ_BYTES = 512 * 1024

export function expandHomePath(filePath: string): string {
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export async function readLocalJsonlFile(filePath: string): Promise<NewNoteInput[]> {
  return (await readLocalInboxRecords(filePath)).notes
}

export async function readLocalInboxRecords(filePath: string): Promise<ParsedRecords> {
  const empty: ParsedRecords = { notes: [], replies: [] }
  const resolved = expandHomePath(filePath)
  if (!resolved) return empty

  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(resolved, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size === 0) return empty

    const length = Math.min(stat.size, MAX_READ_BYTES)
    const offset = Math.max(0, stat.size - length)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, offset)

    let text = buffer.toString('utf8')
    if (offset > 0) {
      // Drop potentially truncated leading line
      const firstNewline = text.indexOf('\n')
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
    }

    return parseJsonlRecords(text, 'file', { hostId: 'local', hostLabel: 'local' }, 'file:local')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return empty
    throw err
  } finally {
    await handle?.close()
  }
}

export function watchLocalInboxFile(
  filePath: string,
  onChange: () => void,
  onLog?: (message: string) => void
): () => void {
  const resolved = expandHomePath(filePath)
  if (!resolved) return () => {}

  const dir = path.dirname(resolved)
  const base = path.basename(resolved)
  let watcher: FSWatcher | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  try {
    watcher = watch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== base) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        onChange()
      }, 150)
    })
    watcher.on('error', (err) => {
      onLog?.(`File watcher error on ${dir}: ${err.message}`)
    })
  } catch {
    // Directory may not exist yet; polling will pick up the file once created.
  }

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    watcher?.close()
  }
}
