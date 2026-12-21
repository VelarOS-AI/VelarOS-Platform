import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createContextInvocationJournal } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'
import { AppError } from '@velaros-ai/core/error'
import { createNodeCodeRunner } from '@velaros-ai/script'

import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'
import { createNodeExecutionEnvironment } from '../../../dist/act/runtime/node.js'
import { createLocalShellHost } from '../../../dist/execution/local.js'

import { done, runtimeFrame, turn } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const observe =
  "import {output} from 'velaros'; import {read} from 'test:world'; output({value:await read()});"
const execute = "import {write} from 'test:world'; await write(2);"
async function fixture(
  t,
  stream = async function* (request) {
    yield* done(request)
  },
  { declareObservationSupport = false, runner, defaultRetain = 'segment' } = {}
) {
  const root = await mkdtemp(join(tmpdir(), 'script-submit-'))
  const path = join(root, 'state.sqlite')
  const world = { value: 1, writes: 0, reads: 0 }
  const frames = []
  const model = {
    id: 'submission',
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
    async *stream(request) {
      assert.equal(request.response.type, 'text')
      frames.push(runtimeFrame(request))
      yield* stream(request, frames)
    },
  }
  const modules = [
    {
      binding: { moduleId: 'test:world', instanceId: 'world', generation: 1, schemaRevision: '1' },
      summary: 'world',
      operations: {
        read: {
          summary: 'read',
          input: { type: 'null' },
          output: { type: 'integer' },
          effects: 'none',
          run: () => {
            world.reads++
            return world.value
          },
        },
        write: {
          summary: 'write',
          input: { type: 'integer' },
          output: { type: 'integer' },
          effects: 'write',
          run: (value) => {
            world.writes++
            return (world.value = value)
          },
        },
      },
    },
  ]
  let storage = localContextStorage({ path })
  let executionEnvironment
  const openRuntime = async () => {
    if (runner) return createRuntime({ storage, modules, model, runner })
    // 只有登记、校验和执行幂等夹具显式声明支持；其他分支读取真实支持，run 均不作只读回退。
    const host = createLocalShellHost({
      cwd: root,
      processConfinement: { mode: 'danger-full-access' },
    })
    executionEnvironment = createNodeExecutionEnvironment({
      cwd: root,
      directory: join(root, 'runs'),
      host,
    })
    const delegate = createNodeCodeRunner(executionEnvironment)
    try {
      return await createRuntime({
        protocol: { defaultRetain },
        storage,
        modules,
        model,
        ...(declareObservationSupport
          ? {
              runner: {
                environment: delegate.environment,
                cwd: delegate.cwd,
                observationSupport: () => ({ available: true }),
                run: (...args) => delegate.run(...args),
              },
            }
          : { node: executionEnvironment }),
        resources: [{ close: () => host.dispose() }],
      })
    } catch (error) {
      await host.dispose()
      throw error
    }
  }
  let runtime = await openRuntime()
  let session = await runtime.openSession('s')
  await session.context.append({ kind: 'user', body: 'Maintain a counter.' })
  const f = {
    world,
    frames,
    path,
    get observationSupport() {
      return runner ? runner.observationSupport?.() : executionEnvironment.observationSupport()
    },
    get session() {
      return session
    },
    get runtime() {
      return runtime
    },
    get storage() {
      return storage
    },
    state: () => new ProgramContext('s', session.context, storage).state(),
    restart: async () => {
      await runtime.close()
      storage = localContextStorage({ path })
      runtime = await openRuntime()
      session = await runtime.openSession('s')
    },
    submit: async () => {
      const events = []
      for await (const event of session.submit('Continue')) events.push(event)
      assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
    },
  }
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  return f
}

async function assertNoObservationOrExecution(f) {
  assert.deepEqual(f.world, { value: 1, writes: 0, reads: 0 })
  assert.equal((await f.state()).observation, undefined)
  const records = (await f.storage.load('s')).records
  assert.equal(records.filter((record) => record.title.startsWith('script:execution:')).length, 0)
  assert.equal(records.filter((record) => record.title.startsWith('script:version:')).length, 0)
  assert.equal((await createContextInvocationJournal(f.storage).list('s')).length, 0)
}

async function assertUnavailableComposite(
  f,
  input = { observe: { source: observe }, execute: { source: execute } }
) {
  const support = f.observationSupport
  assert.equal(support.available, false)
  assert.equal(typeof support.reason, 'string')
  assert.ok(support.reason.length > 0)
  await assert.rejects(f.session.script(input), (error) => {
    assert.equal(error.code, 'UNAVAILABLE')
    assert.equal(error.message, support.reason)
    return true
  })
  await assertNoObservationOrExecution(f)
}

function holdMetadataRead(storage) {
  const original = storage.loadMetadata.bind(storage)
  let release
  let notify
  const gate = new Promise((resolve) => (release = resolve))
  const entered = new Promise((resolve) => (notify = resolve))
  let held = false
  storage.loadMetadata = async (id) => {
    const metadata = await original(id)
    if (id === 's' && !held) {
      held = true
      notify()
      await gate
    }
    return metadata
  }
  return { entered, release }
}

test('model admission owns recovery before another model or host script can enter', async (t) => {
  const f = await fixture(t, async function* (request, frames) {
    if (frames.length === 1) {
      yield turn(request, { execute: { source: execute } })
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(request)
  })
  const gate = holdMetadataRead(f.storage)
  const first = f.submit()
  const competing = f.session.submit('Competing input')[Symbol.asyncIterator]()
  try {
    await gate.entered
    assert.equal((await f.storage.load('s')).records.filter((r) => r.kind === 'user').length, 1)
    assert.equal(f.frames.length, 0)
    await assert.rejects(competing.next(), { code: 'CONFLICT' })
    await assert.rejects(f.session.script({ execute: { source: execute } }), { code: 'CLOSED' })
    assert.equal(f.world.writes, 0)
  } finally {
    gate.release()
    await competing.return()
    await first
  }
  assert.equal(f.world.writes, 1)
  assert.equal(f.frames.length, 2)
  await f.submit()
  assert.equal(f.frames.length, 3)
  assert.equal(f.world.writes, 1)
})

test('host admission owns recovery while duplicates share the same actual execution', async (t) => {
  const f = await fixture(t)
  const gate = holdMetadataRead(f.storage)
  const input = { execute: { source: execute } }
  const options = { callId: 'recovery-owner' }
  const first = f.session.script(input, undefined, options)
  const competing = f.session.submit('Competing input')[Symbol.asyncIterator]()
  try {
    await gate.entered
    assert.equal(f.frames.length, 0)
    await assert.rejects(competing.next(), { code: 'CLOSED' })
    await assert.rejects(f.session.script(input, undefined, { callId: 'different-owner' }), {
      code: 'SCRIPT_BUSY',
    })
    await assert.rejects(
      f.session.script(
        { execute: { source: `${execute}\n// different payload` } },
        undefined,
        options
      ),
      { code: 'SCRIPT_CALL_CONFLICT' }
    )
    const duplicate = f.session.script(input, undefined, options)
    gate.release()
    const [a, b] = await Promise.all([first, duplicate])
    assert.deepEqual(a, b)
    assert.equal(a.executed, true)
    assert.equal(f.world.writes, 1)
  } finally {
    gate.release()
    await competing.return()
    await first
  }
  await f.submit()
  assert.equal(f.frames.length, 1)
  assert.equal(f.world.writes, 1)
})

test('a host script awaiting its baseline cannot enter a newly admitted model run', async (t) => {
  let releaseModel
  let notifyModel
  const modelGate = new Promise((resolve) => (releaseModel = resolve))
  const modelEntered = new Promise((resolve) => (notifyModel = resolve))
  const f = await fixture(t, async function* (request) {
    notifyModel()
    await modelGate
    yield* done(request)
  })
  const original = f.storage.selectSnapshot.bind(f.storage)
  let releaseBaseline
  let notifyBaseline
  const baselineGate = new Promise((resolve) => (releaseBaseline = resolve))
  const baselineEntered = new Promise((resolve) => (notifyBaseline = resolve))
  let held = false
  f.storage.selectSnapshot = async (id, selections) => {
    const snapshot = await original(id, selections)
    if (!held && selections.some((item) => item.title === 'script:lease-state')) {
      held = true
      notifyBaseline()
      await baselineGate
    }
    return snapshot
  }
  const rejected = assert.rejects(f.session.script({ execute: { source: execute } }), {
    code: 'SCRIPT_BUSY',
  })
  let running
  try {
    await baselineEntered
    running = f.submit()
    await modelEntered
    releaseBaseline()
    await rejected
    assert.equal(f.world.writes, 0)
  } finally {
    releaseBaseline()
    releaseModel()
    await Promise.all([rejected, running])
  }
  assert.equal(f.frames.length, 1)
  const accepted = await f.session.script({ execute: { source: execute } })
  assert.equal(accepted.executed, true)
  assert.equal(f.world.writes, 1)
})

test('a recovery storage failure releases model admission without accepting the input', async (t) => {
  const f = await fixture(t)
  const original = f.storage.loadMetadata.bind(f.storage)
  const failure = new Error('recovery metadata unavailable')
  let injected = false
  f.storage.loadMetadata = async (id) => {
    const metadata = await original(id)
    if (!injected) {
      injected = true
      throw failure
    }
    return metadata
  }
  await assert.rejects(f.submit(), (error) => error === failure)
  assert.equal(f.frames.length, 0)
  assert.equal(f.world.writes, 0)
  assert.equal((await f.storage.load('s')).records.filter((r) => r.kind === 'user').length, 1)
  await f.submit()
  assert.equal(f.frames.length, 1)
})

async function rejectSavedSourceReadOnce(f, sourceRef, failure, expectedModelCalls = 0) {
  const source = (await f.storage.records('s', { refId: sourceRef, limit: 1 })).items[0]
  assert.equal(source.title, `script:${sourceRef}`)
  if (expectedModelCalls) {
    const task = await f.session.view.inspect()
    assert(task && source.sequence > task.startedSequence, 'the source belongs to the current task')
  }
  const get = f.storage.get.bind(f.storage)
  let failures = 0
  f.storage.get = async (id, objectId) => {
    if (id === 's' && objectId === source.objectId && failures === 0) {
      failures++
      assert.equal(f.frames.length, expectedModelCalls, 'the fault belongs to source preparation')
      throw failure
    }
    return get(id, objectId)
  }
  return () => failures
}

for (const path of ['host', 'model']) {
  test(`script preparation faults preserve the original source storage failure through ${path}`, async (t) => {
    const runs = { execute: 0, observe: 0 }
    const runner = {
      observationSupport: () => ({ available: true }),
      async run(request) {
        if (request.mode === 'execute') {
          runs.execute++
          assert.fail('source preparation must fail before dispatch')
        }
        // 非 Node 运行器的 mode 可省略；本夹具只允许已登记的 B 源码进入自动采集。
        assert.equal(request.mode, undefined)
        assert(request.source.includes('current observer'))
        runs.observe++
        return { ok: true, value: { current: true }, logs: [] }
      },
    }
    const f = await fixture(
      t,
      async function* (request, frames) {
        if (frames.length === 1) {
          yield turn(request, { execute: { sourceRef } })
          yield { type: 'finish', reason: 'stop' }
        } else yield* done(request)
      },
      { runner }
    )
    if (path === 'model') {
      // 在同一合法任务内保存两份源码，只有后登记的观察可被正常自动采集。
      const goal = (await f.session.context.inspect()).protected[0]
      await f.session.view.begin(goal)
      await f.session.view.end()
    }
    // 通过正式检查和发布归档有效源码，登记本身不调用运行器。
    const sourceRef = (
      await f.session.observe({ source: "import {output} from 'velaros'; output('saved');" })
    ).sourceRef
    if (path === 'model') {
      const current = await f.session.observe({
        source: "import {output} from 'velaros'; output('current observer');",
      })
      assert.notEqual(current.sourceRef, sourceRef)
    }
    const failure =
      path === 'host'
        ? new Error(`saved source storage unavailable during ${path}`)
        : new AppError('UNAVAILABLE', `saved source backend unavailable during ${path}`)
    const failures = await rejectSavedSourceReadOnce(
      f,
      sourceRef,
      failure,
      path === 'model' ? 1 : 0
    )
    const events = []
    if (path === 'host') {
      await assert.rejects(
        f.session.script({ execute: { sourceRef } }),
        (error) => error === failure
      )
      assert.equal(f.frames.length, 0)
    } else {
      let rejection
      try {
        for await (const event of f.session.submit('Run the saved program.')) events.push(event)
      } catch (error) {
        rejection = error
      }
      assert.equal(failures(), 1, 'the accepted response must read the requested saved source')
      assert.equal(runs.execute, 0)
      assert.equal(rejection, failure)
      assert.equal(f.frames.length, 1)
      assert(
        events.some((event) => event.type === 'error' && event.message.includes(failure.message))
      )
      assert.equal(events.at(-1).type, 'state')
      assert.equal(events.at(-1).status, 'failed')
      assert(!events.some((event) => event.type === 'state' && event.status === 'completed'))
    }
    assert.equal(failures(), 1)
    assert.deepEqual(runs, { execute: 0, observe: path === 'model' ? 1 : 0 })
    assert.deepEqual(f.world, { value: 1, writes: 0, reads: 0 })
    assert.equal(
      (await f.storage.load('s')).records.filter((record) => {
        if (!record.title.startsWith('script:execution:')) return false
        return record.sources.some((ref) => ref.id === sourceRef)
      }).length,
      0
    )
  })
}

test('script preparation faults keep syntax, import and missing reference refusals before dispatch', async (t) => {
  let runs = 0
  const f = await fixture(t, undefined, {
    runner: {
      async run() {
        runs++
        assert.fail('invalid source must not reach the runner')
      },
    },
  })
  for (const [program, code] of [
    [{ source: 'const = ;' }, 'SCRIPT_CHECK'],
    [{ source: "import {missing} from 'test:world'; await missing();" }, 'SCRIPT_CHECK'],
    [{ sourceRef: crypto.randomUUID() }, 'REF_NOT_FOUND'],
  ]) {
    const receipt = await f.session.script({ execute: program })
    assert.equal(receipt.status, 'rejected')
    assert.equal(receipt.execute.code, code)
    assert.equal(receipt.executed, false)
  }
  assert.equal(runs, 0)
  assert.deepEqual(f.world, { value: 1, writes: 0, reads: 0 })
})

for (const cancel of ['source', 'session']) {
  test(`${cancel} cancellation during recovery releases admission without starting the model`, async (t) => {
    const f = await fixture(t)
    const gate = holdMetadataRead(f.storage)
    const source = new AbortController()
    const failure = new Error('cancel before model admission completes')
    const rejected = assert.rejects(
      async () => {
        for await (const event of f.session.submit('Cancelled input', source.signal)) {
          assert.fail(`recovery cancellation cannot emit ${event.type}`)
        }
      },
      (error) => (cancel === 'source' ? error === failure : error.name === 'AbortError')
    )
    try {
      await gate.entered
      if (cancel === 'source') source.abort(failure)
      else f.session.cancel()
    } finally {
      gate.release()
      await rejected
    }
    assert.equal(f.frames.length, 0)
    assert.equal(f.world.writes, 0)
    assert.equal((await f.storage.load('s')).records.filter((r) => r.kind === 'user').length, 1)
    await f.submit()
    assert.equal(f.frames.length, 1)
  })
}

test('close drains a blocked recovery read and never starts its admitted model afterward', async (t) => {
  const f = await fixture(t)
  const gate = holdMetadataRead(f.storage)
  const rejected = assert.rejects(f.submit(), { code: 'CLOSED' })
  let closed = false
  let closing
  try {
    await gate.entered
    closing = f.session.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closed, false, 'close must drain the actual outstanding storage read')
    assert.equal(f.frames.length, 0)
  } finally {
    gate.release()
    await Promise.all([rejected, closing])
  }
  assert.equal(closed, true)
  assert.equal(f.frames.length, 0)
  assert.equal(f.world.writes, 0)
  assert.equal((await f.storage.load('s')).records.filter((r) => r.kind === 'user').length, 1)
  await assert.rejects(f.submit(), { code: 'CLOSED' })
  await assert.rejects(f.session.script({ execute: { source: execute } }), { code: 'CLOSED' })
})

test('one model call publishes observer, executes once and sends fresh context with a leased result', async (t) => {
  const f = await fixture(
    t,
    async function* (request, frames) {
      if (frames.length === 1) {
        yield turn(request, {
          observe: { source: observe },
          execute: { source: execute },
        })
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    },
    { defaultRetain: 2 }
  )
  await f.submit()
  const support = f.observationSupport
  if (!support.available) {
    assert.equal(typeof support.reason, 'string')
    assert.ok(support.reason.length > 0)
    assert.equal(f.frames[0].observation.availability.available, false)
    assert.equal(f.frames[0].observation.availability.reason, support.reason)
    const responses = await f.storage.selectSnapshot('s', [{ title: 'model-response' }])
    const saved = await Promise.all(
      responses.records.map(async (record) => JSON.parse(await f.storage.get('s', record.objectId)))
    )
    const rejection = saved.find((response) => response.status === 'rejected')
    assert.ok(rejection)
    assert.equal(rejection.error.code, 'SCRIPT_PROTOCOL')
    assert.ok(rejection.error.message.includes(support.reason))
    const raw = await f.session.context.read(rejection.rawRef)
    assert.ok(raw.text.includes(' observe('))
    assert.ok(raw.text.includes(' execute('))
    await assertNoObservationOrExecution(f)
    return
  }
  assert.deepEqual(f.world, { value: 2, writes: 1, reads: 1 })
  assert.equal(JSON.parse(f.frames[1].observation.text).value.default.value, 2)
  assert.equal(f.frames[1].results[0].remainingTurns, 2)
  const journal = await createContextInvocationJournal(f.storage).list('s')
  assert.deepEqual(
    journal.map((x) => [x.prepared.binding.moduleId, x.prepared.operation, x.prepared.mode]),
    [
      ['test:world', 'write', 'execute'],
      ['test:world', 'read', 'observe'],
    ]
  )
  t.diagnostic(
    JSON.stringify({
      kind: 'single-script-trace',
      response: 'scriptact-text',
      world: f.world,
      observation: JSON.parse(f.frames[1].observation.text),
      remainingTurns: f.frames[1].results[0].remainingTurns,
      kernelCalls: journal.map((x) => ({
        module: x.prepared.binding.moduleId,
        operation: x.prepared.operation,
        mode: x.prepared.mode,
      })),
    })
  )
})

test('either invalid candidate rejects the entire submission before publishing or writing', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const initial = await f.session.script({ observe: { source: observe } })
  for (const input of [
    { observe: { source: `${observe}\n// new observer` }, execute: { source: 'const = ;' } },
    { observe: { source: 'const = ;' }, execute: { source: execute } },
    {
      observe: { edits: [{ oldText: 'missing', newText: 'value' }] },
      execute: { source: execute },
    },
  ]) {
    const result = await f.session.script(input)
    assert.equal(result.status, 'rejected')
    assert.equal(result.executed, false)
    assert.equal((await f.state()).observation, initial.observe.sourceRef)
    assert.equal(f.world.writes, 0)
  }
  const versions = (await f.storage.load('s')).records.filter((x) =>
    x.title.startsWith('script:version:')
  )
  const committed = []
  for (const r of versions) {
    const v = JSON.parse(await f.storage.get('s', r.objectId))
    if (v.kind === 'observation') committed.push(v)
  }
  assert.equal(committed.length, 1)
})

test('INV-11 implicit edits bind to the displayed observation and can accompany execution', async (t) => {
  const f = await fixture(
    t,
    async function* (request, frames) {
      if (frames.length === 1) {
        yield turn(request, {
          observe: { edits: [{ oldText: 'value:await read()', newText: 'current:await read()' }] },
          execute: { source: execute },
        })
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    },
    { defaultRetain: 1 }
  )
  if (!f.observationSupport.available) {
    await assertUnavailableComposite(f)
    return
  }
  const initial = await f.session.script({ observe: { source: observe } })
  await f.submit()
  assert.notEqual(f.frames[1].observation.sourceRef, initial.observe.sourceRef)
  assert.equal(JSON.parse(f.frames[1].observation.text).value.default.current, 2)
  assert.equal(f.frames[1].results[0].remainingTurns, 1)
  assert.equal(f.world.writes, 1)
})

test('implicit edits require an installed observation; execution edits require an explicit sourceRef', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const edits = [{ oldText: 'value', newText: 'current' }]
  const missing = await f.session.script({ observe: { edits }, execute: { source: execute } })
  assert.equal(missing.status, 'rejected')
  assert.equal(missing.observe.code, 'SCRIPT_REF')
  assert.equal(f.world.writes, 0)
  for (const input of [
    {},
    { observe: {} },
    { execute: { edits } },
    { observe: { source: observe, sourceRef: 'mixed' } },
    { execute: { source: execute, retainTurns: 33 } },
    { observe: { source: observe }, extra: true },
  ])
    await assert.rejects(f.session.script(input), { code: 'INPUT_SCHEMA' })
  assert.equal((await f.state()).observation, undefined)
})

test('omitted sections preserve observer and do not run one-shot code', async (t) => {
  const f = await fixture(t)
  if (!f.observationSupport.available) {
    await assertUnavailableComposite(f)
    return
  }
  const first = await f.session.script({ observe: { source: observe } })
  assert.equal(f.world.reads, 0)
  assert.equal(first.executed, false)
  const second = await f.session.script({ execute: { source: execute } })
  assert.equal(second.executed, true)
  assert.equal((await f.state()).observation, first.observe.sourceRef)
  await f.submit()
  assert.equal(f.world.writes, 1)
  assert.equal(f.world.reads, 1)
})

test('combined retries return the original receipt across restart without advancing versions or writing again', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const input = { observe: { source: observe }, execute: { source: execute } }
  const options = { callId: 'one-submission' }
  const first = await f.session.script(input, undefined, options)
  const duplicate = await f.session.script(input, undefined, options)
  assert.deepEqual(duplicate, first)
  await f.restart()
  assert.deepEqual(await f.session.script(input, undefined, options), first)
  assert.equal(f.world.writes, 1)
  assert.equal((await f.state()).observation, first.observe.sourceRef)
  await assert.rejects(f.session.script({ observe: { source: observe } }, undefined, options), {
    code: 'SCRIPT_CALL_CONFLICT',
  })
})

test('a prepared composite submission cannot replay after lost publication acknowledgement', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const original = f.storage.compareAndSwapMetadata.bind(f.storage)
  let injected = false
  f.storage.compareAndSwapMetadata = async (id, version, state, append = []) => {
    const committed = await original(id, version, state, append)
    if (committed && !injected && append.some((x) => x.title.startsWith('script:control:'))) {
      injected = true
      throw Error('lost after atomic preparation')
    }
    return committed
  }
  const input = { observe: { source: observe }, execute: { source: execute } }
  const options = { callId: 'prepared' }
  await assert.rejects(f.session.script(input, undefined, options), /lost after atomic/)
  assert.ok((await f.state()).observation)
  assert.equal(f.world.writes, 0)
  await f.restart()
  await assert.rejects(f.session.script(input, undefined, options), { code: 'SCRIPT_UNRESOLVED' })
  assert.equal(f.world.writes, 0)
})

test('in-flight duplicates share one execution and conflicting payloads cannot reuse its identity', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const original = f.storage.compareAndSwapMetadata.bind(f.storage)
  let release
  let entered
  const gate = new Promise((r) => (release = r))
  const waiting = new Promise((r) => (entered = r))
  let held = false
  f.storage.compareAndSwapMetadata = async (id, version, state, append = []) => {
    if (!held && append.some((x) => x.title.startsWith('script:control:'))) {
      held = true
      entered()
      await gate
    }
    return original(id, version, state, append)
  }
  const input = { observe: { source: observe }, execute: { source: execute } }
  const options = { callId: 'in-flight' }
  const first = f.session.script(input, undefined, options)
  await waiting
  const duplicate = f.session.script(input, undefined, options)
  await assert.rejects(f.session.script({ execute: { source: execute } }, undefined, options), {
    code: 'SCRIPT_CALL_CONFLICT',
  })
  release()
  const [a, b] = await Promise.all([first, duplicate])
  assert.deepEqual(a, b)
  assert.equal(f.world.writes, 1)
})

test('execution runtime failure keeps the published observer available for diagnosis', async (t) => {
  const f = await fixture(t)
  if (!f.observationSupport.available) {
    await assertUnavailableComposite(f, {
      observe: { source: observe },
      execute: { source: "throw Error('business failure');" },
    })
    return
  }
  const result = await f.session.script({
    observe: { source: observe },
    execute: { source: "throw Error('business failure');" },
  })
  assert.equal(result.executed, true)
  assert.ok(result.execute.result.failed)
  assert.equal((await f.state()).observation, result.observe.sourceRef)
  await f.submit()
  assert.equal(JSON.parse(f.frames[0].observation.text).value.default.value, 1)
})

test('a stale displayed baseline rejects implicit edits and the accompanying execution', async (t) => {
  let head
  const f = await fixture(t, async function* (request, frames) {
    if (frames.length === 1) {
      const base = frames[0].observation.sourceRef
      head = crypto.randomUUID()
      const receipt = { status: 'updated', executed: false, sourceRef: head }
      await external.publish(
        [
          {
            program: { source: `${observe}\n// Changed by another writer` },
            version: { sourceRef: head, baseObservation: base, kind: 'observation' },
            receipt,
          },
        ],
        { id: crypto.randomUUID(), fingerprint: 'external', expectedObservation: base },
        { status: 'completed', executed: false, observe: receipt },
        true,
        false,
        new AbortController().signal
      )
      yield turn(request, {
        observe: { edits: [{ oldText: 'value:await read()', newText: 'current:await read()' }] },
        execute: { source: execute },
      })
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(request)
  })
  if (!f.observationSupport.available) {
    await assertUnavailableComposite(f)
    return
  }
  const external = new ProgramContext('s', f.session.context, f.storage)
  await f.session.script({ observe: { source: observe } })
  await f.submit()
  assert.equal((await f.state()).observation, head)
  assert.equal(f.world.writes, 0)
  assert.match(f.frames[1].results[0].text, /SCRIPT_CONFLICT/)
})

test('a concurrent prepared receipt discovered while publishing rejection still requires reconciliation', async (t) => {
  const f = await fixture(t, undefined, { declareObservationSupport: true })
  const original = f.storage.compareAndSwapMetadata.bind(f.storage)
  let raced = false
  f.storage.compareAndSwapMetadata = async (id, version, state, append = []) => {
    const record = append.findLast((r) => r.title.startsWith('script:control:'))
    if (!raced && record) {
      raced = true
      const data = JSON.parse(await f.storage.get(id, record.objectId))
      const body = JSON.stringify({ ...data, receipt: { status: 'prepared', executed: false } })
      const replacement = { ...record, objectId: await f.storage.put(id, body), chars: body.length }
      const committed = await original(
        id,
        version,
        state,
        append.map((r) => (r === record ? replacement : r))
      )
      assert.equal(committed, true)
      return false
    }
    return original(id, version, state, append)
  }
  await assert.rejects(
    f.session.script(
      { observe: { source: 'const = ;' }, execute: { source: execute } },
      undefined,
      { callId: 'raced' }
    ),
    { code: 'SCRIPT_UNRESOLVED' }
  )
  assert.equal(f.world.writes, 0)
})
