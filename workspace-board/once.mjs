import { collect } from './src/collect.ts'
import { settings } from './src/settings.ts'
import { readFile } from 'node:fs/promises'

const config = settings(process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : {})
const board = await collect(config)
for (const [index, machine] of board.machines.entries()) {
  const rows = board.rows.filter((row) => row.machine === machine)
  const count = (key) =>
    Object.fromEntries(Object.entries(Object.groupBy(rows, (row) => row[key])).map(([k, v]) => [k, v.length]))
  console.log(
    JSON.stringify({
      machine: index ? 'paired-' + index : 'local',
      total: rows.length,
      states: count('state'),
      rules: count('rule'),
      failures: board.failures.filter((msg) => msg.startsWith(machine + ' · ')).length
    })
  )
}
console.log(JSON.stringify({ failures: board.failures.length, notes: board.notes.length }))
