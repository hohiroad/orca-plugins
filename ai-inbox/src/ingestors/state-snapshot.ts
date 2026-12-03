import fs from 'node:fs/promises'
import path from 'node:path'
import type { InboxNote } from '../protocol.ts'
import { expandHomePath } from './local-file.ts'

export interface InboxStateSnapshotFile {
  version: 1
  updatedAt: number
  unreadCount: number
  blockerCount: number
  notes: InboxNote[]
}

export async function writeStateSnapshot(
  filePath: string,
  notes: readonly InboxNote[],
  counts: { unreadCount: number; blockerCount: number }
): Promise<void> {
  const resolved = expandHomePath(filePath)
  if (!resolved) return

  const payload: InboxStateSnapshotFile = {
    version: 1,
    updatedAt: Date.now(),
    unreadCount: counts.unreadCount,
    blockerCount: counts.blockerCount,
    notes: [...notes]
  }

  const dir = path.dirname(resolved)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(tmpPath, 0o600).catch(() => {})
  await fs.rename(tmpPath, resolved)
}
