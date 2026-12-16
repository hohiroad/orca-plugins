export type State = 'Waiting' | 'Stopped' | 'Done' | 'Running' | 'Permanent'
export type Pattern = { regex: RegExp; state: 'Waiting' | 'Stopped'; reason: string; next: string }
export type Agent = { address: string; state?: string; program?: string; status?: string; tail: string[] }
export type Pr = {
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  slug: string
  endedAt?: number
  ci?: 'green' | 'none' | 'red' | 'pending' | 'failed'
  dirty?: boolean
  billing?: boolean
  draft?: boolean
}
export type Ledger = { mtime: number; last: string; closed?: boolean }
export type Evidence = {
  name: string
  environment?: string
  main?: boolean
  missing?: boolean
  agents: Agent[]
  patterns?: Pattern[]
  unchecked?: boolean
  pr?: Pr
  truncated?: boolean
  ledger?: Ledger
  freshHours?: number
  lastOutput?: number
  failed?: boolean
  cleanup?: string
  prFailed?: boolean
}
export type Decision = {
  rule: string
  state: State
  reason: string
  next: string
  terminal: string
  pr: string
  target?: string
  age: string
  copyText?: string
}
export type Row = Omit<Decision, 'target'> & { key: string; machine: string; name: string }
export type Snapshot = {
  workerId: string
  generation: number
  collectedAt: number | null
  refreshing: boolean
  machines: string[]
  rows: Row[]
  failures: string[]
  notes: string[]
}
export type Target = { environment?: string; id: string; selector: string; path: string; terminal?: string }
export function empty(): Snapshot {
  return {
    workerId: '',
    generation: 0,
    collectedAt: null,
    refreshing: false,
    machines: [],
    rows: [],
    failures: [],
    notes: []
  }
}
export const clean = (s: string) =>
  s
    .slice(0, 500)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim()
