// 实际读写并验证解析器，模型回执与整理时延固定。比较冷启动、复用、重开与路由失效。
// 实际完成时间和采用结果仅作计量，避免把机器速度写成验收条件。不调用供应商。
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createTestRuntime,
  createTestStorage,
} from '../../packages/velaros/act/runtime/test/support/runtime-fixture.mjs'
import { done, marker } from '../../packages/velaros/act/runtime/test/support/model-turn.mjs'
import assert from 'node:assert/strict'
const broken = "export const lines = text => text.split('\\n')\n"
const fixed = 'export const lines = text => text.split(/\\r?\\n/)\n'
const steps = {
  1: "import {readFileSync} from 'node:fs';output(readFileSync('parser.mjs','utf8'))",
  7:
    "import {writeFileSync} from 'node:fs';writeFileSync('parser.mjs'," +
    JSON.stringify(fixed) +
    ')',
  9: String.raw`import {readFileSync,writeFileSync} from 'node:fs'
const {lines} = await import('data:text/javascript,'+encodeURIComponent(readFileSync('parser.mjs','utf8')))
const result = lines('a\r\n  b\nc')
if (JSON.stringify(result) !== '["a","  b","c"]') throw Error('Invalid lines')
writeFileSync('verified.json',JSON.stringify(result))`,
}
async function probe(scenario) {
  const warmup = scenario === 'cold' ? 0 : 2
  const learned = scenario === 'reuse' || scenario === 'reopen'

  const root = await mkdtemp(join(tmpdir(), 'timing-check-'))
  let work = 0,
    sample = false,
    dispatchedAt
  const driver = {
    nativeTools: true,
    limits: { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 },
    estimate: async (req) => ({
      precision: 'exact',
      basis: 'test',
      tokens:
        req.mode === 'maintenance'
          ? 1700
          : work < 7
            ? 17400
            : !sample
              ? 19900
              : work === 7
                ? 19400
                : work === 8
                  ? 19620
                  : work === 9
                    ? 19840
                    : 23000,
    }),
  }
  const model = {
    id: 'fore',
    ...driver,
    async *stream(req) {
      work++
      if (sample) {
        if (work === 9 || work === 10) await delay(850)
        yield {
          type: 'usage',
          inputTokens: 17000 + work * 220,
          cacheReadTokens: 16100,
          outputTokens: 60,
        }
      }
      if (work === (sample ? 11 : 9)) {
        yield* done(req)
        return
      }
      const opts =
        sample && work === 5
          ? JSON.stringify({
              plan: [
                { title: 'Inspect', status: 'in_progress' },
                { title: 'Verify', status: 'pending', after: [1] },
              ],
            })
          : ''
      const tag = marker(req)
      yield {
        type: 'text',
        text:
          'Inspect ' +
          work +
          '\n' +
          tag +
          ' execute(' +
          opts +
          ')\n' +
          "import {output} from 'velaros';output('x'.repeat(1000));\n" +
          (sample && steps[work] ? steps[work] + '\n' : '') +
          tag,
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const assistant = {
    id: 'helper',
    ...driver,
    async *stream(req, signal) {
      const data = JSON.parse(req.materials[0].text)
      if (data.records) {
        dispatchedAt = work
        await delay(1809, undefined, { signal })
      }
      const result = data.records?.find((r) => r.kind === 'result')
      yield {
        type: 'tool-call',
        value: {
          name: 'submit',
          id: 'd',
          input: data.material
            ? {
                baseRevision: data.material.baseRevision,
                summary: 'Historical checks',
                unresolved: [],
              }
            : {
                summary: 'Checked tests',
                negativeAttempts: [],
                unresolved: ['Verify results'],
                evidence: [result.ref],
                ...(data.work
                  ? {
                      suggestedChecks: [
                        { step: 1, resultId: result.ref.id, check: 'Verify report' },
                      ],
                    }
                  : {}),
              },
        },
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const open = async () =>
    createTestRuntime(
      {
        storage: await createTestStorage(root),
        model,
        modules: [],
        modelTools: { concurrency: 2 },
        protocol: { transport: 'text' },
        context: {
          sources: [],
          memory: { recentRecords: 2 },
          maintenance: {
            model: async () => assistant,
            routeKey: sample && scenario === 'changed' ? 'other-route' : 'original-route',
            automatic: { mode: 'apply', minIntervalTurns: 8 },
          },
        },
      },
      { cwd: root }
    )
  let runtime = await open()
  try {
    let session = await runtime.openSession('probe')
    for (let ix = 0; ix <= warmup; ix++) {
      work = 0
      sample = ix === warmup
      if (ix && scenario !== 'reuse') {
        if (sample && scenario === 'reset')
          await session.context.append({ kind: 'audit', title: 'search:history-reset', body: '{}' })
        await runtime.close()
        runtime = await open()
        session = await runtime.openSession('probe')
      }
      if (sample) await writeFile(join(root, 'parser.mjs'), broken)
      let status
      for await (const ev of session.submit({
        task: 'new',
        text: 'Fix parser.mjs for CRLF and LF, preserve indentation and write verified.json',
      }))
        if (ev.type === 'state') status = ev.status
      assert.equal(status, 'completed')
      const ledger = await session.taskLedger()
      if (!sample) {
        assert.equal(ledger.historyJobs[0].outcome, 'cancelled')
        continue
      }
      assert.equal(await readFile(join(root, 'parser.mjs'), 'utf8'), fixed)
      assert.deepEqual(JSON.parse(await readFile(join(root, 'verified.json'), 'utf8')), [
        'a',
        '  b',
        'c',
      ])
      assert.equal(work, 11)
      assert.equal(ledger.totals.history.calls, 1)
      assert.equal(ledger.historyJobs[0].schedule.trigger, learned ? 'latency' : 'occupancy')
      assert.equal(dispatchedAt, learned ? 8 : 10)
      if (learned) assert.equal(ledger.historyJobs[0].schedule.timing.sealMisses, 2)
      return {
        warmup,
        work,
        dispatchedAt,
        historyCalls: ledger.totals.history.calls,
        recovery: ledger.totals.recovery.calls,
        jobs: ledger.historyJobs.map(({ schedule, startedAt, readyAt, sealedAt, outcome }) => ({
          schedule,
          startToReady: readyAt ? Date.parse(readyAt) - Date.parse(startedAt) : null,
          startToSeal: sealedAt ? Date.parse(sealedAt) - Date.parse(startedAt) : null,
          outcome,
        })),
      }
    }
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
}
for (const scenario of ['cold', 'reuse', 'reopen', 'changed', 'reset']) {
  console.log(JSON.stringify({ scenario, responseMs: 1809, ...(await probe(scenario)) }))
}
