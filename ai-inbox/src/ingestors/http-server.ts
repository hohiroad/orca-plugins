import http from 'node:http'
import crypto from 'node:crypto'
import type {
  InboxNote,
  IngestSummary,
  NewNoteInput,
  NewReplyInput,
  NoteQueryOptions,
  NoteQueryStatus,
  PeerSyncPayload,
  ReplyIngestResult
} from '../protocol.ts'
import { parseRawNoteObject, parseRawReplyObject } from '../core/parser.ts'

const MAX_BODY_BYTES = 64 * 1024
// A full thread is up to 100 replies of 4000 characters, so a few busy notes outgrow a smaller limit
// and one 413 would stop all sync with that peer. Sync needs the peer token off loopback; without
// one, the JSON content type below keeps web pages from posting such bodies.
export const MAX_SYNC_BODY_BYTES = 8 * 1024 * 1024
const VALID_STATUSES = new Set<NoteQueryStatus>([
  'active',
  'unread',
  'read',
  'pinned',
  'archived',
  'all'
])

export interface HttpReceiverOptions {
  host: string
  port: number
  token?: string
  onNotes: (notes: NewNoteInput[]) => Promise<IngestSummary>
  onQuery?: (options: NoteQueryOptions) => {
    total: number
    unreadCount: number
    blockerCount: number
    notes: InboxNote[]
  }
  onSync?: (remote: { notes?: unknown; deleted?: unknown }) => Promise<PeerSyncPayload>
  /** POST /replies: an agent's answer in an existing note's thread. */
  onReply?: (reply: NewReplyInput) => Promise<ReplyIngestResult>
  onLog?: (message: string) => void
}

export interface HttpReceiverHandle {
  url: string
  port: number
  close: () => Promise<void>
}

function timingSafeTokenMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function checkAuth(req: http.IncomingMessage, token: string): boolean {
  if (!token) return true
  const auth = req.headers.authorization ?? ''
  const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  return Boolean(provided && timingSafeTokenMatch(token, provided))
}

function readRequestBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.resume()
      reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }))
      return
    }

    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false

    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      total += chunk.length
      if (total > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }))
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

/**
 * A web page can post to a loopback port without a CORS preflight only as text/plain or a form, so
 * requiring JSON shuts pages out of /sync even when no token is set. This relies on the preflight
 * failing: OPTIONS falls through to the 404 below, which carries no CORS headers. Peers and the CLIs
 * send JSON.
 */
function isJsonRequest(req: http.IncomingMessage): boolean {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  return type === 'application/json'
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

function parseQueryOptions(rawUrl: string): NoteQueryOptions {
  const parsed = new URL(rawUrl, 'http://localhost')
  const p = parsed.searchParams
  const rawStatus = p.get('status')?.trim().toLowerCase() ?? ''
  const status = VALID_STATUSES.has(rawStatus as NoteQueryStatus)
    ? (rawStatus as NoteQueryStatus)
    : 'all'
  const rawLimit = Number(p.get('limit'))
  return {
    status,
    workspace: p.get('workspace') ?? undefined,
    workspacePath: p.get('path') ?? p.get('cwd') ?? undefined,
    branch: p.get('branch') ?? undefined,
    host: p.get('host') ?? undefined,
    q: p.get('q') ?? undefined,
    limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 30
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true
  }
  const ipv4 = normalized.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!ipv4) return false
  return Number(ipv4[1]) <= 255 && Number(ipv4[2]) <= 255 && Number(ipv4[3]) <= 255
}

export function startHttpReceiver(options: HttpReceiverOptions): Promise<HttpReceiverHandle> {
  const token = options.token?.trim() || ''
  if (!isLoopbackHost(options.host) && !token) {
    return Promise.reject(
      new Error(
        `Refusing to bind HTTP receiver to non-loopback host "${options.host}" without an HTTP Bearer Token.`
      )
    )
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'
    const urlPath = rawUrl.split('?')[0]

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true, service: 'orca-ai-inbox' })
      return
    }

    if (method === 'GET' && (urlPath === '/notes' || urlPath === '/')) {
      if (!checkAuth(req, token)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      if (!options.onQuery) {
        sendJson(res, 501, { ok: false, error: 'query_not_supported' })
        return
      }
      const query = parseQueryOptions(rawUrl)
      const data = options.onQuery(query)
      sendJson(res, 200, { ok: true, ...data })
      return
    }

    if (method === 'POST' && urlPath === '/sync') {
      if (!checkAuth(req, token)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      if (!options.onSync) {
        sendJson(res, 501, { ok: false, error: 'sync_not_supported' })
        return
      }
      if (!isJsonRequest(req)) {
        req.resume()
        sendJson(res, 415, { ok: false, error: 'unsupported_media_type' })
        return
      }
      try {
        const rawBody = await readRequestBody(req, MAX_SYNC_BODY_BYTES)
        const parsed = JSON.parse(rawBody) as { notes?: unknown; deleted?: unknown }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(res, 400, { ok: false, error: 'invalid_sync_payload' })
          return
        }
        const merged = await options.onSync(parsed)
        sendJson(res, 200, { ok: true, ...merged })
      } catch (err) {
        const status =
          typeof (err as { statusCode?: unknown })?.statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 400
        options.onLog?.(`HTTP sync error: ${err instanceof Error ? err.message : String(err)}`)
        sendJson(res, status, {
          ok: false,
          error: status === 413 ? 'payload_too_large' : 'invalid_json'
        })
      }
      return
    }

    if (method === 'POST' && urlPath === '/replies') {
      if (!checkAuth(req, token)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      if (!options.onReply) {
        sendJson(res, 501, { ok: false, error: 'reply_not_supported' })
        return
      }
      try {
        const parsed: unknown = JSON.parse(await readRequestBody(req))
        // The endpoint already says what this is; the body need not repeat `"type": "reply"`.
        const reply =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parseRawReplyObject({ ...(parsed as Record<string, unknown>), type: 'reply' }, 'http')
            : null
        if (!reply) {
          sendJson(res, 400, { ok: false, error: 'invalid_reply_payload' })
          return
        }
        const result = await options.onReply(reply)
        if (result.outcome === 'not_found') {
          sendJson(res, 404, { ok: false, error: 'note_not_found', ...result })
        } else if (result.outcome === 'invalid') {
          sendJson(res, 400, { ok: false, error: 'invalid_reply_payload', ...result })
        } else {
          sendJson(res, result.outcome === 'added' ? 201 : 200, { ok: true, ...result })
        }
      } catch (err) {
        const status =
          typeof (err as { statusCode?: unknown })?.statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 400
        options.onLog?.(`HTTP reply error: ${err instanceof Error ? err.message : String(err)}`)
        sendJson(res, status, { ok: false, error: status === 413 ? 'payload_too_large' : 'invalid_json' })
      }
      return
    }

    if (method !== 'POST' || (urlPath !== '/notes' && urlPath !== '/')) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }

    if (!checkAuth(req, token)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    try {
      const rawBody = await readRequestBody(req)
      const parsed: unknown = JSON.parse(rawBody)
      const items = Array.isArray(parsed) ? parsed : [parsed]
      const notes: NewNoteInput[] = []
      for (const item of items) {
        const normalized = parseRawNoteObject(item, { source: 'http' })
        if (normalized) notes.push(normalized)
      }

      if (notes.length === 0) {
        sendJson(res, 400, { ok: false, error: 'invalid_note_payload' })
        return
      }

      const result = await options.onNotes(notes)
      const status = result.added > 0 ? 201 : 200
      sendJson(res, status, { ok: true, received: notes.length, ...result })
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 400
      options.onLog?.(`HTTP receiver error: ${err instanceof Error ? err.message : String(err)}`)
      sendJson(res, status, {
        ok: false,
        error: status === 413 ? 'payload_too_large' : 'invalid_json'
      })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : options.port
      const displayHost = options.host.includes(':') ? `[${options.host}]` : options.host
      const url = `http://${displayHost}:${boundPort}/notes`

      resolve({
        url,
        port: boundPort,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections()
            }
          })
      })
    })
  })
}
