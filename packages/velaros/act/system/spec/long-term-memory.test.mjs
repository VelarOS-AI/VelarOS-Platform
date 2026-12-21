import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createContextInvocationJournal } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'
import { AppError } from '@velaros-ai/core/error'

import { createMemoryStore } from '../../../dist/memory/index.js'
import { done, modelText, turn } from '../../runtime/test/support/model-turn.mjs'
import { createTestRuntime as createRuntime } from '../../runtime/test/support/runtime-fixture.mjs'

const prelude = "import {memory} from 'velaros:system';import {output} from 'velaros';"
const model = (stream) => ({
  id: 'memory-test',
  limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
  estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
  stream,
})

async function fixture(t, options = () => ({})) {
  const root = await mkdtemp(join(tmpdir(), 'act-memory-'))
  const store = createMemoryStore({ root })
  const storage = localContextStorage({ path: ':memory:' })
  const runtime = await createRuntime({ storage, modules: [], ...options(store) })
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  return { runtime, store, storage }
}

async function open(runtime, id) {
  const session = await runtime.openSession(id)
  await session.context.append({ kind: 'user', body: 'Test memory' })
  return session
}

async function run(session, source) {
  const result = await session.execute({ source: prelude + source })
  assert(result.checked && !result.result.failed, JSON.stringify(result))
  return result.result.value?.default
}

async function catalog(session) {
  const result = await session.execute({
    source: `import {modules} from 'velaros:system';import {output} from 'velaros';
      output((await modules.list({space:'system'})).items[0].operations);`,
  })
  assert(result.checked && !result.result.failed, JSON.stringify(result))
  return result.result.value.default
}

test('INV-12 authorized scopes share a single generated contract and keep their original data', async (t) => {
  const f = await fixture(t, (store) => ({
    prepareSession: async ({ sessionId }) => ({
      memory:
        sessionId === 'no-memory'
          ? undefined
          : {
              primary: 'person',
              scopes: {
                person: store.scope(
                  sessionId === 'another-person' ? 'person:second' : 'person:first'
                ),
                project: store.scope('project:shared'),
              },
            },
    }),
  }))
  const p1 = f.store.scope('person:first')
  await p1.save({
    id: 'old-entry',
    type: 'work',
    title: 'Release rule',
    description: 'Release rule',
    content: 'Release with Bun.',
    tags: ['old'],
  })
  const first = await open(f.runtime, 'first')
  const operations = await catalog(first)
  assert.deepEqual(operations.filter((name) => name.startsWith('memory.')).sort(), [
    'memory.recall',
    'memory.remove',
    'memory.save',
  ])
  assert(operations.includes('materials.read'))
  const found = await run(first, "output(await memory.recall({query:'Release rule'}));")
  assert.deepEqual(found, {
    status: 'completed',
    items: [{ id: 'person:old-entry', text: 'Release with Bun.', scope: 'person' }],
  })
  assert.equal(
    (
      await run(
        first,
        "output(await memory.save({id:'person:old-entry',text:'Release with Bun 2.'}));"
      )
    ).status,
    'completed'
  )
  assert.deepEqual((await p1.list())[0].tags, ['old'])
  const personal = await run(
    first,
    "output(await memory.save({scope:'person', text:'Release with the person checklist.'}));"
  )
  const project = await run(
    first,
    "output(await memory.save({scope:'project',text:'Release with project approval.'}));"
  )
  assert.match(personal.id, /^person:/)
  assert.match(project.id, /^project:/)

  const same = await open(f.runtime, 'same-person')
  assert.deepEqual(
    await run(
      same,
      "output((await memory.recall({query:'Release'})).items.map(item=>item.scope));"
    ),
    ['person', 'project', 'person']
  )
  const other = await open(f.runtime, 'another-person')
  assert.deepEqual(
    await run(
      other,
      "output((await memory.recall({query:'Release'})).items.map(item=>item.scope));"
    ),
    ['project']
  )
  assert.deepEqual(await run(other, "output(await memory.remove({id:'person:old-entry'}));"), {
    status: 'completed',
    id: 'person:old-entry',
    removed: false,
  })
  assert.equal((await p1.list()).length, 2)
  assert.equal(
    (await run(same, "output(await memory.remove({id:'person:old-entry'}));")).removed,
    true
  )
  assert.equal((await p1.list()).length, 1)
  assert(
    (await catalog(await open(f.runtime, 'no-memory'))).every((name) => !name.startsWith('memory.'))
  )
})

test('INV-12 a custom provider preserves partial reads, pending writes and host authorization', async (t) => {
  let allowed = true
  const calls = []
  const f = await fixture(t, () => ({
    authorize: async (invocation) => {
      if (!allowed && invocation.operation === 'save')
        throw new AppError('PERMISSION', 'test permission')
    },
    prepareSession: async () => ({
      memory: {
        primary: 'person',
        scopes: {
          person: {
            recall: async () => [{ id: 'custom-id', text: 'A preference' }],
            save: async (input) => {
              calls.push(input)
              return { status: 'pending' }
            },
            remove: async () => ({ status: 'failed' }),
          },
          project: {
            recall: async () => {
              throw new AppError('UNAVAILABLE', 'test provider offline')
            },
            save: async () => assert.fail('Unexpected project write'),
            remove: async () => assert.fail('Unexpected project deletion'),
          },
        },
      },
    }),
  }))
  const session = await open(f.runtime, 'custom')
  const found = await run(session, "output(await memory.recall({query:'A preference'}));")
  assert.deepEqual(found, {
    status: 'partial',
    items: [{ id: 'person:custom-id', text: 'A preference', scope: 'person' }],
  })
  assert.deepEqual(
    await run(session, "output(await memory.save({scope:'person',text:'Remember this.'}));"),
    {
      status: 'pending',
    }
  )
  assert.equal(calls.length, 1)
  assert(calls[0].requestId)
  assert.equal(
    await run(
      session,
      "try{await memory.save({text:'Unauthorised',scope:'user'});}catch(error){output(error.code);}"
    ),
    'PERMISSION'
  )
  allowed = false
  assert.equal(
    await run(session, "try{await memory.save({text:'Denied'});}catch(error){output(error.code);}"),
    'PERMISSION'
  )
  assert.equal(calls.length, 1)
  const writes = (await createContextInvocationJournal(f.storage).list('custom')).filter(
    ({ prepared }) => prepared.operation === 'save'
  )
  assert.deepEqual(
    writes.map(({ receipt }) => receipt.effect),
    ['unknown', 'none', 'none']
  )
})

test('INV-12 anonymous children get no implicit scope and an explicitly prepared child can recall its own', async (t) => {
  const audience = []
  function childModel(name) {
    return model(async function* (request) {
      if (!audience.includes(name)) {
        audience.push(name)
        const mixed = request.instructions + modelText(request)
        if (name === 'participant') {
          assert.match(mixed, /memory\.recall/)
          yield turn(request, {
            execute: {
              source: `${prelude}output(await memory.recall({query:'Participant token'}));`,
            },
          })
        } else {
          assert(!mixed.includes('memory.recall'))
          yield turn(request, {
            execute: {
              source:
                "import {modules} from 'velaros:system';import {output} from 'velaros';output((await modules.list({space:'system'})).items[0].operations.includes('memory.recall'));",
            },
          })
        }
        yield { type: 'finish', reason: 'stop' }
      } else {
        const text = modelText(request)
        assert.match(text, name === 'participant' ? /unique-person-data/ : /false/)
        yield* done(request)
      }
    })
  }
  let dispatched = false
  const f = await fixture(t, (store) => ({
    executionDepth: 'max',
    model: model(async function* (request) {
      if (request.background === 'division' || request.background === 'routing') {
        yield { type: 'text', text: '0' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (!dispatched) {
        dispatched = true
        yield turn(request, {
          execute: {
            source: `import {start,wait} from 'velaros:agents';
          const a=await start({task:'Check access',profile:'worker'}); await wait({id:a.id});
          const b=await start({task:'Recall participant token',profile:'participant'}); await wait({id:b.id});`,
          },
        })
        yield { type: 'finish', reason: 'stop' }
      } else yield* done(request)
    }),
    prepareSession: async (request) =>
      request.profile === 'participant'
        ? { memory: { primary: 'person', scopes: { person: store.scope('person:child') } } }
        : {},
    agents: {
      concurrency: 1,
      maxChildren: 2,
      profiles: {
        worker: { model: childModel('worker'), modules: [], node: true },
        participant: { model: childModel('participant'), modules: [], node: true },
      },
    },
  }))
  await f.store.scope('person:child').save({
    id: 'child',
    type: 'work',
    title: 'Participant token',
    description: 'Participant token',
    content: 'unique-person-data',
  })
  const session = await f.runtime.openSession('main')
  const events = []
  for await (const event of session.submit('Use the two participants to check memory access.'))
    events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events.at(-1)))
  assert.deepEqual(audience, ['worker', 'participant'])
})

test('scoped search never dispatches to other libraries, even on failure, and implicit cloud reads are excluded in mixed sessions', async () => {
  const { SystemMemoryOperations } = await import(
    '../../../dist/act/system/impl/SystemMemoryOperations.js'
  )
  const ops = new SystemMemoryOperations()
  const calls = []
  const local = {
    recall: async () => {
      calls.push('project')
      return [{ id: 'release', text: '发布流程' }]
    },
  }
  const remote = {
    explicitRecall: true,
    recall: async () => {
      calls.push('user')
      throw Error('offline')
    },
  }
  const ctx = {
    longTerm: { primary: 'user', scopes: { user: remote, project: local } },
    abortSignal: new AbortController().signal,
  }
  const query = '发布流程'
  assert.equal((await ops.recall({ query }, ctx)).items[0].scope, 'project')
  assert.equal((await ops.recall({ query, scope: 'project' }, ctx)).status, 'completed')
  assert.deepEqual(calls, ['project', 'project'])
  assert.equal((await ops.recall({ query, scope: 'user' }, ctx)).status, 'unavailable')
  await assert.rejects(ops.recall({ query, scope: 'person' }, ctx), { code: 'PERMISSION' })
  assert.deepEqual(calls, ['project', 'project', 'user'])
  await assert.rejects(ops.save({ text: query }, ctx), { code: 'VALIDATION' })
  ctx.longTerm = { primary: null, scopes: { project: local } }
  await assert.rejects(ops.save({ text: query }, ctx), { code: 'VALIDATION' })
})

test('an exact project match outranks eight personal partial hits through the real memory API', async (t) => {
  const f = await fixture(t, (store) => ({
    prepareSession: async () => ({
      memory: {
        primary: 'user',
        scopes: { user: store.scope('user:mock'), project: store.scope('project:mock') },
      },
    }),
  }))
  const save = (name, id, content) =>
    f.store
      .scope(name + ':mock')
      .save({ id, type: 'work', title: content, description: content, content })
  for (let i = 0; i < 8; i++) await save('user', 'weak-' + i, '发布 版本 ' + i)
  await save('project', 'release', '发布流程')
  const session = await open(f.runtime, 'rank')
  const hits = await run(session, "output((await memory.recall({query:'发布流程'})).items)")
  assert.equal(hits.length, 8)
  assert.equal(hits[0].id, 'project:release')
  assert.equal(
    (await run(session, "output((await memory.recall({query:'发布流程',scope:'project'})).items)"))
      .length,
    1
  )
})
