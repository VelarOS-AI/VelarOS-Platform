import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { localContextStorage } from '@velaros-ai/context/node'

import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'

import { done, marker, turn } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const write = { execute: { source: "import {write} from 'test:world';await write();" } }
const finish = { type: 'finish', reason: 'stop' }
for (const [name, events] of [
  [
    'duplicate completion',
    (request) => [
      { type: 'text', text: `${marker(request)} done\n${marker(request)} done()` },
      finish,
    ],
  ],
  ['output after finish', (request) => [finish, turn(request, write)]],
  ['no output', () => [finish]],
  ['no finish', (request) => [turn(request, write)]],
  ['truncated output', (request) => [turn(request, write), { type: 'finish', reason: 'length' }]],
  [
    'provider failure after output',
    (request) => [
      turn(request, write),
      { type: 'error', code: 'provider', message: 'lost stream' },
    ],
  ],
  [
    'wrong program schema',
    (request) => [turn(request, { execute: { source: 'invalid', modules: 123 } }), finish],
  ],
  [
    'unclosed later block',
    (request) => [
      turn(request, write),
      { type: 'text', text: `\n${marker(request)} execute\noutput(1);` },
      finish,
    ],
  ],
  [
    'unrecognized event',
    () => [{ type: 'call', id: 'unexpected', name: 'script', input: write }, finish],
  ],
  [
    'invalid finish reason',
    (request) => [turn(request, write), { type: 'finish', reason: 'tool-call' }],
  ],
  [
    'unexpected object output',
    () => [{ type: 'output', value: { execute: write.execute } }, finish],
  ],
])
  test(`invalid ${name} cannot dispatch, accept a turn or consume a result lease`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'model-protocol-'))
    const storage = localContextStorage({ path: join(root, 'state.sqlite') })
    let writes = 0
    const model = {
      id: 'protocol',
      limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        yield* events(request)
      },
    }
    const runtime = await createRuntime({
      storage,
      model,
      modules: [
        {
          binding: {
            moduleId: 'test:world',
            instanceId: 'one',
            generation: 1,
            schemaRevision: '1',
          },
          summary: 'write target',
          operations: {
            write: {
              summary: 'count',
              input: { type: 'null' },
              output: { type: 'null' },
              effects: 'write',
              run: () => {
                writes++
                return null
              },
            },
          },
        },
      ],
    })
    t.after(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })
    const session = await runtime.openSession('s')
    await session.context.append({ kind: 'user', body: 'Keep the result and inspect.' })
    await session.execute({ source: "import {output} from 'velaros';output('leased');" })
    const programs = new ProgramContext('s', session.context, storage)
    const before = await programs.state()
    const recordsBefore = (await storage.load('s')).records
    const received = []
    for await (const event of session.submit('Continue')) received.push(event)
    assert.equal(
      received.at(-1).status,
      name === 'truncated output' ? 'waiting' : 'failed',
      JSON.stringify(received)
    )
    assert.equal(writes, 0)
    assert.equal(received.filter((x) => x.type === 'text').length, 0)
    const after = await programs.state()
    assert.equal(after.completedTurns, before.completedTurns)
    assert.deepEqual(after.leases, before.leases)
    const added = (await storage.load('s')).records.filter(
      (x) => !recordsBefore.some((old) => old.ref.id === x.ref.id)
    )
    assert(!added.some((x) => x.kind === 'assistant' || x.title.startsWith('script:control:')))
  })

for (const scenario of ['recover', 'exhaust', 'cancel'])
  test(`transient model retry ${scenario} preserves attempts without dispatching partial scripts`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'model-retry-'))
    const storage = localContextStorage({ path: join(root, 'state.sqlite') })
    let calls = 0
    let writes = 0
    const controller = new AbortController()
    const model = {
      id: 'retry',
      limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      async *stream(request) {
        calls++
        if (scenario === 'recover' && calls === 2) {
          yield* done(request, 'retry accepted')
          return
        }
        yield turn(request, write)
        yield {
          type: 'error',
          code: 'provider',
          message: 'connection reset',
          retryAfterMs: scenario === 'cancel' ? 10000 : 0,
          maxRetries: 2,
        }
      },
    }
    const runtime = await createRuntime({
      storage,
      model,
      modules: [
        {
          binding: {
            moduleId: 'test:world',
            instanceId: 'one',
            generation: 1,
            schemaRevision: '1',
          },
          summary: 'write target',
          operations: {
            write: {
              summary: 'count',
              input: { type: 'null' },
              output: { type: 'null' },
              effects: 'write',
              run: () => {
                writes++
                return null
              },
            },
          },
        },
      ],
    })
    t.after(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })
    const session = await runtime.openSession('s')
    const events = []
    for await (const event of session.submit('Finish without writing', controller.signal)) {
      events.push(event)
      if (scenario === 'cancel' && event.type === 'rejected') controller.abort()
    }
    assert.equal(writes, 0)
    assert.equal(calls, scenario === 'recover' ? 2 : scenario === 'exhaust' ? 3 : 1)
    assert.equal(
      events.at(-1).status,
      scenario === 'recover' ? 'completed' : scenario === 'exhaust' ? 'failed' : 'cancelled'
    )
    const trace = await runtime.trace('s', { maxChars: 1000000 })
    assert.equal(trace.turns.length, calls)
    assert.equal(
      trace.turns.filter((turn) => JSON.parse(turn.decision.body).status === 'rejected').length,
      scenario === 'recover' ? 1 : calls
    )
  })

for (const mode of ['early', 'late', 'stop', 'stall'])
  test('invalid tool stream captures bounded accounting and cannot execute: ' + mode, {
    timeout: 10000,
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'model-drain-'))
    let sent = 0
    const runtime = await createRuntime(
      {
        storage: localContextStorage({ path: join(root, 'state.sqlite') }),
        modules: [],
        protocol: { transport: 'tools' },
        context: { maintenance: false, sources: [] },
        model: {
          id: 'drain',
          nativeTools: true,
          limits: { contextTokens: 32768, inputTokens: 26000, outputTokens: 2304 },
          estimate: async () => ({ tokens: 501, precision: 'exact', basis: 'test' }),
          async *stream(request, signal) {
            if (sent++) {
              yield {
                type: 'tool-call',
                value: { id: 'z', name: 'done', input: { message: 'end' } },
              }
              yield finish
              return
            }
            const usage = {
              type: 'usage',
              inputTokens: 501,
              outputTokens: 47,
              cacheReadTokens: 100,
            }
            if (mode === 'early') yield usage
            yield {
              type: 'tool-call',
              value: { id: 'first', name: 'exec', input: { code: 'console.log("before")' } },
            }
            yield { type: 'tool-call', value: { id: 'bad', name: 'exec', input: '{"code":' } }
            if (mode === 'stall') {
              await new Promise((resolve) =>
                signal.addEventListener('abort', resolve, { once: true })
              )
              return
            }
            yield {
              type: 'tool-call',
              value: { id: 'last', name: 'exec', input: { code: 'console.log("after")' } },
            }
            if (mode !== 'early') yield usage
            yield { type: 'finish', reason: mode === 'stop' ? 'stop' : 'length' }
          },
        },
      },
      { cwd: root }
    )
    t.after(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })
    const s = await runtime.openSession('drain')
    let tid
    for await (const ev of s.submit('test')) if (ev.type === 'turn') tid ??= ev.turnId
    const trace = await s.trace(tid)
    assert.equal(trace.executions.length, 0)
    const { outcome, usage, error } = trace.modelAccounting
    assert.equal(outcome, 'rejected')
    assert.equal(usage.coverage, mode === 'stall' ? 'unknown' : 'known')
    if (mode !== 'stall') assert.equal(usage.outputTokens, 47)
    assert.equal(
      error.code,
      mode === 'stop' || mode === 'stall' ? 'SCRIPT_PROTOCOL' : 'MODEL_TRUNCATED'
    )
  })
