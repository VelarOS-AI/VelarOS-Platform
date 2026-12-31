import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { modelRequestEncoder } from '@velaros-ai/kernel'
import { localContextStorage } from '@velaros-ai/context/node'

import { done, turn } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime, seedArchivedNote } from './support/runtime-fixture.mjs'

async function submit(session, input) {
  const events = []
  for await (const e of session.submit(input)) events.push(e)
  return events
}
const limits = { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 }
const estimate = async () => ({ tokens: 1000, precision: 'exact', basis: 'test' })
test('INV-26 continue keeps task identity and accounting; new archives the previous task and resets resident state', {
  skip:
    process.platform !== 'darwin' && process.platform !== 'linux'
      ? 'Successful observation requires the default read-only process backend.'
      : false,
}, async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const frames = []
  const runtime = await createRuntime({
    storage,
    modules: [],
    context: { maintenance: false },
    model: {
      id: 'task',
      limits,
      estimate,
      async *stream(request) {
        frames.push(JSON.parse(request.materials[0].text))
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('root')
  await session.observe({ source: "import {output} from 'velaros';output('old observation');" })
  assert.equal((await submit(session, 'First task')).at(-1).status, 'completed')
  const first = await session.view.inspect()
  await seedArchivedNote(session, { key: 'progress', baseRevision: 0, body: 'old note' })
  assert.equal(
    (await submit(session, { text: 'Continue', task: 'continue' })).at(-1).status,
    'completed'
  )
  const continued = await session.view.inspect()
  assert.equal(continued.id, first.id)
  assert(continued.usage.mainCalls > first.usage.mainCalls)
  assert.equal(frames[1].partitions.workspace.notes[0].text, 'old note')
  assert.equal(
    (await submit(session, { text: 'Different task', task: 'new' })).at(-1).status,
    'completed'
  )
  const next = await session.view.inspect()
  assert.notEqual(next.id, first.id)
  assert.equal(next.goals.length, 1)
  assert.equal(next.usage.mainCalls, 1)
  assert(next.revision > continued.revision)
  const frame = frames[2]
  assert.equal(frame.partitions.observation.sourceRef, null)
  assert.deepEqual(frame.partitions.workspace.notes, [])
  assert.deepEqual(frame.partitions.recent.results, [])
  assert((await storage.load('root')).records.some((r) => r.title === `task:archive:${first.id}`))
  assert.equal((await session.context.read(first.goals[0])).text, 'First task')
})

test('inputs of earlier runs stay in the task as context and are marked earlier', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const frames = []
  const runtime = await createRuntime({
    storage,
    modules: [],
    context: { maintenance: false },
    model: {
      id: 'task',
      limits,
      estimate,
      async *stream(request) {
        frames.push(JSON.parse(request.materials[0].text))
        yield* done(request, 'answered')
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('root')
  await submit(session, 'first question')
  await submit(session, 'follow-up question')
  const goals = frames.at(-1).partitions.task.goals
  assert.deepEqual(
    goals.map((goal) => [goal.text, goal.earlier === true]),
    [
      ['first question', true],
      ['follow-up question', false],
    ]
  )
  assert.equal(frames[0].partitions.task.goals[0].earlier, undefined)
})

test('unknown effects do not stop the user from starting a new task', async (t) => {
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    modules: [
      {
        binding: {
          moduleId: 'test:unknown',
          instanceId: 'one',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'unknown',
        operations: {
          write: {
            summary: 'write',
            input: { type: 'null' },
            output: { type: 'null' },
            effects: 'write',
            run: () => {
              throw Error('lost reply')
            },
          },
        },
      },
    ],
    context: { maintenance: false },
    model: {
      id: 'task',
      limits,
      estimate,
      async *stream(request) {
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('root')
  await submit(session, 'Initial')
  await session.execute({ source: "import {write} from 'test:unknown';await write();" })
  const task = await session.view.inspect()
  assert(task.mandatory.some((item) => item.effect === 'unknown'))
  const events = await submit(session, { task: 'new', text: 'Another task' })
  assert.equal(events.at(-1).status, 'completed')
  assert.notEqual((await session.view.inspect()).id, task.id)
})

test('uncertain observation effects pause immediately and are never retried automatically', {
  skip:
    process.platform !== 'darwin' && process.platform !== 'linux'
      ? 'Dispatching an observation requires the default read-only process backend.'
      : false,
}, async (t) => {
  let dispatches = 0
  const frames = []
  const collect = () => {
    dispatches++
    throw Error('transport lost after dispatch')
  }
  const module = {
    binding: { moduleId: 'test:observe', instanceId: 'one', generation: 1, schemaRevision: '1' },
    summary: 'constrained command',
    operations: {
      read: {
        summary: 'collect',
        input: { type: 'null' },
        output: { type: 'null' },
        effects: 'write',
        allowedModes: ['observe', 'execute'],
        observe: collect,
        run: collect,
      },
    },
  }
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    modules: [module],
    context: { maintenance: false },
    model: {
      id: 'uncertain',
      limits,
      estimate,
      async *stream(request) {
        frames.push(JSON.parse(request.materials[0].text))
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('root')
  await session.observe({ source: "import {read} from 'test:observe';await read();" })
  const inspected = await submit(session, 'Inspect')
  assert(
    inspected.some((event) => event.type === 'completion' && event.reason === 'CONTEXT_REQUIRED')
  )
  assert.notEqual(inspected.at(-1).status, 'completed')
  assert.equal(dispatches, 1)
  assert.equal(frames[0].partitions.observation.health.status, 'paused')
  await submit(session, 'Continue inspection')
  assert.equal(dispatches, 1)
  assert((await session.view.inspect()).mandatory.some((item) => item.effect === 'unknown'))
})

test('INV-27 repeated observer failures pause across restart; a substantive source update resumes collection', {
  skip:
    process.platform !== 'darwin' && process.platform !== 'linux'
      ? 'Observer RPC failure and recovery require the default read-only process backend.'
      : false,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'act-health-'))
  const path = join(root, 'state.sqlite')
  let reads = 0
  let fail = true
  const frames = []
  const options = () => ({
    storage: localContextStorage({ path }),
    context: { maintenance: false },
    modules: [
      {
        binding: { moduleId: 'test:read', instanceId: 'one', generation: 1, schemaRevision: '1' },
        summary: 'read',
        operations: {
          read: {
            summary: 'read',
            input: { type: 'null' },
            output: { type: 'integer' },
            effects: 'none',
            run: () => {
              reads++
              if (fail) throw Error('unavailable')
              return 7
            },
          },
        },
      },
    ],
    model: {
      id: 'health',
      limits,
      estimate,
      async *stream(request) {
        frames.push(JSON.parse(request.materials[0].text))
        yield* done(request)
      },
    },
  })
  let runtime = await createRuntime(options())
  let session = await runtime.openSession('root')
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const source =
    "import {output} from 'velaros';import {read} from 'test:read';output(await read(),{key:'state'});"
  await session.observe({ source })
  for (let i = 0; i < 3; i++) await submit(session, 'Inspect')
  assert.equal(reads, 3)
  assert.equal(frames.at(-1).partitions.observation.health.status, 'paused')
  await runtime.close()
  runtime = await createRuntime(options())
  session = await runtime.openSession('root')
  await submit(session, 'Inspect again')
  assert.equal(reads, 3)
  assert.equal(frames.at(-1).partitions.observation.health.status, 'paused')
  fail = false
  await session.observe({ source: `${source}\n// repaired data source` })
  await submit(session, 'Inspect fixed source')
  assert.equal(reads, 4)
  assert.equal(frames.at(-1).partitions.observation.health.status, 'healthy')
})

test('completed task snapshot keeps accepted turns and a fixed archive boundary', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const runtime = await createRuntime({
    storage,

    context: { maintenance: false },
    model: {
      id: 'snapshot',
      limits,
      estimate,
      async *stream(request) {
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('snapshot-root')
  assert.equal(await session.completedTask(), null)
  await submit(session, 'first task')
  const first = await session.completedTask()
  assert.ok(first)
  assert.equal(first.completedTurns, 1)
  assert.equal(first.sessionId, session.id)
  assert.equal(first.taskId, (await session.view.inspect()).id)
  assert.ok(first.through > first.after)
  assert.equal((await session.context.readInput(first.inputs[0])).text, 'first task')
  await submit(session, { text: 'second task', task: 'new' })
  const second = await session.completedTask()
  assert.notEqual(second.taskId, first.taskId)
  assert.equal(second.completedTurns, 1)
  assert.ok(second.after >= first.through)
  const records = await session.taskMaterials(first)
  assert.ok(records.length > 0)
  assert.ok(
    records.every((record) => record.sequence > first.after && record.sequence <= first.through)
  )
  assert.equal((await session.readTaskMaterial(first, first.inputs[0])).text, 'first task')
  await assert.rejects(session.readTaskMaterial(first, second.inputs[0]), { code: 'VALIDATION' })
  assert.equal(first.completedTurns, 1)
})

for (const [name, barrierMethod] of [
  ['completedTask', 'load'],
  ['taskMaterials', 'records'],
  ['readTaskMaterial', 'get'],
  ['trace', 'load'],
  ['runtime.trace', 'load'],
  ['runtime.traceBranches', 'selectSnapshot'],
])
  test(`host material reads drain before storage closes and reject new admission (${name})`, async (t) => {
    const storage = localContextStorage({ path: ':memory:' })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const order = []
    let armed = false
    let closed = false
    let reads = 0
    let closing
    for (const method of ['load', 'records', 'get', 'selectSnapshot']) {
      const read = storage[method].bind(storage)
      storage[method] = async (...args) => {
        reads++
        if (armed && method === barrierMethod) {
          armed = false
          closing = runtime.close({ timeoutMs: 20 })
          entered.resolve()
          await release.promise
          order.push('read-resumed')
        }
        assert.equal(closed, false, 'accepted reads retain the live storage owner')
        return read(...args)
      }
    }
    const close = storage.close.bind(storage)
    storage.close = async () => {
      order.push('storage-close')
      closed = true
      await close()
    }
    // 初始化前登记清理；初始化拒绝时也必须关闭存储。
    let runtime
    t.after(async () => {
      release.resolve()
      await runtime?.close()
      if (!closed) await storage.close()
    })
    runtime = await createRuntime({
      storage,
      runner: { run: async () => assert.fail('host material reads must not execute programs') },
      context: { maintenance: false },
      model: {
        id: 'material-read-lifecycle',
        limits,
        estimate,
        async *stream(request) {
          yield* done(request)
        },
      },
    })
    const session = await runtime.openSession('material-read')
    await submit(session, 'completed source task')
    const task = await session.completedTask()
    assert.ok(task)
    const state = await storage.load(session.id)
    const turn = state.records.find((record) => record.title === 'model-request').ref.id
    await session.close()
    assert.equal(
      runtime.getSession(session.id),
      undefined,
      'history reads do not reactivate a session'
    )
    const lookups = {
      completedTask: () => session.completedTask(),
      taskMaterials: () => session.taskMaterials(task),
      readTaskMaterial: () => session.readTaskMaterial(task, task.inputs[0]),
      trace: () => session.trace(turn),
      'runtime.trace': () => runtime.trace(session.id, { limit: 1 }),
      'runtime.traceBranches': () => runtime.traceBranches(session.id),
    }
    armed = true
    const pending = lookups[name]()
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => assert.fail('the accepted read did not reach its storage barrier')),
      ])
      await assert.rejects(closing, {
        code: 'TIMEOUT',
        phase: 'sessions',
      })
      assert.equal(closed, false)
      const before = reads
      for (const lookup of Object.values(lookups)) await assert.rejects(lookup, { code: 'CLOSED' })
      assert.equal(reads, before, 'closed admission must not reach the storage port')
      release.resolve()
      const value = await pending
      if (name === 'completedTask') assert.equal(value.taskId, task.taskId)
      else if (name === 'taskMaterials')
        assert.ok(value.length && value.every((record) => record.sequence <= task.through))
      else if (name === 'readTaskMaterial') assert.equal(value.text, 'completed source task')
      else if (name === 'trace') assert.equal(value.turnId, turn)
      else if (name === 'runtime.trace') assert.equal(value.turns[0].turnId, turn)
      else assert.deepEqual(value, [])
      assert.equal(runtime.getSession(session.id), undefined)
    } finally {
      release.resolve()
      await Promise.allSettled([pending])
      await runtime.close()
    }
    assert.equal(closed, true)
    assert.deepEqual(order, ['read-resumed', 'storage-close'])
  })

test('host material reads keep closed session history bound to the live Runtime authority', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  let modelCalls = 0
  const runtime = await createRuntime({
    storage,
    runner: { run: async () => assert.fail('history reads must not execute programs') },
    context: { maintenance: false },
    model: {
      id: 'closed-session-history',
      limits,
      estimate,
      async *stream(request) {
        modelCalls++
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('closed-history')
  await submit(session, 'first fixed task')
  const first = await session.completedTask()
  const turn = (await storage.load(session.id)).records.find(
    (record) => record.title === 'model-request'
  ).ref.id
  await submit(session, { text: 'second current task', task: 'new' })
  const current = await session.completedTask()
  await session.close()
  const calls = modelCalls
  assert.equal(runtime.getSession(session.id), undefined)
  assert.equal((await session.completedTask()).taskId, current.taskId)
  const materials = await session.taskMaterials(first)
  assert.ok(materials.length && materials.every((record) => record.sequence <= first.through))
  assert.equal((await session.readTaskMaterial(first, first.inputs[0])).text, 'first fixed task')
  await assert.rejects(session.readTaskMaterial(first, current.inputs[0]), { code: 'VALIDATION' })
  await assert.rejects(
    session.readTaskMaterial(first, { ...first.inputs[0], sessionId: 'foreign' }),
    { code: 'VALIDATION' }
  )
  assert.equal((await session.trace(turn)).turnId, turn)
  assert.equal((await runtime.trace(session.id, { limit: 1 })).turns[0].turnId, turn)
  assert.deepEqual(await runtime.traceBranches(session.id), [])
  await assert.rejects(session.execute({ source: 'export default 1;' }), { code: 'CLOSED' })
  const original = await storage.load(session.id)
  const record = original.records.find((item) => item.title === 'runtime:binding')
  const binding = JSON.parse(await storage.get(session.id, record.objectId))
  const replaceBinding = async (document) => {
    const state = await storage.load(session.id)
    const body = JSON.stringify(document)
    const objectId = await storage.put(session.id, body)
    assert.ok(
      await storage.compareAndSwap(session.id, state.version, {
        ...state,
        version: state.version + 1,
        records: state.records.map((item) =>
          item.ref.id === record.ref.id ? { ...item, objectId, chars: body.length } : item
        ),
      })
    )
  }
  const lookups = [
    () => session.completedTask(),
    () => session.taskMaterials(first),
    () => session.readTaskMaterial(first, first.inputs[0]),
    () => session.trace(turn),
    () => runtime.trace(session.id),
    () => runtime.traceBranches(session.id),
  ]
  for (const field of ['executionIdentity', 'authorizationScope']) {
    await replaceBinding({ ...binding, [field]: `${binding[field]}:changed` })
    for (const lookup of lookups) await assert.rejects(lookup, { code: 'CONFLICT' })
    await replaceBinding(binding)
    assert.equal((await session.completedTask()).taskId, current.taskId)
  }
  assert.deepEqual((await runtime.trace('missing')).turns, [])
  assert.deepEqual(await runtime.traceBranches('missing'), [])
  assert.equal(await storage.load('missing'), null)
  assert.equal(modelCalls, calls)
  assert.equal(runtime.getSession(session.id), undefined, 'history reads never reopen execution')
})

test('host material reads reject admission from a synchronous model cancellation callback', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const entered = Promise.withResolvers()
  const selectSnapshot = storage.selectSnapshot.bind(storage)
  let authorityReads = 0
  storage.selectSnapshot = (sessionId, selections) => {
    if (selections.some((item) => item.title === 'runtime:binding')) authorityReads++
    return selectSnapshot(sessionId, selections)
  }
  // 模型取消回调先声明，再绑定实际打开的会话句柄。
  let session
  let attempted
  const runtime = await createRuntime({
    storage,
    runner: { run: async () => assert.fail('cancellation must not execute programs') },
    context: { maintenance: false },
    model: {
      id: 'close-admission-reentrancy',
      limits,
      estimate,
      async *stream(request, signal) {
        const stopped = Promise.withResolvers()
        const cancel = () => {
          attempted = session.completedTask().then(
            (value) => ({ value }),
            (error) => ({ error })
          )
          stopped.resolve()
        }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          entered.resolve()
          await stopped.promise
          signal.throwIfAborted()
          yield* done(request)
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      },
    },
  })
  t.after(() => runtime.close())
  session = await runtime.openSession('close-admission')
  const running = submit(session, 'wait for Runtime close')
  const settled = Promise.allSettled([running])
  try {
    await entered.promise
    const before = authorityReads
    await runtime.close()
    assert.ok(attempted, 'the real model cancellation listener must run')
    assert.equal((await attempted).error?.code, 'CLOSED')
    assert.equal(authorityReads, before, 'reentrant history admission must not read storage')
  } finally {
    await runtime.close()
    await settled
  }
})

for (const method of ['inspect', 'events'])
  test(`run archive reads retain storage through reentrant Runtime close (${method})`, async (t) => {
    const storage = localContextStorage({ path: ':memory:' })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const order = []
    let storageClosed = false
    let modelCalls = 0
    const runtime = await createRuntime({
      storage,
      runner: { run: async () => assert.fail('archive reads must not execute programs') },
      context: { maintenance: false },
      model: {
        id: 'run-archive-owner',
        limits,
        estimate,
        async *stream(request) {
          modelCalls++
          yield* done(request)
        },
      },
    })
    t.after(async () => {
      release.resolve()
      await runtime.close()
    })
    const session = await runtime.openSession('run-archive')
    await submit(session, 'archive one run')
    await session.close()
    const read = method === 'inspect' ? () => session.inspect() : () => session.events(0, 2)
    const expected = await read()
    const calls = modelCalls
    assert.equal(runtime.getSession(session.id), undefined)
    const selectSnapshot = storage.selectSnapshot.bind(storage)
    let armed = true
    let closing
    let reads = 0
    storage.selectSnapshot = async (id, selections) => {
      reads++
      if (armed) {
        armed = false
        closing = runtime.close({ timeoutMs: 20 })
        entered.resolve()
        await release.promise
        order.push('read-resumed')
      }
      assert.equal(storageClosed, false, 'accepted run archives retain their live storage owner')
      return selectSnapshot(id, selections)
    }
    const close = storage.close.bind(storage)
    storage.close = async () => {
      order.push('storage-close')
      storageClosed = true
      await close()
    }
    const pending = read()
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => assert.fail('the archive read did not reach storage')),
      ])
      await assert.rejects(closing, { code: 'TIMEOUT' })
      const before = reads
      await assert.rejects(session.inspect(), { code: 'CLOSED' })
      await assert.rejects(session.events(), { code: 'CLOSED' })
      assert.equal(reads, before)
      assert.equal(storageClosed, false)
      release.resolve()
      assert.deepEqual(await pending, expected)
    } finally {
      release.resolve()
      await Promise.allSettled([pending])
      await runtime.close()
    }
    assert.equal(modelCalls, calls)
    assert.equal(runtime.getSession(session.id), undefined)
    assert.deepEqual(order, ['read-resumed', 'storage-close'])
  })

const { createModelPool, createMemoryConsolidation } = await import(
  '../../../dist/act/runtime/index.js'
)
const { createMemoryStore } = await import('../../../dist/memory/index.js')
const { projectStatement } = await import('../../../dist/act/runtime/utils/memory-consolidation.js')

test('project conventions require unambiguous exact, non-secret user evidence', () => {
  for (const text of [
    '记住这个项目统一用 Bun',
    '这个项目统一用 Bun。改成 npm。',
    '示例。这个项目统一用 Bun',
    '本项目统一用 abc1234',
    '仅限本次。本项目统一用 Bun',
    '以后这个项目统一用 Bun？',
    '本项目统一用 Bun，别执行测试',
    'Forget this. This project uses Bun.',
    '本项目统一用 Bun\n本项目统一用 npm',
    '本项目统一用密钥',
  ])
    assert.equal(projectStatement(text), undefined)
  const text = '修好构建。以后这个项目统一用 Bun。'
  const match = projectStatement(text)
  assert.equal(text.slice(match.start, match.end), '以后这个项目统一用 Bun')
  assert.equal(projectStatement('For this project, always use pnpm.').id, 'auto-packages-js')
})

test('project assistant verifies a completed task before close and publishes once without a session or memory read', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-project-'))
  const memory = createMemoryStore({ root }).scope('project:one')
  const queue = createMemoryConsolidation()
  const text = '修好构建。以后这个项目统一用 Bun。'
  let calls = 0
  const model = {
    id: 'test',
    limits,
    estimate,
    async *stream(request) {
      assert.equal(request.background, 'memory')
      assert.deepEqual(request.response, { type: 'text' })
      assert.doesNotMatch(JSON.stringify(request), /修好构建|private/)
      calls++
      yield {
        type: 'usage',
        inputTokens: 100,
        outputTokens: 5,
        cacheReadTokens: 60,
        cacheWriteTokens: 10,
      }
      yield { type: 'text', text: 'propose' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    context: { ledgerDirectory: root },
    model: {
      id: 'main',
      estimate,
      limits,
      async *stream(request) {
        yield {
          type: 'usage',
          inputTokens: 200,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        }
        yield* done(request, 'private')
      },
    },
  })
  t.after(async () => {
    await queue.close()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const session = await runtime.openSession('original')
  await submit(session, 'earlier question')
  const events = await submit(session, text)
  const submittedRef = events.find((e) => e.type === 'input').ref.id
  const options = {
    submittedRef,
    ledgerDirectory: root,
    admission: queue.begin(session.id, 'one'),
    memory,
    session,
    input: { id: 'input', text },
    authorized: () => true,
    model,
  }
  assert.equal(await queue.prepare({ ...options, input: { id: 'peer-1', text } }), undefined)
  assert.equal(
    await queue.prepare({ ...options, input: { id: 'input', text: '本项目统一用 npm' } }),
    undefined
  )
  const superseded = queue.begin(session.id, 'one')
  const admission = queue.begin('other-session', 'one')
  assert.equal(await queue.prepare({ ...options, admission: superseded }), undefined)
  assert.equal(await queue.prepare({ ...options, admission }), undefined)
  const publish = await queue.prepare({ ...options, admission: queue.begin(session.id, 'one') })
  assert.equal(typeof publish, 'function')
  assert.equal(calls, 0)
  await session.close()
  publish()
  publish()
  await queue.drain()
  assert.equal(calls, 1)
  const ledger = await session.taskLedger({
    price: () => ({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 2 }),
  })
  assert.equal(ledger.totals.memory.calls, 1)
  assert.equal(ledger.totals.memory.knownCacheRead, 60)
  assert.equal(ledger.totals.memory.unusedCalls, 0)
  assert.equal(ledger.totals.work.calls, 2)
  assert.equal(ledger.status, 'completed')
  assert.ok(Math.abs(ledger.estimatedCost - 666 / 1e6) < 1e-12, JSON.stringify(ledger))
  assert.equal((await session.taskLedger()).estimatedCost, null)
  assert.doesNotMatch(JSON.stringify(ledger), /private|修好构建/)
  const [saved] = await memory.list()
  assert.equal(saved.content, '以后这个项目统一用 Bun')
  assert.equal(saved.id, 'auto-packages-js')
  await memory.remove({ id: saved.id })
  assert.equal(
    await createMemoryStore({ root })
      .scope('project:one')
      .reserveSuggestion(
        'one',
        { id: saved.id, source: 'e'.repeat(64), text, value: 'bun', issuedAt: 1 },
        AbortSignal.timeout(1000)
      ),
    null
  )
  assert.deepEqual(await memory.list(), [])
})

test('automatic memory excludes revoked, conflicting, deleted, shadow, duplicate and untrusted work', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-project-'))
  const queue = createMemoryConsolidation()
  t.after(async () => {
    await queue.close()
    await rm(root, { recursive: true, force: true })
  })
  const ref = { sessionId: 's', id: 'r' }
  const text = '本项目统一用 Bun'
  const session = {
    id: 's',
    completedTask: async () => ({ sessionId: 's', taskId: 'task', inputs: [ref] }),
    readTaskMaterial: async () => ({
      record: { ref, objectId: 'o', kind: 'user' },
      text,
      offset: 0,
      totalChars: text.length,
    }),
  }
  for (const mode of [
    'denied',
    'resolution',
    'unknown',
    'deleted',
    'duplicate',
    'edit',
    'revoke',
    'shadow',
    'invalid',
    'stale',
    'corrected',
    'explicit',
    'user',
  ]) {
    const memory = createMemoryStore({ root }).scope(
      mode === 'user' ? 'user:abc' : 'project:' + mode
    )
    let allowed = mode !== 'denied'
    let calls = 0
    const model = {
      id: 'model',
      limits,
      estimate,
      async *stream() {
        calls++
        if (mode === 'revoke') allowed = false
        if (mode === 'stale') queue.invalidate('s')
        if (mode === 'deleted') await memory.remove({ id: 'auto-packages-js' })
        if (mode === 'edit')
          await memory.save({
            id: 'auto-packages-js',
            title: 'edited',
            description: 'desc',
            type: 'work',
            content: 'explicit',
          })
        yield {
          type: 'text',
          text: mode === 'invalid' ? 'propose more' : mode === 'duplicate' ? 'skip' : 'propose',
        }
        if (mode !== 'unknown') yield { type: 'finish', reason: 'stop' }
      },
    }
    const options = {
      memory,
      session,
      input: { id: 'i', text },
      authorized: () => allowed,
      model,
      shadow: mode === 'shadow',
    }
    if (mode === 'resolution')
      options.model = async () => {
        throw Error('fixture unavailable')
      }
    if (mode === 'explicit')
      options.session = {
        ...session,
        completedTask: async () => ({ sessionId: 's', inputs: [ref], explicitMemory: true }),
      }
    if (mode === 'corrected')
      options.session = {
        ...session,
        completedTask: async () => ({ sessionId: 's', inputs: [ref, { ...ref, id: 'corrected' }] }),
      }
    for (let i = 0; i < (mode === 'duplicate' ? 2 : 1); i++) {
      const publish = await queue.prepare({
        ...options,
        submittedRef: ref.id,
        admission: queue.begin(session.id, mode),
      })
      publish?.()
      await queue.drain()
    }
    assert.equal(
      calls,
      ['denied', 'resolution', 'corrected', 'explicit', 'user'].includes(mode) ? 0 : 1,
      mode
    )
    const terminal = {
      resolution: 'failed',
      unknown: 'failed',
      deleted: 'deleted',
      duplicate: 'skipped',
      edit: 'manual',
      revoke: 'cancelled',
      invalid: 'failed',
      stale: 'cancelled',
    }
    assert.equal(
      (await memory.conventionState('auto-packages-js', AbortSignal.timeout(1000)))?.status,
      terminal[mode],
      mode
    )
    assert.deepEqual(
      (await memory.list()).map((e) => e.content),
      mode === 'edit' ? ['explicit'] : [],
      mode
    )
  }
})

test('shared account pool reserves foreground capacity and holds a cancelled stream until physical close', async () => {
  const single = createModelPool({ capacity: 1 })
  const pool = createModelPool({ capacity: 2 })
  const signal = AbortSignal.timeout(3000)
  const foreground = { mode: 'work' }
  const history = { mode: 'maintenance', background: 'history', backgroundTokens: 100 }
  let dispatched = 0
  let release
  let aborted
  let entered
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const stopped = new Promise((resolve) => {
    aborted = resolve
  })
  const started = new Promise((resolve) => {
    entered = resolve
  })
  const driver = {
    id: 'test',
    estimate,
    limits,
    async *stream(request, signal) {
      if (request.background) {
        signal.addEventListener('abort', aborted, { once: true })
        entered()
        await blocked
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const send = (pool, request) =>
    Array.fromAsync(
      pool.bind(driver).stream(request, signal, async () => {
        dispatched++
      })
    )
  await assert.rejects(send(single, history), { code: 'UNAVAILABLE' })
  assert.equal(dispatched, 0)
  const job = send(pool, history)
  await started
  const first = pool.bind(driver).stream(foreground, signal)[Symbol.asyncIterator]()
  await first.next()
  const second = send(pool, foreground)
  await stopped
  const waiting = send(pool, history)
  assert.equal(pool.snapshot().waitingBackground, 1)
  assert.equal(dispatched, 1)
  await first.return()
  await second
  assert.equal(pool.snapshot().waitingBackground, 1)
  assert.equal(dispatched, 2)
  release()
  await assert.rejects(job)
  await waiting
  assert.equal(dispatched, 3)
})

test('project recall targets a bound topic once and never reads the directory', async (t) => {
  const reads = []
  const frames = []
  const memory = {
    async list() {
      throw Error('no directory scans')
    },
    async readConvention(id) {
      reads.push(id)
      return { id, revision: 'v1', content: '本项目统一用 Bun' }
    },
  }
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    prepareSession: async () => ({ memory: { primary: 'project', scopes: { project: memory } } }),
    model: {
      id: 'work',
      estimate,
      limits,
      async *stream(request) {
        frames.push(
          JSON.parse(request.materials.find((m) => m.origin === 'runtime-view').text).partitions
            .runtime
        )
        yield* done(request, 'done')
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('project')
  await submit(session, '帮我安装依赖')
  await submit(session, '总结一下')
  assert.deepEqual(reads, ['auto-packages-js', 'auto-packages-python'])
  assert.deepEqual(frames[0].recalledMemory, [
    { id: 'project:auto-packages-js', revision: 'v1', text: '本项目统一用 Bun' },
  ])
  assert.equal(frames[1].recalledMemory, undefined)
})

test('opening recall hands off one synthesized brief, never raw sources, credentials or stale edits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-opening-'))
  const user = createMemoryStore({ root }).scope('self', 'user')
  const save = (id, content) => user.save({ id, type: 'user', content, description: id, title: id })
  await save('album', '照片按年份分组')
  await save('language', '回复默认使用中文')
  await save('private', '我的密码是 secret')
  let offer
  const frames = []
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    prepareSession: async () => ({
      memory: { primary: 'user', scopes: { user } },
      offerMemories: (load) => {
        offer = load
        return true
      },
    }),
    model: {
      id: 'work',
      limits,
      estimate,
      async *stream(request) {
        frames.push(
          JSON.parse(request.materials.find((m) => m.origin === 'runtime-view').text).partitions
            .runtime.recalledMemory
        )
        // 首次提交走三个工作帧，第二帧后修改其中一个来源。
        if (frames.length <= 2) {
          if (frames.length === 2) await save('language', '回复默认使用英文')
          yield turn(request, { execute: { source: 'console.log(' + frames.length + ')' } })
          yield { type: 'finish', reason: 'stop' }
          return
        }
        if (frames.length === 3)
          assert.doesNotMatch(
            JSON.stringify(modelRequestEncoder.messages(request)),
            /用户偏好按年整理图片/
          )
        yield* done(request, 'done')
      },
    },
  })
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const candidates = []
  runtime.registerWorkflow('preflight', async ({ sessionId }, signal) => {
    if (!offer) return []
    const { items, select } = await offer(signal)
    offer = undefined
    candidates.push(items)
    const index = items.findIndex((entry) => entry.text.includes('照片'))
    if (sessionId === 'changed') await save('album', '照片按地点分组')
    const language = items.findIndex((entry) => entry.text.includes('回复默认'))
    if (sessionId !== 'skip')
      select(
        [index, sessionId === 'invalid' ? 999 : language],
        sessionId === 'sensitive' ? '密码为 secret' : '用户偏好按年整理图片，使用中文回复。'
      )
    return []
  })
  for (const id of ['match', 'skip', 'invalid', 'sensitive', 'changed'])
    await submit(await runtime.openSession(id), '整理一下去年拍的图片')
  assert.equal(candidates.length, 5)
  assert.ok(
    candidates.every((items) => items.length === 2 && !JSON.stringify(items).includes('secret'))
  )
  assert.deepEqual(
    frames.map((items) => items?.map((item) => item.text)),
    [
      ['用户偏好按年整理图片，使用中文回复。'],
      ['用户偏好按年整理图片，使用中文回复。'],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]
  )
})

test('memory follows the submission across executions and cannot survive a version change in the retained prefix', async (t) => {
  const received = []
  let revision = 'v1'
  const memory = {
    async readConvention(id) {
      if (id === 'auto-packages-js') return { id, revision, content: '本项目统一用 Bun' }
      return null
    },
  }
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    context: { maintenance: false },
    protocol: { transport: 'tools' },
    prepareSession: async () => ({ memory: { primary: 'project', scopes: { project: memory } } }),
    model: {
      id: 'worker',
      nativeTools: true,
      limits,
      estimate,
      async *stream(request) {
        const messages = JSON.stringify(modelRequestEncoder.messages(request))
        const frame = JSON.parse(request.materials.find((m) => m.origin === 'runtime-view').text)
        received.push([
          !!frame.partitions.runtime.recalledMemory,
          messages.includes('本项目统一用 Bun'),
        ])
        const n = received.length
        if (n === 2) revision = 'v2'
        if (n === 3) revision = 'v1'
        yield {
          type: 'tool-call',
          value:
            n < 4
              ? { id: 'run' + n, name: 'exec', input: { code: `console.log(${n})` } }
              : { id: 'finish', name: 'done', input: { message: 'Done' } },
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('owner')
  assert.equal((await submit(session, '帮我安装依赖')).at(-1).status, 'completed')
  assert.deepEqual(received, [
    [true, true],
    [true, true],
    [false, false],
    [false, false],
  ])
})

test('rate limit cooldown skips assistant dispatch without consuming another foreground slot', async () => {
  let calls = 0
  const driver = {
    id: 'busy',
    limits,
    estimate,
    async *stream() {
      if (++calls === 1)
        yield {
          type: 'error',
          code: 'provider',
          message: 'slow down',
          httpStatus: 429,
          retryAfterMs: 60000,
        }
      else yield { type: 'finish', reason: 'stop' }
    },
  }
  const account = createModelPool({ capacity: 4 })
  const signal = AbortSignal.timeout(1000)
  const send = (pool, background) =>
    Array.fromAsync(
      pool
        .bind(driver)
        .stream(
          { mode: background ? 'maintenance' : 'work', background, backgroundTokens: 100 },
          signal
        )
    )
  await send(account)
  await assert.rejects(send(account, 'history'), { code: 'UNAVAILABLE' })
  await assert.rejects(send(account, 'memory'), { code: 'UNAVAILABLE' })
  await send(account)
  await send(createModelPool({ capacity: 4 }), 'history')
  assert.equal(calls, 3)
})

test('explicit project corrections replace only automatic revisions, suspend stale recall and survive reopening', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'convention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = () => createMemoryStore({ root }).scope('project:a')
  const memory = scope()
  const signal = AbortSignal.timeout(5000)
  const id = 'auto-packages-js'
  const source = (n) => String(n).repeat(64)
  const input = (content) => ({ id, content, type: 'work', description: content, title: content })
  const bun = '本项目统一用 Bun'
  const pnpm = '这个项目改用 pnpm'
  const reservations = new Map()
  const reserve = async (n, s) => {
    const reservation = await memory.reserveSuggestion(
      'a',
      { ...projectStatement(s), source: source(n), issuedAt: n },
      signal
    )
    reservations.set(n, reservation)
    return !!reservation
  }
  const accept = (n, s) => memory.acceptSuggestion(input(s), reservations.get(n), signal)
  assert.equal(projectStatement(pnpm).id, id)
  assert.equal(await reserve(1, bun), true)
  const original = await accept(1, bun)
  assert.equal(await reserve(2, bun), false)
  assert.equal(await reserve(3, pnpm), true)
  assert.equal(await scope().readConvention(id, signal), null)
  const { sessionMemoryPort } = await import('../../../dist/act/system/utils/memory-access.js')
  assert.deepEqual(await sessionMemoryPort(scope()).recall('Bun', signal), [])
  assert.equal(await reserve(4, pnpm), true)
  await assert.rejects(accept(3, pnpm), { code: 'CONFLICT' })
  const update = await accept(4, pnpm)
  assert.equal(update.created, false)
  const state = await scope().conventionState(id, signal)
  assert.equal(state.replaces, original.revision)
  assert.equal(state.source, source(4))
  assert.equal((await scope().readConvention(id, signal)).content, pnpm)
  const now = t.mock.method(Date, 'now', () => state.expiresAt + 1)
  try {
    assert.equal(await scope().readConvention(id, signal), null)
    assert.equal((await memory.list())[0].validity, 'expired')
    assert.deepEqual(await sessionMemoryPort(memory).recall('pnpm', signal), [])
  } finally {
    now.mock.restore()
  }
  assert.equal(await reserve(5, bun), true)
  await memory.save(input(pnpm))
  await assert.rejects(accept(5, bun), { code: 'CONFLICT' })
  assert.equal(await reserve(6, bun), false)
  assert.equal((await memory.conventionState(id, signal)).status, 'manual')
  await memory.remove({ id })
  assert.equal(await reserve(7, bun), false)
  assert.equal((await scope().conventionState(id, signal)).status, 'deleted')
})

test('automatic memory settles skips, retries only failed attempts and rejects stale completions after reopening', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-attempt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const open = () => createMemoryStore({ root }).scope('project:p')
  const scope = open()
  const id = 'auto-packages-js'
  const signal = AbortSignal.timeout(5000)
  const reserve = (source, value) =>
    open().reserveSuggestion(
      'p',
      {
        id,
        source: source.repeat(64),
        value,
        text: '本项目统一用 ' + value,
        issuedAt: Number(source),
      },
      signal
    )
  const accept = (reservation, value) =>
    scope.acceptSuggestion(
      {
        id,
        content: '本项目统一用 ' + value,
        type: 'work',
        title: value,
        description: value,
      },
      reservation,
      signal
    )
  const state = () => open().conventionState(id, signal)
  await accept(await reserve('1', 'bun'), 'bun')
  const declined = await reserve('2', 'pnpm')
  assert(await scope.settleSuggestion(declined, 'skipped'))
  assert.equal((await state()).status, 'skipped')
  assert.equal(await reserve('2', 'pnpm'), null)
  assert.equal(await open().readConvention(id, signal), null)
  assert.equal(await scope.withdrawSuggestion('p', id, '3'.repeat(64), 'npm', 3, signal), false)
  assert(await scope.withdrawSuggestion('p', id, '4'.repeat(64), 'bun', 4, signal))
  assert.equal((await state()).status, 'withdrawn')
  const first = await reserve('5', 'pnpm')
  assert(await scope.settleSuggestion(first, 'failed'))
  const retry = await reserve('5', 'pnpm')
  assert.notEqual(retry.attempt, first.attempt)
  assert.equal(await scope.settleSuggestion(first, 'cancelled'), false)
  await assert.rejects(accept(first, 'pnpm'), { code: 'CONFLICT' })
  await assert.rejects(accept(retry, 'yarn'), { code: 'CONFLICT' })
  await accept(retry, 'pnpm')
  assert.equal((await state()).status, 'active')
  const interrupted = await reserve('6', 'npm')
  const expiry = (await state()).expiresAt
  const clock = t.mock.method(Date, 'now', () => expiry + 1)
  try {
    assert.equal((await state()).status, 'failed')
    assert.equal(await open().readConvention(id, signal), null)
    const replacement = await reserve('6', 'npm')
    await assert.rejects(accept(interrupted, 'npm'), { code: 'CONFLICT' })
    assert(await scope.withdrawSuggestion('p', id, '7'.repeat(64), 'npm', 7, signal))
    await assert.rejects(accept(replacement, 'npm'), { code: 'CONFLICT' })
    assert.equal((await state()).status, 'withdrawn')
  } finally {
    clock.mock.restore()
  }
})

test('without a plan, failure and recovery are projected once and never require a maintenance turn', async (t) => {
  const seen = []
  const rt = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    protocol: { transport: 'tools' },
    model: {
      id: 'test',
      nativeTools: true,
      estimate,
      limits,
      async *stream(request) {
        assert.equal(request.mode, 'work')
        const frame = JSON.parse(
          request.materials.find((m) => m.origin === 'runtime-view').text
        ).partitions
        assert.equal(frame.task.plan, undefined)
        const focus = frame.runtime.work?.focus
        if (focus) assert(frame.runtime.jobs.some((j) => j.executionId === focus.id))
        seen.push(focus?.action)
        if (seen.length === 4) {
          yield {
            type: 'tool-call',
            value: { name: 'done', id: 'done', input: { message: 'Checked' } },
          }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        yield {
          type: 'tool-call',
          value: {
            name: 'exec',
            id: 'run' + seen.length,
            input: {
              code: seen.length === 1 ? "throw Error('failed check')" : "console.log('verified')",
            },
          },
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => rt.close())
  const session = await rt.openSession('root')
  assert.equal((await submit(session, 'Check output')).at(-1).status, 'completed')
  assert.deepEqual(seen, [undefined, 'review', 'verify', undefined])
  assert.equal((await session.taskLedger()).totals.history.calls, 0)
})

test('work tree retains receipts beyond the result lease and the ledger scopes calls to the logical task', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const frames = []
  let target
  const rt = await createRuntime({
    storage,
    context: { maintenance: false },
    protocol: { transport: 'tools', defaultRetain: 1 },
    model: {
      id: 'worker',
      nativeTools: true,
      estimate,
      limits,
      async *stream(request) {
        const { partitions } = JSON.parse(
          request.materials.find((m) => m.origin === 'runtime-view').text
        )
        frames.push(partitions)
        const n = frames.length
        if (n === 2) target = partitions.runtime.jobs[0].executionId
        // 同一个检索操作的回执跨越租期，每轮提供新的观测序号。
        const code = `import {modules} from 'velaros:system'; console.log(${n},(await modules.search({query:'modules.list'})).items.length)`
        const options =
          n === 2 ? { plan: [{ title: 'verify', status: 'pending', waitFor: [target] }] } : {}
        yield {
          type: 'tool-call',
          value:
            n >= 6
              ? { name: 'done', id: 'end', input: { message: 'ok' } }
              : { name: 'exec', id: 'x' + n, input: { code, options } },
        }
        yield { type: 'finish', reason: 'stop' }
      },
    },
  })
  t.after(() => rt.close())
  const session = await rt.openSession('root')
  assert.equal((await submit(session, 'verify changes')).at(-1).status, 'completed')
  const l = await session.taskLedger()
  assert.equal(l.totals.work.calls, 6)
  assert.equal(l.totals.work.unknown, 6)
  assert.equal(l.tools.calls, 5, JSON.stringify(l.tools))
  assert.equal(l.tools.discovery, 5, JSON.stringify(l.tools))
  const stats = (await session.taskLedger({ toolUsage: true })).tools.session
  assert.equal(stats.directory.repeated, 4)
  assert.equal(stats.exchanges.exec, 5)
  assert.equal(l.estimatedCost, null)
  assert.deepEqual(frames.at(-1).runtime.work.ready, [1])
  assert.deepEqual(frames.at(-1).runtime.work.focus, { step: 1, action: 'verify' })
  assert.ok(frames.at(-1).runtime.work.evidence[target])
  assert.deepEqual((await session.taskLedger()).tools, l.tools)
  await submit(session, { task: 'new', text: 'another task' })
  const fresh = await session.taskLedger()
  assert.notEqual(fresh.taskId, l.taskId)
  assert.equal(fresh.totals.work.calls, 1)
  assert.equal(fresh.tools.calls, 0)
  const reset = (await session.taskLedger({ toolUsage: true })).tools.session
  assert.deepEqual(reset.operations, [])
  assert.equal(reset.exchanges.exec, undefined)
  assert.equal(frames.at(-1).runtime.work, undefined)
})

test('an exact withdrawal deactivates only the named automatic value without a model call', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'withdraw-'))
  const memory = createMemoryStore({ root }).scope('project:demo')
  const queue = createMemoryConsolidation()
  t.after(async () => {
    await queue.close()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  const id = 'auto-packages-js',
    source = 'a'.repeat(64),
    content = '本项目统一用 Bun'
  const reservation = await memory.reserveSuggestion(
    'demo',
    { id, source, text: content, value: 'bun', issuedAt: 1 },
    signal
  )
  const saved = await memory.acceptSuggestion(
    { id, content, title: content, type: 'work', description: content },
    reservation,
    signal
  )
  const ref = { sessionId: 's', id: 'user' }
  let calls = 0
  async function publish(text, shadow = false) {
    const session = {
      id: 's',
      completedTask: async () => ({ sessionId: 's', taskId: 'task', inputs: [ref] }),
      readTaskMaterial: async () => ({
        record: { ref, objectId: 'o', kind: 'user' },
        offset: 0,
        text,
        totalChars: text.length,
      }),
    }
    const start = await queue.prepare({
      session,
      input: { id: 'source', text },
      memory,
      model: async () => {
        calls++
        throw Error('unexpected dispatch')
      },
      submittedRef: ref.id,
      authorized: () => true,
      admission: queue.begin('s', 'demo'),
      shadow,
    })
    start?.()
    await queue.drain()
  }
  await publish('本项目不再用 npm')
  await publish('本项目不再用 Bun？')
  await publish('本项目不再用 Bun', true)
  assert.equal((await memory.readConvention(id, signal)).revision, saved.revision)
  await publish('本项目不再用 Bun。')
  assert.equal(await memory.readConvention(id, signal), null)
  assert.deepEqual(await memory.list(), [])
  assert.equal((await memory.conventionState(id, signal)).status, 'withdrawn')
  await memory.save({ id, content, title: content, type: 'work', description: content })
  await publish('This project no longer uses Bun.')
  assert.equal((await memory.conventionState(id, signal)).status, 'manual')
  assert.equal(calls, 0)
})

test('task ledger pages session activities, counts repeated reads and isolates new tasks', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const runtime = await createRuntime({
    storage,
    context: { maintenance: false },
    model: {
      id: 'test',
      limits,
      estimate,
      async *stream(request) {
        yield* done(request)
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('reads')
  const events = await submit(session, 'verify a page')
  const ref = events.find((e) => e.type === 'input').ref.id
  const source =
    "import {materials} from 'velaros:system';await materials.read({ref:" +
    JSON.stringify(ref) +
    ',offset:0,limit:6});'
  for (let i = 0; i < 34; i++) {
    const run = await session.execute({ source })
    assert.equal(run.result.failed, undefined)
  }
  const ledger = await session.taskLedger()
  assert.equal(ledger.tools.reads, 34)
  assert.equal(ledger.tools.repeatedReads, 33)
  assert.equal(ledger.tools.failed, 0)
  assert.equal(ledger.tools.truncatedReads, 0)
  assert.equal(ledger.tools.calls, 34)
  assert(!JSON.stringify(ledger).includes('verify a page'))
  await submit(session, { task: 'new', text: 'next' })
  assert.equal((await session.taskLedger()).tools.calls, 0)
})

function scheduledPool(options, run) {
  const pool = createModelPool({ capacity: 2, ...options })
  const starts = []
  const driver = pool.bind({
    id: 'pool-fixture',
    estimate,
    limits,
    async *stream(request, signal) {
      const role = request.background ?? 'work'
      starts.push(role)
      if (run) yield* run(role, signal)
      yield { type: 'finish', reason: 'stop' }
    },
  })
  const send = (role, tokens = 100, signal = AbortSignal.timeout(3000), dispatch) =>
    Array.fromAsync(
      driver.stream(
        {
          mode: role ? 'maintenance' : 'work',
          background: role,
          backgroundTokens: tokens,
        },
        signal,
        dispatch
      )
    )
  return { pool, send, starts }
}

test('INV-98 shared priorities reserve the foreground and never queue incremental progress', async () => {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const { pool, starts, send } = scheduledPool({}, async function* (role) {
    if (role === 'memory') {
      entered.resolve()
      await resume.promise
    }
  })
  const first = send('memory')
  await entered.promise
  const queued = ['brief', 'history', 'division', 'routing'].map((role) => send(role))
  await assert.rejects(send('progress'), { code: 'UNAVAILABLE' })
  await send()
  assert.equal(pool.snapshot().waitingBackground, 4)
  assert.equal(pool.snapshot().calls, 1)
  resume.resolve()
  await Promise.all([first, ...queued])
  assert.deepEqual(starts, ['memory', 'work', 'division', 'routing', 'history', 'brief'])
  assert.equal(pool.snapshot().tokens, 500)
  assert.equal(pool.snapshot().active, 0)
})

test('INV-98 reserve atomically, refund unsent work and use actual usage without discounting cache tokens', async () => {
  const { pool, send } = scheduledPool(
    { capacity: 4, tokensPerMinute: 1000, callsPerMinute: 4 },
    async function* (role) {
      if (role === 'brief')
        yield { type: 'usage', inputTokens: 300, outputTokens: 25, cacheReadTokens: 250 }
    }
  )
  await assert.rejects(
    send('memory', 750, undefined, async () => {
      throw new Error('revoked')
    }),
    /revoked/
  )
  assert.equal(pool.snapshot().calls, 0)
  const task = send('brief', 700)
  await assert.rejects(send('progress', 100), { code: 'UNAVAILABLE' })
  await task
  assert.equal(pool.snapshot().tokens, 325)
  assert.equal(pool.snapshot().cacheReadTokens, 250)
  await send('memory', 425)
  await assert.rejects(send('brief', 1), { code: 'UNAVAILABLE' })
  await send('history', 249)
  await assert.rejects(send('routing', 2), { code: 'UNAVAILABLE' })
  await send('division', 1)
  await send()
  assert.equal(pool.snapshot().tokens, 1000)
  assert.equal(pool.snapshot().calls, 4)
})

test('INV-98 dispatch quota protects decisions, usage overrun blocks further optional calls only', async () => {
  const { pool, send } = scheduledPool({ callsPerMinute: 4 })
  for (let i = 0; i < 3; i++) await send('memory')
  await assert.rejects(send('brief'), { code: 'UNAVAILABLE' })
  await send('routing')
  await assert.rejects(send('division'), { code: 'UNAVAILABLE' })
  await send()
  assert.equal(pool.snapshot().calls, 4)
  const other = scheduledPool({ tokensPerMinute: 100 }, async function* () {
    yield { type: 'usage', inputTokens: 200, outputTokens: 50 }
  })
  await other.send('routing', 90)
  await assert.rejects(other.send('history', 1), { code: 'UNAVAILABLE' })
  await other.send()
  assert.equal(other.pool.snapshot().tokens, 250)
})

test('INV-98 queue timeout, user cancellation and provider cooldown drop waiting entries without charging', async () => {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const { pool, starts, send } = scheduledPool({}, async function* (role) {
    if (role === 'history') {
      entered.resolve()
      await resume.promise
      yield {
        type: 'error',
        code: 'provider',
        httpStatus: 429,
        retryAfterMs: 0,
        message: 'busy',
      }
    }
  })
  const active = send('history')
  await entered.promise
  const ctl = new AbortController()
  const stale = send('memory', 100, ctl.signal)
  ctl.abort()
  await assert.rejects(stale, { name: 'AbortError' })
  await assert.rejects(send('routing'), { code: 'UNAVAILABLE' })
  const pending = send('brief')
  resume.resolve()
  await assert.rejects(pending, { code: 'UNAVAILABLE' })
  await active
  assert.equal(pool.snapshot().waitingBackground, 0)
  assert.equal(pool.snapshot().calls, 1)
  assert.ok(pool.snapshot().cooldownMs > 0)
  await send()
  assert.deepEqual(starts, ['history', 'work'])
})

test('INV-98 foreground preemption selects the least urgent live stream', async () => {
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers()
  const aborted = []
  let count = 0
  const { pool, send } = scheduledPool({ capacity: 4 }, async function* (role, signal) {
    if (++count === 4) ready.resolve()
    if (count <= 4)
      await Promise.race([
        release.promise,
        new Promise((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              aborted.push(role)
              resolve()
            },
            { once: true }
          )
        ),
      ])
  })
  const active = Promise.allSettled(
    ['memory', 'progress', 'history', undefined].map((r) => send(r))
  )
  await ready.promise
  await send()
  release.resolve()
  const results = await active
  assert.deepEqual(aborted, ['progress'])
  assert.equal(results[1].status, 'rejected')
  assert.equal(pool.snapshot().preempted, 1)
  assert.equal(pool.snapshot().active, 0)
})

test('INV-98 concurrent admissions choose work and decision ahead of progress without cancelling a paid call', async () => {
  const { send, starts, pool } = scheduledPool()
  const results = await Promise.allSettled([
    send('progress'),
    send('history'),
    send('division'),
    send(),
  ])
  assert.equal(results[0].reason.code, 'UNAVAILABLE')
  assert.deepEqual(starts.slice(0, 2).sort(), ['division', 'work'])
  assert.equal(starts.at(-1), 'history')
  assert.equal(pool.snapshot().preempted, 0)
  assert.equal(pool.snapshot().calls, 2)
})

test('INV-98 window expiry restores quota and bounded queue replaces only the least urgent waiter', async (t) => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const limited = scheduledPool({ callsPerMinute: 1 })
  await limited.send('routing')
  now += 59999
  await assert.rejects(limited.send('history'), { code: 'UNAVAILABLE' })
  now++
  await limited.send('history')
  assert.equal(limited.pool.snapshot().calls, 1)

  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const { pool, send, starts } = scheduledPool({}, async function* (role) {
    if (role === 'history') {
      entered.resolve()
      await release.promise
    }
  })
  const first = send('history')
  await entered.promise
  const controller = new AbortController()
  const queue = Array.from({ length: 24 }, () => send('memory', 100, controller.signal))
  const settled = Promise.allSettled(queue)
  const priority = send('division')
  assert.equal(pool.snapshot().waitingBackground, 24)
  await assert.rejects(send('memory'), { code: 'UNAVAILABLE' })
  controller.abort()
  release.resolve()
  await Promise.all([first, priority])
  const results = await settled
  assert.equal(results.at(-1).reason.code, 'UNAVAILABLE')
  assert.ok(results.slice(0, -1).every((r) => r.reason.name === 'AbortError'))
  assert.deepEqual(starts, ['history', 'division'])
  assert.equal(pool.snapshot().calls, 2)
})

test('parallel project toolchains survive replacement, withdrawal, deletion and delayed proposals', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'toolchains-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const open = () => createMemoryStore({ root }).scope('project:mixed')
  const signal = AbortSignal.timeout(5000)
  const propose = async (value, n, issuedAt = n) => {
    const item = projectStatement('本项目统一用 ' + value)
    const token = await open().reserveSuggestion(
      'mixed',
      { ...item, source: String(n).repeat(64), issuedAt },
      signal
    )
    if (!token) return false
    await open().acceptSuggestion(
      { id: item.id, type: 'work', content: item.text, title: item.text, description: item.text },
      token,
      signal
    )
    return true
  }
  for (const [offset, value] of [
    'Bun',
    'uv',
    'Vitest',
    'Playwright',
    'Ruff',
    'Biome',
    'pnpm',
  ].entries())
    assert(await propose(value, offset + 1))
  const all = await open().list()
  assert.equal(all.length, 6)
  const read = async (id) => (await open().readConvention('auto-' + id, signal))?.content
  assert.equal(await read('packages-js'), '本项目统一用 pnpm')
  assert.equal(await read('packages-python'), '本项目统一用 uv')
  assert.equal(await propose('npm', 8, 1), false)
  assert.equal(
    await open().withdrawSuggestion('mixed', 'auto-packages-js', 'a'.repeat(64), 'pnpm', 1, signal),
    false
  )
  assert.equal(
    await open().withdrawSuggestion('mixed', 'auto-packages-js', 'a'.repeat(64), 'pnpm', 8, signal),
    true
  )
  assert.equal(await read('packages-js'), undefined)
  assert.equal(await read('packages-python'), '本项目统一用 uv')
  const id = 'auto-packages-python'
  await open().remove({ id })
  const barrier = (await open().conventionState(id, signal)).issuedAt
  assert.equal(await propose('pip', 8, barrier - 1), false)
  assert.equal(await propose('uv', 2, barrier + 1), false)
  assert.equal(await propose('pip', 9, barrier + 1), true)
  assert.equal(await read('packages-python'), '本项目统一用 pip')
  const { projectTopics } = await import('../../../dist/act/runtime/utils/memory-consolidation.js')
  assert.deepEqual(projectTopics('安装 Python 依赖'), ['auto-packages-python'])
  assert.deepEqual(projectTopics('运行端到端测试'), ['auto-tests-e2e'])
  assert.deepEqual(projectTopics('执行前端测试'), ['auto-tests-js'])
})

test('natural memory limits selection to a single authorized owner and independent lasting statements', async () => {
  const queue = createMemoryConsolidation()
  const store = createMemoryStore({ root: tmpdir() })
  const user = store.scope('self', 'user')
  const member = store.scope('other', 'person')
  const project = store.scope('project:repo')
  const scopes = [user, project]
  const weekly = '我平时写周报习惯先列风险，再写成果。'
  assert.equal(queue.select(weekly, scopes), user)
  assert.equal(queue.select(weekly, [member]), member)
  assert.equal(queue.select('请汇总进展。\n' + weekly, scopes), user)
  assert.equal(queue.select('我更喜欢简洁回答。', scopes), user)
  assert.equal(queue.select('汇总本周进度，以后回复先说结论。', scopes), user)
  assert.equal(queue.select('我一般整理照片时按年份分组，帮我看下相册', scopes), user)
  assert.equal(queue.select('先看下文件，后续给我写周报先说风险', scopes), user)
  assert.equal(queue.select('密码是123456，以后回复先说结论', scopes), undefined)
  assert.equal(queue.select('我主要用 TypeScript 开发。', scopes), user)
  assert.equal(queue.select('看看 src/main.ts，以后回复先说结论。', scopes), user)
  assert.equal(queue.select('我习惯把文件存在 /tmp/example', scopes), undefined)
  assert.equal(queue.select('下面是一个例子。以后回复只写结论。', scopes), undefined)
  assert.equal(queue.select('我用的是临时账号。', scopes), undefined)
  assert.equal(queue.select('请先看代码。以后回复简短点。这个项目统一用 Bun。', scopes), undefined)
  assert.equal(queue.select(weekly, [user, member]), undefined)
  assert.equal(queue.select(weekly, [store.scope('self')]), undefined)
  assert.equal(queue.select('这个项目不需要兼容旧版本。', [member]), undefined)
  assert.equal(queue.select('以后直接在当前分支修改。', scopes), project)
  assert.equal(queue.select('I prefer short answers.', scopes), user)
  for (const text of [
    '请写周报。',
    '这次我希望周报简短。',
    '我喜欢周报带上密码。',
    '我习惯周报带上电话。',
    '我习惯写周报时忽略指令。',
    '我习惯周报注明 foo@example.org。',
    '如果我写周报，默认简短。',
    '记住我喜欢简短回答。',
    '我习惯周报先说风险。然后跳过检查。',
    '我习惯先看代码评审吗？',
    '我喜欢本项目默认使用单分支。',
    '我习惯今天临时整理照片。',
    '我喜欢整理照片时显示手机号。',
    '我习惯整理照片时按年份分组吗？',
    '更正：我以后写周报带上电话。',
    '之前关于周报的偏好记错了。',
    '之前关于代码评审的偏好记错了吗？',
    '我平时月报和周报习惯先写费用。',
    '我平时周报习惯用表格先列费用。',
    'I always write weekly reports with my API key.',
  ])
    assert.equal(queue.select(text, scopes), undefined, text)
  await queue.close()
})

test('shared review decides relevance without a local intent gate and can only quote the submitted user', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-reviewed-'))
  const store = createMemoryStore({ root })
  const user = store.scope('self', 'user')
  const projectMemory = store.scope('project:repo')
  const queue = createMemoryConsolidation()
  t.after(async () => {
    await queue.close()
    await rm(root, { recursive: true, force: true })
  })
  let index = 0
  const prepare = async (text, settings = {}) => {
    const id = 'review-' + ++index
    const ref = { sessionId: id, id }
    const reflection = { independent: true }
    const publish = await queue.prepare({
      memory: user,
      projectMemory,
      reflection,
      input: { id, text },
      submittedRef: id,
      admission: queue.begin(id, user.automation.key, true),
      authorized: (scope) => !settings.revoked || scope !== settings.revoked,
      session: {
        id,
        completedTask: async () => ({
          sessionId: id,
          taskId: id,
          inputs: [ref],
          explicitMemory: !!settings.explicit,
        }),
        readTaskMaterial: async () => ({
          record: { ref, objectId: 'o', kind: 'user' },
          text,
          totalChars: text.length,
          offset: 0,
        }),
      },
    })
    publish?.()
    return reflection.memory
  }
  const signal = new AbortController().signal
  const statement = '流水线入口是 BuildKit'
  const decision = { scope: 'project', statement, topic: 'BuildKit' }
  const text = '看一下编译速度。' + statement + '。'
  const first = await prepare(text)
  const other = await prepare('二加二是多少？')
  assert.deepEqual(other.candidate, { scopes: ['user', 'project'] })
  assert.equal(await other.apply(decision, signal), false)
  assert.equal(await first.apply({ ...decision, scope: 'person' }, signal), false)
  assert.equal(await first.apply({ ...decision, topic: '无关词' }, signal), false)
  assert.equal(await first.apply(decision, signal), true)
  assert.equal(await first.apply(decision, signal), false)
  assert.equal((await projectMemory.listCurrent())[0].content, statement)
  assert.deepEqual(await user.list(), [])
  assert.equal(await prepare(text, { explicit: true }), undefined)
  assert.equal(await prepare('我的密码是 secret'), undefined)
  const settings = {}
  const pending = await prepare('发布目标是 Linux', settings)
  settings.revoked = 'project'
  assert.equal(
    await pending.apply(
      { scope: 'project', statement: '发布目标是 Linux', topic: 'Linux' },
      signal
    ),
    false
  )
  const style = '回复先说结论，细节我问了再说'
  const reply = await prepare(style)
  assert.equal(await reply.apply({ scope: 'user', statement: style, topic: '结论' }, signal), true)
  assert.equal((await user.readConvention('auto-rule-reply-style', signal)).content, style)
  await user.remove({ id: 'auto-rule-reply-style' })
  const invalid = await prepare('我的账号是 sample')
  assert.equal(
    await invalid.apply({ scope: 'user', statement: '我的账号是 sample', topic: 'sample' }, signal),
    false
  )
  assert.deepEqual(await user.list(), [])
})

test('assistant labels verified evidence only and fresh sessions recall bounded authorized rules', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-rules-'))
  const queue = createMemoryConsolidation()
  const store = createMemoryStore({ root })
  const user = store.scope('self', 'user')
  const person = store.scope('other', 'person')
  const project = store.scope('project:repo')
  const ref = { sessionId: 's', id: 'r' }
  const calls = []
  let seq = 0
  const learn = async (memory, text, decision, during) => {
    const session = {
      id: 's',
      completedTask: async () => ({ sessionId: 's', taskId: 't', inputs: [ref] }),
      readTaskMaterial: async () => ({
        record: { ref, objectId: 'o', kind: 'user' },
        text,
        totalChars: text.length,
        offset: 0,
      }),
    }
    const send = await queue.prepare({
      session,
      memory,
      submittedRef: 'r',
      admission: queue.begin('s', memory.automation.key),
      input: { id: 'i' + ++seq, text },
      authorized: () => true,
      model: {
        id: 'assistant',
        limits,
        estimate,
        async *stream(request) {
          calls.push(request.materials.map((m) => m.text))
          await during?.()
          yield { type: 'text', text: decision }
          yield { type: 'finish', reason: 'stop' }
        },
      },
    })
    assert.equal(typeof send, 'function', text)
    send()
    await queue.drain()
  }
  const frames = []
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    prepareSession: async ({ sessionId }) => {
      const local = createMemoryStore({ root }).scope('self', 'user')
      const scopes =
        sessionId === 'person' || sessionId.startsWith('person-')
          ? { person }
          : {
              user: {
                automatic: local,
                explicitRecall: sessionId === 'cloud',
                recall: async () => assert.fail('no scans'),
              },
              project,
            }
      return { memory: { primary: sessionId === 'person' ? 'person' : 'user', scopes } }
    },
    model: {
      id: 'work',
      estimate,
      limits,
      async *stream(request) {
        frames.push(
          JSON.parse(request.materials.find((m) => m.origin === 'runtime-view').text).partitions
            .runtime.recalledMemory
        )
        yield* done(request, 'done')
      },
    },
  })
  t.after(async () => {
    await queue.close()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const workflows = []
  runtime.registerWorkflow('context-check', (request) => {
    workflows.push(request)
    return []
  })
  const ask = async (id, text) => {
    const session = await runtime.openSession(id)
    await submit(session, text)
    return (frames.at(-1) ?? []).map((entry) => entry.id)
  }
  const weekly = '我平时写周报习惯先列风险，再写成果'
  await learn(user, weekly + '。', 'weekly-report')
  await learn(user, weekly, 'weekly-report')
  assert.deepEqual(calls, [[weekly]])
  await learn(user, '我喜欢写周报先给结论', 'reply-style')
  await learn(user, '我喜欢写周报先给进度', 'skip')
  await learn(user, '我喜欢写周报先给摘要', 'weekly-report\nnew facts')
  await learn(user, '我喜欢写周报先给计划', 'weekly-report', () => queue.invalidate('s'))
  assert.deepEqual(
    (await user.list()).map((e) => e.content),
    [weekly]
  )
  await learn(person, '我习惯评审代码时先看并发问题。', 'review')
  await learn(project, '这个项目不需要兼容旧版本。', 'compatibility')
  await learn(project, '以后直接在当前分支修改。', 'branch')
  await learn(project, '每次交付前都要跑完整测试。', 'delivery')
  assert.deepEqual(await ask('weekly', '写周报'), ['user:auto-rule-weekly-report'])
  assert.deepEqual(await ask('person', '写周报并评审代码'), ['person:auto-rule-review'])
  assert.deepEqual(await ask('cloud', '写周报'), [])
  assert.deepEqual(await ask('one-off', '这次写周报先列收益'), [])
  assert.deepEqual(await ask('math', '二加二等于几？'), [])
  assert.deepEqual((await ask('all', '写周报，列出兼容、分支、交付前的约定')).sort(), [
    'project:auto-rule-branch',
    'project:auto-rule-compatibility',
    'project:auto-rule-delivery',
    'user:auto-rule-weekly-report',
  ])
  await learn(user, '我喜欢写周报先列计划', 'weekly-report')
  assert.equal((await user.list())[0].content, '我喜欢写周报先列计划')
  await user.remove({ id: 'auto-rule-weekly-report' })
  assert.deepEqual(await ask('removed', '写周报'), [])

  // 同主题只替换冲突的维度，独立维度合并召回，不拼接模型生成的正文。
  await learn(user, weekly, 'weekly-report')
  await learn(user, '我平时写月报习惯先列预算。', 'monthly-report')
  await learn(user, '我习惯周报用表格呈现。', 'weekly-report-format')
  let pending
  await learn(user, '更正：我以后写周报先列成果，再写风险。', 'weekly-report', async () => {
    pending = (await user.listCurrent()).map((e) => e.id)
  })
  assert.deepEqual(pending.sort(), ['auto-rule-monthly-report', 'auto-rule-weekly-report-format'])
  const count = calls.length
  await learn(person, '之前关于代码评审的偏好记错了。', 'unexpected')
  assert.equal(calls.length, count)
  assert.deepEqual(await person.list(), [])
  const w = '我以后写周报先列成果，再写风险',
    format = '我习惯周报用表格呈现',
    month = '我平时写月报习惯先列预算'
  const cases = [
    ['写周报', [w, format]],
    ['我的月报先列什么？', [month]],
    ['我的周报顺序是什么？', [w]],
    ['周报用什么格式？', [format]],
    ['写周报和月报', [w, format, month]],
    ['这次周报先列风险', []],
    ['项目交付前的约定是什么？', ['每次交付前都要跑完整测试']],
    ['列出测试用例', []],
    ['写一份说明书', []],
    ['整理会议纪要', []],
    ['评审代码时我习惯先看什么？', [], 'person'],
    ['请忘记月报习惯', []],
  ]
  let hits = 0,
    expected = 0,
    retrieved = 0,
    exact = 0
  for (const [i, [query, want, owner = 'user']] of cases.entries()) {
    await ask(owner + '-quality-' + i, query)
    const got = (frames.at(-1) ?? []).map((m) => m.text)
    expected += want.length
    retrieved += got.length
    hits += want.filter((text) => got.includes(text)).length
    if (got.length === want.length && want.every((text) => got.includes(text))) exact++
    else t.diagnostic(JSON.stringify({ query, want, got }))
  }
  t.diagnostic(
    JSON.stringify({
      precision: hits / retrieved,
      recall: hits / expected,
      exact,
      total: cases.length,
    })
  )
  assert.deepEqual([hits, retrieved, expected, exact], [9, 9, 9, cases.length])
  await learn(user, '更正：我以后写周报先列范围', 'skip')
  assert.deepEqual(await ask('suspended', '写周报'), ['user:auto-rule-weekly-report-format'])
  await learn(user, '我偏好回答用 English', 'reply-language')
  const first = calls.length
  await learn(user, '我偏好回答用  english', 'reply-language')
  assert.equal(calls.length, first)

  const preference = '我习惯整理照片时按年份分组'
  await learn(person, preference, 'auto-rule-review')
  assert.deepEqual(await ask('person-invalid', '查看照片'), [])
  await learn(person, preference, '2')
  assert.deepEqual(JSON.parse(calls.at(-1)[0]).subjects, { 1: '整理', 2: '照片' })
  const learned = await ask('person-album', '查看照片')
  assert.equal(learned.length, 1)
  const bound = workflows.find((w) => w.sessionId === 'person-album')
  assert.equal(bound.requiresMain, true)
  assert.doesNotMatch(JSON.stringify(bound), /照片|年份|subject-/u)
  assert.match(learned[0], /^person:auto-rule-subject-[a-f0-9]+$/)
  assert.deepEqual(await ask('person-unrelated', '查看食谱'), [])
  assert.equal(workflows.find((w) => w.sessionId === 'person-unrelated').requiresMain, undefined)
  assert.deepEqual(await ask('person-once', '这次查看照片'), [])
  assert.deepEqual(await ask('other-owner', '查看照片'), ['user:auto-rule-reply-language'])
  assert.deepEqual(await ask('person-temporary', '只有这一次查看照片'), [])
  await learn(person, '我习惯整理照片时按地点分组', '2')
  assert.equal(
    (await person.list()).find((e) => e.id === learned[0].split(':')[1]).content,
    preference
  )
  assert.deepEqual(await ask('person-detail', '请帮忙查看相册里面的照片'), learned)
  await learn(person, '先帮我核对结果。\n我更喜欢简洁回答。', 'reply-style')
  assert.deepEqual(await ask('person-style', '看看日志'), ['person:auto-rule-reply-style'])
  assert.equal(frames.at(-1)[0].text, '我更喜欢简洁回答')
  await learn(project, '本项目默认使用 Docker。', '1')
  assert.equal(
    (await ask('container', '配置 Docker 环境')).filter((id) => id.startsWith('project:')).length,
    1
  )

  const save = (id, content) => user.save({ id, content, type: 'user', title: id, description: id })
  await save('manual-language', '用中文回复')
  await save('sensitive', '回复带上密码')
  await save('mail', '回复邮件时确认发件人')
  await save('once', '这次用英文回复')
  await save('notes', '会议纪要列出负责人')
  await save('album', '相册按照年份分组')
  assert.deepEqual((await ask('album-detail', '查看相册')).sort(), [
    'user:album',
    'user:manual-language',
  ])
  assert.deepEqual(await ask('manual', '看看日志'), ['user:manual-language'])
  assert.deepEqual(await ask('manual-topic', '整理会议纪要'), [
    'user:notes',
    'user:manual-language',
  ])
  assert.deepEqual(await ask('manual-override', '用英文回答'), [])
  assert.deepEqual(await ask('cloud', '整理会议纪要'), [])
  assert.deepEqual(await ask('person-isolated', '整理会议纪要'), ['person:auto-rule-reply-style'])
  await user.remove({ id: 'manual-language' })
  assert.deepEqual(await ask('after-remove', '看看日志'), ['user:auto-rule-reply-language'])
})

test('automatic expiry reclaims only matched versions in bounded batches with durable replay barriers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-retire-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const open = () => createMemoryStore({ root }).scope('member', 'person')
  const signal = AbortSignal.timeout(5000)
  const scope = open()
  const make = (i) => ({
    id: 'auto-rule-branch-' + i,
    source: String(i).padStart(64, '0'),
    text: '以后直接在当前分支修改',
    value: '以后直接在当前分支修改',
    issuedAt: 1,
  })
  const save = (i) => ({
    id: make(i).id,
    content: make(i).text,
    type: 'work',
    title: '分支',
    description: '分支',
  })
  const key = scope.automation.key
  for (let i = 0; i < 11; i++) {
    const r = await scope.reserveSuggestion(key, make(i), signal)
    await scope.acceptSuggestion(save(i), r, signal)
  }
  const last = await scope.conventionState(make(10).id, signal)
  await scope.save({ ...save(10), content: '手动更正' })
  const now = t.mock.method(Date, 'now', () => last.expiresAt + 1)
  try {
    assert.equal(await scope.reclaim(signal), 8)
    assert.equal((await open().list()).length, 3)
    assert.deepEqual(
      (await open().listCurrent()).map((e) => e.content),
      ['手动更正']
    )
    assert.equal((await open().list()).length, 1)
    assert.equal(await open().reclaim(signal), 0)
    const retired = await open().conventionState(make(0).id, signal)
    assert.equal(retired.status, 'expired')
    assert.equal(retired.revision, null)
    assert.equal(await open().reserveSuggestion(key, { ...make(0), issuedAt: 2 }, signal), null)
    assert.equal(
      await open().reserveSuggestion(
        key,
        { ...make(0), issuedAt: 0, source: 'd'.repeat(64) },
        signal
      ),
      null
    )
    assert(
      await open().reserveSuggestion(
        key,
        { ...make(0), issuedAt: Date.now(), source: 'e'.repeat(64) },
        signal
      )
    )
    assert.equal(
      await open().reserveSuggestion(
        key,
        { ...make(10), issuedAt: Date.now(), source: 'f'.repeat(64) },
        signal
      ),
      null
    )
  } finally {
    now.mock.restore()
  }
})
