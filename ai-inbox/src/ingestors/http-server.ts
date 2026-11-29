import http from 'node:http'
import crypto from 'node:crypto'
import type { NewNoteInput } from '../protocol.ts'
import { parseRawNoteObject } from '../core/parser.ts'

const MAX_BODY_BYTES = 64 * 1024

export interface HttpReceiverOptions {
  host: string
  port: number
  token?: string
  onNotes: (notes: NewNoteInput[]) => Promise<{ added: number; updated: number }>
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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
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
      if (total > MAX_BODY_BYTES) {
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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

export function startHttpReceiver(options: HttpReceiverOptions): Promise<HttpReceiverHandle> {
  const token = options.token?.trim() || ''

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const urlPath = (req.url ?? '/').split('?')[0]

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true, service: 'orca-ai-inbox' })
      return
    }

    if (method !== 'POST' || (urlPath !== '/notes' && urlPath !== '/')) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }

    if (token) {
      const auth = req.headers.authorization ?? ''
      const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (!provided || !timingSafeTokenMatch(token, provided)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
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
      sendJson(res, 201, { ok: true, received: notes.length, ...result })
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
