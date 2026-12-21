import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import type { Snapshot } from './model.ts'

test('a worker without read grants exposes no targets', async () => {
  const host = mockHost({ capabilities: ['settings:own'], results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host })
  try {
    const board = (await worker.request('board.get', {})) as Snapshot
    assert.equal(board.rows.length, 0)
    assert.equal(board.failures.length, 1)
    const jump = (await worker.request('board.jump', {
      workerId: board.workerId,
      key: '0',
      generation: board.generation
    })) as { ok: boolean }
    assert.equal(jump.ok, false)
  } finally {
    await worker.deactivate()
  }
})
