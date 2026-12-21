import { collect } from './src/collect.ts'
import { settings } from './src/settings.ts'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'

export function printBoard(board, write = console.log) {
  for (const [index, machine] of board.machines.entries()) {
    const rows = board.rows.filter((row) => row.machine === machine)
    const count = (key) =>
      Object.fromEntries(Object.entries(Object.groupBy(rows, (row) => row[key])).map(([k, v]) => [k, v.length]))
    write(
      JSON.stringify({
        machine: index ? 'paired-' + index : 'local',
        total: rows.length,
        states: count('state'),
        rules: count('rule')
      })
    )
  }
  write(JSON.stringify({ failures: board.failures.length, notes: board.notes.length }))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let config
  try {
    const raw = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('settings')
    config = settings(raw)
  } catch {
    console.error('設定ファイルを読めませんでした')
    process.exit(1)
  }
  printBoard(await collect(config))
}
