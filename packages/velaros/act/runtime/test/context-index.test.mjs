import assert from 'node:assert/strict'

import { createCanvas, loadImage } from '@napi-rs/canvas'
import { imageOverview } from '../../../dist/images/local.js'

test('upload sheet preserves row order, aspect ratio, labels and cancellation', async () => {
  const inputs = ['red', 'green', 'blue'].map((color, i) => {
    const canvas = createCanvas(i === 1 ? 20 : 40, 20)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toBuffer('image/png').toString('base64')
  })
  const data = await imageOverview.render(3, async (i) => inputs[i], signal())
  assert(data.length <= 4 * 1024 * 1024)
  const image = await loadImage(Buffer.from(data, 'base64'))
  const ctx = createCanvas(image.width, image.height).getContext('2d')
  ctx.drawImage(image, 0, 0)
  const pixel = (x, y) => ctx.getImageData(x, y, 1, 1).data
  assert(pixel(500, 500)[0] > 240)
  assert(pixel(1500, 500)[1] > 110)
  assert(pixel(500, 1500)[2] > 240)
  assert(pixel(500, 100)[1] > 240, 'wide source remains letterboxed')
  assert(
    ctx.getImageData(0, 0, 140, 44).data.some((n, i) => i % 4 === 0 && n > 210),
    'number painted above preview'
  )
  await assert.rejects(
    imageOverview.render(2, async () => assert.fail(), AbortSignal.abort()),
    { name: 'AbortError' }
  )
})

test('single image stays unchanged, unsupported batch falls back to a truthful budgeted prefix', async (t) => {
  const f = await fixture(t)
  const view = {
    id: 'images',
    scope: { sessionId: 's', revision: 0 },
    goals: [await f.context.projectInput(f.goal.ref, 6000)],
    capsule: {},
    mandatory: [],
    evidence: [],
    gaps: [],
    readSet: [],
    progress: { step: 0, repeatedSteps: 0, stalled: false, evidence: [] },
  }
  const entries = []
  for (let i = 1; i <= 2; i++) {
    const image = {
      type: 'image-data',
      origin: 'user',
      label: `${i}. png`,
      mediaType: 'image/png',
      data: 'YWJj',
    }
    const record = await f.context.append({
      kind: 'audit',
      title: 'user:image',
      sources: [f.goal.ref],
      body: JSON.stringify({ image, originals: [] }),
    })
    entries.push({ ref: record.ref, label: 'png' })
    await f.context.append({
      kind: 'audit',
      title: 'user:image-batch',
      sources: [f.goal.ref],
      body: JSON.stringify(entries),
    })
    const frame = await f.programs.project(view, undefined, [], signal(), 100000, [], true, 1)
    const status = JSON.parse(frame.body).materialStatus
    assert.equal(frame.images.length, 1)
    assert.equal(frame.images[0].data, 'YWJj')
    assert.equal(frame.images[0].label, '1. png')
    assert.equal(status.userImages.previewsInRequest, 1)
    const manifestId = status.userImages.read.input.ref.id
    if (i === 1) {
      assert.equal(status.userImages.attachmentId, record.ref.id)
      for (const id of [record.ref.id, manifestId, manifestId + '#1'])
        assert.equal((await f.memory.readImageAttachment(id, true, signal())).data, image.data)
    } else {
      assert.equal(status.userImages.attachmentId, undefined)
      await assert.rejects(f.memory.readImageAttachment(manifestId, true, signal()), {
        code: 'VALIDATION',
      })
    }
    assert.equal(status.userImages.overview?.attached, i === 1 ? undefined : false)
    assert.equal(status.imagesOmitted, i === 2)
  }
  await f.context.append({ kind: 'audit', title: 'user:image', sources: [f.goal.ref], body: '{}' })
  const first = await f.memory.catalog({ kind: 'image', query: 'PNG', limit: 1 }, signal())
  assert.equal(first.items[0].ref.id, entries[0].ref.id)
  assert.equal(first.items[0].title, 'png')
  assert.equal(first.nextAfter, first.items[0].sequence)
  const rest = await f.memory.catalog({ kind: 'image', after: first.nextAfter }, signal())
  assert.deepEqual(
    rest.items.map((item) => item.ref.id),
    [entries[1].ref.id]
  )
  const none = await f.programs.project(view, undefined, [], signal(), 100000, [], true, 0)
  assert.equal(none.images.length, 0)
  const prefix = JSON.parse(none.body).materialStatus.userImages.overview.attachmentPrefix
  await f.view.end('completed')
  const next = await f.context.append({ kind: 'user', body: 'new task' })
  await f.view.begin(next.ref, signal(), 'new')
  assert.deepEqual((await f.memory.catalog({ kind: 'image' }, signal())).items, [])
  await assert.rejects(f.memory.readImageAttachment(entries[0].ref.id, true, signal()), {
    code: 'NOT_FOUND',
  })
  await assert.rejects(f.memory.readImageAttachment(prefix + '1', false, signal()), {
    code: 'NOT_FOUND',
  })
})

test('a replacement model can read the single original by upload or manifest after a rejected request', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-image-resume-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'context.sqlite')
  const canvas = createCanvas(2, 2)
  const original = Buffer.concat([
    canvas.toBuffer('image/png'),
    Buffer.alloc(3 * 1024 * 1024, 97),
  ]).toString('base64')
  const preview = createCanvas(1, 1).toBuffer('image/png').toString('base64')
  let batchId
  for (const id of ['denied', 'replacement']) {
    const frames = []
    const module = createCapabilityModule({
      surface: VelarImagesModule,
      implementation: imageOperations,
      instanceId: 'test-read-original',
      context: (call) => ({
        abortSignal: call.signal,
        images: { locate: () => assert.fail('no upload path') },
        readAttachment: (id, original) => session.readImageAttachment(id, original, call.signal),
        attachImage: () => assert.fail('read should not display an image'),
      }),
    })
    let session
    const runtime = await createTestRuntime({
      storage: localContextStorage({ path }),
      modules: [module],
      context: { maintenance: false },
      model: {
        id,
        limits: { contextTokens: 128000, inputTokens: 110000, outputTokens: 2000 },
        estimate: async () => ({ tokens: 3000, precision: 'exact', basis: 'fixture' }),
        async *stream(request) {
          frames.push(request)
          if (id === 'denied')
            yield {
              type: 'error',
              code: 'provider',
              httpStatus: 403,
              message: 'model not activated',
            }
          else if (frames.length === 1) {
            const tag = marker(request)
            const { attachmentId } = runtimeFrame(request).materialStatus.userImages
            yield {
              type: 'text',
              text: `${tag} execute\nimport {read} from 'velaros:images'
const {data} = await read({attachmentId:${JSON.stringify(attachmentId)}})
export default 'original-bytes-' + Buffer.from(data,'base64').length
${tag}\n`,
            }
            yield { type: 'finish', reason: 'stop' }
          } else yield* done(request, 'ok')
        },
      },
    })
    try {
      session = await runtime.openSession('photo')
      let final
      const input =
        id === 'denied'
          ? {
              text: '查看照片',
              images: [
                {
                  type: 'image-data',
                  mediaType: 'image/png',
                  data: original,
                  label: 'photo.png',
                  preview: { mediaType: 'image/png', data: preview },
                },
              ],
            }
          : '继续'
      for await (const event of session.submit(input)) final = event
      assert.equal(final.status, id === 'denied' ? 'failed' : 'completed')
      assert.equal(frames.length, id === 'denied' ? 1 : 2)
      if (id === 'replacement') {
        const reply = JSON.stringify(frames[1])
        assert.ok(reply.includes('original-bytes-' + Buffer.from(original, 'base64').length))
        assert.ok(!reply.includes(original.slice(1000, 2000)))
      }
      const info = runtimeFrame(frames[0]).materialStatus.userImages
      assert.equal(frames[0].images[0].data, preview)
      assert.notEqual(info.attachmentId, info.read.input.ref.id)
      if (id === 'denied') batchId = info.read.input.ref.id
      else {
        assert.equal(info.read.input.ref.id, batchId)
        for (const ref of [batchId, info.attachmentId]) {
          assert.equal((await session.readImageAttachment(ref, false, signal())).data, preview)
          assert.equal((await session.readImageAttachment(ref, true, signal())).data, original)
        }
      }
    } finally {
      await runtime.close()
    }
  }
})

test('a 200-image upload delivers one numbered overview and recalls image 200 by number', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-image-batch-'))
  const storage = localContextStorage({ path: join(root, 'context.sqlite') })
  const requests = []
  const preview =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const original =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII='
  const model = {
    id: 'upload-batch',
    limits: { contextTokens: 34_000, inputTokens: 30_000, outputTokens: 2_000 },
    estimate: async (request) => ({
      tokens: 12_000 + (request.images?.length ?? 0) * 2_000,
      precision: 'exact',
      basis: 'test',
    }),
    async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        const batch = runtimeFrame(request).materialStatus.userImages
        assert.equal(batch.total, 200)
        assert.equal(request.images.length, 1)
        assert.equal(batch.overview.attached, true)
        assert.equal(batch.previewsInRequest, 200)
        assert.equal(request.images[0].origin, 'user')
        assert.equal(request.images[0].mediaType, 'image/jpeg')
        assert.match(request.images[0].label, /^#1–#200/)
        assert.equal(runtimeFrame(request).materialStatus.imagesOmitted, false)
        const { text } = await session.context.read(batch.read.input.ref, { limit: 60_000 })
        const manifest = JSON.parse(text)
        assert.equal(manifest.length, 200)
        const tag = marker(request)
        const chosen = batch.overview.attachmentPrefix + 200
        const signal = new AbortController().signal
        assert.equal(
          (await session.readImageAttachment(manifest.at(-1).ref.id, true, signal)).data,
          original
        )
        await assert.rejects(
          session.readImageAttachment(batch.overview.attachmentPrefix + 201, true, signal),
          { code: 'NOT_FOUND' }
        )
        await assert.rejects(session.readImageAttachment(manifest[0].ref.id + '#1', true, signal), {
          code: 'NOT_FOUND',
        })
        yield {
          type: 'text',
          text:
            `${tag} execute\n` +
            `import {view} from 'velaros:images'; export default await view({files:[{attachmentId:${JSON.stringify(chosen)}},{attachmentId:${JSON.stringify(chosen)},original:true}]});` +
            `\n${tag}\n`,
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield* done(request)
    },
  }
  const module = createCapabilityModule({
    surface: VelarImagesModule,
    implementation: imageOperations,
    instanceId: 'test-uploaded-images',
    context: (call) => ({
      abortSignal: call.signal,
      images: {
        locate: () => assert.fail('upload lookup should not access the filesystem'),
      },
      readAttachment: (id, original) => session.readImageAttachment(id, original, call.signal),
      attachImage: (image) => call.attach({ type: 'image-data', ...image }),
    }),
  })
  const runtime = await createTestRuntime({
    storage,
    model,
    context: { imageOverview },
    modules: [module],
  })
  t.after(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const session = await runtime.openSession('image-batch')
  let final
  const images = Array.from({ length: 200 }, (_, index) => ({
    type: 'image-data',
    mediaType: 'image/png',
    data: original,
    label: `image-${index + 1}.png`,
    preview: { mediaType: 'image/png', data: preview },
  }))
  for await (const event of session.submit({ text: 'Look at the upload', images })) final = event
  assert.equal(final.status, 'completed')
  assert.equal(requests.length, 2)
  assert.equal(runtimeFrame(requests[1]).materialStatus.userImages.previewsInRequest, 0)
  assert.equal(requests[1].images.length, 2)
  assert(requests[1].images.every((image) => /200\. image-200\.png/.test(image.label)))
  assert.deepEqual(
    requests[1].images.map((image) => image.data),
    [preview, original]
  )
})

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { createContextRuntime, createContextView } from '@velaros-ai/context'
import { localContextStorage } from '@velaros-ai/context/node'

import { ContextMemory } from '../../../dist/act/runtime/impl/ContextMemory.js'
import { ProgramContext } from '../../../dist/act/runtime/impl/ProgramContext.js'
import { RecentContext } from '../../../dist/act/runtime/impl/RecentContext.js'
import { createCapabilityModule } from '../../../dist/act/runtime/index.js'
import { ActRuntimeTuning } from '../../../dist/act/runtime/utils/tuning.js'
import { imageOperations, VelarImagesModule } from '../../../dist/images/index.js'

import { done, marker, runtimeFrame } from './support/model-turn.mjs'
import { createTestRuntime } from './support/runtime-fixture.mjs'

test('same parent task across user inputs bounds completed child history and recalls exact archived entries', async (t) => {
  const f = await fixture(t)
  const children = []
  for (let i = 0; i < 120; i++) {
    if (i % 30 === 0) {
      const input = await f.context.append({
        kind: 'user',
        body: `Continue phase ${i}; do not publish or change versions.`,
      })
      await f.view.appendGoal(input.ref)
    }
    const child = {
      id: `child-${i}`,
      parentTaskId: 'same-parent-task',
      sessionId: `session-${i}`,
      status: 'completed',
      result: { sessionId: `session-${i}`, id: `result-${i}` },
      profile: 'historical evidence '.repeat(30),
    }
    children.push(child)
    await f.context.append({
      kind: 'audit',
      title: `act:child:${child.id}`,
      body: JSON.stringify(child),
    })
  }
  const failed = {
    id: 'failed',
    parentTaskId: 'same-parent-task',
    status: 'failed',
    error: 'unresolved failure evidence',
  }
  const waiting = {
    id: 'waiting',
    parentTaskId: 'same-parent-task',
    status: 'waiting',
    pending: [{ id: 'permission', message: 'require approval' }],
  }
  for (const child of [failed, waiting])
    await f.context.append({
      kind: 'audit',
      title: `act:child:${child.id}`,
      body: JSON.stringify(child),
    })
  const view = {
    id: 'long-history',
    scope: { sessionId: 's', revision: 0 },
    goals: [await f.context.projectInput(f.goal.ref, 6000)],
    capsule: {},
    mandatory: [{ id: 'unknown-effect', operation: 'write', outcome: 'failed', effect: 'unknown' }],
    evidence: [],
    gaps: [{ required: true, reason: 'must preserve missing evidence' }],
    readSet: [],
    progress: { step: 0, repeatedSteps: 0, stalled: false, evidence: [] },
  }
  const projected = await f.memory.project(view, undefined, [], signal(), 100000)
  const raw = JSON.parse(projected.body)
  assert.equal(raw.partitions.runtime.children.length, 122)
  const state = raw.memoryStatus.decisionState
  assert(state.originalChars > 47000)
  assert(state.shownChars <= state.budget)
  assert(state.ref)
  assert(projected.prompt.includes('childrenHistory'))
  assert(projected.prompt.includes('unresolved failure evidence'))
  assert(projected.prompt.includes('require approval'))
  assert(projected.prompt.includes('must preserve missing evidence'))
  assert(projected.prompt.includes('unknown-effect'))
  for (const i of [0, 29, 60, 119]) {
    const recalled = await f.memory.readMaterial(state.ref, 0, 10000, signal(), `/children/${i}`)
    assert.deepEqual(JSON.parse(recalled.text), children[i])
  }
  const repeated = JSON.parse((await f.memory.project(view, undefined, [], signal(), 100000)).body)
  assert.deepEqual(repeated.memoryStatus.decisionState.ref, state.ref)
  t.diagnostic(
    `decision state ${state.originalChars} -> ${state.shownChars}, budget ${state.budget}; all 122 children retained in internal frame`
  )
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'runtime-index-'))
  const path = join(root, 'context.sqlite')
  const storage = localContextStorage({ path })
  t.after(async () => {
    await storage.close()
    await rm(root, { recursive: true, force: true })
  })
  const port = storage
  const context = createContextRuntime({ sessionId: 's', storage: port })
  const goal = await context.append({ kind: 'user', body: 'goal' })
  const view = createContextView({ sessionId: 's', storage: port, context, sources: [] })
  await view.begin(goal.ref)
  const programs = new ProgramContext('s', context, port)
  const memory = new ContextMemory(
    's',
    context,
    port,
    view,
    programs,
    new RecentContext('s', context, port)
  )
  return { storage, port, context, view, programs, memory, goal, path }
}
const signal = () => new AbortController().signal

test('deferred required native image blocks completion and reprojection stays truthful until capacity is released', async (t) => {
  const f = await fixture(t)
  const image = { type: 'image-data', mediaType: 'image/png', data: 'YWJj', label: 'required' }
  const source = { ref: { sessionId: 's', id: crypto.randomUUID() } }
  await f.programs.publish(
    [
      {
        program: { source: 'output(image)' },
        version: { sourceRef: source.ref.id, kind: 'execution', reason: 'test' },
      },
    ],
    { id: crypto.randomUUID(), fingerprint: 'images', expectedObservation: null },
    { status: 'completed', executed: false },
    false,
    false,
    signal()
  )
  const images = []
  for (let i = 0; i < 21; i++)
    images.push(
      (
        await f.context.append({
          kind: 'audit',
          title: 'script:image',
          body: JSON.stringify({ ...image, label: String(i) }),
        })
      ).ref
    )
  const older = await f.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    body: JSON.stringify({
      attachments: images.slice(0, 20),
      output: {
        config: {},
        issues: [],
        blocks: [
          { key: 'note', value: 'older result', chars: 14, options: { key: 'note', type: 'text' } },
        ],
      },
    }),
  })
  await f.programs.add(older.ref, source.ref, 'older', 'task')
  const required = await f.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    body: JSON.stringify({
      attachments: images.slice(20),
      outputAttachments: [{ key: 'image', index: 0 }],
      output: {
        config: {},
        issues: [],
        blocks: [
          {
            key: 'image',
            value: image,
            chars: JSON.stringify(image).length,
            options: { key: 'image', type: 'image', required: true },
          },
        ],
      },
    }),
  })
  await f.programs.add(required.ref, source.ref, 'required', 'task')
  const view = {
    id: 'images',
    scope: { sessionId: 's', revision: 0 },
    goals: [],
    capsule: {},
    mandatory: [],
    evidence: [],
    gaps: [],
    readSet: [],
    progress: { step: 0, repeatedSteps: 0, stalled: false, evidence: [] },
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const frame = await f.programs.project(view, undefined, [], signal(), 100000)
    const body = JSON.parse(frame.body)
    assert.equal(frame.images.length, 20)
    assert(
      body.decision.missing.some((item) => item.ref === required.ref.id && item.key === 'image')
    )
    assert(
      body.materialStatus.imageReferences.some(
        (item) => item.resultRef === required.ref.id && item.deferred && !item.attached
      )
    )
  }
  await f.programs.release(older.ref.id)
  const recovered = await f.programs.project(view, undefined, [], signal(), 100000)
  assert.equal(recovered.images.length, 1)
  assert.equal(recovered.images[0].label, '20')
  assert.deepEqual(JSON.parse(recovered.body).decision.missing, [])
  const observing = await f.programs.project(
    view,
    older.ref,
    Array.from({ length: 20 }, (_, i) => ({ ...image, label: `observation-${i}` })),
    signal(),
    100000
  )
  assert.deepEqual(
    observing.images.map((item) => item.label),
    ['20']
  )
  const observed = JSON.parse(observing.body)
  const references = observed.materialStatus.imageReferences.filter(
    (item) => item.resultRef === older.ref.id
  )
  assert.equal(references.length, 20)
  assert(references.every((item) => !item.attached && !item.deferred))
  assert.equal(
    (await f.programs.project(view, undefined, [], signal(), 100000)).images.length,
    1,
    'clearing observation leaves execution images available'
  )
})

test('completed image receipts store references and replay identical attachments without changing output', async (t) => {
  const f = await fixture(t)
  const image = { type: 'image-data', mediaType: 'image/png', data: 'YWJj', label: 'original' }
  const imageRecord = await f.context.append({
    kind: 'audit',
    title: 'script:image',
    body: JSON.stringify(image),
  })
  const result = await f.context.append({
    kind: 'audit',
    title: 'script:source:result',
    body: JSON.stringify({ attachments: [imageRecord.ref] }),
  })
  const control = { id: crypto.randomUUID(), fingerprint: 'image', expectedObservation: null }
  await f.programs.publish(
    [],
    control,
    { status: 'prepared', executed: false },
    false,
    false,
    signal()
  )
  const entry = {
    checked: true,
    resultRef: result.ref.id,
    attachments: [image],
    result: { attachments: [image] },
  }
  const receipt = { status: 'completed', executed: true, execute: entry, executions: [entry] }
  assert.deepEqual(await f.programs.finish(control, receipt), receipt)
  assert.deepEqual(await f.programs.receipt(control), receipt)
  const stored = (await f.storage.records('s', { title: `script:control:${control.id}` })).items.at(
    -1
  )
  const archived = JSON.parse(await f.storage.get('s', stored.objectId))
  assert.equal(archived.receipt.execute.attachments, undefined)
  assert.equal(archived.receipt.executions[0].attachments, undefined)
  assert.deepEqual(
    archived.receipt.execute.result.attachments,
    [image],
    'business output named attachments is preserved'
  )
  assert.deepEqual(
    await f.programs.finish(control, { status: 'completed', executed: false }),
    receipt
  )
  await assert.rejects(f.programs.receipt({ ...control, fingerprint: 'different' }), {
    code: 'SCRIPT_CALL_CONFLICT',
  })
})
test(`indexed: program commits and notes preserve conflict, replay and task reset semantics`, async (t) => {
  const f = await fixture(t)
  t.mock.method(f.storage, 'load', () => {
    throw Error('unexpected full snapshot')
  })
  const sourceRef = crypto.randomUUID()
  await f.programs.publish(
    [
      {
        program: { source: 'export default 1;' },
        version: { sourceRef, kind: 'observation', baseObservation: null, reason: 'first' },
      },
    ],
    { id: crypto.randomUUID(), fingerprint: 'register-real-observer', expectedObservation: null },
    {
      status: 'completed',
      executed: false,
      observe: { status: 'updated', sourceRef, executed: false },
    },
    true,
    false,
    signal()
  )
  await Promise.all([
    f.programs.observeHealth(sourceRef, 'one', false, false),
    f.programs.observeHealth(sourceRef, 'two', false, false),
  ])
  assert.equal((await f.programs.state()).health.failures, 2)
  const control = { id: crypto.randomUUID(), fingerprint: 'same', expectedObservation: null }
  const receipt = { status: 'prepared', executed: false }
  const published = await Promise.all([
    f.programs.publish([], control, receipt, false, false, signal()),
    f.programs.publish([], control, receipt, false, false, signal()),
  ])
  assert.equal(published.filter((result) => result.claimed).length, 1)
  await f.programs.finish(control, { status: 'completed', executed: true })
  assert.equal((await f.programs.receipt(control)).status, 'completed')
  await assert.rejects(f.programs.receipt({ ...control, fingerprint: 'different' }), {
    code: 'SCRIPT_CALL_CONFLICT',
  })
  const note = await f.memory.update(
    { key: 'plan', baseRevision: 0, body: 'first', sources: [f.goal.ref] },
    signal()
  )
  const writes = await Promise.allSettled([
    f.memory.update({ key: 'plan', baseRevision: 1, body: 'left' }, signal()),
    f.memory.update({ key: 'plan', baseRevision: 1, body: 'right' }, signal()),
  ])
  assert.equal(writes.filter((result) => result.status === 'fulfilled').length, 1)
  assert.equal(
    writes.find((result) => result.status === 'rejected').reason.code,
    'WORKSPACE_CONFLICT'
  )
  assert.equal((await f.memory.list({}, signal())).items[0].revision, 2)
  assert.equal(JSON.parse((await f.memory.read(note.ref, 0, 10000, signal())).text).body, 'first')
  const frame = await f.context.append({
    kind: 'audit',
    title: 'context:frame:one',
    body: JSON.stringify({ frameId: 'one', entries: [] }),
  })
  await f.memory.acknowledge('one', signal())
  await f.memory.acknowledge('one', signal())
  assert.equal((await f.storage.records('s', { title: 'context:delivered' })).items.length, 1)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.memory.acknowledge('one', controller.signal), { name: 'AbortError' })
  assert.equal((await f.storage.records('s', { refId: frame.ref.id })).items.length, 1)
  await f.view.end('completed')
  const next = await f.context.append({ kind: 'user', body: 'new task' })
  await f.view.begin(next.ref, signal(), 'new')
  assert.deepEqual(await f.programs.state(), { completedTurns: 0, leases: [] })
  assert.deepEqual((await f.memory.list({}, signal())).items, [])
  await assert.rejects(
    f.memory.update(
      { key: 'invalid', baseRevision: 0, body: 'old source', sources: [f.goal.ref] },
      signal()
    ),
    { code: 'SCOPE_MISMATCH' }
  )
  await f.context.append({ kind: 'user', body: 'reattach', sources: [f.goal.ref] })
  assert.equal(
    (
      await f.memory.update(
        { key: 'valid', baseRevision: 0, body: 'reattached', sources: [f.goal.ref] },
        signal()
      )
    ).revision,
    1
  )
})

test('program publication rolls back all additions if lease publication fails', async (t) => {
  const handle = { db: undefined }
  t.after(() => handle.db?.close())
  const f = await fixture(t)
  const db = new DatabaseSync(f.path)
  handle.db = db
  const before = await f.storage.load('s')
  const sourceRef = crypto.randomUUID()
  const id = crypto.randomUUID()
  const version = { sourceRef, kind: 'observation', baseObservation: null, reason: 'first' }
  const program = { source: 'export default 1' }
  const receipt = {
    status: 'completed',
    executed: false,
    observe: { status: 'updated', sourceRef, executed: false },
  }
  db.exec(
    "CREATE TRIGGER fail_program BEFORE INSERT ON context_records WHEN NEW.title='script:lease-state' BEGIN SELECT RAISE(ABORT,'lease failed'); END"
  )
  await assert.rejects(
    f.programs.publish(
      [{ program, version }],
      { id, fingerprint: id, expectedObservation: null },
      receipt,
      true,
      false,
      signal()
    ),
    /lease failed/
  )
  assert.deepEqual(await f.storage.load('s'), before)
  db.exec('DROP TRIGGER fail_program')
  await f.programs.publish(
    [{ program, version }],
    { id, fingerprint: id, expectedObservation: null },
    receipt,
    true,
    false,
    signal()
  )
  assert.deepEqual(await f.programs.version(sourceRef), version)
})

test('note source authorization retries when a reset lands between selected snapshots', async (t) => {
  const f = await fixture(t)
  const read = f.storage.selectSnapshot.bind(f.storage)
  let changed = false
  t.mock.method(f.storage, 'selectSnapshot', async (id, selections) => {
    if (!changed && selections.some((item) => item.kind === 'user')) {
      changed = true
      await f.context.append({ kind: 'audit', title: 'search:history-reset', body: '{}' })
    }
    return read(id, selections)
  })
  await assert.rejects(
    f.memory.update(
      { key: 'race', baseRevision: 0, body: 'must reject', sources: [f.goal.ref] },
      signal()
    ),
    { code: 'SCOPE_MISMATCH' }
  )
  assert.deepEqual((await f.memory.list({}, signal())).items, [])
})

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
    ...overrides,
  }
}

test('INV-49 segment history caches immutable result classification, reuses frozen entries and honors reset', async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.storage)
  const records = []
  for (const mode of ['execute', 'observe', 'execute'])
    records.push(
      await f.context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: JSON.stringify({ mode, n: records.length }),
      })
    )
  const leased = [records[0], records[2]].map((record) => ({
    ref: record.ref.id,
    text: `output ${record.sequence}`,
  }))
  const get = f.storage.get.bind(f.storage)
  let reads = 0
  t.mock.method(f.storage, 'get', async (...args) => {
    reads++
    return get(...args)
  })
  t.mock.method(f.storage, 'load', () => {
    throw Error('full history snapshot')
  })
  const first = await recent.project(segment(), leased, 4096, signal())
  assert.equal(reads, 3)
  assert.deepEqual(
    first.items.map((item) => item.ref),
    [records[0].ref.id, records[2].ref.id]
  )
  assert(first.items.every((item) => item.bodyIncluded))
  assert.equal(first.fresh.length, 2)
  assert.equal(first.messages.at(-1).cacheBreakpoint, true)
  reads = 0
  assert.deepEqual(await recent.project(segment(), leased, 4096, signal()), first)
  assert.equal(reads, 0)
  // 冻结的条目逐字复用到封段；租约结束也不改写已发送的历史，请求前缀保持不变
  const frozen = await recent.project(
    segment({ entries: first.fresh }),
    leased.slice(1),
    4096,
    signal()
  )
  const content = (messages) => messages.map(({ role, content }) => ({ role, content }))
  assert.deepEqual(content(frozen.messages), content(first.messages))
  assert(frozen.items.every((item) => item.bodyIncluded))
  assert.deepEqual(frozen.fresh, [])
  // 从未冻结、租约又已结束的结果仍只给引用卡
  const unfrozen = await recent.project(segment(), leased.slice(1), 4096, signal())
  assert.equal(unfrozen.items[0].bodyIncluded, false)
  assert.match(unfrozen.messages[0].content, /lease-expired-or-released/)
  const directory = await recent.list({}, signal())
  assert.equal(directory.items.length, 3)
  const tail = await f.context.append({ kind: 'event', title: 'unrelated', body: 'latest event' })
  assert.equal((await recent.list({}, signal())).through, tail.sequence)
  const reset = await f.context.append({
    kind: 'audit',
    title: 'search:history-reset',
    body: 'reset',
  })
  const fresh = await f.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    body: JSON.stringify({ mode: 'execute', n: 0 }),
  })
  reads = 0
  const next = await recent.project(
    segment(),
    [{ ref: fresh.ref.id, text: 'fresh output' }],
    4096,
    signal()
  )
  assert.equal(reads, 1)
  assert.deepEqual(
    next.items.map((item) => item.ref),
    [fresh.ref.id]
  )
  const page = await recent.list({}, signal())
  assert.equal(page.resetAfter, reset.sequence)
  assert.equal(page.items.length, 1)
})

test('INV-49 retired-result cache boundary remains reusable while later leases expire', async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.storage)
  const records = []
  for (let index = 0; index < 4; index++) {
    await f.context.append({ kind: 'assistant', body: `step ${index}` })
    records.push(
      await f.context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: JSON.stringify({ mode: 'execute', index }),
      })
    )
  }
  const leased = records.map((record) => ({ ref: record.ref.id, text: `body ${record.sequence}` }))
  const first = await recent.project(segment(), leased, 4096, signal())
  const frozen = segment({ entries: first.fresh })
  const before = await recent.project(frozen, leased.slice(2), 4096, signal())
  const after = await recent.project(frozen, leased.slice(3), 4096, signal())
  const boundaries = (value) =>
    value.messages.flatMap((message, index) => (message.cacheBreakpoint ? [index] : []))
  assert.deepEqual(boundaries(first), [7])
  assert.deepEqual(boundaries(before), [3, 7])
  assert.deepEqual(boundaries(after), [5, 7])
  const content = (messages) => messages.map(({ role, content }) => ({ role, content }))
  // 租约陆续结束，冻结的结果正文仍逐字保留，整段请求内容不变
  assert.deepEqual(content(before.messages), content(first.messages))
  assert.deepEqual(content(after.messages), content(first.messages))
  assert.equal(after.messages[3].role, 'user')
  assert.equal(after.messages[3].content, first.messages[3].content)
  // A retained earlier result can change again; never place the extra prefix
  // boundary after it merely because newer results have already retired.
  const retained = await recent.project(frozen, [leased[0], leased[3]], 4096, signal())
  assert.deepEqual(boundaries(retained), [7])
  assert.equal(retained.messages[1].content, first.messages[1].content)
})

test('history classification cache is bounded and a missing body is re-read', async (t) => {
  const f = await fixture(t)
  const count = ActRuntimeTuning.historyClassificationEntries + 2
  const metadata = await f.storage.loadMetadata('s')
  const records = Array.from({ length: count }, (_, i) => ({
    ref: { sessionId: 's', id: crypto.randomUUID() },
    sequence: i + 2,
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    objectId: `object-${i}`,
    chars: 10,
    sources: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  }))
  let reads = 0
  let missing = true
  const storage = {
    selectSnapshot: async () => ({ metadata, records }),
    get: async () => {
      reads++
      if (missing) {
        missing = false
        return null
      }
      return '{"mode":"execute"}'
    },
  }
  const recent = new RecentContext('s', f.context, storage)
  await recent.project(segment(), [], 4096, signal())
  assert.equal(reads, count)
  reads = 0
  await recent.project(segment(), [], 4096, signal())
  assert.equal(reads, 2)
  const cancelled = new AbortController()
  cancelled.abort()
  reads = 0
  await assert.rejects(recent.project(segment(), [], 4096, cancelled.signal), {
    name: 'AbortError',
  })
  assert.equal(reads, 0)
})

test('all projection stages avoid full snapshots and preserve immutable history', async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.storage)
  const memory = new ContextMemory('s', f.context, f.storage, f.view, f.programs, recent)
  await f.memory.update({ key: 'plan', baseRevision: 0, body: 'preserved note' }, signal())
  const original = await f.storage.load('s')
  t.mock.method(f.storage, 'load', () => {
    throw Error('full projection snapshot')
  })
  const view = {
    id: 'frame',
    scope: { sessionId: 's', revision: 0 },
    goals: [],
    capsule: {},
    mandatory: [],
    evidence: [],
    gaps: [],
    readSet: [],
    progress: { step: 0, repeatedSteps: 0, stalled: false, evidence: [] },
  }
  const result = await memory.project(view, undefined, [], signal(), 20000)
  const frame = JSON.parse(result.body)
  // 段起点的驻留笔记在底座里，本帧尾只放段内改过的
  assert.match(result.history[0].content, /preserved note/)
  assert.equal(result.history[0].cacheBreakpoint, true)
  assert.deepEqual(frame.partitions.workspace.notes, [])
  for (const record of original.records)
    assert.deepEqual((await f.storage.records('s', { refId: record.ref.id })).items, [record])
  assert(
    (await f.storage.records('s', { title: `context:frame:${frame.frameId}` })).items.length === 1
  )
})
test(`indexed: volumes seal rule skeletons, leave the last responses to the next segment, take narratives and follow reset`, async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.port)
  const pairs = []
  for (let i = 0; i < 5; i++) {
    await f.context.append({
      kind: 'assistant',
      body: `step ${i} explanation\n@@sX execute()\ncode\n@@sX`,
    })
    pairs.push(
      await f.context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: JSON.stringify({ mode: 'execute', i, output: { blocks: [{ key: `k${i}` }] } }),
      })
    )
  }
  t.mock.method(f.storage, 'load', () => {
    throw Error('full volume snapshot')
  })
  // 最近两个响应及其结果留给新段，之前的封成一卷
  const through = await recent.cut(segment(), 2, signal())
  assert.equal(through, pairs[2].sequence)
  assert.equal(await recent.cut(segment({ from: through }), 2, signal()), undefined)
  const ref = await recent.seal(0, through, signal())
  const [sealed] = await recent.volumes(signal())
  assert.deepEqual(sealed.ref, ref)
  assert.equal(sealed.volume.turns, 3)
  assert.equal(sealed.volume.results, 3)
  assert.match(sealed.volume.skeleton, /step 0 explanation/)
  assert.doesNotMatch(sealed.volume.skeleton, /@@sX/)
  assert.match(sealed.volume.skeleton, /outputs k2/)
  await assert.rejects(recent.seal(through, through, signal()), { code: 'VALIDATION' })
  const narrative = {
    summary: 'three steps done',
    evidence: [pairs[0].ref],
    unresolved: ['step 3'],
    negativeAttempts: [],
  }
  await recent.narrate(ref, narrative, signal())
  assert.equal((await recent.volumes(signal()))[0].narrative.summary, 'three steps done')
  await f.context.append({
    kind: 'audit',
    title: 'search:history-reset',
    body: 'new authorization',
  })
  assert.deepEqual(await recent.volumes(signal()), [])
  await assert.rejects(recent.narrate(ref, narrative, signal()), { code: 'NOT_FOUND' })
  const next = []
  for (let i = 0; i < 4; i++) {
    await f.context.append({ kind: 'assistant', body: `next ${i}` })
    next.push(
      await f.context.append({
        kind: 'audit',
        title: `script:${crypto.randomUUID()}:result`,
        body: '{}',
      })
    )
  }
  const fresh = await recent.seal(0, next[0].sequence, signal())
  const [current] = await recent.volumes(signal())
  assert.equal(current.volume.turns, 1)
  await assert.rejects(recent.narrate(fresh, narrative, signal()), /当前授权/)
  await recent.narrate(fresh, { ...narrative, evidence: [next[0].ref] }, signal())
})

test('current history boundary follows task and authorization metadata without converting persisted checkpoints', async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.storage)
  assert.equal(await recent.currentBoundary(signal()), 0)
  const checkpoint = await f.context.append({
    kind: 'checkpoint',
    title: 'search:history-checkpoint',
    body: 'Opaque persisted checkpoint: no layout parsing',
  })
  const saved = await f.storage.load('s')
  assert.equal(await recent.currentBoundary(signal()), 0)
  assert.deepEqual(await f.storage.load('s'), saved)
  assert.equal(
    await f.storage.get('s', checkpoint.objectId),
    'Opaque persisted checkpoint: no layout parsing'
  )
  const reset = await f.context.append({
    kind: 'audit',
    title: 'search:history-reset',
    body: 'Current authorization',
  })
  assert.equal(await recent.currentBoundary(signal()), reset.sequence)
})

test('the volume directory merges the oldest volumes a level up and stays bounded', async (t) => {
  const f = await fixture(t)
  const recent = new RecentContext('s', f.context, f.storage)
  let from = 0
  for (let i = 0; i <= ActRuntimeTuning.volumeIndex; i++) {
    await f.context.append({ kind: 'assistant', body: `turn ${i}` })
    const result = await f.context.append({
      kind: 'audit',
      title: `script:${crypto.randomUUID()}:result`,
      body: '{}',
    })
    await recent.seal(from, result.sequence, signal())
    from = result.sequence
  }
  const volumes = await recent.volumes(signal())
  assert.equal(volumes.length, ActRuntimeTuning.volumeIndex + 2 - ActRuntimeTuning.volumeMerge)
  assert.equal(volumes[0].volume.level, 2)
  assert.equal(volumes[0].volume.parts.length, ActRuntimeTuning.volumeMerge)
  assert.equal(volumes[0].volume.turns, ActRuntimeTuning.volumeMerge)
  assert(volumes.slice(1).every((item) => item.volume.level === 1))
  assert.deepEqual(
    volumes.map((item) => item.volume.from),
    volumes.map((item) => item.volume.from).toSorted((a, b) => a - b)
  )
  assert.equal(volumes.at(-1).volume.through, from)
})

test('note head queries keep old versions readable and narrow script history without changing discovery', async (t) => {
  const f = await fixture(t)
  const first = await f.memory.update({ key: 'plan', baseRevision: 0, body: 'v1' }, signal())
  for (let i = 1; i < 12; i++)
    await f.memory.update({ key: 'plan', baseRevision: i, body: `v${i + 1}` }, signal())
  const select = f.storage.selectSnapshot.bind(f.storage)
  const sizes = []
  t.mock.method(f.storage, 'selectSnapshot', async (...args) => {
    const result = await select(...args)
    sizes.push(result?.records.length ?? 0)
    return result
  })
  const list = await f.memory.list({}, signal())
  assert.equal(list.items[0].revision, 12)
  assert.equal(sizes.at(-1), 1)
  assert.equal(JSON.parse((await f.memory.read(first.ref, 0, 10000, signal())).text).body, 'v1')
  for (let i = 0; i < 20; i++)
    await f.context.append({
      kind: 'audit',
      title: `script:control:${crypto.randomUUID()}`,
      body: '{}',
    })
  const result = await f.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    body: '{}',
  })
  const recent = new RecentContext('s', f.context, f.storage)
  const directory = await recent.list({}, signal())
  assert.equal(directory.items.length, 1)
  assert.equal(directory.items[0].ref.id, result.ref.id)
  assert.equal(sizes.at(-1), 1)
})
test(`indexed: material recall isolates unrelated note failures and retains task authorization`, async (t) => {
  const f = await fixture(t)
  const first = await f.memory.update({ key: 'plan', baseRevision: 0, body: 'first' }, signal())
  const latest = await f.memory.update({ key: 'plan', baseRevision: 1, body: 'latest' }, signal())
  const damaged = await f.memory.update(
    { key: 'damaged', baseRevision: 0, body: 'unrelated' },
    signal()
  )
  const result = await f.context.append({
    kind: 'audit',
    title: `script:${crypto.randomUUID()}:result`,
    body: '{}',
    sources: [f.goal.ref],
  })
  const record = (await f.storage.records('s', { refId: damaged.ref.id })).items[0]
  const get = f.storage.get.bind(f.storage)
  const fault = t.mock.method(f.storage, 'get', (...args) =>
    args[1] === record.objectId ? null : get(...args)
  )
  t.mock.method(f.storage, 'load', () => {
    throw Error('full material history loaded')
  })
  assert.equal((await f.memory.readMaterial(f.goal.ref, 0, 100, signal())).text, 'goal')
  assert.equal(
    JSON.parse((await f.memory.readMaterial(first.ref, 0, 10000, signal())).text).body,
    'first'
  )
  assert.equal(
    JSON.parse((await f.memory.read(latest.ref, 0, 10000, signal())).text).body,
    'latest'
  )
  await assert.rejects(f.memory.readMaterial(damaged.ref, 0, 10000, signal()), {
    code: 'OBJECT_MISSING',
  })
  assert.equal((await f.memory.retainMaterial(result.ref, 2, signal())).remainingTurns, 2)
  assert.equal((await f.memory.retainMaterial(result.ref, null, signal())).released, true)
  fault.mock.restore()
  await assert.rejects(f.memory.retainMaterial(first.ref, null, signal()), {
    code: 'WORKSPACE_CONFLICT',
  })
  assert.equal((await f.memory.retainMaterial(latest.ref, null, signal())).resident, false)
  await f.context.append({ kind: 'audit', title: 'search:history-reset', body: '{}' })
  await assert.rejects(f.memory.readMaterial(f.goal.ref, 0, 100, signal()), {
    code: 'SCOPE_MISMATCH',
  })
  await f.context.append({ kind: 'user', body: 'reattach', sources: [f.goal.ref] })
  assert.equal((await f.memory.readMaterial(f.goal.ref.id, 0, 100, signal())).text, 'goal')
  await assert.rejects(
    f.memory.readMaterial({ ...f.goal.ref, sessionId: 'other' }, 0, 100, signal()),
    { code: 'SCOPE_MISMATCH' }
  )
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(f.memory.readMaterial(f.goal.ref, 0, 100, cancelled.signal), {
    name: 'AbortError',
  })
})

test('material catalog pagination preserves reset, explicit reattachment, note heads and filtered tails', async (t) => {
  const f = await fixture(t)
  const old = await f.context.append({
    kind: 'audit',
    title: 'uploaded-file',
    body: 'old attachment',
  })
  await f.context.append({ kind: 'assistant', body: 'old response' })
  const reset = await f.context.append({ kind: 'audit', title: 'search:history-reset', body: '{}' })
  const user = await f.context.append({ kind: 'user', body: 'new input', sources: [old.ref] })
  await f.memory.update({ key: 'plan', baseRevision: 0, body: 'old version' }, signal())
  const latest = await f.memory.update(
    { key: 'plan', baseRevision: 1, title: 'Unique Title', body: 'current' },
    signal()
  )
  const response = await f.context.append({ kind: 'assistant', body: 'response' })
  const result = await f.context.append({
    kind: 'audit',
    title: 'script:example:result',
    body: '{}',
  })
  const expected = [old.ref.id, user.ref.id, latest.ref.id, response.ref.id, result.ref.id]
  const actual = []
  let after = 0
  do {
    const page = await f.memory.catalog({ after, limit: 2 }, signal())
    actual.push(...page.items.map((item) => item.ref.id))
    after = page.nextAfter
  } while (after !== null)
  assert.deepEqual(actual, expected)
  assert.deepEqual(
    (
      await f.memory.catalog({ kind: 'history', through: result.sequence, limit: 1 }, signal())
    ).items.map((item) => item.ref.id),
    [response.ref.id]
  )
  assert.equal(
    (await f.memory.catalog({ kind: 'history', after: response.sequence, limit: 1 }, signal()))
      .nextAfter,
    null
  )
  assert.deepEqual(
    (await f.memory.catalog({ kind: 'notes', query: 'UNIQUE' }, signal())).items.map(
      (item) => item.ref.id
    ),
    [latest.ref.id]
  )
  assert.deepEqual(
    (await f.memory.catalog({ through: reset.sequence }, signal())).items.map(
      (item) => item.ref.id
    ),
    [old.ref.id]
  )
})
