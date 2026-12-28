import { checkDeliverables } from './benchmark-task-review.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runWork } from './benchmark-task-work.mjs'

test('a missing output in a parallel inspect is recoverable and never counts as a read-back', async () => {
  const read = (file) => ({ name: 'inspect', input: { file } })
  const save = (text) => ({ name: 'save', input: { text } })
  const done = (message = 'saved') => ({ name: 'done', input: { message } })
  const replies = [
    [read('changes.csv'), read('freeze.txt'), read('release.txt')],
    save('F,G,H'),
    done(),
    save('A,F,G,H'),
    done(),
    done('B'),
    save('A,C,F,G,H'),
    done(),
    done('南'),
    save('C,F,H'),
    done(),
    done('3,南'),
    save('C,E,G,H'),
    done(),
  ]
  let id = 0
  const driver = {
    id: 'offline',
    limits: { contextTokens: 128000, inputTokens: 100000, outputTokens: 4096 },
    estimate: async () => ({ tokens: 400, precision: 'exact', basis: 'fixture' }),
    async *stream(input) {
      if (input.mode === 'maintenance')
        yield { type: 'text', text: '{"action":"delegate","relation":"new","tools":[]}' }
      else {
        for (const item of [replies.shift()].flat())
          yield { type: 'tool-call', value: { ...item, id: String(++id) } }
      }
      yield { type: 'usage', inputTokens: 200, outputTokens: 11, cacheReadTokens: 60 }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const rows = await runWork({ project: true, pool: { bind: () => driver } })
  assert.equal(rows.length, 8)
  assert.ok(rows.every((row) => row.delivery === 'submitted'))
  assert.equal(rows[6].resultPassed, false)
  assert.ok(rows[0].operations.includes('missing-output'))
  assert.equal(rows[0].readRelease, undefined)
  assert.equal(rows[0].workInput, 600)
  assert.equal(rows[0].workOutput, 33)
  assert.equal(rows[0].workCached, 180)
  assert.deepEqual(
    rows.filter((x) => !x.passed).map((x) => [x.step, x.failure]),
    [[6, 'missing-read']]
  )
})

test('a subtotal, decimal fraction or embedded digits cannot satisfy a missing total', () => {
  const expected = [51, 3296, /云溪/u]
  assert.deepEqual(checkDeliverables('1751, 3296.8 云溪', expected), { total: 3, missing: [0, 1] })
  assert.deepEqual(checkDeliverables('运费51，总额3,296.00 云溪', expected), {
    total: 3,
    missing: [],
  })
  assert.deepEqual(checkDeliverables('运费51 北1570 南1726 云溪', expected).missing, [1])
})
