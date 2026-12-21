import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { localContextStorage } from '@velaros-ai/context/node'

import { sessionsOperations, VelarSessionsModule } from '../../../dist/sessions/index.js'
import { createCapabilityModule, createMcpModule } from '../../../dist/act/runtime/index.js'
import { createActEventProjector } from '../../../dist/act/runtime/renderer.js'

import { done, marker, modelText, runtimeFrame, turn } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const model = (stream) => ({
  id: 'fixture',
  limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
  estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
  stream,
})
const setup = async (t, options) => {
  const runtime = await createRuntime({
    storage: localContextStorage({ path: ':memory:' }),
    modules: [],
    ...options,
  })
  t.after(() => runtime.close())
  return { runtime, session: await runtime.openSession('root') }
}
const task = (request, source) => turn(request, { execute: { source } })

test('child startup preserves the original failure when durable activity release also fails', async (t) => {
  const storage = localContextStorage({ path: ':memory:' })
  const releaseFailure = Error('durable child release unavailable')
  const put = storage.put.bind(storage)
  let releases = 0
  storage.put = async (id, body) => {
    if (body.includes('"activationId"') && body.includes('"status":"closed"')) {
      releases++
      throw releaseFailure
    }
    return put(id, body)
  }
  const f = await setup(t, {
    storage,
    context: { maintenance: false },
    runner: { run: async () => assert.fail('startup must not execute code') },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: {
        worker: { model: model(() => assert.fail('startup must not call a model')), modules: [] },
      },
    },
  })
  const input = await f.session.context.append({ kind: 'user', body: 'delegate' })
  const parentTaskId = await f.session.view.begin(input.ref)
  const sessionId = 'agent:root/invalid-material'
  // Inject the two independent boundary failures at the real child assembly owner.
  await assert.rejects(
    f.runtime.openChild(
      {
        id: 'invalid-material',
        sessionId,
        parentSessionId: 'root',
        parentTaskId,
        profile: 'worker',
      },
      { materials: [{ sessionId: 'foreign', id: 'unowned' }] },
      new AbortController().signal
    ),
    (error) => {
      assert.equal(error.code, 'UNAVAILABLE')
      assert.equal(error.errors.length, 2)
      assert.equal(error.errors[0].code, 'VALIDATION')
      assert.match(error.errors[0].message, /只能分享父任务/)
      assert.equal(error.errors[1], releaseFailure)
      return true
    }
  )
  assert.equal(releases, 1)
  assert.equal(f.runtime.getSession(sessionId), undefined)
})

test('INV-96 host prepares isolated child instructions and resource environment before the first model call', async (t) => {
  const prepared = []
  const closed = []
  const frames = []
  let main = 0
  const child = model(async function* (request) {
    frames.push(`${request.instructions}\n${modelText(request)}`)
    yield* done(request, 'prepared child completed')
  })
  const f = await setup(t, {
    instructions: 'PARENT_PRIVATE_CONTEXT',
    prepareSession: async (request, signal) => {
      if (request.parentSessionId === null) return {}
      signal.throwIfAborted()
      prepared.push({ sessionId: request.sessionId, profile: request.profile, task: request.task })
      return {
        instructions: 'CHILD_PERSON_CONTEXT',
        environment: () => ({ childBrowser: 'isolated-external-browser' }),
        close: async () => {
          closed.push(request.sessionId)
        },
      }
    },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: { member: { model: child, modules: [], instructions: 'GENERIC_PROFILE_CONTEXT' } },
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';const job=await start({task:'specific child task',profile:'member'});await wait({id:job.id});"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request, 'parent complete')
    }),
  })
  for await (const event of f.session.submit('run prepared child')) {
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  }
  assert.equal(prepared.length, 1)
  assert.equal(prepared[0].task, 'specific child task')
  assert.equal(prepared[0].profile, 'member')
  assert(frames.length > 0)
  assert(frames.every((frame) => frame.includes('CHILD_PERSON_CONTEXT')))
  assert(
    frames.every(
      (frame) =>
        !frame.includes('PARENT_PRIVATE_CONTEXT') && !frame.includes('GENERIC_PROFILE_CONTEXT')
    )
  )
  assert(frames.some((frame) => frame.includes('isolated-external-browser')))
  await f.runtime.close()
  assert.deepEqual(closed, [prepared[0].sessionId])
})

test('INV-96 cancelling a child during host preparation releases its returned resources before any model call', async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let closed = 0
  let childCalls = 0
  let main = 0
  const child = model(async function* (request) {
    childCalls++
    yield* done(request, 'unexpected child call')
  })
  const f = await setup(t, {
    prepareSession: async (request) => {
      if (request.parentSessionId === null) return {}
      entered.resolve()
      await release.promise
      return {
        close: async () => {
          closed++
        },
      }
    },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: { member: { model: child, modules: [] } },
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';const job=await start({task:'prepare then cancel',profile:'member'});await wait({id:job.id});"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request, 'parent complete')
    }),
  })
  const running = (async () => {
    for await (const event of f.session.submit('start cancellable preparation')) void event
  })()
  await entered.promise
  const cancelling = f.session.cancel()
  release.resolve()
  await cancelling
  await running
  await f.runtime.close()
  assert.equal(childCalls, 0)
  assert.equal(closed, 1)
})

test('immediate child guidance reaches the same real runtime run before completion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'child-guidance-'))
  const path = join(root, 'state.sqlite')
  t.after(() => rm(root, { recursive: true, force: true }))
  const requests = []
  const entered = Promise.withResolvers()
  let finishResponse
  const guided = new Promise((resolve) => {
    finishResponse = resolve
  })
  let main = 0
  const child = model(async function* (request, signal) {
    const text = modelText(request)
    requests.push(text)
    entered.resolve()
    if (!text.includes('additional-child-constraint')) {
      await guided
      assert.equal(signal.aborted, false)
      yield* done(request, 'initial response discarded')
      return
    }
    yield* done(request, 'child followed additional constraint')
  })
  const f = await setup(t, {
    storage: localContextStorage({ path }),
    modules: [
      {
        binding: {
          moduleId: 'probe:guidance',
          instanceId: 'gate',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'Test guidance admission barrier',
        operations: {
          waitStarted: {
            summary: 'Wait until the first child model request is in flight',
            input: { type: 'null' },
            output: { type: 'null' },
            effects: 'read',
            run: async () => {
              await entered.promise
              return null
            },
          },
          release: {
            summary: 'Finish the current response after guidance admission',
            input: { type: 'null' },
            output: { type: 'null' },
            effects: 'read',
            run: () => {
              finishResponse()
              return null
            },
          },
        },
      },
    ],
    context: { maintenance: false },
    agents: { concurrency: 1, maxChildren: 1, profiles: { read: { model: child, modules: [] } } },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {waitStarted,release} from 'probe:guidance';import {start,send,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'initial child work',profile:'read'});await waitStarted();await send({id:job.id,input:'additional-child-constraint'});await release();output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request, 'parent complete')
    }),
  })
  const events = []
  for await (const event of f.session.submit('delegate then immediately guide')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert(requests.some((text) => text.includes('additional-child-constraint')))
  const page = await f.runtime.trace('root')
  const branches = page.branches.filter((branch) => branch.kind === 'agent')
  assert.equal(branches.length, 1)
  assert.equal(branches[0].status, 'closed')
  const first = await f.session.trace(events.find((event) => event.type === 'turn').turnId)
  assert.equal(first.agents[0].status, 'completed')
  const query = { sessionId: branches[0].sessionId, fullContent: true }
  const childPage = await f.runtime.trace('root', query)
  const traces = childPage.turns
  assert.equal(traces.length, 2)
  const records = [
    ...new Map(
      traces.flatMap((trace) => trace.records).map((record) => [record.ref.id, record])
    ).values(),
  ]
  const durable = records
    .filter((record) => record.title === 'act:event')
    .map((record) => JSON.parse(record.body))
  const accepted = durable.filter((event) => event.type === 'input' && event.source === 'steer')
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].text, 'additional-child-constraint')
  assert.deepEqual(accepted[0].origin, { kind: 'parent', sessionId: 'root' })
  const applied = durable.filter(
    (event) => event.type === 'input-applied' && event.ref.id === accepted[0].ref.id
  )
  assert.equal(applied.length, 1)
  assert.equal(requests.filter((text) => text.includes('additional-child-constraint')).length, 1)
  assert.equal(applied[0].turnId, traces[1].turnId)
  for (const trace of traces) {
    const originals = trace.records.filter((record) => record.ref.id === accepted[0].ref.id)
    assert.equal(originals.length, 1)
    assert.equal(originals[0].body, accepted[0].text)
  }
  await assert.rejects(f.runtime.trace('other', query), /支线不属于/)
  await f.runtime.close()
  const restored = await createRuntime({
    storage: localContextStorage({ path }),
    modules: [],
    model: child,
  })
  try {
    assert.deepEqual(await restored.trace('root', query), childPage)
    await assert.rejects(restored.trace('other', query), /支线不属于/)
  } finally {
    await restored.close()
  }
})

test('unknown child effects do not block the parent: it keeps writing, completes and can switch tasks', async (t) => {
  let writes = 0
  let childCalls = 0
  let main = 0
  const module = {
    binding: {
      moduleId: 'probe:uncertain',
      instanceId: 'world',
      generation: 1,
      schemaRevision: '1',
    },
    summary: 'world',
    operations: {
      write: {
        summary: 'write',
        input: { type: 'null' },
        output: { type: 'null' },
        effects: 'write',
        run: (_input, call) => {
          writes++
          if (writes === 1) throw Error('reply lost')
          call.recordEffect('committed')
          return null
        },
      },
    },
  }
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      yield task(request, "import {write} from 'probe:uncertain';await write();")
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(request)
  })
  const f = await setup(t, {
    modules: [module],
    context: { maintenance: false },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: { writer: { model: child, modules: ['probe:uncertain'], node: true } },
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {write} from 'probe:uncertain';import {output} from 'velaros';const job=await start({task:'write',profile:'writer'});output(await wait({id:job.id}));await write();"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  const events = []
  for await (const event of f.session.submit('delegate')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  // 子任务那次写入回执丢了，效果不明；父任务照常写自己的，谁都没有自动重放
  assert.equal(writes, 2)
  assert.equal(childCalls, 2)
  const switched = []
  for await (const event of f.session.submit({ task: 'new', text: 'next task' }))
    switched.push(event)
  assert.equal(switched.at(-1).status, 'completed')
  assert.equal(writes, 2)
})

test('an orphaned durable child admission is recovered by the next run without the host', async (t) => {
  const f = await setup(t, {
    context: { maintenance: false },
    model: model(async function* (request) {
      yield* done(request)
    }),
  })
  for await (const event of f.session.submit('initial')) {
    assert.equal(typeof event.type, 'string')
  }
  const taskState = await f.session.view.inspect()
  await f.session.context.append({
    kind: 'audit',
    title: 'act:child:orphan',
    body: JSON.stringify({
      id: 'orphan',
      parentSessionId: 'root',
      parentTaskId: taskState.id,
      sessionId: 'agent:root:orphan',
      profile: 'reader',
      status: 'waiting',
      pending: [{ id: 'stale', runId: 'prior', kind: 'input', message: 'obsolete' }],
    }),
  })
  const finished = []
  for await (const event of f.session.submit('continue')) finished.push(event)
  assert.equal(finished.at(-1).status, 'completed')
  const [recovered] = await f.session.currentChildren()
  assert.equal(recovered.status, 'interrupted')
  assert.deepEqual(recovered.pending, [])
})

test('turn traces summarise the sub-tasks their executions started, with the latest state and answer', async (t) => {
  let main = 0
  const child = model(async function* (request) {
    yield* done(request, '找到三个文件')
  })
  const f = await setup(t, {
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 1, maxChildren: 2 },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'数一数根目录的文件',profile:'read'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request, 'parent complete')
    }),
  })
  const turns = []
  for await (const event of f.session.submit('count the files'))
    if (event.type === 'turn') turns.push(event.turnId)
  const [first, second] = await Promise.all(turns.map((id) => f.session.trace(id)))
  assert.equal(first.agents.length, 1)
  const [agent] = first.agents
  assert.equal(agent.profile, 'read')
  assert.equal(agent.task, '数一数根目录的文件')
  assert.equal(agent.title, undefined)
  assert.equal(agent.status, 'completed')
  assert.match(agent.answer, /找到三个文件/)
  assert.equal(agent.answerTruncated, false)
  assert.equal(agent.error, null)
  assert(Number.isFinite(agent.durationMs) && agent.durationMs >= 0)
  assert.equal(agent.executionId, first.executions[0].executionId)
  assert.match(agent.sessionId, /^agent:root:/)
  // 下一回合没有派发子任务
  assert.deepEqual(second.agents, [])
})

test('a resumed sub-task is summarised per phase: each start or resume shows only its own answer', async (t) => {
  let main = 0
  let childCalls = 0
  const child = model(async function* (request) {
    yield* done(request, ++childCalls === 1 ? '第一段回答' : '第二段回答')
  })
  const f = await setup(t, {
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 1, maxChildren: 1 },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({title:'  初次检查  ',task:'先看一遍',profile:'read'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else if (main === 2) {
        const job = runtimeFrame(request).children[0]
        yield task(
          request,
          `import {resume,wait} from 'velaros:agents';import {output} from 'velaros';const job=await resume({id:${JSON.stringify(job.id)},title:'复查结果',input:'再看一遍'});output(await wait({id:job.id}));`
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request, 'parent complete')
    }),
  })
  const turns = []
  for await (const event of f.session.submit('look twice')) {
    assert.notEqual(event.type, 'error', JSON.stringify(event))
    if (event.type === 'turn') turns.push(event.turnId)
  }
  const [first, second] = await Promise.all(turns.slice(0, 2).map((id) => f.session.trace(id)))
  assert.equal(first.agents.length, 1)
  assert.equal(second.agents.length, 1)
  assert.equal(second.agents[0].id, first.agents[0].id)
  assert.equal(first.agents[0].task, '先看一遍')
  assert.equal(first.agents[0].title, '初次检查')
  assert.equal(first.agents[0].status, 'completed')
  assert.match(first.agents[0].answer, /第一段回答/)
  assert.equal(second.agents[0].task, '再看一遍')
  assert.equal(second.agents[0].title, '复查结果')
  assert.equal(second.agents[0].status, 'completed')
  assert.match(second.agents[0].answer, /第二段回答/)
  assert(Number.isFinite(first.agents[0].durationMs))
  assert(Number.isFinite(second.agents[0].durationMs))
  assert(Number.isFinite(first.agents[0].startedAt))
  assert(Number.isFinite(second.agents[0].startedAt))
  assert(first.agents[0].startedAt >= Date.parse(first.request.createdAt))
  assert(second.agents[0].startedAt >= Date.parse(second.request.createdAt))
  assert(second.agents[0].startedAt >= first.agents[0].startedAt)
  assert.equal((await f.session.trace(turns[0])).agents[0].startedAt, first.agents[0].startedAt)
})

test('INV-31 parent and child run the same ScriptAct loop and charge the shared root budget once per call', async (t) => {
  let main = 0
  let children = 0
  const child = model(async function* (request) {
    children++
    yield* done(request, 'child evidence')
  })
  const f = await setup(t, {
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 2, maxChildren: 3 },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'investigate',profile:'read'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else {
        assert.match(modelText(request), /child-result|completed/)
        yield* done(request, 'parent complete')
      }
    }),
  })
  const events = []
  for await (const e of f.session.submit('investigate')) events.push(e)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert.equal(children, 1)
  assert.equal(main, 2)
  const usage = (await f.session.view.inspect()).usage
  assert.equal(usage.mainCalls, 2)
  assert.equal(usage.contextCalls, 1)
  const totals = (await f.session.taskLedger()).totals
  assert.equal(totals.work.calls, 2)
  assert.equal(totals.agent.calls, 1)
  assert((await f.session.context.search({ query: 'child evidence' })).items.length > 0)
  const first = await f.runtime.trace('root', { limit: 1 })
  assert.equal(first.turns.length, 1)
  assert.equal(first.branches.length, 1)
  assert.equal(first.branches[0].status, 'closed')
  assert.notEqual(first.nextAfter, null)
  const second = await f.runtime.trace('root', { after: first.nextAfter, limit: 1 })
  assert.equal(second.turns.length, 1)
  assert.equal(second.nextAfter, null)
  const branch = await f.runtime.trace('root', { sessionId: first.branches[0].sessionId })
  assert.equal(branch.turns.length, 1)
  assert.match(branch.turns[0].response.body, /child evidence/)
  assert.equal(f.runtime.getSession(first.branches[0].sessionId), undefined)
  await assert.rejects(
    f.runtime.trace('other', { sessionId: first.branches[0].sessionId }),
    /不属于/
  )
  const small = await f.runtime.trace('root', { maxChars: 64 })
  assert.equal(small.turns[0].request.truncated, true)
  const bounded = small.turns[0]
  const bodyChars = [
    bounded.request,
    bounded.response,
    bounded.decision,
    ...bounded.records,
    ...bounded.invocations,
  ].reduce((sum, item) => sum + (item?.body?.length ?? 0), 0)
  const summaryChars = bounded.invocations.reduce(
    (sum, item) => sum + item.summary.input.length + item.summary.output.length,
    0
  )
  const executionChars = bounded.executions.reduce(
    (sum, item) => sum + item.source.length + (item.processOutput?.length ?? 0),
    0
  )
  const observationChars =
    (bounded.observation.registration?.source.length ?? 0) +
    (bounded.observation.run?.source.length ?? 0)
  const agentChars = bounded.agents.reduce(
    (sum, item) => sum + item.task.length + item.answer.length,
    0
  )
  assert.equal(bounded.agents[0].task, 'investigate')
  assert.equal(bodyChars + summaryChars + executionChars + observationChars + agentChars, 64)
})

test('shared material is copied with provenance and caller cannot forge another parent scope', async (t) => {
  let calls = 0
  let childCalls = 0
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      const frame = runtimeFrame(request)
      const file = JSON.parse(frame.goals[0].text).files[0]
      yield task(
        request,
        `import {materials} from 'velaros:system';import {output} from 'velaros';output(await materials.read({ref:${JSON.stringify(file.ref)}}));`
      )
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.match(modelText(request), /shared-secret/)
      yield* done(request)
    }
  })
  const f = await setup(t, {
    agents: {
      profiles: { read: { model: child, modules: [], node: true } },
      concurrency: 1,
      maxChildren: 2,
    },
    model: model(async function* (request) {
      if (++calls === 1) {
        yield task(
          request,
          `import {start,wait} from 'velaros:agents';import {output} from 'velaros';const a=await start({task:'read',profile:'read',materials:[${JSON.stringify(ref)}]});output(await wait({id:a.id}));const b=await start({task:'bad',profile:'read',materials:[{sessionId:'other',id:'fake'}]});output(await wait({id:b.id}));`
        )
        yield { type: 'finish', reason: 'stop' }
      } else {
        assert.match(modelText(request), /只能分享父任务/)
        yield* done(request)
      }
    }),
  })
  const ref = (
    await f.session.context.append({ kind: 'note', title: 'input.txt', body: 'shared-secret' })
  ).ref
  const events = []
  for await (const e of f.session.submit('share')) events.push(e)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert.equal(childCalls, 2)
  const records = (await f.session.context.search({ query: 'act:child-result', limit: 20 })).items
  const reports = await Promise.all(records.map((r) => f.session.context.read(r.ref)))
  assert(reports.some((r) => JSON.parse(r.text).job.status === 'completed'))
  assert(reports.some((r) => JSON.parse(r.text).job.status === 'failed'))
})

test('a child writes through its modules without claiming anything first, like its parent', async (t) => {
  let writes = 0
  let childCalls = 0
  let main = 0
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      yield task(
        request,
        "import {write} from 'probe:world';import {output} from 'velaros';output(await write({}));"
      )
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.doesNotMatch(modelText(request), /PERMISSION|写入范围/)
      yield* done(request)
    }
  })
  const f = await setup(t, {
    modules: [
      {
        binding: {
          moduleId: 'probe:world',
          instanceId: 'world',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'world',
        operations: {
          write: {
            summary: 'write',
            input: { type: 'object' },
            output: { type: 'number' },
            effects: 'write',
            run: (_i, call) => {
              writes++
              call.recordEffect('committed')
              return writes
            },
          },
        },
      },
    ],
    agents: {
      profiles: { read: { model: child, modules: ['probe:world'], node: true } },
      concurrency: 1,
      maxChildren: 2,
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const a=await start({task:'write without claiming a scope'});output(await wait({id:a.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  for await (const event of f.session.submit('inspect')) {
    assert.equal(typeof event.type, 'string')
  }
  assert.equal(writes, 1)
  assert.equal(childCalls, 2)
})

test('child reservations cannot exceed the root model budget', async (t) => {
  let main = 0
  let childCalls = 0
  const child = model(async function* (request) {
    childCalls++
    yield* done(request)
  })
  const f = await setup(t, {
    context: { sources: [], limits: { modelCalls: 2 } },
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 1, maxChildren: 2 },
    model: model(async function* (request) {
      main++
      yield task(
        request,
        "import {start,wait} from 'velaros:agents';const a=await start({task:'one',profile:'read'});await wait({id:a.id});"
      )
      yield { type: 'finish', reason: 'stop' }
    }),
  })
  const events = []
  for await (const e of f.session.submit('bounded')) events.push(e)
  assert.equal(main, 1)
  assert.equal(childCalls, 1)
  assert.equal(events.at(-1).status, 'waiting')
  assert.equal(events.at(-1).pause.kind, 'usage-limit')
  assert.match(events.at(-1).pause.message, /用量已到上限/)
})

test('child budget stops expose the reason, preserve accounting on resume, and clear after recovery', async (t) => {
  let main = 0
  let childCalls = 0
  let childId
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      yield task(request, "import {output} from 'velaros';output('partial work');")
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(request, 'child complete')
  })
  const f = await setup(t, {
    context: { maintenance: false, limits: { modelCalls: 20 } },
    agents: {
      concurrency: 1,
      maxChildren: 1,
      profiles: {
        tight: { model: child, modules: [], budget: { modelCalls: 1 } },
        expanded: { model: child, modules: [], budget: { modelCalls: 4 } },
      },
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'work',profile:'tight'});output(await wait({id:job.id}));"
        )
      } else if (main <= 3) {
        const job = runtimeFrame(request).children[0]
        assert.match(job.error, /用量已到上限/)
        assert.equal(job.delivery.continuation, undefined)
        assert.equal(childCalls, 1)
        if (childId) assert.equal(job.id, childId)
        childId = job.id
        yield task(
          request,
          `import {resume,wait} from 'velaros:agents';import {output} from 'velaros';const job=await resume({id:${JSON.stringify(job.id)},input:'continue',profile:'${main === 2 ? 'tight' : 'expanded'}'});output(await wait({id:job.id}));`
        )
      } else {
        const job = runtimeFrame(request).children[0]
        assert.equal(job.id, childId)
        assert.equal(job.status, 'completed')
        assert.equal(job.error, undefined)
        assert.equal(job.delivery.continuation.operation, 'agents.resume')
        yield* done(request, 'parent complete')
        return
      }
      yield { type: 'finish', reason: 'stop' }
    }),
  })
  const events = []
  for await (const event of f.session.submit('exercise bounded child recovery')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert.equal(childCalls, 2)
  assert.equal(main, 4)
  const usage = (await f.session.view.inspect()).usage
  assert.equal(usage.mainCalls, 4)
  assert.equal(usage.contextCalls, 2)
})

test('renderer distinguishes preview, rejected generation and accepted body; replay is idempotent', () => {
  const p = createActEventProjector()
  let sequence = 0
  const apply = (event) =>
    p.apply({ sessionId: 'a', runId: 'r', sequence: ++sequence, event: { runId: 'r', ...event } })
  apply({ type: 'turn', turnId: 'a' })
  apply({ type: 'text', text: 'unsafe preview' })
  assert.equal(p.snapshot().runs.r.messages.length, 0)
  apply({ type: 'rejected', turnId: 'a', message: 'bad protocol' })
  assert.equal(p.snapshot().runs.r.preview, '')
  apply({ type: 'turn', turnId: 'b' })
  const state = apply({
    type: 'accepted',
    turnId: 'b',
    text: 'ready',
    ref: { sessionId: 'a', id: 'raw' },
  })
  assert.equal(state.runs.r.messages.length, 1)
  assert.throws(
    () =>
      p.apply({
        sessionId: 'other',
        runId: 'r',
        sequence: 99,
        event: { type: 'text', runId: 'r', text: 'foreign' },
      }),
    /混用会话/
  )
  assert.deepEqual(
    p.apply({
      sessionId: 'a',
      runId: 'r',
      sequence: 1,
      event: { type: 'text', runId: 'r', text: 'late' },
    }),
    state
  )
})

test('MCP annotations alone cannot grant observation or bypass write approval', async (t) => {
  let calls = 0
  const connection = {
    connect: async () => {},
    close: async () => {},
    callTool: async () => {
      calls++
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  }
  const module = createMcpModule({
    binding: { moduleId: 'probe:mcp', instanceId: 'mcp', generation: 1, schemaRevision: '1' },
    connection,
    tools: [
      {
        name: 'doWork',
        description: 'remote',
        inputSchema: { type: 'object' },
        annotations: {
          title: null,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
    ],
  })
  const f = await setup(t, { modules: [module] })
  await f.session.context.append({ kind: 'user', body: 'mcp' })
  const observe = () =>
    f.session.observe({ source: "import {doWork} from 'probe:mcp';await doWork({});" })
  if (f.session.executionRunner.observationSupport().available) await observe()
  else await assert.rejects(observe(), { code: 'UNAVAILABLE' })
  const observed = await f.session.execute({
    source: "import {doWork} from 'probe:mcp';await doWork({});",
  })
  assert.equal(observed.checked, true)
  assert.match(observed.result.failed.message, /需要宿主授权/)
  assert.equal(calls, 0)
})

test('an incremental child uses history through the same runtime without configuring advanced search', async (t) => {
  let childCalls = 0
  let main = 0
  const child = model(async function* (request) {
    assert(Array.isArray(request.history))
    if (++childCalls === 1) {
      const ref = runtimeFrame(request).goals[0].record.ref
      yield task(
        request,
        `import {materials} from 'velaros:system';import {output} from 'velaros';output(await materials.read({ref:${JSON.stringify(ref)}}));`
      )
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.match(JSON.stringify(request.history), /incremental target/)
      yield* done(request)
    }
  })
  const f = await setup(t, {
    agents: {
      profiles: { read: { model: child, memory: { recentRecords: 64 }, modules: [] } },
      concurrency: 1,
      maxChildren: 2,
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'incremental target',profile:'read'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else {
        const frame = runtimeFrame(request)
        assert.equal(frame.children[0].status, 'completed')
        yield* done(request)
      }
    }),
  })
  const events = []
  for await (const e of f.session.submit('delegation')) events.push(e)
  assert.equal(childCalls, 2)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
})

test('parent cancellation waits for a child reservation to return before releasing the root lease', {
  timeout: 5000,
}, async (t) => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let childCalls = 0
  const child = model(async function* (request) {
    childCalls++
    yield* done(request)
  })
  const f = await setup(t, {
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 1, maxChildren: 2 },
    model: model(async function* (request) {
      yield task(
        request,
        "import {start,wait} from 'velaros:agents';const job=await start({task:'inspect',profile:'read'});await wait({id:job.id});"
      )
      yield { type: 'finish', reason: 'stop' }
    }),
  })
  const reserve = f.session.view.reserveModel.bind(f.session.view)
  f.session.view.reserveModel = async (...args) => {
    const [role] = args
    await reserve(...args)
    if (role === 'context') {
      entered.resolve()
      await release.promise
    }
  }
  const controller = new AbortController()
  const events = []
  const pending = (async () => {
    for await (const event of f.session.submit('Inspect', controller.signal)) events.push(event)
  })()
  await entered.promise
  controller.abort()
  await new Promise((resolve) => setTimeout(resolve, 50))
  release.resolve()
  await pending
  assert.equal(events.at(-1).status, 'cancelled', JSON.stringify(events))
  const state = await f.session.view.inspect()
  assert.equal(childCalls, 0)
  assert.equal(state.usage.contextCalls, 0)
  assert.equal(state.lease, null)
})

test('child questions interrupt parent wait and replies resume the original script exactly once', {
  timeout: 15000,
}, async (t) => {
  let main = 0
  let childCalls = 0
  let answered = 0
  const child = model(async function* (request) {
    if (++childCalls === 1) {
      yield task(
        request,
        "import {ask} from 'velaros:interaction';import {output} from 'velaros';output(await ask({message:'Which environment?'}));"
      )
      yield { type: 'finish', reason: 'stop' }
    } else {
      assert.match(modelText(request), /staging/)
      answered++
      yield* done(request, 'finished after answer')
    }
  })
  const f = await setup(t, {
    context: { maintenance: false },
    agents: {
      profiles: { read: { model: child, modules: [], node: true } },
      concurrency: 1,
      maxChildren: 1,
    },
    model: model(async function* (request) {
      main++
      if (main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'ask before proceeding',profile:'read'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else if (main === 2) {
        const job = runtimeFrame(request).children[0]
        assert.equal(job.status, 'waiting')
        assert.equal(job.pending[0].message, 'Which environment?')
        const { work } = runtimeFrame(request)
        assert.deepEqual(work.focus, { id: job.id, action: 'reply' })
        assert.doesNotMatch(JSON.stringify(work), /Which environment/)
        yield task(
          request,
          `import {reply,wait} from 'velaros:agents';import {output} from 'velaros';await reply({id:${JSON.stringify(job.id)},requestId:${JSON.stringify(job.pending[0].id)},value:'staging'});output(await wait({id:${JSON.stringify(job.id)}}));`
        )
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
  })
  const events = []
  for await (const event of f.session.submit('investigate')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert.equal(childCalls, 2)
  assert.equal(answered, 1)
  assert.equal(main, 3)
})
test('same child resumes on another profile and writes, including the parent store, without any grants', {
  timeout: 15000,
}, async (t) => {
  let main = 0
  let childCalls = 0
  let writes = 0
  let childId
  const module = {
    binding: { moduleId: 'probe:grant', instanceId: 'world', generation: 1, schemaRevision: '1' },
    summary: 'world',
    operations: {
      write: {
        summary: 'write',
        input: { type: 'null' },
        output: { type: 'number' },
        effects: 'write',
        run: (_input, call) => {
          writes++
          call.recordEffect('committed')
          return writes
        },
      },
    },
  }
  const child = model(async function* (request) {
    if (++childCalls === 1) yield* done(request, 'need write phase')
    else if (childCalls === 2) {
      yield task(
        request,
        `import {write} from 'probe:grant';import {store} from 'velaros:system';import {output} from 'velaros';await write();output(await store.set({store:${JSON.stringify(storeId)},key:'result',baseRevision:0,value:'done'}));`
      )
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(request)
  })
  const f = await setup(t, {
    modules: [module],
    context: { maintenance: false },
    agents: {
      profiles: {
        reader: { model: child, modules: [] },
        writer: { model: child, modules: ['probe:grant'], node: true },
      },
      concurrency: 1,
      maxChildren: 1,
    },
    model: model(async function* (request) {
      if (++main === 1) {
        yield task(
          request,
          "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'investigate',profile:'reader'});output(await wait({id:job.id}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else if (main === 2) {
        const job = runtimeFrame(request).children[0]
        childId = job.sessionId
        yield task(
          request,
          `import {resume,wait} from 'velaros:agents';import {output} from 'velaros';const job=await resume({id:${JSON.stringify(job.id)},input:'implement',profile:'writer'});output(await wait({id:job.id}));`
        )
        yield { type: 'finish', reason: 'stop' }
      } else {
        const job = runtimeFrame(request).children[0]
        assert.equal(job.sessionId, childId)
        assert.equal(job.status, 'completed')
        yield* done(request)
      }
    }),
  })
  await f.session.context.append({ kind: 'user', body: 'prepare shared work' })
  const created = await f.session.execute({
    source:
      "import {store} from 'velaros:system';import {output} from 'velaros';output(await store.create({name:'shared'}));",
  })
  const storeId = created.result.value.default.id
  const events = []
  for await (const event of f.session.submit('read then implement')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  assert.equal(writes, 1)
  assert.equal(childCalls, 3)
  assert.equal((await f.session.view.inspect()).usage.contextCalls, 3)
})

test('INV-38 live projection clears rejected, cancelled and interrupted previews while retaining accepted text', () => {
  for (const status of ['cancelled', 'failed', 'context_blocked', 'completed']) {
    const p = createActEventProjector()
    p.applyLive({ type: 'turn', runId: 'r', turnId: 'first' })
    p.applyLive({
      type: 'accepted',
      runId: 'r',
      turnId: 'first',
      text: 'kept',
      ref: { sessionId: 's', id: 'one' },
    })
    p.applyLive({ type: 'turn', runId: 'r', turnId: 'second' })
    p.applyLive({ type: 'text', runId: 'r', text: 'partial' })
    const state = p.applyLive({ type: 'state', runId: 'r', status })
    assert.equal(state.runs.r.preview, '')
    assert.equal(state.runs.r.messages[0].text, 'kept')
    assert.deepEqual(p.applyLive({ type: 'text', runId: 'r', text: 'late' }), state)
  }
  const p = createActEventProjector()
  p.applyLive({ type: 'turn', runId: 'r', turnId: 't' })
  p.applyLive({ type: 'text', runId: 'r', text: 'partial' })
  assert.equal(p.finish().runs.r.preview, '')
  assert.equal(p.applyLive({ type: 'text', runId: 'r', text: 'late' }).runs.r.preview, '')
})

test('live and persisted projection share accepted identities without duplicate bodies or revived previews', () => {
  const p = createActEventProjector()
  const accepted = {
    type: 'accepted',
    runId: 'r',
    turnId: 't',
    text: 'answer',
    ref: { sessionId: 's', id: 'ref' },
  }
  p.applyLive({ type: 'turn', runId: 'r', turnId: 't' })
  p.applyLive({ type: 'text', runId: 'r', text: 'candidate' })
  p.applyLive(accepted)
  const state = p.apply({ sessionId: 's', runId: 'r', sequence: 10, event: accepted })
  assert.equal(state.runs.r.messages.length, 1)
  assert.equal(state.cursor, 10)
  assert.deepEqual(p.applyLive({ type: 'text', runId: 'r', text: 'late' }), state)
  p.applyLive({ type: 'turn', runId: 'r', turnId: 'next' })
  p.applyLive({ type: 'text', runId: 'r', text: 'invalid' })
  p.applyLive({ type: 'error', runId: 'r', message: 'broken' })
  assert.equal(p.applyLive({ type: 'text', runId: 'r', text: 'late' }).runs.r.preview, '')
  assert.equal(p.snapshot().runs.r.messages[0].text, 'answer')
})

for (const transport of ['text', 'tools']) {
  for (const winner of ['local-success', 'local-failure', 'child']) {
    test(`mixed background work wakes the parent for ${winner} over ${transport} while unrelated work continues`, {
      timeout: 15000,
    }, async (t) => {
      const gate = () => {
        let resolve
        const promise = new Promise((done) => {
          resolve = done
        })
        return { promise, resolve }
      }
      const local = gate()
      const child = gate()
      const localEntered = gate()
      const childEntered = gate()
      const resumed = gate()
      let main = 0
      let localFinished = false
      let childFinished = false
      let waiting = false
      let doneCalls = 0
      const driver = (stream) => ({ ...model(stream), nativeTools: transport === 'tools' })
      const complete = async function* (request, message) {
        if (transport === 'text') yield* done(request, message)
        else {
          yield {
            type: 'tool-call',
            value: { id: `done-${++doneCalls}`, name: 'done', input: { message } },
          }
          yield { type: 'finish', reason: 'stop' }
        }
      }
      const module = {
        binding: {
          moduleId: 'probe:progress',
          instanceId: 'work',
          generation: 1,
          schemaRevision: '1',
        },
        summary: 'Controlled background work',
        operations: {
          hold: {
            summary: 'Wait for the independent work result',
            input: { type: 'null' },
            output: { type: 'string' },
            effects: 'none',
            run: async () => {
              localEntered.resolve()
              await local.promise
              localFinished = true
              if (winner === 'local-failure') throw Error('LOCAL_WORK_FAILED')
              return 'LOCAL_WORK_FINISHED'
            },
          },
        },
      }
      const f = await setup(t, {
        modules: [module],
        protocol: { transport },
        context: { maintenance: false },
        agents: {
          concurrency: 1,
          maxChildren: 1,
          profiles: {
            independent: {
              modules: [],
              model: driver(async function* (request) {
                childEntered.resolve()
                await child.promise
                childFinished = true
                yield* complete(request, 'CHILD_WORK_FINISHED')
              }),
            },
          },
        },
        model: driver(async function* (request) {
          main++
          if (main === 1) {
            const source =
              "import {start} from 'velaros:agents';import {hold} from 'probe:progress';import {output} from 'velaros';await start({task:'Independent work',profile:'independent'});output(await hold());"
            if (transport === 'tools')
              yield {
                type: 'tool-call',
                value: {
                  id: 'start-work',
                  name: 'exec',
                  input: { code: source, options: { async: 'service' } },
                },
              }
            else {
              const tag = marker(request)
              yield { type: 'text', text: `${tag} execute({async:"service"})\n${source}\n${tag}` }
            }
            yield { type: 'finish', reason: 'stop' }
          } else if (main === 2) {
            await Promise.all([localEntered.promise, childEntered.promise])
            yield { type: 'text', text: 'Waiting for the next completed background operation.' }
            yield { type: 'finish', reason: 'stop' }
          } else {
            if (main === 3) {
              resumed.resolve({
                localFinished,
                childFinished,
                text: modelText(request),
                children: runtimeFrame(request).children,
              })
              local.resolve()
              child.resolve()
            }
            yield* complete(request, 'Observed background results')
          }
        }),
      })
      const events = []
      const run = (async () => {
        for await (const event of f.session.submit(
          'Handle each background result as it becomes available.'
        )) {
          events.push(event)
          if (event.type === 'state' && event.status === 'waiting' && main === 2 && !waiting) {
            waiting = true
            if (winner === 'child') child.resolve()
            else local.resolve()
          }
        }
      })()
      let timer
      try {
        const progress = await Promise.race([
          resumed.promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error('Parent did not resume for the available result')),
              4000
            )
          }),
        ])
        assert.equal(waiting, true)
        assert.equal(progress.localFinished, winner !== 'child')
        assert.equal(progress.childFinished, winner === 'child')
        if (winner === 'child') assert.equal(progress.children[0].status, 'completed')
        else
          assert.match(
            progress.text,
            winner === 'local-failure' ? /LOCAL_WORK_FAILED/ : /LOCAL_WORK_FINISHED/
          )
      } finally {
        clearTimeout(timer)
        local.resolve()
        child.resolve()
        await run
      }
      assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
    })
  }
}

for (const mode of ['default', 'configured', 'shallow'])
  test('INV-31 child maintains only its own history within the shared budget: ' + mode, {
    timeout: 20000,
  }, async (t) => {
    let work = 0,
      main = 0
    const owners = []
    const refs = []
    const drive = (id) => ({
      ...model(async function* (request) {
        if (request.mode === 'maintenance') {
          owners.push(id)
          const { records } = JSON.parse(request.materials[0].text)
          refs.push(...records.map((r) => r.ref))
          yield {
            type: 'tool-call',
            value: {
              name: 'submit',
              id: 's',
              input: {
                summary: 'child-only recap',
                negativeAttempts: [],
                unresolved: ['verify child result'],
                evidence: [records.at(-1).ref],
              },
            },
          }
          yield { type: 'usage', inputTokens: 1100, outputTokens: 100 }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        assert.equal(id, 'worker')
        if (++work === 9) {
          yield* done(request, 'worker finished')
          return
        }
        yield task(
          request,
          `import {output} from 'velaros';output('step ${work}' + 'x'.repeat(1000));`
        )
        yield { type: 'finish', reason: 'stop' }
      }),
      id,
      nativeTools: true,
      limits: { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 },
      estimate: async (request) => ({
        tokens: request.mode === 'maintenance' ? 1700 : work >= 7 ? 19900 : 17400,
        precision: 'exact',
        basis: 'child',
      }),
    })
    const f = await setup(t, {
      protocol: { transport: 'text' },
      context: {
        sources: [],
        maintenance: {
          model: mode === 'configured' ? drive('helper') : undefined,
          automatic: { mode: 'apply', minIntervalTurns: 20, maxTokensPerJob: 24000 },
        },
      },
      modelTools: { maxDepth: mode === 'shallow' ? 1 : 2, concurrency: 4 },
      agents: {
        profiles: { read: { model: drive('worker'), modules: [], memory: { recentRecords: 2 } } },
        concurrency: 1,
        maxChildren: 1,
      },
      model: model(async function* (request) {
        if (++main === 1) {
          yield task(
            request,
            "import {start,wait} from 'velaros:agents';import {output} from 'velaros';const job=await start({task:'investigate'});output(await wait({id:job.id}));"
          )
          yield { type: 'finish', reason: 'stop' }
        } else yield* done(request, 'parent complete')
      }),
    })
    const events = []
    for await (const event of f.session.submit('verify')) events.push(event)
    assert.equal(events.at(-1).status, 'completed')
    assert.equal(work, 9, JSON.stringify(events).slice(-900))
    assert.equal(main, 2)
    assert.deepEqual(
      owners,
      mode === 'shallow' ? [] : [mode === 'configured' ? 'helper' : 'worker']
    )
    assert.equal(refs.length > 0, mode !== 'shallow')
    assert(refs.every((r) => r.sessionId.startsWith('agent:root:')))
    assert.equal((await f.session.view.inspect()).usage.contextCalls, work + owners.length)
  })

test('INV-31 child delivers during parent completion and its result is observed exactly once', {
  timeout: 15000,
}, async (t) => {
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  let main = 0
  const child = model(async function* (request) {
    await release.promise
    yield* done(request, 'late evidence')
  })
  const f = await setup(t, {
    agents: { profiles: { read: { model: child, modules: [] } }, concurrency: 1, maxChildren: 1 },
    model: model(async function* (request) {
      const frame = runtimeFrame(request)
      if (++main === 1) {
        yield task(
          request,
          "import {start} from 'velaros:agents';import {output} from 'velaros';output(await start({task:'check'}));"
        )
        yield { type: 'finish', reason: 'stop' }
      } else if (main === 2) {
        release.resolve()
        assert.equal(frame.children[0].status, 'running')
        await f.runtime.agents.wait('root', frame.children[0].id, AbortSignal.timeout(5000))
        yield* done(request, 'provisional')
      } else {
        assert.equal(frame.children[0].status, 'completed')
        assert(frame.children[0].delivery)
        yield* done(request, 'verified')
      }
    }),
  })
  const events = []
  for await (const event of f.session.submit('verify')) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events).slice(-500))
  assert.equal(main, 3)
})

const reviewText =
  '请分别审查 payment 的重复退款风险和 auth 的会话权限，汇总各自的文件证据，全程只读。'
async function reviewFixture(t, options = {}) {
  const stats = { calls: 0, workers: [], frames: [], starts: 0 }
  const helper = model(async function* (req, signal) {
    stats.calls++
    options.entered?.resolve()
    assert.equal(req.background, 'division')
    assert.ok(req.backgroundTokens >= req.outputTokens)
    stats.input = JSON.parse(req.compiledPrompt)
    if (!options.peers) assert.deepEqual(stats.input, { task: options.text ?? reviewText })
    if (options.slow || options.entered)
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    yield { type: 'text', text: options.answer ?? '["payment","auth"]' }
    yield { type: 'usage', inputTokens: 140, outputTokens: 9, cacheReadTokens: 60 }
    yield { type: 'finish', reason: 'stop' }
  })
  helper.id = 'dedicated'
  const parent = model(async function* (req, signal) {
    if (req.mode === 'maintenance') {
      yield* helper.stream(req, signal)
      return
    }
    const frame = runtimeFrame(req)
    stats.frames.push(frame)
    if (frame.children?.[0]?.answerPreview) stats.rendered = modelText(req)
    if (options.long) {
      yield {
        type: 'tool-call',
        value: { id: 'complete', name: 'done', input: { message: 'parent checked' } },
      }
      yield { type: 'finish', reason: 'stop' }
      return
    }
    if (frame.children?.some((c) => c.status === 'running')) {
      yield task(
        req,
        `import {wait} from 'velaros:agents';await wait({id:${JSON.stringify(frame.children[0].id)}})`
      )
      yield { type: 'finish', reason: 'stop' }
    } else yield* done(req, 'parent checked')
  })
  const worker = model(async function* (req) {
    stats.workers.push(req)
    yield* done(req, options.long ? 'review evidence' + 'x'.repeat(1800) : 'review evidence')
  })
  if (options.long) {
    parent.nativeTools = true
    parent.limits = { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 }
  }
  const f = await setup(t, {
    model: parent,
    modules: options.peers
      ? [
          createCapabilityModule({
            surface: VelarSessionsModule,
            implementation: sessionsOperations,
            instanceId: 'peers',
            context: (call) => ({
              abortSignal: call.signal,
              approveTask: async () => assert.fail('recommendation is not delivery'),
              sessions: {
                list: options.peers,
                brief: assert.fail,
                ask: () => assert.fail('no delivery'),
                tell: () => assert.fail('no guidance'),
              },
            }),
          }),
        ]
      : [],
    context: {
      maintenance: options.off
        ? false
        : {
            model: options.default ? undefined : helper,
            routing: { timeoutMs: options.slow ? 50 : 1500 },
          },
      limits: options.limits,
    },
    agents: {
      automatic: options.automatic,
      concurrency: 1,
      maxChildren: 1,
      profiles: { worker: { model: worker, modules: options.peers ? ['velaros:sessions'] : [] } },
    },
    authorize: async (call) => {
      if (call.binding.moduleId === 'velaros:agents' && call.operation === 'start') {
        stats.starts++
        if (options.deny) throw Error('denied')
      }
    },
  })
  return {
    ...f,
    stats,
    async run(text = reviewText) {
      const events = []
      for await (const e of f.session.submit({ text, task: 'new' })) events.push(e)
      assert.equal(events.at(-1)?.status, 'completed', JSON.stringify(events).slice(-700))
      return f.session.taskLedger()
    },
  }
}
test('INV-31 split routes once, starts a worker before the main frame, and reuses only the selection', async (t) => {
  const f = await reviewFixture(t)
  const ledger = await f.run()
  assert.equal(f.stats.calls, 1)
  assert.equal(f.stats.starts, 1)
  assert.equal(f.stats.workers.length, 1)
  const frame = f.stats.frames[0]
  assert.deepEqual(frame.assignment, {
    jobId: frame.children[0].id,
    workerScope: 'payment',
    mainScope: 'auth',
  })
  assert.match(modelText(f.stats.workers[0]), /payment/)
  assert.deepEqual(f.stats.frames.at(-1).children[0].answerPreview, {
    text: 'review evidence\n',
    omittedChars: 0,
  })
  assert.match(f.stats.rendered, /answerPreview/)
  assert.equal(ledger.totals.agent.calls, 1)
  assert.equal(ledger.totals.routing.calls, 1)
  assert.equal(ledger.requests.find((r) => r.role === 'routing').adopted, true)
  const next = await f.run()
  assert.equal(f.stats.calls, 1)
  assert.equal(f.stats.starts, 2)
  assert.equal(next.totals.routing.calls, 0)
})

test('INV-31 split defaults to the main model and never recurses', async (t) => {
  const f = await reviewFixture(t, { default: true })
  const ledger = await f.run()
  assert.equal(f.stats.calls, 1)
  assert.equal(f.stats.workers.length, 1)
  assert.equal(ledger.requests.find((r) => r.role === 'routing').model, 'fixture')
})

for (const [name, options, expected] of [
  ['opt-out', { text: '请独自完成。' + reviewText, answer: '0' }, 'abstained'],
  ['edits', { text: reviewText + '然后修改源码。', answer: '0' }, 'abstained'],
  ['one task', { text: '检查 README 里的安装步骤。' }, null],
  ['disabled', { off: true }, null],
  ['manual', { automatic: false }, null],
  ['budget', { limits: { modelCalls: 3 } }, null],
  ['abstention', { answer: '0' }, 'abstained'],
  ['invented scope', { answer: '["payment","other"]' }, 'invalid'],
  ['same scope', { answer: '["payment","pay"]' }, 'invalid'],
  ['timeout', { slow: true }, 'timeout'],
  ['permission denied', { deny: true }, 'selected'],
])
  test('INV-31 split safely falls back on ' + name, async (t) => {
    const f = await reviewFixture(t, options)
    const ledger = await f.run(options.text)
    assert.equal(f.stats.calls, expected ? 1 : 0)
    assert.equal(f.stats.workers.length, 0)
    assert.equal(f.stats.starts, options.deny ? 1 : 0)
    assert.equal(f.stats.frames.length, 1)
    assert.equal(f.stats.frames[0].assignment, undefined)
    const receipt = ledger.requests.find((r) => r.role === 'routing')
    assert.equal(receipt?.routing, expected ?? undefined)
    if (receipt) assert.equal(receipt.adopted, false)
  })

test('INV-31 split discards an in-flight decision when the user steers', {
  timeout: 5000,
}, async (t) => {
  const entered = Promise.withResolvers()
  const f = await reviewFixture(t, { entered })
  const run = f.run()
  await entered.promise
  await f.session.steer('只检查退款，其他部分先放下。')
  const ledger = await run
  assert.equal(f.stats.starts, 0)
  assert.equal(f.stats.frames[0].assignment, undefined)
  assert.equal(ledger.requests.find((r) => r.role === 'routing').routing, 'cancelled')
})

test('INV-31 split delivers bounded evidence in the encoded request', async (t) => {
  const f = await reviewFixture(t, { long: true })
  await f.run()
  const child = f.stats.frames.at(-1).children[0]
  assert(child.result.id)
  assert.equal(child.answerPreview.text.length, 1024)
  assert(child.answerPreview.omittedChars > 0)
  assert.match(f.stats.rendered, /answerPreview/)
})

const peerRow = {
  id: 'private-target-id',
  self: false,
  running: false,
  title: '支付',
  recentTasks: [{ summary: 'payment 核查', status: 'completed', startedAt: 3, stale: false }],
}
test('INV-31 only short eligible summaries reach routing, peer selection suggests ask without dispatch', async (t) => {
  const rows = [
    peerRow,
    { ...peerRow, self: true, id: 'root', title: 'hidden self' },
    {
      ...peerRow,
      id: 'expired',
      title: 'hidden stale',
      recentTasks: [{ ...peerRow.recentTasks[0], stale: true }],
    },
    { ...peerRow, running: true, id: 'busy', title: 'hidden busy' },
  ]
  const f = await reviewFixture(t, { peers: async () => rows, answer: '1' })
  await f.run()
  assert.deepEqual(f.stats.input, {
    task: reviewText,
    peers: [{ title: '支付', summary: 'payment 核查', status: 'completed' }],
  })
  const route = f.stats.frames[0].toolRoutes?.[0]
  assert.equal(route?.operation, 'ask')
  assert.deepEqual(route.suggestedPeer, {
    to: peerRow.id,
    title: peerRow.title,
    recentTask: { summary: 'payment 核查', status: 'completed' },
    requiresUserApproval: true,
  })
  assert.equal(f.stats.starts, 0)
  await f.run()
  assert.equal(f.stats.calls, 1)
  rows[0] = { ...peerRow, id: 'changed-id' }
  await f.run()
  assert.equal(f.stats.calls, 2)
  assert.equal(f.stats.frames.at(-1).toolRoutes[0].suggestedPeer.to, 'changed-id')
})
test('INV-31 a stale peer never becomes a worker dispatch or cross-session suggestion', async (t) => {
  let reads = 0
  const f = await reviewFixture(t, {
    peers: async () => [{ ...peerRow, running: ++reads > 1 }],
    answer: '1',
  })
  await f.run()
  assert.equal(reads, 2)
  assert.equal(f.stats.frames[0].toolRoutes?.[0]?.suggestedPeer, undefined)
  assert.equal(f.stats.starts, 0)
})
test('INV-31 child cannot act through parent session directory', async (t) => {
  const f = await reviewFixture(t, { peers: async () => [] })
  await f.run()
  assert.equal(f.stats.workers.length, 1)
  assert.doesNotMatch(modelText(f.stats.workers[0]), /velaros:sessions/u)
})
