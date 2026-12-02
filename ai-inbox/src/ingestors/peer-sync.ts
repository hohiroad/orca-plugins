import type { PeerSyncPayload } from '../protocol.ts'

/**
 * Parse multiline syncPeers setting into normalized `.../sync` HTTP(S) URLs.
 * Accepts base URLs (`http://100.64.0.10:39421`), `/notes`, or `/sync`.
 */
export function parseSyncPeers(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    try {
      const u = new URL(line)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      const cleanPath = u.pathname.replace(/\/+$/, '')
      if (cleanPath === '' || cleanPath === '/notes') {
        u.pathname = '/sync'
      } else if (!cleanPath.endsWith('/sync')) {
        u.pathname = `${cleanPath}/sync`
      } else {
        u.pathname = cleanPath
      }
      u.search = ''
      u.hash = ''
      const normalized = u.toString()
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
    } catch {
      // Skip malformed URLs gracefully
    }
  }

  return out
}

export async function syncWithPeer(
  syncUrl: string,
  localState: PeerSyncPayload,
  token: string,
  timeoutMs = 5000
): Promise<{ notes: unknown; deleted: unknown }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json'
  }
  if (token.trim()) {
    headers.authorization = `Bearer ${token.trim()}`
  }

  const res = await fetch(syncUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(localState),
    signal: AbortSignal.timeout(timeoutMs)
  })

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }

  const parsed = (await res.json()) as { ok?: boolean; notes?: unknown; deleted?: unknown }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid sync response')
  }
  return { notes: parsed.notes, deleted: parsed.deleted }
}
