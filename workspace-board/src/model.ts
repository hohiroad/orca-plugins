export type State = 'Waiting' | 'Stopped' | 'Done' | 'Running' | 'Permanent'
export type Pattern = { regex: RegExp; state: 'Waiting' | 'Stopped'; reason: string; next: string }
export type Agent = { address: string; lastAssistantMessage?: string; state?: string; program?: string; status?: string; tail: string[] }
export type Pr = {
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  slug: string
  endedAt?: number
  ci?: 'green' | 'none' | 'red' | 'pending' | 'failed'
  dirty?: boolean
  baseRefName?: string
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
  firstAssistantMessage?: string
  patterns?: Pattern[]
  unchecked?: boolean
  pr?: Pr
  truncated?: boolean
  ledger?: Ledger
  freshHours?: number
  lastOutput?: number
  outputUnknown?: boolean
  failed?: boolean
  cleanup?: string
  prFailed?: boolean
}
export const causes = {
  resume: ['yours', '再開方法の選択'],
  approval: ['yours', '承認待ち'],
  input: ['yours', '入力待ち'],
  review: ['yours', 'CI 通過'],
  'no-checks': ['yours', 'チェックなし'],
  instructions: ['yours', '指示・報告待ち'],
  'custom-waiting': ['yours', '追加の待機条件'],
  billing: ['stopped', 'Actions の課金'],
  conflict: ['stopped', 'マージ先と衝突'],
  'ci-failed': ['stopped', 'CI が失敗'],
  'usage-limit': ['stopped', '利用上限'],
  'five-hour': ['stopped', '5 時間の枠'],
  'custom-stopped': ['stopped', '追加の停止条件'],
  'after-merge': ['stopped', 'マージ後にも出力あり'],
  'ledger-old': ['stopped', '台帳が古い'],
  'fetch-failed': ['stopped', '取得失敗'],
  unchecked: ['stopped', 'まだ確かめていない'],
  coordinated: ['delegated', 'coordinator が見ている'],
  working: ['running', '作業中'],
  'ci-running': ['running', 'CI 実行中'],
  'ledger-fresh': ['running', '台帳を更新'],
  merged: ['cleanup', 'マージ済み'],
  closed: ['cleanup', 'マージせずに終了'],
  'ledger-closed': ['cleanup', '台帳で終了'],
  'folder-missing': ['cleanup', 'フォルダが消えた'],
  unknown: ['cleanup', '理由不明'],
  main: ['permanent', 'メインのチェックアウト']
} as const
export type Cause = keyof typeof causes
export type Decision = {
  group: (typeof causes)[Cause][0]
  cause: Cause
  lastAssistantMessage?: string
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
export type Row = Omit<Decision, 'target'> & { key: string; machine: string; name: string; title?: string }
export type Snapshot = {
  workerId: string
  generation: number
  collectedAt: number | null
  refreshing: boolean
  machines: string[]
  rows: Row[]
  failures: string[]
  // The first rowFailures entries of failures are about single rows; the rest are about the whole board.
  rowFailures: number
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
    rowFailures: 0,
    notes: []
  }
}
export const controls = /[\x00-\x1f\x7f-\x9f]/g
export const lineLimit = 500
export const clean = (s: string) => s.slice(0, lineLimit).replace(controls, '').trim()
export const cleanMessage = (s: unknown) =>
  typeof s === 'string'
    ? s.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ').replace(controls, '').trim().slice(0, lineLimit)
    : undefined
