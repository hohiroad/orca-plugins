import { clean, type Pattern } from './model.ts'

export const environmentName = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.length > 0 &&
  s.length <= 120 &&
  s.trim() === s &&
  s !== 'local' &&
  !s.startsWith('-') &&
  !s.includes(' · ') &&
  !/[\x00-\x1f\x7f-\x9f]/.test(s)
const sshAlias = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-zA-Z0-9_][\w.-]{0,127}$/.test(s) && s !== 'local'
export function settings(raw: Record<string, unknown>) {
  const failures: string[] = []
  const bad = (key: string) => {
    const failure = '設定 · ' + key + ' が無効です'
    if (!failures.includes(failure)) failures.push(failure)
  }
  function json(key: string, defaults: string) {
    try {
      return JSON.parse(String(raw[key] ?? '').trim() || defaults)
    } catch {
      return null
    }
  }
  function number(key: string, fallback: number, min: number, max: number) {
    const n = raw[key] ?? fallback
    if (typeof n === 'number' && Number.isFinite(n)) return Math.min(max, Math.max(min, Math.floor(n)))
    bad(key)
    return fallback
  }
  function regex(value: unknown, key: string, flags = '') {
    if (typeof value === 'string' && value.length > 0 && value.length <= 200) {
      try {
        return new RegExp(value, flags)
      } catch {
        bad(key)
        return
      }
    }
    bad(key)
  }
  const environments = json('environments', '[]')
  const auto = Array.isArray(environments) && !environments.length
  if (!Array.isArray(environments) || !environments.every(environmentName)) bad('environments')
  const names: string[] = Array.isArray(environments) ? environments.filter(environmentName) : []
  const hosts = new Map<string, string>()
  const ssh = json('sshHosts', '{}')
  if (!ssh || typeof ssh !== 'object' || Array.isArray(ssh)) bad('sshHosts')
  else
    for (const [env, alias] of Object.entries(ssh)) {
      if (environmentName(env) && sshAlias(alias)) hosts.set(env, alias)
      else bad('sshHosts')
    }
  const patterns: Pattern[] = []
  const extra = json('patterns', '[]')
  if (!Array.isArray(extra)) bad('patterns')
  else {
    if (extra.length > 20) bad('patterns')
    for (const p of extra.slice(0, 20)) {
      const compiled = regex(p?.pattern, 'patterns')
      if (!compiled) continue
      if (
        !['Waiting', 'Stopped'].includes(p.state) ||
        typeof p.reason !== 'string' ||
        typeof p.next !== 'string' ||
        !clean(p.reason) ||
        !clean(p.next)
      )
        bad('patterns')
      else patterns.push({ regex: compiled, state: p.state, reason: clean(p.reason), next: clean(p.next) })
    }
  }
  let path = ''
  if (raw.ledgerPath) {
    const value = raw.ledgerPath
    if (
      typeof value === 'string' &&
      /^(?:~)?\/(?:[\w.-]+\/)*<name>\/[\w.-]+(?:\/[\w.-]+)*$/.test(value) &&
      !value.split('/').some((s) => s === '.' || s === '..')
    )
      path = value
    else bad('ledgerPath')
  }
  return {
    auto,
    names,
    hosts,
    patterns,
    path,
    failures,
    capture: regex(raw.ledgerName ?? '^(.+)$', 'ledgerName'),
    closed: raw.ledgerClosed ? regex(raw.ledgerClosed, 'ledgerClosed', 'm') : undefined,
    cleanup: typeof raw.cleanup === 'string' ? raw.cleanup : '',
    interval: number('interval', 300, 30, 86400),
    limit: number('limit', 100, 1, 1000),
    freshHours: number('freshHours', 2, 1, 8760)
  }
}
export type Config = ReturnType<typeof settings>
