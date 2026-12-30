import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { modelRequestEncoder } from '../../packages/kernel/dist/index.js'
import {
  createTestRuntime,
  createTestStorage,
  testBinding,
} from '../../packages/velaros/act/runtime/test/support/runtime-fixture.mjs'
import { done, marker } from '../../packages/velaros/act/runtime/test/support/model-turn.mjs'
import { openSessionControl } from '../../packages/velaros/dist/act/runtime/index.js'
import { CodeSurfaces, StandardSurfaces, surfaceConstantName } from '../script/surfaces.mjs'

// 固定的压力、供应商回执和回答。实际测量编码、归档、采纳和离线复算，不推断线上价格或回答质量。
async function measure(mode, branch, deferFinalStep = false, latencyMs = 0) {
  const end = branch === 'repair' ? 12 : 9
  const planned = Boolean(branch)
  let overflow = 0
  const started = performance.now()
  const root = await mkdtemp(join(tmpdir(), 'velaros-ledger-'))
  const warm = mode.startsWith('warm')
  const disabled = mode.endsWith('disabled')
  let runtime, control
  try {
    if (planned) await writeFile(join(root, 'case.txt'), branch === 'repair' ? 'FAIL' : 'PASS')
    const storage = await createTestStorage(root)
    let work = 0
    const dispatch = [],
      frames = []
    const limits = { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 }
    const estimate = (tokens) => ({ tokens, precision: 'exact', basis: 'fixture' })
    const model = {
      id: 'offline',
      nativeTools: true,
      limits,
      estimate: async (request) => {
        if (request.mode === 'maintenance') return estimate(1700)
        // 第八轮结束后才分叉。第一个执行结果仍在历史里时，模拟不可压回窗口的下一请求。
        if (
          ((branch === 'overflow' && work === 8) || (branch === 'repair' && work === 10)) &&
          request.history?.some(
            (m) => m.content.includes('runtime-execution') && m.content.includes('step 1')
          )
        ) {
          overflow++
          return estimate(26500)
        }
        return estimate(!planned && work >= 8 ? 19900 : work >= 7 ? 18300 : 17400)
      },
      async *stream(request, signal) {
        if (request.mode === 'maintenance') {
          const { records, material } = JSON.parse(request.materials[0].text)
          if (records) {
            dispatch.push(work)
            if (latencyMs) await delay(latencyMs, undefined, { signal })
          }
          yield {
            type: 'tool-call',
            value: {
              id: 'digest',
              name: 'submit',
              input: material
                ? {
                    baseRevision: material.baseRevision,
                    summary: 'Retain the parser constraints.',
                    unresolved: ['Verify parser'],
                  }
                : {
                    summary: 'Parser steps checked',
                    unresolved: ['Verify parser'],
                    negativeAttempts: [],
                    evidence: [records.at(-1).ref],
                  },
            },
          }
          yield {
            type: 'usage',
            inputTokens: 1100,
            outputTokens: 100,
            cacheReadTokens: 500,
            cacheWriteTokens: 0,
          }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        assert.equal(request.mode, 'work')
        work++
        const wire = JSON.stringify(modelRequestEncoder.messages(request))
        if (planned)
          assert.ok(
            wire.includes('Preserve indentation. Do not publish.'),
            'Goal missing at turn ' + work
          )
        if (branch === 'repair' && work === 9)
          assert.ok(wire.includes('CRLF_TEST_FAILED'), 'Failure receipt missing')
        frames.push({
          bytes: Buffer.byteLength(wire),
          segment: request.contextStatus.segment.index,
          cacheKey: request.cacheKey,
        })
        yield {
          type: 'usage',
          inputTokens: 17000 + work * 100,
          outputTokens: 60,
          cacheReadTokens: warm ? 16100 : 0,
          cacheWriteTokens: 0,
        }
        if (work === end) {
          yield* done(request, 'Parser verified')
          return
        }
        assert(work < end)
        const tag = marker(request)
        yield {
          type: 'text',
          text:
            'Checked parser ' +
            work +
            '\n' +
            tag +
            ' execute(' +
            (planned && work === 5
              ? JSON.stringify({
                  plan: [
                    { title: 'Inspect parser', status: 'done' },
                    { title: 'Verify parser', status: 'in_progress', after: [1] },
                  ],
                })
              : '') +
            ')\n' +
            (planned && work === 8
              ? "import {readFileSync} from 'node:fs';import {output} from 'velaros';if(readFileSync('case.txt','utf8')==='FAIL')throw new Error('CRLF_TEST_FAILED');output('step 8'+'x'.repeat(1000));"
              : "import {output} from 'velaros';output('step " + work + "'+'x'.repeat(1000));") +
            '\n' +
            tag,
        }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    runtime = await createTestRuntime(
      {
        storage,
        model,
        modules: [],
        modelTools: { concurrency: 2 },
        protocol: { transport: 'text' },
        context: {
          sources: [],
          memory: { recentRecords: 2 },
          maintenance: disabled
            ? false
            : {
                automatic: {
                  mode: mode === 'shadow' ? 'shadow' : 'apply',
                  minIntervalTurns: 20,
                  deferFinalStep,
                },
              },
        },
      },
      { cwd: root }
    )
    const session = await runtime.openSession('benchmark')
    let status
    for await (const event of session.submit(
      planned ? 'Fix the parser. Preserve indentation. Do not publish.' : 'Fix the parser'
    ))
      if (event.type === 'state') status = event.status
    assert.equal(status, 'completed')
    const elapsedMs = Math.round(performance.now() - started)
    const ledger = await session.taskLedger()
    assert.equal(ledger.gaps, 0)
    assert.equal(ledger.totals.work.calls, end)
    assert.equal(ledger.totals.work.knownCacheRead, warm ? end * 16100 : 0)
    assert.equal(ledger.totals.history.calls, dispatch.length)
    const history = ledger.requests.filter((r) => r.role === 'history').map((r) => r.history)
    if (latencyMs) {
      for (const receipt of history) assert(['submit', 'cancelled'].includes(receipt.outcome))
    } else
      assert.deepEqual(
        history,
        !dispatch.length
          ? []
          : [
              {
                mode: mode === 'shadow' ? 'shadow' : 'apply',
                readOffered: false,
                outcome: 'submit',
              },
            ]
      )
    if (!planned)
      assert.equal(
        ledger.totals.history.unusedCalls,
        mode === 'apply' || mode === 'warm' ? 0 : dispatch.length
      )
    const results = (await storage.load('benchmark')).records.filter((r) =>
      /^script:.*:result$/.test(r.title)
    )
    assert.equal(results.length, end - 1)
    if (branch === 'repair')
      assert.match(
        (await session.context.read(results[7].ref, { limit: 6000 })).text,
        /CRLF_TEST_FAILED/
      )
    assert.match((await session.context.read(results[0].ref, { limit: 6000 })).text, /step 1/)
    await runtime.close()
    runtime = undefined
    control = await openSessionControl({
      sessionId: 'benchmark',
      binding: testBinding,
      storage: await createTestStorage(root),
    })
    assert.deepEqual(await control.taskLedger(), ledger)
    return {
      mode,
      branch,
      deferFinalStep,
      overflow,
      firstSealedTurn: frames.findIndex((f) => f.segment > 1) + 1 || null,
      elapsedMs,
      jobs: ledger.historyJobs.map(({ schedule, startedAt, readyAt, sealedAt, outcome }) => ({
        schedule,
        startedAt,
        readyAt,
        sealedAt,
        outcome,
      })),
      work,
      dispatch,
      unused: ledger.totals.history.unusedCalls,
      cacheRead: ledger.totals.work.knownCacheRead,
      segments: frames.at(-1).segment,
      keys: new Set(frames.map((f) => f.cacheKey)).size,
      history,
      recovery: ledger.totals.recovery.calls,
      latencyMs,
      unknownHistory: ledger.totals.history.unknown,
      historyTokens: ledger.totals.history.unknown
        ? null
        : ledger.totals.history.knownInput + ledger.totals.history.knownOutput,
      workMessageBytes: frames.reduce((n, f) => n + f.bytes, 0),
      lastMessageBytes: frames.at(-1).bytes,
    }
  } finally {
    await control?.close()
    await runtime?.close()
    await rm(root, { recursive: true, force: true })
  }
}
const surfaces = []
for (const { unit, namespace } of CodeSurfaces) {
  const exported = await import('../../packages/velaros/dist/' + unit + '/contract/surface.js')
  const surface = exported[surfaceConstantName(namespace)]
  const operations = Object.values(surface.operations)
  assert(operations.every((entry) => entry.summary && entry.input && entry.output && entry.effects))
  surfaces.push({
    namespace,
    specifier: surface.specifier,
    operations: operations.length,
    effects: [...new Set(operations.map((o) => o.effects))],
  })
}
const latencyMs = Number(process.argv[2] ?? 0)
assert(Number.isSafeInteger(latencyMs) && latencyMs >= 0 && latencyMs <= 20000)
const cases = []
for (const mode of ['disabled', 'shadow', 'apply', 'warm-disabled', 'warm'])
  cases.push(await measure(mode))
assert(cases.at(-1).dispatch[0] > cases[2].dispatch[0])
assert.equal(cases.at(-1).segments, cases.at(-2).segments)
assert(cases.every((c) => c.firstSealedTurn === 9))
assert(cases.every((c) => c.keys === 1))
const branches = []
for (const defer of [false, true])
  for (const kind of ['finish', 'repair', 'overflow'])
    branches.push(await measure('warm', kind, defer))
// 分叉前只允许段身份不同。脚本、计划、窗口、用量和模型可见材料均不携带分支标签。
const { segment: _segment, ...common } = branches[0].jobs[0].schedule
for (const run of branches) {
  const { segment, ...schedule } = run.jobs[0].schedule
  assert.deepEqual(schedule, common)
  assert.equal(schedule.reason, 'final-step')
  assert.equal(schedule.turn, 8)
  assert.equal(
    run.jobs[0].outcome,
    run.deferFinalStep ? 'deferred' : run.branch === 'finish' ? 'ended-unsealed' : 'adopted'
  )
  assert.deepEqual(run.dispatch, run.deferFinalStep ? (run.branch === 'repair' ? [9] : []) : [8])
  if (run.branch === 'repair') {
    assert.equal(run.jobs.at(-1).outcome, 'adopted')
    if (run.deferFinalStep) assert.equal(run.jobs.at(-1).schedule.reason, 'resumed')
  }
  if (run.branch !== 'finish') {
    assert(run.overflow > 0)
    assert(run.firstSealedTurn > 8)
    assert.equal(run.recovery, 1)
  } else assert.equal(run.firstSealedTurn, null)
  assert.equal(run.keys, 1)
}
// 可选的延迟回放只改变首次后台响应的时间。是否在封段前到达取决于真实执行速度。
const delayed = []
if (latencyMs)
  for (const run of branches) {
    const replay = await measure('warm', run.branch, run.deferFinalStep, latencyMs)
    assert.equal(replay.work, run.work)
    assert.deepEqual(replay.dispatch, run.dispatch)
    assert.equal(replay.firstSealedTurn, run.firstSealedTurn)
    assert.equal(replay.recovery, run.recovery)
    delayed.push(replay)
  }
console.log(
  JSON.stringify(
    {
      fixture: 'offline',
      cases,
      branches,
      delayed,
      standard: StandardSurfaces.map((s) => s.specifier),
      surfaces,
    },
    null,
    2
  )
)
