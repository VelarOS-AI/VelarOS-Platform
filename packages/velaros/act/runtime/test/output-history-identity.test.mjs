import assert from 'node:assert/strict'
import { test } from 'node:test'

import { localContextStorage } from '@velaros-ai/context/node'
import { scriptOutputs } from '@velaros-ai/script'

import { ContextMemory } from '../../../dist/act/runtime/impl/ContextMemory.js'
import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'
import { RecentContext } from '../../../dist/act/runtime/impl/RecentContext.js'
import { materialHistoryDelta, projectMaterial } from '../../../dist/act/runtime/utils/materials.js'

import { historyEntries } from './support/model-turn.mjs'
import { createTestRuntime as createRuntime } from './support/runtime-fixture.mjs'

const signal = new AbortController().signal

async function fixture(t, promptLanguage = 'en') {
  const storage = localContextStorage({ path: ':memory:' })
  const requests = []
  const runtime = await createRuntime({
    storage,
    modules: [],
    model: {
      id: 'output-history-identity',
      limits: { contextTokens: 200000, inputTokens: 180000, outputTokens: 4096 },
      estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
      stream(request) {
        requests.push(request)
        assert.fail('Projection must not invoke a model')
      },
    },
  })
  t.after(() => runtime.close())
  const session = await runtime.openSession('s')
  await session.context.append({ kind: 'user', body: 'Inspect synthetic material.' })
  const programs = new ProgramContext('s', session.context, storage)
  const recent = new RecentContext('s', session.context, storage, promptLanguage)
  const memory = new ContextMemory(
    's',
    session.context,
    storage,
    session.view,
    programs,
    recent,
    undefined,
    undefined,
    promptLanguage
  )
  const view = {
    id: 'output-history-identity',
    scope: { sessionId: 's', revision: 0 },
    goals: [],
    capsule: {},
    mandatory: [],
    evidence: [],
    gaps: [],
    readSet: [],
    progress: { step: 0, repeatedSteps: 0, stalled: false, evidence: [] },
  }
  return { storage, session, programs, recent, memory, requests, view }
}

async function archive(f, blocks, maxChars = 40000, issues = []) {
  const id = crypto.randomUUID()
  const source = await f.session.context.append({
    kind: 'audit',
    title: `script:${id}`,
    body: JSON.stringify({ source: 'output(synthetic)' }),
  })
  const result = await f.session.context.append({
    kind: 'audit',
    title: `script:${id}:result`,
    sources: [source.ref],
    body: JSON.stringify({
      mode: 'execute',
      output: {
        config: { maxChars },
        issues,
        blocks: blocks.map(({ value, options = {} }, index) => ({
          key: `block_${index}`,
          value,
          chars: JSON.stringify(value).length,
          options: {
            key: `block_${index}`,
            type: typeof value === 'string' ? 'text' : 'json',
            view: { mode: 'full' },
            ...options,
          },
        })),
      },
    }),
  })
  await f.programs.add(result.ref, source.ref, id, 'task')
  return result.ref
}

async function archiveRaw(f, stdout, short = true, field = 'stdout') {
  const uuid = crypto.randomUUID()
  const id = short ? uuid.slice(0, 8) : uuid
  const source = await f.session.context.append({
    kind: 'audit',
    title: `script:${id}`,
    body: JSON.stringify({ source: 'inspect synthetic files' }),
  })
  const result = await f.session.context.append({
    kind: 'audit',
    title: `script:${id}:result`,
    sources: [source.ref],
    body: JSON.stringify({
      mode: 'execute',
      result: { process: { [field]: stdout, exitCode: 0 } },
    }),
  })
  await f.programs.add(result.ref, source.ref, id, 'task')
  return result.ref
}

async function project(f, chars, acknowledge = false) {
  const frame = await f.memory.project(f.view, undefined, [], signal, chars)
  if (acknowledge) await f.memory.acknowledge(JSON.parse(frame.body).frameId, signal)
  return frame
}

function current(frame, ref) {
  return JSON.parse(frame.body).partitions.recent.results.find((item) => item.ref === ref.id)
}

function retained(frame, ref) {
  return historyEntries(frame).find((item) => item.ref?.id === ref.id)
}

function envelope(text) {
  const newline = text.indexOf('\n')
  return { header: JSON.parse(text.slice(0, newline)), body: text.slice(newline + 1) }
}

function assertNoInternalProof(frame) {
  for (const text of [frame.prompt, JSON.stringify(frame.history)])
    assert(!text.includes('outputViews'), 'Internal display proof must not enter model text')
}

test('INV-69 reference-only raw results stay eligible for later body delivery', async (t) => {
  const f = await fixture(t)
  const body = 'READABLE_AFTER_CAPACITY_RECOVERS\n'.repeat(100)
  const ref = await archiveRaw(f, body)
  const first = await project(f, 1100, true)
  assert.equal(current(first, ref).bodyIncluded, false)
  const segment = await f.recent.segment(signal)
  assert(!segment.entries.some((entry) => entry.ref === ref.id))
  const next = await project(f, 30000, true)
  assert(retained(next, ref).text.includes(body.replaceAll('\n', '\\n')))
  assert.equal(current(next, ref).bodyInHistory, true)
})

test('INV-69 retained raw output returns its budget to fresh results for both reference formats', async (t) => {
  for (const short of [true, false]) {
    const f = await fixture(t)
    const refs = []
    for (let index = 0; index < 3; index++)
      refs.push(await archiveRaw(f, `older-${index}:${'x'.repeat(6500)}`, short))
    const first = await project(f, 100000, true)
    for (const ref of refs) assert.equal(current(first, ref).bodyInHistory, true)
    const body = Array.from(
      { length: 100 },
      (_, i) => `line ${i}: const freshEvidence = '${'y'.repeat(30)}'`
    ).join('\n')
    const fresh = await archiveRaw(f, body, short)
    const next = await project(f, 24000)
    for (const ref of refs) {
      assert.equal(retained(next, ref).text, retained(first, ref).text)
      assert.equal(current(next, ref).bodyInHistory, true)
      assert.equal(current(next, ref).truncated, undefined)
      assert.equal(current(next, ref).omitted, undefined)
      assert.equal(current(next, ref).representation, undefined)
    }
    assert(retained(next, fresh).text.includes('line 99: const freshEvidence'))
    assert.equal(current(next, fresh).bodyInHistory, true)
    assertNoInternalProof(next)
  }
})

test('INV-69 equal multi-block bodies survive budget changes only once in retained history', async (t) => {
  const f = await fixture(t)
  const values = ['FIRST_PLAIN_BODY 界😀\n'.repeat(25), 'SECOND_PLAIN_BODY \\"\n'.repeat(25)]
  const ref = await archive(f, [
    ...values.map((value) => ({ value })),
    {
      value: 'BOUNDED_THIRD_BODY '.repeat(300),
      options: { view: { mode: 'full', maxChars: 800 } },
    },
  ])
  const first = await project(f, 600000, true)
  const frozen = retained(first, ref)
  for (const value of values) assert(frozen.text.includes(value))
  const second = await project(f, 150000)
  const shown = current(second, ref)
  assert.equal(retained(second, ref).text, frozen.text, 'Frozen history must remain byte-identical')
  if (shown.text?.includes(values[0])) {
    const oldEnvelope = envelope(frozen.text)
    const newEnvelope = envelope(shown.text)
    assert.notEqual(oldEnvelope.header.displayChars, newEnvelope.header.displayChars)
    assert.equal(
      oldEnvelope.body,
      newEnvelope.body,
      'The output body is unchanged; only allocation metadata differs'
    )
    t.diagnostic(
      JSON.stringify({
        oldDisplayChars: oldEnvelope.header.displayChars,
        newDisplayChars: newEnvelope.header.displayChars,
        bodyChars: oldEnvelope.body.length,
      })
    )
  }
  for (const value of values)
    assert(
      !shown.text?.includes(value),
      'Same original block body must not repeat in the current frame'
    )
  assertNoInternalProof(second)
  assert.equal(f.requests.length, 0)
})

test('INV-69 a verified memory page retained in history does not repeat for a new frame allocation', async (t) => {
  const f = await fixture(t)
  const value = 'VERIFIED_PAGE_BODY "界😀"\n'.repeat(35)
  const original = await archive(f, [{ value, options: { required: true } }], 512)
  await project(f, 600000, true)
  const page = await f.memory.readMaterial(original, 0, 12000, signal, '/output/blocks/0/value')
  assert.equal(page.text, value)
  assert(page.delivery?.receipt, 'Use a real host-issued read delivery')
  const carrier = await archive(f, [
    { value: page },
    { value: 'Reference-only companion', options: { view: { mode: 'reference' } } },
  ])
  const first = await project(f, 600000, true)
  const frozen = retained(first, carrier)
  assert(frozen.text.includes(value))
  assert(frozen.text.includes('"encoding":"memory-page"'))
  const second = await project(f, 150000)
  const shown = current(second, carrier)
  assert.equal(retained(second, carrier).text, frozen.text)
  if (shown.text?.includes(value)) {
    const oldEnvelope = envelope(frozen.text)
    const newEnvelope = envelope(shown.text)
    assert.notEqual(oldEnvelope.header.displayChars, newEnvelope.header.displayChars)
    assert.equal(oldEnvelope.body, newEnvelope.body)
    t.diagnostic(
      JSON.stringify({
        oldDisplayChars: oldEnvelope.header.displayChars,
        newDisplayChars: newEnvelope.header.displayChars,
        bodyChars: oldEnvelope.body.length,
      })
    )
  }
  assert(
    !shown.text?.includes(value),
    'The already delivered page must not repeat with only a changed allocation header'
  )
  assertNoInternalProof(second)
  assert.equal(f.requests.length, 0)
})

test('INV-69 growing output ranges preserve new body while removing only the unchanged companion block', async (t) => {
  const f = await fixture(t)
  const stable = 'UNCHANGED_COMPANION\n'.repeat(12)
  const growing = Array.from({ length: 450 }, (_, i) => `GROWING_RANGE_${i} value 界😀`).join('\n')
  const ref = await archive(f, [
    { value: stable },
    { value: growing, options: { view: { mode: 'auto' } } },
  ])
  const first = await project(f, 10000, true)
  const frozen = retained(first, ref)
  assert(frozen.text.includes(stable))
  assert(frozen.text.includes('GROWING_RANGE_0'))
  assert(!frozen.text.includes('GROWING_RANGE_449'))
  const second = await project(f, 600000)
  const shown = current(second, ref)
  assert.equal(retained(second, ref).text, frozen.text)
  assert(shown.text.includes(growing), 'Earlier excerpt cannot cover newly displayed characters')
  assert(!shown.text.includes(stable), 'Only the already delivered companion body may be removed')
  assertNoInternalProof(second)
})

test('INV-69 a narrow unchanged selection is deduplicated without treating it as complete original content', async (t) => {
  const f = await fixture(t)
  const value = Array.from({ length: 180 }, (_, i) => `SELECTED_LINE_${i} 界😀`).join('\n')
  const ref = await archive(f, [
    { value, options: { required: true, view: { mode: 'auto', maxChars: 650 } } },
    { value: 'Keep this reference', options: { view: { mode: 'reference' } } },
  ])
  const first = await project(f, 600000, true)
  const frozen = retained(first, ref)
  assert(frozen.text.includes('SELECTED_LINE_0'))
  assert(!frozen.text.includes('SELECTED_LINE_179'))
  const second = await project(f, 25000)
  const shown = current(second, ref)
  assert.equal(retained(second, ref).text, frozen.text)
  assert(
    JSON.parse(second.body).partitions.runtime.decision.missing.some((gap) => gap.ref === ref.id)
  )
  assert(
    !shown.text?.includes('SELECTED_LINE_0'),
    'Same selected range does not need another body delivery'
  )
  assert(
    !second.prompt.includes('SELECTED_LINE_179'),
    'Deduplication must not invent the omitted tail'
  )
  assertNoInternalProof(second)
})

test('INV-69 a changed summary remains visible beside the actual earlier summary', async (t) => {
  const f = await fixture(t)
  const value = { status: 'ready', count: 3 }
  const ref = await archive(f, [{ value, options: { view: { mode: 'summary' } } }])
  const state = await f.storage.load('s')
  const taskRevision = scriptOutputs.hash([
    state.task?.goals ?? [],
    state.task?.startedSequence ?? 0,
  ])
  const summary = async (text) =>
    f.session.context.append({
      kind: 'audit',
      title: 'script:output-summaries',
      body: JSON.stringify([
        { key: 'block_0', contentHash: scriptOutputs.hash(value), taskRevision, text },
      ]),
    })
  await summary('EARLIER_SUMMARY: state is ready.')
  const first = await project(f, 600000, true)
  const frozen = retained(first, ref)
  assert(frozen.text.includes('EARLIER_SUMMARY'))
  assert(frozen.text.includes('"representation":"summary"'))
  await summary('UPDATED_SUMMARY: count is three; inspect readiness.')
  const second = await project(f, 150000)
  const shown = current(second, ref)
  assert.equal(retained(second, ref).text, frozen.text)
  assert(
    shown.text.includes('UPDATED_SUMMARY'),
    'Same raw value identity cannot hide changed interpretation'
  )
  assert(shown.text.includes('"representation":"summary"'))
  assertNoInternalProof(second)
})

test('INV-69 identical body bytes under another result identity receive their own history delivery', async (t) => {
  const f = await fixture(t)
  const value = 'SAME_BYTES_DIFFERENT_RESULT\n'.repeat(25)
  const firstRef = await archive(f, [{ value }])
  const first = await project(f, 600000, true)
  const frozen = retained(first, firstRef)
  const secondRef = await archive(f, [{ value }])
  const second = await project(f, 150000)
  assert.equal(retained(second, firstRef).text, frozen.text)
  assert(
    retained(second, secondRef).text.includes(value),
    'A different result must actually deliver its own body'
  )
  assert.notEqual(secondRef.id, firstRef.id)
  assertNoInternalProof(second)
})

test('INV-69 history excluded from the current request cannot suppress a previously delivered body', async (t) => {
  const f = await fixture(t)
  const value = 'RETAIN_WHEN_HISTORY_IS_ABSENT\n'.repeat(30)
  const ref = await archive(f, [
    { value },
    { value: 'Reference companion', options: { view: { mode: 'reference' } } },
  ])
  const first = await project(f, 600000, true)
  assert(retained(first, ref).text.includes(value))
  const memory = new ContextMemory(
    's',
    f.session.context,
    f.storage,
    f.session.view,
    f.programs,
    f.recent,
    { recentRecords: 0 }
  )
  const second = await memory.project(f.view, undefined, [], signal, 150000)
  assert(!retained(second, ref))
  assert(
    current(second, ref).text.includes(value),
    'Old frozen proof is not evidence in a history-free request'
  )
  assert.equal(current(second, ref).bodyInHistory, undefined)
  assertNoInternalProof(second)
})

test('INV-69 equal page text with different ranges cannot prove full original delivery', async (t) => {
  const f = await fixture(t)
  const value = '0123456789'.repeat(1000)
  const original = await archive(f, [
    { value, options: { required: true } },
    { value: 'INITIAL_ANCHOR' },
  ])
  const first = await project(f, 6000, true)
  assert(retained(first, original)?.bodyIncluded)
  assert(JSON.parse(first.body).partitions.runtime.decision.missing.length)
  const firstPage = await f.memory.readMaterial(original, 0, 100, signal, '/output/blocks/0/value')
  const secondPage = await f.memory.readMaterial(
    original,
    100,
    100,
    signal,
    '/output/blocks/0/value'
  )
  assert.equal(firstPage.text, secondPage.text)
  assert.notEqual(firstPage.offset, secondPage.offset)
  assert(firstPage.delivery?.receipt && secondPage.delivery?.receipt)
  const carrier = await archive(f, [{ value: firstPage }, { value: secondPage }])
  const after = await project(f, 600000)
  assert(retained(after, carrier).text.includes('"offset":0'))
  assert(retained(after, carrier).text.includes('"offset":100'))
  assert(
    current(after, original).text.includes(value),
    'Two incomplete equal-text pages do not cover the whole source'
  )
  assertNoInternalProof(after)
})

test('INV-69 a newly available full block cannot be hidden by an older reference-only display', async (t) => {
  const f = await fixture(t)
  const stable = 'OLDER_DELIVERED_BLOCK\n'.repeat(10)
  const added = 'NEWLY_AVAILABLE_BODY\n'.repeat(160)
  const ref = await archive(f, [{ value: stable }, { value: added }])
  const first = await project(f, 3000, true)
  const frozen = retained(first, ref)
  assert(frozen.text.includes(stable))
  assert(!frozen.text.includes('NEWLY_AVAILABLE_BODY'))
  const second = await project(f, 150000)
  const shown = current(second, ref)
  assert.equal(retained(second, ref).text, frozen.text)
  assert(shown.text.includes(added), 'Newly delivered block body must remain in the request')
  assert(!shown.text.includes(stable), 'The older companion can be deduplicated independently')
  assertNoInternalProof(second)
})

test('INV-69 legacy frozen history without per-block delivery evidence remains conservative', async (t) => {
  const f = await fixture(t)
  const value = 'LEGACY_BODY_WITHOUT_VIEW_PROOF\n'.repeat(20)
  const ref = await archive(f, [
    { value },
    { value: 'Legacy reference', options: { view: { mode: 'reference' } } },
  ])
  const first = await project(f, 600000, true)
  const frozen = retained(first, ref)
  const segment = await f.recent.segment(signal)
  const entry = segment.entries.find((item) => item.ref === ref.id)
  assert(entry.outputViews?.length)
  const legacyEntry = { ...entry }
  delete legacyEntry.outputViews
  await f.recent.commit(
    { ...segment, entries: segment.entries.map((item) => (item === entry ? legacyEntry : item)) },
    signal
  )
  const second = await project(f, 30000)
  assert.equal(retained(second, ref).text, frozen.text)
  assert(
    current(second, ref).text.includes(value),
    'An older artifact cannot acquire an invented per-block proof'
  )
  assertNoInternalProof(second)
})

test('INV-69 body deduplication preserves collection diagnostics and reference metadata', async (t) => {
  const f = await fixture(t)
  const value = 'DELIVERED_BODY_WITH_DIAGNOSTIC\n'.repeat(20)
  const ref = await archive(
    f,
    [{ value }, { value: 'Unshown attachment', options: { view: { mode: 'reference' } } }],
    40000,
    ['SYNTHETIC_CAPTURE_BOUNDARY']
  )
  const first = await project(f, 600000, true)
  const frozen = retained(first, ref)
  assert(frozen.text.includes(value))
  const second = await project(f, 150000)
  const shown = current(second, ref)
  assert(!shown.text.includes(value))
  assert(shown.text.includes('SYNTHETIC_CAPTURE_BOUNDARY'))
  assert(shown.text.includes('"pointer":"/output/blocks/1/value"'))
  assert(shown.text.includes('"reason":"source-policy"'))
  assertNoInternalProof(second)
})

for (const promptLanguage of ['en', 'zh']) {
  test(`INV-69 ordinary string partial history contributes its exact prefix without repeating it (${promptLanguage})`, async (t) => {
    const f = await fixture(t, promptLanguage)
    const stdout = Array.from({ length: 450 }, (_, i) => `line-${i}: ${'x'.repeat(55)}\n`).join('')
    const ref = await archiveRaw(f, stdout, true, 'text')
    const first = await project(f, 20000, true)
    const frozen = retained(first, ref)
    const prior = JSON.parse(frozen.text).result.process.text
    assert(prior.selection.shown > 1000 && prior.selection.shown < stdout.length)
    const second = await project(f, 100000)
    assert.equal(retained(second, ref).text, frozen.text, 'frozen history remains byte-identical')
    const shown = current(second, ref)
    const next = JSON.parse(shown.text).result.process.text
    assert.equal(next.history?.shown, prior.selection.shown)
    assert.equal(next.selection.from, prior.selection.shown)
    assert.equal(
      next.text,
      stdout.slice(next.selection.from, next.selection.from + next.selection.shown)
    )
    assert(!shown.text.includes('line-0:'), 'already retained raw text must not be echoed')
    assert.equal(shown.bodyInHistory, undefined, 'partial history is not proof of the entire value')
    assert(shown.truncated)
  })
}

for (const field of ['stdout', 'stderr']) {
  test(`INV-69 raw ${field} head-tail history preserves exact ranges and unread middle in wider frames`, async (t) => {
    const f = await fixture(t)
    const value = Array.from(
      { length: 450 },
      (_, i) => `line-${i}: 中文😀 ${'x'.repeat(4)}\n`
    ).join('')
    const ref = await archiveRaw(f, value, true, field)
    const first = await project(f, 10000, true)
    const frozen = retained(first, ref)
    const prior = JSON.parse(frozen.text.split('当次输出：\n').at(-1)).result.process[field]
    const checkRanges = (projection) => {
      assert.equal(projection.representation, 'excerpt')
      assert.equal(projection.bodyIncluded, true)
      assert.equal(projection.position, `/result/process/${field}`)
      assert.deepEqual(projection.ref, ref)
      assert.deepEqual(projection.selection, { total: value.length, unit: 'utf16' })
      assert.equal(projection.fragments.length, 2)
      const [head, tail] = projection.fragments
      assert.equal(head.from, 0)
      assert(head.shown > 0 && tail.shown > 0)
      assert(head.shown < tail.from, 'The omitted middle must not be claimed as delivered')
      assert.equal(tail.from + tail.shown, value.length)
      for (const fragment of projection.fragments) {
        assert.equal(fragment.text.length, fragment.shown)
        assert.equal(fragment.text, value.slice(fragment.from, fragment.from + fragment.shown))
        assert(!/[\uD800-\uDBFF]$/u.test(fragment.text))
        assert(!/^[\uDC00-\uDFFF]/u.test(fragment.text))
      }
      assert.deepEqual(projection.omitted, {
        from: head.shown,
        shown: tail.from - head.shown,
        unit: 'utf16',
      })
      assert.equal(projection.read.pointer, `/result/process/${field}`)
      assert.equal(projection.read.ref, ref.id)
      assert.equal(projection.read.offset, head.shown)
      assert(projection.read.limit > 0 && projection.read.limit <= projection.omitted.shown)
      assert.equal(projection.history, undefined, 'Fragments are not contiguous prefix proof')
    }
    checkRanges(prior)
    assert(!frozen.text.includes('line-225:'), 'The middle is absent from actual retained history')
    const page = await f.memory.readMaterial(
      ref,
      prior.read.offset,
      prior.read.limit,
      signal,
      prior.read.pointer
    )
    assert.equal(page.offset, prior.omitted.from)
    assert.equal(page.totalChars, value.length)
    assert.equal(page.text, value.slice(prior.read.offset, prior.read.offset + prior.read.limit))
    assert(page.text.includes('line-225:'), 'The omitted middle remains recoverable')
    const second = await project(f, 16000)
    assert.equal(retained(second, ref).text, frozen.text, 'Frozen history remains byte-identical')
    const shown = current(second, ref)
    const next = JSON.parse(shown.text).result.process[field]
    checkRanges(next)
    assert(next.fragments[0].shown > prior.fragments[0].shown)
    assert(next.fragments[1].from < prior.fragments[1].from)
    assert.equal(shown.bodyInHistory, undefined, 'Head and tail do not prove full delivery')
    assert(shown.truncated)
    const full = await project(f, 600000)
    assert.equal(retained(full, ref).text, frozen.text)
    assert.equal(JSON.parse(current(full, ref).text).result.process[field], value)
    assert.equal(current(full, ref).bodyInHistory, undefined)
    assertNoInternalProof(second)
    assertNoInternalProof(full)
  })
}

test('INV-69 raw history delta preserves new strings, paths, Unicode and unread bounds', () => {
  const ref = { sessionId: 'material-delta', id: '12345678' }
  const text = Array.from({ length: 400 }, (_, i) => `${i}: 中文😀\n`).join('')
  const original = JSON.stringify({
    'escaped/~key': { stdout: text, stderr: 'new failure', exitCode: 1 },
  })
  const before = projectMaterial(original, ref, 1600)
  const after = projectMaterial(original, ref, 3500)
  const reduced = materialHistoryDelta(original, after.text, before.text, ref)
  assert(reduced.length < after.text.length)
  const prior = JSON.parse(before.text)['escaped/~key'].stdout
  const next = JSON.parse(reduced)['escaped/~key']
  assert.equal(next.stderr, 'new failure')
  assert.equal(next.exitCode, 1)
  assert.equal(next.stdout.position, '/escaped~1~0key/stdout')
  assert.equal(next.stdout.selection.from, prior.selection.shown)
  assert.equal(prior.text + next.stdout.text, text.slice(0, next.stdout.read.offset))
  assert.equal(next.stdout.read.limit, text.length - next.stdout.read.offset)
  assert.equal(next.stdout.selection.unit, 'utf16')
  assert.equal(next.stdout.selection.total, text.length)
})

test('INV-69 partial history cannot hide changed, foreign, mispositioned or unproven text', () => {
  const ref = { sessionId: 'material-delta', id: '12345678' }
  const original = JSON.stringify({ stdout: 'prefix-'.repeat(2500) })
  const before = projectMaterial(original, ref, 2500)
  const after = projectMaterial(original, ref, 5000)
  for (const mutate of [
    (value) => {
      value.stdout.text = `DIFFERENT${value.stdout.text.slice(9)}`
    },
    (value) => {
      value.stdout.ref.sessionId = 'foreign'
    },
    (value) => {
      value.stdout.ref.id = 'different'
    },
    (value) => {
      value.stdout.position = '/stderr'
    },
    (value) => {
      value.stdout.bodyIncluded = false
    },
    (value) => {
      value.stdout.selection.from = 1
    },
    (value) => {
      value.stdout.selection.total++
    },
    (value) => {
      value.stdout.selection.shown++
    },
    (value) => {
      value.stdout.selection.unit = 'bytes'
    },
  ]) {
    const prior = JSON.parse(before.text)
    mutate(prior)
    assert.equal(materialHistoryDelta(original, after.text, JSON.stringify(prior), ref), undefined)
  }
  assert.equal(materialHistoryDelta(original, after.text, '{invalid', ref), undefined)
  assert.equal(
    materialHistoryDelta(original, before.text, JSON.stringify({ stdout: 'different' }), ref),
    undefined
  )
})

test('INV-69 complete string history may cover a narrower view without claiming unread characters', () => {
  const ref = { sessionId: 'material-delta', id: '12345678' }
  const original = JSON.stringify({ stdout: 'complete-'.repeat(1800), failed: false })
  const current = projectMaterial(original, ref, 4000)
  const result = JSON.parse(materialHistoryDelta(original, current.text, original, ref))
  const projected = JSON.parse(current.text).stdout
  assert.equal(result.stdout.text, undefined)
  assert.equal(result.stdout.bodyIncluded, false)
  assert.equal(result.stdout.history.shown, projected.selection.shown)
  assert.equal(result.stdout.selection.shown, 0)
  assert.equal(result.stdout.read.offset, projected.selection.shown)
  assert.equal(result.failed, false)
})

test('INV-69 raw arrays retain indexes and small or unrelated fields keep their exact values', () => {
  const ref = { sessionId: 'material-delta', id: '12345678' }
  const value = { values: ['large-'.repeat(2000), 'small'], next: 'new-output' }
  const original = JSON.stringify(value)
  const prior = JSON.stringify({ values: [value.values[0], 'different'], next: 'old-output' })
  const reduced = JSON.parse(materialHistoryDelta(original, original, prior, ref))
  assert.equal(reduced.values[0].position, '/values/0')
  assert.equal(reduced.values[0].history.shown, value.values[0].length)
  assert.equal(reduced.values[1], 'small')
  assert.equal(reduced.next, 'new-output')
  assert.equal(
    materialHistoryDelta('{"small":"a"}', '{"small":"a"}', '{"small":"a"}', ref),
    undefined
  )
})

test('dynamic observation exchanges stay out of projected, frozen, cut and sealed history', async (t) => {
  const f = await fixture(t)
  await project(f, 30000, true)
  const segment = await f.recent.segment(signal)
  const ordinaryCalls = [
    { id: 'ordinary-exec', name: 'exec', input: { code: 'console.log("ordinary")' } },
  ]
  const ordinaryText = 'ORDINARY_EXEC_SENTINEL'
  const ordinary = await f.session.context.append({
    kind: 'assistant',
    body: JSON.stringify({ text: ordinaryText, calls: ordinaryCalls }),
  })
  const result = await archiveRaw(f, 'ORDINARY_EXEC_RESULT')
  await f.session.context.append({
    kind: 'audit',
    title: 'model-tool-exchange',
    sources: [ordinary.ref],
    body: JSON.stringify({
      text: ordinaryText,
      calls: ordinaryCalls,
      results: [
        { id: 'ordinary-exec', name: 'exec', output: { status: 'recorded', resultRef: result.id } },
      ],
      delivery: 'history',
    }),
  })
  const calls = [
    { id: 'dynamic-observe', name: 'observe', input: { code: 'console.log("small state")' } },
  ]
  const text = 'DYNAMIC_OBSERVE_SENTINEL'
  const body = JSON.stringify({ text, calls })
  const observer = await f.session.context.append({ kind: 'assistant', body })
  const exchange = await f.session.context.append({
    kind: 'audit',
    title: 'model-tool-exchange',
    sources: [observer.ref],
    body: JSON.stringify({
      text,
      calls,
      results: [
        {
          id: 'dynamic-observe',
          name: 'observe',
          output: {
            status: 'completed',
            effect: 'none',
            receipt: { status: 'updated', executed: false, effective: 'next-model-turn' },
          },
        },
      ],
      delivery: 'dynamic',
    }),
  })
  const observation = await f.session.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    sources: [observer.ref],
    body: JSON.stringify({ mode: 'observe', result: { value: 'DYNAMIC_RESULT_SENTINEL' } }),
  })
  await f.session.context.append({ kind: 'assistant', body: 'SECOND_ORDINARY_RESPONSE' })
  const legacy = {
    ...segment,
    entries: [
      ...segment.entries,
      {
        ref: observer.ref.id,
        sequence: observer.sequence,
        role: 'assistant',
        objectId: observer.objectId,
        chars: body.length,
        representation: 'full',
      },
    ],
  }
  const history = await f.recent.project(legacy, [], 30000, signal)
  assert(history.items.some((item) => item.ref === ordinary.ref.id))
  assert(history.items.some((item) => item.ref === result.id))
  assert(
    history.messages.some((message) =>
      message.toolExchange?.calls.some((call) => call.name === 'exec')
    )
  )
  assert(
    !history.items.some((item) => item.ref === observer.ref.id || item.ref === observation.ref.id)
  )
  assert.doesNotMatch(
    JSON.stringify(history.messages),
    /DYNAMIC_OBSERVE_SENTINEL|DYNAMIC_RESULT_SENTINEL/
  )
  assert.equal(
    await f.recent.cut(legacy, 1, signal),
    undefined,
    'Only the two ordinary responses count toward a cut'
  )
  const sealed = await f.recent.seal(segment.from, observer.sequence, signal)
  const volume = (await f.recent.volumes(signal)).find((item) => item.ref.id === sealed.id).volume
  assert.equal(volume.turns, 1)
  assert.equal(volume.results, 1)
  assert.doesNotMatch(volume.skeleton, /DYNAMIC_OBSERVE_SENTINEL|DYNAMIC_RESULT_SENTINEL/)
  const audits = await f.storage.selectSnapshot('s', [
    { kind: 'audit', title: 'model-tool-exchange' },
  ])
  const retained = audits.records.find((record) => record.ref.id === exchange.ref.id)
  assert(retained, 'The real exchange remains available to audit and trace')
  assert.equal(JSON.parse(await f.storage.get('s', retained.objectId)).delivery, 'dynamic')
})
