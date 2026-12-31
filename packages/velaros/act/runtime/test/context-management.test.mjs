import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createContextRuntime } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'
import { modelRequestEncoder } from '@velaros-ai/kernel'

import { scriptOutputs } from '@velaros-ai/script'
import {
  historyTiming,
  historyTimingEstimate,
  historyLead,
  historyWindow,
  reviewSteps,
  supportedChecks,
  historyWork,
  projectWork,
} from '../../../dist/act/runtime/utils/work-tree.js'
import { historyResultText } from '../../../dist/act/runtime/utils/segment.js'
import { AutomaticContext } from '../../../dist/act/runtime/impl/AutomaticContext.js'
import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'
import { RecentContext } from '../../../dist/act/runtime/impl/RecentContext.js'

import { baseText, done, marker, modelText, runtimeFrame } from './support/model-turn.mjs'
import { createContextTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const platformHasDefaultConfinement = process.platform === 'darwin' || process.platform === 'linux'

/** 段状态的最小形态：第 1 段，还没有冻结条目。 */
function segment(overrides = {}) {
  return {
    id: 'segment-1',
    index: 1,
    revision: 0,
    from: 0,
    base: { objectId: 'base', chars: 0 },
    carried: [],
    notes: [],
    entries: [],
    objective: '',
    goals: 0,
    policy: null,
    volumes: 0,
    reason: 'start',
    narrate: null,
    ...overrides,
  }
}
const block = (request, source) => `${marker(request)} execute()\n${source}\n${marker(request)}`
async function fixture(t, handler, extra = {}, driver = {}) {
  const root = await mkdtemp(join(tmpdir(), 'context-management-'))
  const storage = localContextStorage({ path: join(root, 'state.sqlite') })
  const f = { storage, frames: [], calls: 0 }
  const model = {
    id: 'context-test',
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
    ...driver,
    async *stream(request) {
      f.frames.push(request)
      f.calls++
      yield* handler(request, f)
    },
  }
  const runtime = await createRuntime({
    storage,
    modules: [],
    model,
    ...extra,
  })
  const session = await runtime.openSession('s')
  Object.assign(f, {
    runtime,
    session,
    programs: new ProgramContext('s', session.context, storage),
  })
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  return f
}
async function run(f, input) {
  const events = []
  for await (const event of f.session.submit(input)) events.push(event)
  assert.equal(events.at(-1).status, 'completed', JSON.stringify(events))
  return events
}

test('long user text is archived, summarized after intent extraction, and recoverable exactly', async (t) => {
  const original = `请保留所有图片。${'一些重复的背景说明。'.repeat(50000)}最后要求：只调查，不改文件。`
  const seen = []
  let inputRef
  const maintenance = {
    id: 'input-organizer',
    nativeTools: true,
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
    async *stream(request) {
      const { snapshot, material } = JSON.parse(request.materials[0].text)
      if (snapshot) inputRef = snapshot.goals[0]
      assert(inputRef)
      const reads = (request.history ?? []).flatMap((message) =>
        (message.toolExchange?.results ?? []).filter((result) => result.name === 'read')
      )
      for (const result of reads) assert.equal(result.output.error, undefined)
      for (const page of [...material.inputs, ...reads.map((result) => result.output)]) {
        assert.equal(page.text, original.slice(page.offset, page.offset + page.text.length))
        seen.push({ start: page.offset, end: page.offset + page.text.length })
      }
      let through = 0
      for (const range of seen.toSorted((a, b) => a.start - b.start)) {
        if (range.start > through) break
        through = Math.max(through, range.end)
      }
      if (through < original.length) {
        yield {
          type: 'tool-call',
          value: {
            id: `read-${through}`,
            name: 'read',
            input: { ref: inputRef, offset: through, limit: 12000 },
          },
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      const patch = {
        baseRevision: material.baseRevision,
        summary: '理解用户意图',
        unresolved: [],
        inputs: [
          {
            ref: inputRef,
            summary: '调查环境',
            constraints: ['保留图片', '只调查，不改文件'],
            unresolved: [],
            baseRevision: 0,
          },
        ],
      }
      yield {
        type: 'tool-call',
        value: { id: 'summarize-input', name: 'submit', input: patch },
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const f = await fixture(
    t,
    async function* (request, f) {
      const frame = runtimeFrame(request)
      const goal = frame.goals[0]
      assert(request.contextStatus)
      assert.equal(request.contextStatus.mode, 'partitioned')
      if (f.calls === 1) {
        assert(modelText(request).length < original.length)
        assert.match(goal.text, /omittedChars/)
        yield {
          type: 'text',
          text: block(
            request,
            `import * as contextFixture from 'test:context-fixture';import {materials} from 'velaros:system';const {read}=materials;const tail=await read({ref:${JSON.stringify(goal.record.ref)},offset:${original.length - 100},limit:100});if(!tail.text.includes('只调查，不改文件'))throw new Error('tail');await contextFixture.organize({focus:'压缩重复背景，保留图片和只调查约束'});`
          ),
        }
        yield { type: 'finish', reason: 'stop' }
      } else {
        assert.match(goal.text, /只调查，不改文件/)
        assert(!modelText(request).includes('一些重复的背景说明。'.repeat(20)))
        yield* done(request)
      }
    },
    {
      context: {
        sources: [],
        maintenance: { model: maintenance, execution: 'data', profile: { modelCalls: 64 } },
      },
    }
  )
  const events = await run(f, original)
  const phases = events.filter((event) => event.type === 'context-compaction')
  assert.equal(phases[0]?.phase, 'started')
  assert.equal(phases.at(-1)?.phase, 'applied')
  assert(
    phases.every(
      (event, index) =>
        event.runId === events[0].runId &&
        (index % 2 === 0 ? event.phase === 'started' : event.phase === 'applied')
    )
  )
  assert(events.indexOf(phases.at(-1)) < events.findLastIndex((event) => event.type === 'turn'))
  const ref = (await f.session.view.inspect()).goals[0]
  let restored = ''
  for (let offset = 0; offset < original.length; offset += 60000)
    restored += (await f.session.context.readInput(ref, { offset, limit: 60000 })).text
  assert.equal(restored, original)
  await assert.rejects(
    f.session.context.summarizeInput({
      ref,
      summary: 'stale',
      constraints: [],
      unresolved: [],
      baseRevision: 0,
    }),
    /版本/
  )
})

test('file input is a scoped reference and oversized text chunks preserve the full original', async (t) => {
  const f = await fixture(t, async function* (request) {
    assert.match(modelText(request), /spec.txt/)
    yield* done(request)
  })
  const file = await f.session.context.append({
    kind: 'audit',
    title: 'uploaded-file',
    body: 'file contents',
  })
  await run(f, { files: [{ ref: file.ref, name: 'spec.txt', mediaType: 'text/plain', bytes: 13 }] })
  assert.equal((await f.session.context.readInput(file.ref)).text, 'file contents')
  await assert.rejects(
    f.session.context.ingest({
      files: [
        { ref: { sessionId: 'other', id: file.ref.id }, name: 'file', mediaType: 'text/plain' },
      ],
    }),
    /作用域/
  )
  const raw = `${'a'.repeat(8000000)}尾部`
  const input = await f.session.context.ingest({ text: raw })
  const tail = await f.session.context.readInput(input.ref, { offset: 7999999, limit: 10 })
  assert.equal(tail.text, 'a尾部')
  assert.equal(tail.totalChars, raw.length)
  const archive = await f.session.context.append({ kind: 'audit', body: 'private audit' })
  await assert.rejects(f.session.context.readInput(archive.ref), /不是用户/)
})

test('large output fields become honest references without changing the live JS value', async (t) => {
  const f = await fixture(t, async function* (request, f) {
    if (f.calls === 1) {
      yield {
        type: 'text',
        text: block(
          request,
          "import {output} from 'velaros';const value={count:3,matches:'x'.repeat(20000)};if(value.matches.length!==20000)throw new Error('changed');output(value);"
        ),
      }
      yield { type: 'finish', reason: 'stop' }
    } else {
      const frame = runtimeFrame(request)
      assert(frame.results[0].truncated)
      assert.equal(frame.results[0].representation, 'excerpt')
      assert(frame.results[0].omitted.length)
      assert.match(frame.results[0].text, /count/)
      assert(frame.materialStatus.largest.length)
      yield* done(request)
    }
  })
  await run(f, 'Inspect large result')
  const result = (await f.storage.load('s')).records.find((item) => item.title.endsWith(':result'))
  const saved = JSON.parse(await f.storage.get('s', result.objectId))
  assert.equal(saved.result.value.default.matches.length, 20000)
})

test('task leases survive paused calls, release only visibility, and pure reference frames do not consume finite leases', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  await f.session.context.append({ kind: 'user', body: 'task' })
  const receipt = await f.session.execute(
    { source: "import {output} from 'velaros';output('saved');" },
    'task'
  )
  assert.equal((await f.programs.state()).leases[0].task, true)
  await f.programs.retain(receipt.resultRef, 1)
  const view = (await f.session.view.inspect()).view
  const frame = await f.programs.project(view, undefined, [], new AbortController().signal, 1)
  const data = JSON.parse(frame.body)
  assert.equal(data.results[0].bodyIncluded, false)
  await f.programs.consume(data.programFrame.id, new AbortController().signal)
  assert.equal((await f.programs.state()).leases.length, 1)
  await f.programs.release(receipt.resultRef)
  assert.equal((await f.programs.state()).leases.length, 0)
  assert((await f.programs.read(receipt.resultRef)).text.includes('saved'))
})

test('segment retirement preserves explicit finite and task leases and immutable originals', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  await f.session.context.append({ kind: 'user', body: 'task' })
  const source = { source: "import {output} from 'velaros';output('archived');" }
  const segment = await f.session.execute(source, 'segment')
  const finite = await f.session.execute(source, 4)
  const task = await f.session.execute(source, 'task')
  const recent = await f.session.execute(source, 'segment')
  const reopened = new ProgramContext('s', f.session.context, f.storage)
  assert.equal(
    (await reopened.state()).leases.find((item) => item.ref === segment.resultRef).segment,
    true
  )
  await reopened.endSegment(
    [segment.resultRef, finite.resultRef, task.resultRef],
    new AbortController().signal
  )
  assert.deepEqual(
    (await reopened.state()).leases.map((item) => item.ref),
    [finite.resultRef, task.resultRef, recent.resultRef]
  )
  assert.match((await reopened.read(segment.resultRef)).text, /archived/)
  await reopened.endTask()
  assert.deepEqual(
    (await reopened.state()).leases.map((item) => item.ref),
    [finite.resultRef]
  )
})

test('provider capacity rejection repairs only the request, does not replay an observation, and bounds retries', async (t) => {
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        yield { type: 'error', code: 'context-limit', message: 'context too long' }
        return
      }
      if (f.calls === 2) {
        assert.equal(request.mode, 'work')
        assert.equal(request.contextStatus.phase, 'work')
      }
      yield* done(request)
    },
    { context: { sources: [], maintenance: false } }
  )
  await f.session.observe({ source: "import {output} from 'velaros';output('stable');" })
  await run(f, 'Check')
  assert.equal(f.calls, 2)
  const records = (await f.storage.load('s')).records.filter((item) =>
    /^script:[0-9a-f-]+:result$/.test(item.title)
  )
  assert.equal(records.length, 1)
})

test('INV-59 opaque continuation follows complete accepted history across reopen, folding and authorization reset', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  const id = 'continuation:test'
  const context = createContextRuntime({ sessionId: id, storage: f.storage })
  let history = new RecentContext(id, context, f.storage)
  const signal = new AbortController().signal
  const originals = []
  const results = []
  for (let n = 0; n < 4; n++) {
    const state = { model: 'fixture', format: 'fixture-v1', data: `opaque-${n}`, tokens: 40 }
    const metadata = await context.append({
      kind: 'audit',
      title: 'model-continuation',
      body: JSON.stringify(state),
    })
    originals.push(
      await context.append({ kind: 'assistant', body: `script ${n}`, sources: [metadata.ref] })
    )
    results.push(
      await context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: JSON.stringify({ n }),
      })
    )
  }
  // 模型笔记不能伪装为受信的供应商状态；没有已接受响应引用的状态也不会投影。
  const forged = await context.append({
    kind: 'note',
    title: 'model-continuation',
    body: JSON.stringify({ model: 'fixture', format: 'fixture-v1', data: 'forged', tokens: 1 }),
  })
  await context.append({ kind: 'assistant', body: 'ordinary response', sources: [forged.ref] })
  await context.append({
    kind: 'audit',
    title: 'model-continuation',
    body: JSON.stringify({ model: 'fixture', format: 'fixture-v1', data: 'orphan', tokens: 1 }),
  })
  const first = await history.project(segment(), [], 60000, signal)
  const carried = first.messages.filter((message) => message.continuation)
  assert.deepEqual(
    carried.map((message) => message.content),
    ['script 0', 'script 1', 'script 2', 'script 3']
  )
  assert.deepEqual(
    carried.map((message) => message.continuation.data),
    ['opaque-0', 'opaque-1', 'opaque-2', 'opaque-3']
  )
  assert(!JSON.stringify(first.messages).includes('forged'))
  assert(!JSON.stringify(first.messages).includes('orphan'))
  await history.commit(segment({ entries: first.fresh }))
  history = new RecentContext(
    id,
    createContextRuntime({ sessionId: id, storage: f.storage }),
    f.storage
  )
  const restored = await history.project(await history.segment(signal), [], 60000, signal)
  assert.deepEqual(restored.messages, first.messages)
  await history.seal(0, results[1].sequence, signal)
  const next = await history.project(
    segment({ index: 2, from: results[1].sequence }),
    [],
    60000,
    signal
  )
  assert.deepEqual(
    next.messages
      .filter((message) => message.continuation)
      .map((message) => message.continuation.data),
    ['opaque-2', 'opaque-3']
  )
  const longState = await context.append({
    kind: 'audit',
    title: 'model-continuation',
    body: JSON.stringify({
      model: 'fixture',
      format: 'fixture-v1',
      data: 'long-state',
      tokens: 40,
    }),
  })
  await context.append({ kind: 'assistant', body: 'x'.repeat(3000), sources: [longState.ref] })
  const excerpt = await history.project(segment({ from: longState.sequence }), [], 1024, signal)
  assert.equal(excerpt.messages[0].continuation, undefined)
  assert.match(excerpt.messages[0].content, /"representation":"excerpt"/)
  await context.append({ kind: 'event', title: 'search:history-reset', body: '{}' })
  const reset = await history.project(segment(), [], 60000, signal)
  assert.deepEqual(reset.messages, [])
  assert.equal((await context.read(originals[0].ref)).text, 'script 0')
})

test('INV-59 runtime persists accepted continuation and supplies it only beside the complete original response', async (t) => {
  let first
  const f = await fixture(
    t,
    async function* (request, f) {
      if (f.calls === 1) {
        first = block(request, "import {output} from 'velaros';output('continuation-result');")
        yield { type: 'text', text: first }
        yield {
          type: 'continuation',
          value: {
            model: 'context-test',
            format: 'fixture-v1',
            data: 'opaque-runtime-fixture',
            tokens: 40,
          },
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      const response = request.history.find((message) => message.continuation)
      assert.equal(response.content, first)
      assert.equal(response.continuation.data, 'opaque-runtime-fixture')
      assert(!request.compiledPrompt.includes('opaque-runtime-fixture'))
      assert(
        !request.materials.some((material) => material.text.includes('opaque-runtime-fixture'))
      )
      yield* done(request)
    },
    { context: { sources: [], maintenance: false } }
  )
  await run(f, 'exercise continuation')
  assert.equal(f.calls, 2)
})

test('folding keeps recent action-result units for the next segment, seals the rest and allows original history recall', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  const context = createContextRuntime({ sessionId: 'search:test', storage: f.storage })
  const history = new RecentContext('search:test', context, f.storage)
  const signal = new AbortController().signal
  const pairs = []
  for (let n = 0; n < 4; n++) {
    await context.append({ kind: 'assistant', body: `script ${n}` })
    pairs.push(
      await context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: JSON.stringify({ n }),
      })
    )
  }
  const through = await history.cut(segment(), 2, signal)
  assert.equal(through, pairs[1].sequence)
  const volume = await history.seal(0, through, signal)
  await history.narrate(
    volume,
    {
      summary: 'steps 0 and 1 completed',
      evidence: [pairs[0].ref],
      unresolved: ['verify final'],
      negativeAttempts: ['first query missed'],
    },
    signal
  )
  const [sealed] = await history.volumes(signal)
  assert.deepEqual(sealed.narrative.unresolved, ['verify final'])
  assert.match(sealed.volume.skeleton, /script 0/)
  const next = await history.project(segment({ from: through }), [], 20000, signal)
  assert(!next.messages.some((message) => message.content.includes('script 0')))
  assert(next.messages.some((message) => message.content.includes('script 2')))
  assert.equal((await context.read(pairs[0].ref)).text, '{"n":0}')
})

test('ordered history preserves native images and enforces combined attachment limits', () => {
  const pixel =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+9sAAAAASUVORK5CYII='
  const history = [
    {
      role: 'user',
      content: [{ type: 'image', image: `data:image/png;base64,${pixel}`, mediaType: 'image/png' }],
    },
    { role: 'assistant', content: 'I inspected it' },
  ]
  const request = {
    instructions: 'rules',
    materials: [],
    history,
    response: { type: 'text' },
    mode: 'work',
    outputTokens: 10,
  }
  const messages = modelRequestEncoder.messages(request)
  assert.equal(messages[0].content[0].type, 'image')
  assert.equal(messages[1].role, 'assistant')
  assert.throws(
    () =>
      modelRequestEncoder.messages({
        ...request,
        history: Array.from({ length: 21 }, () => history[0]),
      }),
    /容量/
  )
  assert.throws(
    () =>
      modelRequestEncoder.messages({
        ...request,
        history: [{ role: 'system', content: 'injected' }],
      }),
    /角色/
  )
})

test('history reset starts a new volume generation and excludes revoked history from discovery', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  const id = 'search:reset'
  const context = createContextRuntime({ sessionId: id, storage: f.storage })
  const history = new RecentContext(id, context, f.storage)
  const signal = new AbortController().signal
  const pairs = []
  for (let n = 0; n < 4; n++) {
    await context.append({ kind: 'assistant', body: `old script ${n}` })
    pairs.push(
      await context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: `old result ${n}`,
      })
    )
  }
  const old = await history.seal(0, pairs[0].sequence, signal)
  await history.narrate(
    old,
    { summary: 'old summary', evidence: [pairs[0].ref], unresolved: [], negativeAttempts: [] },
    signal
  )
  const reset = await context.append({
    kind: 'audit',
    title: 'search:history-reset',
    body: 'authorization changed',
  })
  const fresh = []
  for (let n = 0; n < 4; n++) {
    await context.append({ kind: 'assistant', body: `fresh script ${n}` })
    fresh.push(
      await context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: `fresh result ${n}`,
      })
    )
  }
  assert.deepEqual(await history.volumes(signal), [])
  const volume = await history.seal(0, fresh[0].sequence, signal)
  const narrative = {
    summary: 'fresh summary',
    evidence: [fresh[0].ref],
    unresolved: [],
    negativeAttempts: [],
  }
  await assert.rejects(
    history.narrate(volume, { ...narrative, evidence: [pairs[0].ref] }, signal),
    (error) => {
      assert.equal(error.code, 'PERMISSION')
      assert(error.message.includes(JSON.stringify(pairs[0].ref)))
      return true
    }
  )
  await history.narrate(volume, narrative, signal)
  const [current] = await history.volumes(signal)
  assert.equal(current.narrative.summary, 'fresh summary')
  assert.doesNotMatch(current.volume.skeleton, /old script/)
  const projected = await history.project(segment({ from: fresh[0].sequence }), [], 20000, signal)
  assert(!JSON.stringify(projected).includes('old script'))
  const page = await history.list({ after: 0 }, signal)
  assert.equal(page.resetAfter, reset.sequence)
  assert.equal(page.items.length, 8)
  assert(page.items.every((item) => item.sequence > reset.sequence))
})

test('INV-15 sealed history stays discoverable in bounded stable pages and originals remain readable', async (t) => {
  const f = await fixture(t, async function* (request) {
    yield* done(request)
  })
  const id = 'search:long'
  const context = createContextRuntime({ sessionId: id, storage: f.storage })
  const history = new RecentContext(id, context, f.storage)
  const signal = new AbortController().signal
  const records = []
  for (let n = 0; n < 40; n++) {
    records.push(await context.append({ kind: 'assistant', body: `script ${n}` }))
    records.push(
      await context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: `result ${n}`,
      })
    )
  }
  const through = await history.cut(segment(), 8, signal)
  assert.equal(through, records[71].sequence)
  await history.seal(0, through, signal)
  const [sealed] = await history.volumes(signal)
  assert.equal(sealed.volume.turns, 36)
  assert(sealed.volume.skeleton.length <= 6000)
  const first = await history.list({ after: 0, limit: 5 }, signal)
  await context.append({ kind: 'assistant', body: 'concurrent new response' })
  const found = [...first.items]
  let cursor = first.nextAfter
  while (cursor !== null) {
    const page = await history.list({ after: cursor, through: first.through, limit: 7 }, signal)
    found.push(...page.items)
    cursor = page.nextAfter
  }
  assert.deepEqual(
    found.map((item) => item.ref),
    records.map((item) => item.ref)
  )
  assert(!JSON.stringify(found).includes('concurrent new response'))
  assert.equal((await context.read(found[1].ref)).text, 'result 0')
  assert.equal((await history.list({ limit: 64 }, signal)).items.length, 64)
  await assert.rejects(history.list({ limit: 65 }, signal), /范围/)
  await assert.rejects(history.list({ after: -1 }, signal), /范围/)
  const aborted = AbortSignal.abort()
  await assert.rejects(history.list({}, aborted), { name: 'AbortError' })
})

test('INV-16 forty business rounds keep runtime context bounded while leases expire and original results survive', {
  skip: platformHasDefaultConfinement
    ? false
    : 'The successful persistent observation needs the default read-only process backend; rejection is covered by context-memory tests.',
}, async (t) => {
  const samples = []
  const started = Date.now()
  let durableRef
  const f = await fixture(
    t,
    async function* (request, f) {
      const frame = runtimeFrame(request)
      samples.push({
        round: f.calls,
        chars: request.materials[0].text.length,
        visible: frame.results.length,
        completedTurns: frame.programFrame.completedTurns,
      })
      assert.equal(request.contextStatus.mode, 'partitioned')
      // 段内历史只往后加；租约已结束的冻结正文在容量不足时一次性退成引用卡，请求始终在窗口内
      assert(
        requestSize(request) / 4 <= request.contextStatus.inputLimit,
        JSON.stringify(samples.at(-1))
      )
      assert(frame.results.length <= 3, JSON.stringify(samples.at(-1)))
      assert.match(frame.observation.text, /persistent-observation/)
      if (f.calls > 4) {
        assert(
          !frame.results.some(
            (item) => item.remainingTurns !== 'task' && item.text.includes('"iteration":1,')
          )
        )
      }
      if (f.calls === 2)
        durableRef = frame.results.find((item) => item.text.includes('"iteration":1,'))?.ref
      if (f.calls === 41) {
        yield* done(request)
        return
      }
      yield {
        type: 'text',
        text: `${marker(request)} execute()\nimport {output} from 'velaros';output({iteration:${f.calls},detail:'x'.repeat(12000)});\n${marker(request)}`,
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      protocol: { defaultRetain: 2 },
      limits: {
        turns: 42,
        outputTokens: 2048,
        safetyTokens: 1024,
        projectionChars: 24000,
        recoveryChars: 6000,
        timeoutMs: 90000,
      },
    },
    // 估算与请求大小成正比：过期结果的冻结正文靠容量规划退成引用卡，而不是随轮数累积
    {
      limits: { contextTokens: 24000, inputTokens: 20000, outputTokens: 2048 },
      estimate: async (request) => ({
        tokens: Math.ceil(requestSize(request) / 4),
        precision: 'estimate',
        basis: 'chars/4',
      }),
    }
  )
  await f.session.observe({
    source: "import {output} from 'velaros';output('persistent-observation');",
  })
  await run(f, 'Run a long task with expiring results')
  assert.equal(f.calls, 41)
  const state = await f.storage.load('s')
  const leases = await f.programs.state()
  assert(leases.leases.length <= 2)
  assert(!leases.leases.some((item) => item.task))
  assert.equal(state.records.filter((item) => item.kind === 'assistant').length, 41)
  assert.equal(
    state.records.filter((item) => /^script:[0-9a-f-]{36}:result$/.test(item.title)).length,
    81
  )
  assert((await f.programs.read(durableRef, 0, 60000)).text.includes('"iteration":1'))
  const steady = samples.slice(5)
  const maxChars = Math.max(...steady.map((item) => item.chars))
  assert(maxChars < 40000, JSON.stringify(samples))
  assert(samples.at(-1).chars <= samples[5].chars + 2000)
  t.diagnostic(
    JSON.stringify({
      modelCalls: f.calls,
      scriptRuns: 81,
      records: state.records.length,
      elapsedMs: Date.now() - started,
      maxFrameChars: maxChars,
      finalFrameChars: samples.at(-1).chars,
      retainedLeases: leases.leases.length,
    })
  )
})

/** 请求指令及全部编码消息的字符计量。 */
function requestSize(request) {
  return request.instructions.length + JSON.stringify(modelRequestEncoder.messages(request)).length
}
/** 每轮净增长约 240 token，这个窗口大约在第 19 轮封一次段。 */
const WINDOW = 9000
test('INV-50 a long run folds by remaining turns: every request fits the window and old history is sealed into volumes', async (t) => {
  const statuses = []
  const f = await fixture(
    t,
    async function* (request, f) {
      statuses.push(request.contextStatus)
      const from = runtimeFrame(request).memoryStatus.segment.from
      const saved = await f.storage.load('s')
      const sequence = new Map(saved.records.map((record) => [record.ref.id, record.sequence]))
      for (const lease of (await f.programs.state()).leases.filter((item) => item.segment))
        assert(sequence.get(lease.ref) > from, '封段后的旧 segment 租约必须释放')
      if (f.calls === 36) {
        yield* done(request)
        return
      }
      yield {
        type: 'text',
        text: `step ${f.calls}\n${marker(request)} execute()\nimport {output} from 'velaros';output({step:${f.calls},detail:'y'.repeat(3000)});\n${marker(request)}`,
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      limits: {
        turns: 40,
        outputTokens: 2048,
        safetyTokens: 1024,
        projectionChars: 1000000,
        recoveryChars: 6000,
        timeoutMs: 120000,
      },
      // 只测按剩余轮数封段；显式整理的卷叙事另有用例
      context: { sources: [], maintenance: false },
    },
    // 估算与请求大小成正比、窗口较小，让封段在几十轮内发生
    {
      limits: { contextTokens: WINDOW + 4000, inputTokens: WINDOW, outputTokens: 2048 },
      estimate: async (request) => ({
        tokens: Math.ceil(requestSize(request) / 4),
        precision: 'estimate',
        basis: 'chars/4',
      }),
    }
  )
  await run(f, 'Keep working in small steps')
  assert.equal(f.calls, 36)
  const window = statuses[0].inputLimit
  assert(statuses.every((status) => status.inputTokens <= window))
  const segments = new Set(statuses.map((status) => status.segment.index))
  assert(segments.size > 1, JSON.stringify(statuses.map((status) => status.segment)))
  assert(statuses.at(-1).segment.volumes >= 1)
  const results = (await f.storage.load('s')).records.filter((item) =>
    /^script:[0-9a-f-]+:result$/.test(item.title)
  )
  assert.equal(results.length, 35, '封段不能重跑生产操作')
  assert.match((await f.programs.read(results[0].ref.id)).text, /"step":1/)
  // 封段之间段号只增不减，段内轮数在新段重新计数
  for (let index = 1; index < statuses.length; index++)
    assert(statuses[index].segment.index >= statuses[index - 1].segment.index)
})

test('INV-53 automatic folds preserve mechanical volumes without paid narration; explicit organize narrates the selected sealed volume once', async (t) => {
  const detailChars = 3000
  const maintenanceCalls = []
  let automaticVolumes
  let originalResult
  const maintenance = {
    id: 'narrator',
    nativeTools: true,
    limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
    async *stream(request) {
      const { snapshot, material } = JSON.parse(request.materials[0].text)
      const explicit = snapshot.requestId !== undefined
      if (explicit) {
        assert.equal(f.calls, 43)
        assert.equal(snapshot.intent.focus, 'Narrate the sealed step outputs')
        assert(snapshot.volume)
        assert.match(snapshot.volume.skeleton, /结果 #/)
        assert.deepEqual(material.volume.ref, snapshot.volume.ref)
      }
      maintenanceCalls.push({
        sessionId: request.cacheKey,
        explicit,
        volume: explicit ? snapshot.volume.ref.id : null,
      })
      const patch = {
        baseRevision: material.baseRevision,
        summary: explicit
          ? 'Narrated the sealed volume'
          : 'Preserved step outputs under capacity pressure',
        unresolved: [],
        ...(explicit
          ? {
              volume: {
                summary: `Volume ${snapshot.volume.from + 1}-${snapshot.volume.through} printed step outputs`,
                evidence: [],
                unresolved: ['decide the final format'],
                negativeAttempts: [`printing again after ${snapshot.volume.through}`],
              },
            }
          : {}),
      }
      yield { type: 'tool-call', value: { id: 'narrate-volume', name: 'submit', input: patch } }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const bases = []
  const activeStates = []
  const statuses = []
  const f = await fixture(
    t,
    async function* (request, f) {
      bases.push(baseText(request))
      activeStates.push(
        JSON.parse(request.materials.findLast((item) => item.origin === 'runtime-view').text)
          .partitions.task.active
      )
      statuses.push(request.contextStatus)
      if (f.calls === 44) {
        yield* done(request)
        return
      }
      assert(!maintenanceCalls.some((call) => call.explicit))
      if (f.calls === 43) {
        automaticVolumes = await new RecentContext('s', f.session.context, f.storage).volumes(
          new AbortController().signal
        )
        assert(automaticVolumes.length > 0)
        assert(automaticVolumes.every((item) => !item.narrative))
        assert(automaticVolumes.some((item) => /结果 #/.test(item.volume.skeleton)))
        const state = await f.storage.load('s')
        for (const record of state.records.filter(
          (item) => item.title === 'context-maintenance:outcome'
        )) {
          const outcome = JSON.parse(await f.storage.get('s', record.objectId))
          assert.equal(outcome.reason, 'pressure')
          assert(!outcome.changes?.volume)
        }
        const record = state.records.find((item) =>
          /^script:[0-9a-f-]{36}:result$/u.test(item.title)
        )
        originalResult = { ref: record.ref, body: await f.storage.get('s', record.objectId) }
      }
      const organize =
        f.calls === 43
          ? "import * as contextFixture from 'test:context-fixture';await contextFixture.organize({focus:'Narrate the sealed step outputs'});"
          : ''
      yield {
        type: 'text',
        text: `step ${f.calls}\n${marker(request)} execute()\nimport {output} from 'velaros';output({step:${f.calls},detail:'y'.repeat(${detailChars})});${organize}\n${marker(request)}`,
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      limits: {
        turns: 60,
        outputTokens: 2048,
        safetyTokens: 1024,
        projectionChars: 1000000,
        recoveryChars: 6000,
        // 44 次真实 Node 执行必须留在维护的 90 秒收尾预留之前；截止期另有确定性测试。
        timeoutMs: 300000,
      },
      context: { sources: [], maintenance: { model: maintenance, execution: 'data' } },
      // 保留真实输出直到封段，验证自动骨架及后续显式整理均不重放业务程序。
      protocol: { defaultRetain: 'segment' },
    },
    {
      limits: {
        contextTokens: WINDOW + 4000,
        inputTokens: WINDOW,
        outputTokens: 2048,
      },
      estimate: async (request) => ({
        tokens: Math.ceil(requestSize(request) / 4),
        precision: 'estimate',
        basis: 'chars/4',
      }),
    }
  )
  const events = await run(f, 'Keep working in small steps')
  assert.equal(events.at(-1).status, 'completed')
  assert.equal(f.calls, 44)
  assert(statuses.every((status) => status.inputTokens <= statuses[0].inputLimit))
  assert(automaticVolumes.length > 0)
  const explicitCalls = maintenanceCalls.filter((call) => call.explicit)
  assert.equal(explicitCalls.length, 1)
  const state = await f.storage.load('s')
  const outcomes = await Promise.all(
    state.records
      .filter((record) => record.title === 'context-maintenance:outcome')
      .map(async (record) => JSON.parse(await f.storage.get('s', record.objectId)))
  )
  assert.equal(
    outcomes.length,
    new Set(maintenanceCalls.map((call) => call.sessionId)).size,
    JSON.stringify(outcomes)
  )
  assert.equal(outcomes.filter((item) => item.changes?.volume).length, 1, JSON.stringify(outcomes))
  assert.equal(
    outcomes.reduce((calls, item) => calls + item.usage.calls, 0),
    maintenanceCalls.length,
    'every real maintenance model call is accounted for, including any failed attempt'
  )
  for (const outcome of outcomes) {
    const calls = maintenanceCalls.filter((call) => call.sessionId === outcome.sessionId)
    assert(calls.length > 0)
    assert.equal(outcome.usage.calls, calls.length)
    assert.equal(outcome.status, 'applied', JSON.stringify(outcome))
    assert.equal(outcome.error, null)
    assert.equal(outcome.delivery.status, 'completed')
    if (calls.some((call) => call.explicit)) {
      assert.equal(outcome.reason, 'boundary')
      assert(outcome.changes.volume)
    } else {
      assert.equal(outcome.reason, 'pressure')
      assert(!outcome.changes.volume)
    }
  }
  const volumes = await new RecentContext('s', f.session.context, f.storage).volumes(
    new AbortController().signal
  )
  const narrated = volumes.filter((item) => item.narrative)
  assert.equal(narrated.length, 1)
  assert.equal(narrated[0].ref.id, explicitCalls[0].volume)
  assert.match(narrated[0].narrative.summary, /printed step outputs/)
  const restored = (await f.programs.read(originalResult.ref.id, 0, 60000)).text
  assert.equal(restored, originalResult.body)
  assert.match(restored, /"step":1/)
  assert(restored.includes('y'.repeat(detailChars)))
  // 叙事和长期单随下一次底座重建进入主线请求
  const narrated_base = bases.find((base) => base.includes('这一卷的叙事'))
  assert(narrated_base)
  assert.match(narrated_base, /printed step outputs/)
  assert(
    activeStates.some((active) =>
      active.items.some(
        (item) => item.kind === 'question' && item.text === 'decide the final format'
      )
    )
  )
  assert.match(narrated_base, /否定尝试[^\n]*：\["printing again after \d+"/)
})

test('automatic history: actual missed seals only advance warm preparation for verified continuing work', async (t) => {
  let work = 0,
    round = 0
  const dispatches = []
  const model = {
    nativeTools: true,
    limits: { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 },
    estimate: async (request) => ({
      tokens:
        request.mode === 'maintenance'
          ? 1700
          : work >= 7
            ? round >= 3
              ? round === 4 && work >= 8
                ? 23000
                : 17850
              : 19900
            : 17400,
      precision: 'exact',
      basis: 'fixture',
    }),
  }
  const assistant = {
    id: 'slow',
    ...model,
    async *stream(request, signal) {
      dispatches.push([round, work])
      if (round < 3) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return
      }
      const { records } = JSON.parse(request.materials[0].text)
      yield {
        type: 'tool-call',
        value: {
          name: 'submit',
          id: 's',
          input: {
            summary: 'Tests inspected',
            negativeAttempts: [],
            unresolved: [],
            evidence: [records.at(-1).ref],
          },
        },
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const f = await fixture(
    t,
    async function* (request) {
      work++
      if (round >= 3)
        yield {
          type: 'usage',
          inputTokens: 17000 + work * 100,
          cacheReadTokens: 16100,
          outputTokens: 60,
        }
      if (work === 9) {
        yield* done(request)
        return
      }
      // 每步交付不同的证据，避免重复程序触发停滞反思并主动重建请求前缀。
      const program = block(
        request,
        `import {output} from 'velaros';output('step-${work}:' + 'x'.repeat(1000));`
      )
      const options = {
        plan: [
          { title: 'Inspect', status: 'in_progress' },
          { title: 'Verify', status: 'pending', after: [1] },
        ],
      }
      yield {
        type: 'text',
        text:
          'Inspect ' +
          work +
          '\n' +
          (round === 4 && work === 5
            ? program.replace('execute()', 'execute(' + JSON.stringify(options) + ')')
            : program),
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      protocol: { transport: 'text' },
      modelTools: { concurrency: 2 },
      context: {
        sources: [],
        memory: { recentRecords: 2 },
        maintenance: { model: assistant, automatic: { mode: 'apply', minIntervalTurns: 8 } },
      },
    },
    model
  )
  const rows = []
  for (round = 1; round <= 4; round++) {
    work = 0
    await run(f, { task: 'new', text: 'Verify parser ' + round })
    const ledger = await f.session.taskLedger()
    assert.equal(ledger.totals.work.calls, 9)
    if (round === 3) assert.equal(ledger.historyJobs.length, 0)
    rows.push(
      ...ledger.historyJobs.map((job) => [
        job.schedule.trigger,
        job.schedule.timing?.sealMisses ?? 0,
        job.outcome,
      ])
    )
  }
  assert.deepEqual(
    dispatches,
    [
      [1, 3],
      [2, 3],
      [4, 8],
    ],
    JSON.stringify(rows)
  )
  assert.deepEqual(rows, [
    ['runway', 0, 'cancelled'],
    ['runway', 0, 'cancelled'],
    ['latency', 2, 'adopted'],
  ])
})

test('automatic history: lead is bounded by measured headroom and seal cancellations are censored', () => {
  const good = [
    { ms: 1010, sealed: false },
    { ms: 1809, sealed: false },
  ]
  const gaps = [280, 200, 220, 230, 7100]
  assert.equal(historyTimingEstimate(gaps, good.slice(0, 1), 7), undefined)
  assert.equal(historyTimingEstimate([200], good, 7), undefined)
  const timing = historyTimingEstimate(gaps, good, 7)
  assert.deepEqual(timing, {
    intervalMs: 220,
    preparationMs: 1809,
    availableMs: 1540,
    requiredTurns: 9,
    intervalSamples: 5,
    preparationSamples: 2,
    sealMisses: 0,
  })
  const sample = {
    cacheRatio: 0.9,
    cacheSamples: 4,
    safeTurns: 7,
    growth: 220,
    inputLimit: 24000,
    inputTokens: 17800,
    timing,
  }
  assert(historyLead(sample, false))
  assert(!historyLead(sample, true))
  assert.equal(
    historyTiming({}, undefined, { ...sample, trigger: 'occupancy' }, false, false),
    'latency'
  )
  for (const changes of [
    { timing: undefined },
    { safeTurns: 0 },
    { safeTurns: 10 },
    { inputTokens: 17500 },
    { cacheRatio: null },
    { cacheRatio: 0.1 },
    { cacheSamples: 1 },
  ])
    assert(!historyLead({ ...sample, ...changes }, false))
  const censored = historyTimingEstimate(
    gaps,
    [
      { ms: 76, sealed: true },
      { ms: 114, sealed: true },
    ],
    7
  )
  assert.equal(censored.preparationSamples, 0)
  assert.equal(censored.sealMisses, 2)
  assert.equal(censored.preparationMs, 114)
  assert(historyLead({ ...sample, timing: censored }, false))
})

test('automatic history: work suggestions bind to visible step receipts and collaboration counts omit private messages', () => {
  const plan = {
    taskId: 't',
    steps: [
      { title: 'Run tests', status: 'pending', waitFor: ['execution'] },
      { title: 'Review', status: 'pending', waitFor: ['worker'] },
    ],
  }
  const jobs = [{ executionId: 'execution', status: 'failed', resultRef: 'r' }]
  const children = [
    {
      id: 'worker',
      parentTaskId: 't',
      status: 'waiting',
      pending: [{ message: 'PRIVATE_MESSAGE' }],
    },
    { id: 'stranger', parentTaskId: 'other', status: 'running' },
  ]
  const work = projectWork(plan, 't', jobs, children)
  assert.deepEqual(work.focus, { step: 2, action: 'reply' })
  assert.deepEqual(projectWork(plan, 't', jobs, []).focus, { step: 1, action: 'review' })
  const snapshot = historyWork({ taskId: 't', work, children, jobs }, plan)
  assert.deepEqual(snapshot.collaboration, { running: 0, awaitingReply: 1, delivered: 0 })
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_MESSAGE/)
  const visible = new Set(['r', 'other'])
  const steps = reviewSteps(plan, snapshot, visible)
  assert.deepEqual(steps, [{ step: 1, title: 'Run tests', status: 'review', resultIds: ['r'] }])
  assert.deepEqual(reviewSteps({ ...plan, steps: plan.steps.slice(1) }, snapshot, visible), [])
  assert.deepEqual(reviewSteps(plan, snapshot, new Set(['other'])), [])
  const suggestion = { step: 1, resultId: 'r', check: 'Check CRLF failure' }
  assert.deepEqual(
    supportedChecks(steps, visible, [{ ...suggestion, resultId: 'other' }, suggestion, suggestion]),
    [suggestion]
  )
  for (const bad of [
    { step: 2 },
    { resultId: 'unknown' },
    { check: ' ' },
    { check: 'x'.repeat(161) },
  ])
    assert.equal(supportedChecks(steps, visible, [{ ...suggestion, ...bad }]), undefined)
  assert.equal(supportedChecks(steps, new Set(), [suggestion]), undefined)
})

test('automatic history: postpone only a verified last step with uninterrupted warm samples', () => {
  const task = {
    id: 'task',
    plan: { taskId: 'task', steps: [{ status: 'done' }, { status: 'in_progress', after: [1] }] },
    capsule: { openQuestions: [] },
    mandatory: [],
  }
  const forecast = { trigger: 'occupancy', cacheRatio: 0.8, cacheSamples: 4, safeTurns: 2 }
  const project = (jobs = [], children = [], plan = task.plan) =>
    historyWork({
      taskId: task.id,
      jobs,
      children,
      work: projectWork(plan, task.id, jobs, children),
    })
  const decide = (work, changes = {}, state = task) =>
    historyTiming(state, work, { ...forecast, ...changes }, false, false)
  const ready = project()
  assert.equal(decide(ready), 'final-step')
  assert.equal(historyTiming(task, ready, forecast, true, false), 'explicit')
  assert.equal(historyTiming(task, ready, forecast, false, true), 'resumed')
  for (const trigger of ['faults', 'runway']) assert.equal(decide(ready, { trigger }), 'urgent')
  for (const sample of [{ cacheRatio: null }, { cacheRatio: 0.1 }, { cacheSamples: 1 }])
    assert.equal(decide(ready, sample), 'cache')
  assert.equal(decide(ready, { safeTurns: 1 }), 'headroom')
  assert.equal(decide(ready, {}, { ...task, plan: undefined }), 'no-plan')
  const blocked = {
    ...task.plan,
    steps: [{ ...task.plan.steps[0], waitFor: ['undelivered'] }, task.plan.steps[1]],
  }
  assert.equal(decide(project([], [], blocked), {}, { ...task, plan: blocked }), 'unfinished')
  assert.equal(decide(project([{ status: 'running' }])), 'busy')
  assert.equal(decide(project([{ status: 'failed' }])), 'busy')
  assert.equal(
    decide(
      project(
        [],
        ['a', 'b'].map((id) => ({ id, parentTaskId: 'task', status: 'running' }))
      )
    ),
    'busy'
  )
  assert.equal(
    decide(
      project(
        [],
        [
          {
            parentTaskId: 'task',
            status: 'completed',
            result: { id: 'a' },
            delivery: { status: 'completed' },
            pending: ['question'],
          },
        ]
      )
    ),
    'busy'
  )
  assert.equal(decide(ready, {}, { ...task, capsule: { openQuestions: ['?'] } }), 'busy')
  assert.equal(
    decide(ready, {}, { ...task, mandatory: [{ effect: 'unknown', outcome: 'succeeded' }] }),
    'busy'
  )
})

test('automatic history: bind the actual output suffix and put business evidence before process noise', () => {
  const header = JSON.stringify({
    origin: 'runtime-execution',
    ref: { sessionId: 's', id: 'r' },
    sourceRef: 'code',
  })
  const source = header + '\nOUTPUT\nprivate script\nOUTPUT\n'
  const output = JSON.stringify({
    executionId: 'x',
    mode: 'execute',
    checked: true,
    metrics: { durationMs: 99 },
    result: {
      process: {
        exitCode: 1,
        launched: false,
        timedOut: true,
        signal: 'SIGTERM',
        stdout: 'x'.repeat(3000),
        stderr: 'failure',
        confinement: { backend: 'none' },
        logPath: '/tmp/private',
      },
      failed: true,
      unsettled: ['publish'],
      value: { default: 'C17' },
    },
  })
  const entry = (text) => ({
    role: 'user',
    ref: 'r',
    outputChars: text.length,
    outputFingerprint: scriptOutputs.hash(['s', 'r', 'code', text]),
  })
  const view = historyResultText('s', entry(output), source + output)
  assert.match(view.slice(0, 220), /C17/)
  assert.doesNotMatch(view, /private|confinement|durationMs|executionId/)
  const result = JSON.parse(view).result
  assert.deepEqual(result.process, {
    exitCode: 1,
    launched: false,
    timedOut: true,
    signal: 'SIGTERM',
  })
  assert.deepEqual(result.unsettled, ['publish'])
  assert.equal(result.failed, true)
  assert.equal(result.stderr, 'failure')
  assert.equal(result.stdout.length, 3000)
  for (const text of ['test\nOUTPUT\nresult', '{"blocks":[]}\ntext', '{"result":{"value":"C17"}}'])
    assert.equal(historyResultText('s', entry(text), source + text), text)
  assert.equal(historyResultText('s', entry(output), source + output + '!'), undefined)
  assert.equal(
    historyResultText('s', entry(output), source.replace('code', 'other') + output),
    undefined
  )
  assert.equal(
    historyResultText('s', { ...entry(output), outputFingerprint: undefined }, source + output),
    undefined
  )
})

test('serial history: warm cache at 80% retains complete recent evidence even without a digest', async (t) => {
  let work = 0
  let summaryAt
  let archive
  const limits = { contextTokens: 140000, inputTokens: 100000, outputTokens: 4096 }
  const maintenance = {
    id: 'offline-summary',
    nativeTools: true,
    limits,
    estimate: async () => ({ tokens: 15500, precision: 'exact', basis: 'fixture' }),
    async *stream(request) {
      summaryAt = work
      archive = JSON.parse(request.materials[0].text)
      throw new Error('assistant unavailable')
    },
  }
  const f = await fixture(
    t,
    async function* (request) {
      work++
      if (work === 37) return yield* done(request)
      yield { type: 'usage', inputTokens: 79000, cacheReadTokens: 78000, outputTokens: 70 }
      yield {
        type: 'text',
        text: block(
          request,
          `import {output} from 'velaros';output({step:${work},receipt:'verified-' + (${work} * 17),details:'x'.repeat(1300)});`
        ),
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      protocol: { transport: 'text', defaultRetain: 1 },
      limits: { turns: 40 },
      context: {
        sources: [],
        maintenance: { model: maintenance, automatic: { mode: 'serial' } },
      },
    },
    {
      nativeTools: true,
      limits,
      estimate: async (request) => ({
        tokens: work < 36 ? 79000 : request.history?.length < 24 ? 18000 : 80000,
        precision: 'exact',
        basis: 'fixture',
      }),
    }
  )
  const events = await run(
    f,
    'Check deployment\n' + 'a'.repeat(2500) + '\nKeep the stable channel untouched.'
  )
  assert.equal(summaryAt, 36)
  assert.match(archive.goal, /Keep the stable channel untouched/)
  assert(archive.records.length > 16)
  assert(archive.records.some((r) => r.text.includes('verified-17"')))
  const next = modelText(f.frames[36])
  assert.match(
    next,
    /verified-527"/,
    'step 31 was outside the old four-turn tail and its lease expired'
  )
  assert.match(next, /verified-612"/)
  assert.doesNotMatch(next, /verified-170"/)
  assert.match(next, /Keep the stable channel untouched/)
  assert.deepEqual(
    events.filter((e) => e.type === 'context-compaction').map((e) => e.phase),
    ['started', 'applied']
  )
})

for (const outcome of ['submit', 'failure', 'cancel', 'multi-read']) {
  test(`serial history: wait at the actual cut and rebuild before the next request (${outcome})`, async (t) => {
    let work = 0
    let calls = 0
    const order = []
    const reads = outcome === 'multi-read'
    let prior, source
    const controller = new AbortController()
    const maintenance = {
      id: 'serial-history',
      nativeTools: true,
      limits: { contextTokens: 32000, inputTokens: 24000, outputTokens: 2048 },
      estimate: async () => ({ tokens: 1700, precision: 'exact', basis: 'maintenance' }),
      async *stream(request) {
        calls++
        order.push('summary')
        if (outcome === 'cancel') {
          controller.abort()
          await new Promise(() => {})
        }
        if (outcome === 'failure') throw new Error('assistant offline')
        const { records, final } = JSON.parse(request.materials[0].text)
        source ??= records.find((r) => r.chars > r.text.length)?.ref ?? records.at(-1).ref
        if (reads) {
          if (prior) {
            assert.equal(request.cacheKey, prior.cacheKey)
            assert.equal(request.instructions, prior.instructions)
            assert.deepEqual(request.response, prior.response)
            assert.deepEqual(request.history.slice(0, -1), modelRequestEncoder.messages(prior))
            assert.equal(records, undefined)
          }
          prior = request
          if (calls < 4) {
            assert.equal(final, false)
            yield {
              type: 'tool-call',
              value: {
                name: 'read',
                id: 'page-' + calls,
                input: { ref: source, offset: 1600 + 100 * (calls - 1), limit: 100 },
              },
            }
            yield { type: 'usage', inputTokens: 1100, outputTokens: 100 }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          assert.equal(final, true)
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
        yield {
          type: 'tool-call',
          value: {
            name: 'submit',
            id: 'summary',
            input: {
              summary: 'Serial digest',
              negativeAttempts: [],
              unresolved: [],
              evidence: [source],
            },
          },
        }
        yield { type: 'usage', inputTokens: 1100, outputTokens: 100 }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const f = await fixture(
      t,
      async function* (request) {
        work++
        order.push('work' + work)
        if (work === 9) return yield* done(request)
        yield {
          type: 'text',
          text: block(
            request,
            "import {output} from 'velaros';output('x'.repeat(" + (reads ? 2600 : 1600) + '));'
          ),
        }
        yield { type: 'finish', reason: 'stop' }
      },
      {
        protocol: { transport: 'text' },
        modelTools: { concurrency: 1 },
        context: {
          sources: [],
          memory: { recentRecords: 2 },
          maintenance: {
            model: maintenance,
            // 后台超时设为 1ms，串行摘要等待更久仍须被采用。
            automatic: { mode: 'serial', timeoutMs: 1 },
          },
        },
      },
      {
        nativeTools: true,
        limits: { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 },
        estimate: async (request) => ({
          // 模拟高水位、重建后减少、下一轮又收到大结果。相邻两次预测不能重复整理。
          tokens: work < 7 ? 17400 : work === 7 && request.history?.length < 10 ? 4300 : 19900,
          precision: 'exact',
          basis: 'work',
        }),
      }
    )
    const events = []
    for await (const event of f.session.submit('Check the parser', controller.signal)) {
      events.push(event)
      if (event.type === 'context-compaction') order.push(event.phase)
    }
    assert.equal(calls, reads ? 4 : 1, JSON.stringify(order))
    assert.deepEqual(order.slice(0, 9), [
      'work1',
      'work2',
      'work3',
      'work4',
      'work5',
      'work6',
      'work7',
      'started',
      'summary',
    ])
    if (outcome === 'cancel') {
      assert.equal(work, 7)
      assert(!order.includes('applied'))
      return
    }
    assert.equal(events.at(-1).status, 'completed')
    assert.deepEqual(order.slice(reads ? 12 : 9), ['applied', 'work8', 'work9'])
    assert.deepEqual(
      events
        .filter((e) => e.type === 'turn' && e.compactedInputTokens !== undefined)
        .map((e) => e.compactedInputTokens),
      [4300]
    )
    assert.equal(modelText(f.frames[7]).includes('Serial digest'), outcome === 'submit' || reads)
    assert.match(f.frames[7].protocol, /上下文已整理|Context was compacted/)
    assert.doesNotMatch(
      f.frames[6].protocol + f.frames[8].protocol,
      /上下文已整理|Context was compacted/
    )
    const ledger = await f.session.taskLedger()
    assert.equal(ledger.totals.history.calls, calls)
    if (outcome === 'submit' || reads) assert.equal(ledger.historyJobs[0].outcome, 'adopted')
  })
}

for (const mode of [
  'plan-review',
  'plan-changed',
  'overflow',
  'single',
  'complete',
  'apply',
  'shadow',
  'foreign',
  'cancel',
  'missing',
  'serial',
  'read',
  'steer',
  'stalled',
  'budget',
  'warm',
  'incremental',
  'tiny',
  'reset',
  'default',
  'lazy',
  'unavailable',
  'length',
  'roomy',
  'disabled',
]) {
  test(`automatic history: independent maintenance without extra work turns (${mode})`, async (t) => {
    let work = 0
    let calls = 0
    let cancelled = false
    const first = Promise.withResolvers()
    const batches = []
    const keys = []
    const dispatches = []
    let beforeCompletion
    const maintenance = {
      id: 'context-only',
      nativeTools: true,
      limits: { contextTokens: 32000, inputTokens: 24000, outputTokens: 2048 },
      estimate: async () => ({ tokens: 1700, precision: 'exact', basis: 'maintenance' }),
      async *stream(request, signal) {
        calls++
        keys.push(request.cacheKey)
        dispatches.push(work)
        assert.equal(request.mode, 'maintenance')
        const { records, previousSummary, work: review } = JSON.parse(request.materials[0].text)
        if (mode.startsWith('plan-')) {
          assert.equal(review.steps.length, 1)
          assert.equal(review.steps[0].title, 'Check parser')
        } else assert.equal(review, undefined)
        if (mode === 'incremental' && calls === 2)
          assert.equal(previousSummary, 'HISTORY_DIGEST_MARKER')
        if (mode === 'stalled') await new Promise(() => {})
        if (mode === 'cancel') {
          await new Promise((resolve) =>
            signal.addEventListener(
              'abort',
              () => {
                cancelled = true
                resolve()
              },
              { once: true }
            )
          )
          return
        }
        if (records) batches.push(records.map((r) => r.ref.id))
        const ref = records?.at(-1)?.ref ?? firstRef
        firstRef = ref
        if (['apply', 'reset', 'steer'].includes(mode)) await first.promise
        const read = mode === 'read' && calls === 1
        if (mode === 'length') {
          yield { type: 'usage', inputTokens: 1100, outputTokens: request.outputTokens }
          yield { type: 'finish', reason: 'length' }
          return
        }
        if (mode === 'overflow') {
          for (let i = 0; i < 5; i++)
            yield { type: 'tool-call', value: { name: 'read', id: 'r' + i, input: { ref } } }
          yield { type: 'usage', inputTokens: 1100, outputTokens: 100, cacheReadTokens: 500 }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        yield {
          type: 'tool-call',
          value: {
            name: read ? 'read' : 'submit',
            id: 'c' + calls,
            input: read
              ? { ref, offset: 0, limit: 100 }
              : {
                  ...(mode.startsWith('plan-')
                    ? { suggestedChecks: [{ step: 1, resultId: ref.id, check: 'REVIEW_MARKER' }] }
                    : {}),
                  summary: 'HISTORY_DIGEST_MARKER' + (mode === 'tiny' ? 'x'.repeat(2400) : ''),
                  negativeAttempts: [],
                  unresolved: ['Verify parser'],
                  evidence: [mode === 'foreign' ? { ...ref, sessionId: 'other' } : ref],
                },
          },
        }
        yield { type: 'usage', inputTokens: 1100, outputTokens: 100, cacheReadTokens: 500 }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    let firstRef
    const f = await fixture(
      t,
      async function* (request) {
        if (request.mode === 'maintenance') {
          assert.equal(mode, 'default')
          yield* maintenance.stream(request)
          return
        }
        work++
        assert.equal(request.mode, 'work')
        if (work === 5 && mode === 'reset')
          await f.session.context.append({
            kind: 'event',
            title: 'search:history-reset',
            body: '{}',
          })
        if (work === 5 && (mode === 'steer' || mode === 'roomy'))
          await f.session.steer('Preserve the public interface')
        if (work === 6) first.resolve()
        if (mode === 'warm')
          yield {
            type: 'usage',
            inputTokens: 17000 + work * 100,
            outputTokens: 60,
            cacheReadTokens: 16100,
          }
        if (work === 9) {
          if (mode === 'warm') beforeCompletion = await f.storage.load('s')
          yield* done(request)
          return
        }
        yield {
          type: 'text',
          text:
            'Checked parser ' +
            work +
            '\n' +
            block(
              request,
              "import {output} from 'velaros';output('step " +
                work +
                "' + 'x'.repeat(" +
                (mode === 'tiny'
                  ? 1
                  : ['read', 'single', 'overflow'].includes(mode)
                    ? 2600
                    : 1000) +
                '));'
            ).replace(
              ' execute()',
              mode.startsWith('plan-') && (work === 1 || (mode === 'plan-changed' && work === 5))
                ? ' execute(' +
                    JSON.stringify({
                      plan: [
                        { title: work === 1 ? 'Check parser' : 'Changed', status: 'in_progress' },
                      ],
                    }) +
                    ')'
                : ' execute()'
            ),
        }
        yield { type: 'finish', reason: 'stop' }
      },
      {
        protocol: { transport: 'text' },
        modelTools: {
          concurrency:
            mode === 'serial' ? 1 : ['read', 'complete', 'overflow'].includes(mode) ? 4 : 2,
        },
        context: {
          sources: [],
          memory: { recentRecords: 2 },
          maintenance:
            mode === 'default'
              ? undefined
              : mode === 'disabled'
                ? false
                : {
                    routeKey: mode === 'warm' ? 'primary' : undefined,
                    model:
                      mode === 'missing'
                        ? undefined
                        : mode === 'lazy'
                          ? async () => maintenance
                          : mode === 'unavailable'
                            ? async () => {
                                throw new Error('offline')
                              }
                            : maintenance,
                    automatic: {
                      mode: mode === 'shadow' ? 'shadow' : 'apply',
                      minIntervalTurns: mode === 'incremental' ? 3 : 20,
                      maxTokensPerJob: mode === 'budget' ? 1200 : 24000,
                      timeoutMs: 4500,
                    },
                  },
        },
      },
      {
        nativeTools: mode !== 'missing',
        limits: { contextTokens: 40000, inputTokens: 24000, outputTokens: 2048 },
        estimate: async (request) => ({
          tokens:
            request.mode === 'maintenance'
              ? 1700
              : mode === 'roomy'
                ? 1300 + work * 160
                : work >= 7
                  ? mode === 'warm'
                    ? 18500
                    : 19900
                  : 17400,
          precision: 'exact',
          basis: 'work',
        }),
      }
    )
    await run(f, 'Fix the parser')
    assert.equal(work, 9)
    if (mode === 'roomy') {
      assert.equal(calls, 0)
      assert.equal((await f.session.taskLedger()).totals.history.calls, 0)
      return
    }
    assert.equal(
      calls,
      ['missing', 'serial', 'budget', 'disabled', 'unavailable'].includes(mode)
        ? 0
        : ['read', 'incremental', 'default'].includes(mode)
          ? 2
          : 1
    )
    assert.equal(cancelled, mode === 'cancel')
    if (
      ['apply', 'shadow', 'disabled', 'serial', 'read', 'overflow', 'single', 'complete'].includes(
        mode
      )
    ) {
      const ledger = await f.session.taskLedger()
      assert.equal(ledger.gaps, 0)
      assert.equal(ledger.totals.work.calls, work)
      assert.equal(ledger.totals.history.calls, calls)
      assert.equal(
        ledger.totals.history.unusedCalls,
        ['shadow', 'overflow'].includes(mode) ? calls : 0
      )
      const receipts = ledger.requests.filter((r) => r.role === 'history').map((r) => r.history)
      assert.deepEqual(
        receipts.map((r) => r.outcome),
        mode === 'overflow'
          ? ['call-limit']
          : mode === 'read'
            ? ['read', 'submit']
            : calls
              ? ['submit']
              : []
      )
      assert.deepEqual(
        receipts.map((r) => r.readOffered),
        mode === 'read' ? [true, false] : calls ? [mode === 'overflow'] : []
      )
      assert.equal(ledger.totals.history.knownInput, 1100 * calls)
      if (mode === 'shadow') assert.equal(receipts[0].mode, 'shadow')
    }
    if (mode === 'length') {
      const ledger = await f.session.taskLedger()
      const id = ledger.historyJobs[0].requestIds[0]
      assert.ok(id)
      const root = await f.runtime.trace('s')
      const branch = root.branches.find((b) => b.kind === 'context')
      const page = await f.runtime.trace('s', { sessionId: branch.sessionId, fullContent: true })
      assert.equal(page.turns[0].turn, 0)
      assert.equal(ledger.requests.find((r) => r.requestId === id).finishReason, 'length')
      const decision = JSON.parse(page.turns[0].decision.body)
      assert.equal(decision.error.code, 'OUTPUT_LIMIT')
      assert.match(decision.error.message, /2048 tokens/)
    }
    const expectedJobs = {
      apply: 'adopted',
      read: 'adopted',
      serial: 'capacity',
      budget: 'budget',
      disabled: null,
      shadow: 'shadow',
      tiny: 'not-shorter',
      overflow: 'rejected',
      warm: 'ended-unsealed',
      cancel: 'cancelled',
    }
    if (Object.hasOwn(expectedJobs, mode)) {
      const ledger = await f.session.taskLedger()
      assert.deepEqual(
        ledger.historyJobs.map((j) => j.outcome),
        expectedJobs[mode] ? [expectedJobs[mode]] : []
      )
      assert.equal(
        ledger.historyJobs.flatMap((j) => j.requestIds).length,
        ledger.totals.history.calls
      )
      if (mode === 'warm') {
        assert.equal(ledger.historyJobs[0].schedule.reason, 'no-plan')
        assert.ok(ledger.historyJobs[0].schedule.safeTurns >= 1)
        assert(ledger.historyJobs[0].readyAt)
        assert.equal(ledger.historyJobs[0].sealedAt, null)
      }
      if (mode === 'apply' || mode === 'tiny') {
        assert(ledger.historyJobs[0].sealedAt)
        assert.equal(ledger.historyJobs[0].schedule.cacheRatio, null)
      }
      assert.doesNotMatch(
        JSON.stringify(ledger.historyJobs),
        /HISTORY_DIGEST_MARKER|Checked parser|Fix the parser/
      )
    }
    const records = (await f.storage.load('s')).records
    const timings = records.filter((r) => r.title === 'context-maintenance:timing')
    if (['serial', 'budget', 'disabled', 'missing', 'unavailable', 'overflow'].includes(mode))
      assert.equal(timings.length, 0)
    if (['apply', 'read', 'warm', 'shadow'].includes(mode)) {
      assert.equal(timings.length, 1)
      const saved = JSON.parse(await f.storage.get('s', timings[0].objectId))
      assert.deepEqual(Object.keys(saved).sort(), ['key', 'samples'])
      assert.match(saved.key, /^[a-f0-9]{64}$/)
      assert.equal(saved.samples.length, 1)
      assert.deepEqual(Object.keys(saved.samples[0]).sort(), ['ms', 'sealed'])
      assert.equal(saved.samples[0].sealed, false)
      assert(saved.samples[0].ms > 0)
    }
    assert(
      !records.some(
        (r) => r.title === 'context-maintenance:request' || r.title === 'context:projection-policy'
      )
    )
    if (calls) {
      assert(keys[0])
      assert(keys.every((key) => key === keys[0]))
      assert(!f.frames.some((frame) => frame.mode === 'work' && frame.cacheKey === keys[0]))
    }
    if (mode === 'incremental') {
      assert.equal(batches.length, 2)
      assert(!batches[1].some((ref) => batches[0].includes(ref)))
    }
    if (mode === 'warm') {
      assert.ok(
        dispatches[0] === 8,
        'background preparation must precede the fixed fold threshold: ' + dispatches
      )
      assert.equal(f.frames.at(-1).contextStatus.segment.index, 1)
      // 用新实例只读持久快照，既不依赖进程内候选也不再发模型请求。
      const state = beforeCompletion
      const record = state.records.findLast((r) => r.title === 'context-maintenance:prepared')
      const { from, reset, digest } = JSON.parse(await f.storage.get('s', record.objectId))
      const restore = (language) =>
        new AutomaticContext(
          's',
          f.storage,
          {},
          { mode: 'apply' },
          maintenance,
          { maintenance: { routeKey: 'primary' } },
          language
        )
      const follow = (id, route) =>
        new AutomaticContext(
          's',
          f.storage,
          {},
          { mode: 'apply' },
          async () => assert.fail('sealing must not resolve a driver'),
          { maintenance: { routeKey: route } },
          'zh',
          id
        )
      assert.deepEqual(
        await follow(maintenance.id, 'primary').candidate(state, from, digest.through, reset),
        digest
      )
      assert.equal(
        await follow('other', 'primary').candidate(state, from, digest.through, reset),
        undefined
      )
      assert.equal(
        await follow(maintenance.id, 'other').candidate(state, from, digest.through, reset),
        undefined
      )
      const reopened = restore('zh')
      assert.equal(await restore('en').candidate(state, from, digest.through, reset), undefined)
      assert.deepEqual(await reopened.candidate(state, from, digest.through, reset), digest)
      assert.equal(await reopened.candidate(state, from, digest.through, reset + 1), undefined)
      assert.equal(await reopened.candidate(state, from, digest.through - 1, reset), undefined)
      assert.equal(calls, 1)
    }
    if (mode.startsWith('plan-')) {
      const state = await f.storage.load('s')
      const candidate = state.records.find((r) => r.title === 'context-maintenance:prepared')
      assert.equal(
        JSON.parse(await f.storage.get('s', candidate.objectId)).digest.suggestedChecks[0].check,
        'REVIEW_MARKER'
      )
      assert.equal(state.task.plan.steps[0].status, 'in_progress')
      assert.equal(
        f.frames.some((req) => baseText(req).includes('REVIEW_MARKER')),
        mode === 'plan-review'
      )
    }
    const used = [
      'plan-review',
      'plan-changed',
      'single',
      'complete',
      'apply',
      'read',
      'incremental',
      'warm',
      'default',
      'lazy',
    ].includes(mode)
    assert.equal(
      records.some((r) => r.title === 'context-maintenance:prepared'),
      used || mode === 'tiny'
    )
    assert.equal(
      records.some((r) => r.title === 'context-maintenance:shadow'),
      mode === 'shadow'
    )
    assert(!f.frames.slice(0, 7).some((req) => baseText(req).includes('HISTORY_DIGEST_MARKER')))
    assert.equal(
      f.frames.slice(7).some((req) => baseText(req).includes('HISTORY_DIGEST_MARKER')),
      used && mode !== 'warm'
    )
    if (mode === 'apply') {
      const task = (await f.storage.load('s')).task
      assert.equal(task.usage.contextCalls, 1)
      assert.equal(task.usage.mainCalls, 9)
    }
    assert.equal(records.filter((r) => /^script:.*:result$/.test(r.title)).length, 8)
  })
}

test('warm history plans one turn earlier and skips dispatch when the seal is imminent', () => {
  const status = {
    inputTokens: 16216,
    inputLimit: 26000,
    runway: { turns: 6, growthPerTurn: 1601 },
  }
  const forecast = { safeTurns: 2, cacheRatio: 0.83, cacheSamples: 6 }
  assert.equal(historyWindow(status, forecast, undefined, false), 'advance')
  assert.equal(
    historyWindow(
      { ...status, inputTokens: 20572, runway: { turns: 5, growthPerTurn: 1040 } },
      { ...forecast, safeTurns: 1 },
      undefined,
      false
    ),
    'late'
  )
  assert.equal(
    historyWindow(
      { ...status, inputTokens: 19720, runway: { turns: 6, growthPerTurn: 1040 } },
      forecast,
      undefined,
      false
    ),
    'late'
  )
  assert.equal(
    historyWindow(
      { ...status, inputTokens: 19928, runway: { turns: 5, growthPerTurn: 1040 } },
      { ...forecast, safeTurns: 1 },
      undefined,
      false
    ),
    'late'
  )
  assert.equal(historyWindow(status, forecast, undefined, true), 'normal')
  assert.equal(historyWindow(status, { ...forecast, cacheSamples: 1 }, undefined, false), 'normal')
  assert.equal(historyWindow(status, { ...forecast, cacheRatio: 0.1 }, undefined, false), 'normal')
})
