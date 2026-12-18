// 同一合成任务在空会话与有两次封段抢占的会话分别运行。工作与整理时延固定，
// 实际完成时间和采用结果仅作计量，避免把机器速度写成验收条件。不调用供应商。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createTestRuntime,
  createTestStorage,
} from '../../packages/velaros/act/runtime/test/support/runtime-fixture.mjs'
import { done, marker } from '../../packages/velaros/act/runtime/test/support/model-turn.mjs'
import assert from 'node:assert/strict'
async function probe(warmup) {
  const root = await mkdtemp(join(tmpdir(), 'timing-check-'))
  const storage = await createTestStorage(root)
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
  const runtime = await createTestRuntime(
    {
      storage,
      model,
      modules: [],
      modelTools: { concurrency: 2 },
      protocol: { transport: 'text' },
      context: {
        sources: [],
        memory: { recentRecords: 2 },
        maintenance: { model: assistant, automatic: { mode: 'apply', minIntervalTurns: 8 } },
      },
    },
    { cwd: root }
  )
  try {
    const session = await runtime.openSession('probe')
    for (let ix = 0; ix <= warmup; ix++) {
      work = 0
      sample = ix === warmup
      let status
      for await (const ev of session.submit({ task: 'new', text: 'Verify parser' }))
        if (ev.type === 'state') status = ev.status
      assert.equal(status, 'completed')
      const ledger = await session.taskLedger()
      if (!sample) {
        assert.equal(ledger.historyJobs[0].outcome, 'cancelled')
        continue
      }
      assert.equal(work, 11)
      assert.equal(ledger.totals.history.calls, 1)
      assert.equal(ledger.historyJobs[0].schedule.trigger, warmup ? 'latency' : 'occupancy')
      assert.equal(dispatchedAt, warmup ? 8 : 10)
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
const baseline = await probe(0)
const sampled = await probe(2)
console.log(JSON.stringify({ fixture: 'offline', responseMs: 1809, baseline, sampled }, null, 2))
