import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCapabilityModule, openSessionControl } from '../../../dist/act/runtime/index.js'
import {
  toolRoutes,
  rememberToolUsage,
  rememberToolRoutes,
} from '../../../dist/act/runtime/utils/tool-routes.js'
import { executionUsage } from '../../../dist/act/runtime/utils/tool-usage.js'
import { memoryFrameTail } from '../../../dist/act/runtime/utils/context-memory.js'
import { VelarOfficeModule } from '../../../dist/office/contract/surface.js'
import { VelarBrowserModule } from '../../../dist/browser/contract/surface.js'
import { VelarComputerModule } from '../../../dist/computer/contract/surface.js'
import { createTestRuntime, createTestStorage, testBinding } from './support/runtime-fixture.mjs'

const modules = { module: 'velaros:system', member: 'modules', operations: { search: 'search' } }
const describe = (id) => {
  const surface = [VelarOfficeModule, VelarBrowserModule, VelarComputerModule].find(
    (s) => s.specifier === id
  )
  return { ...surface, binding: { moduleId: id } }
}
const card = (surface) => ({
  module: surface.specifier,
  stage: 'execute',
  operations: surface.operations,
})
const office = card(VelarOfficeModule)
const catalog = {
  capabilities: [modules, office, card(VelarBrowserModule), card(VelarComputerModule)],
}

test('INV-57 工作树只选当前可执行步骤，抑制已交付参数与已执行操作', () => {
  const plan = {
    steps: [
      { title: 'velaros:office createSpreadsheet', status: 'pending' },
      { title: 'velaros:office preview', status: 'in_progress', after: [1] },
    ],
  }
  const choose = (work, seen = new Map(), inventory = catalog, limit = 2200) =>
    toolRoutes(inventory, plan, work, [{ text: 'click()' }], seen, describe, limit)
  assert.equal(choose({ ready: [1] })[0].operation, 'createSpreadsheet')
  assert.equal(choose({ ready: [2] })[0].step, 2)
  assert.equal(choose({ ready: [2], focus: { action: 'review' } }), undefined)
  assert.equal(choose({ ready: [] }), undefined)
  assert.equal(choose({ ready: [1] }, new Map(), { capabilities: [modules] }), undefined)
  assert.equal(choose({ ready: [1] }, new Map(), { capabilities: [office] }), undefined)
  assert.equal(choose({ ready: [1] }, new Map(), catalog, 20), undefined)
  const consumed = new Map()
  const [create] = choose({ ready: [1] })
  rememberToolRoutes(consumed, [create])
  assert.equal(choose({ ready: [1] }, consumed)[0].operation, 'createSpreadsheet')
  rememberToolRoutes(consumed, [create])
  assert.equal(choose({ ready: [1] }, consumed), undefined)
  const seen = new Map()
  rememberToolUsage(seen, [{ module: 'velaros:office', operation: 'preview', matches: 1 }])
  assert.equal(choose({ ready: [2] }, seen)[0].operation, 'preview')
  rememberToolUsage(seen, [{ module: 'velaros:office', operation: 'preview', guides: 1 }])
  assert.equal(choose({ ready: [2] }, seen), undefined)
})

test('INV-57 工作树资源只按当前授权和精确标识选路，撤回后不沿用', () => {
  const branch = {
    id: 'app/convert',
    stage: 'verify',
    live: true,
    use: { module: office.module, operation: 'preview' },
    resources: [{ id: 'sales-check', summary: 'createSpreadsheet' }],
  }
  const pick = (text, branches) =>
    toolRoutes({ ...catalog, branches }, undefined, {}, [{ text }], new Map(), describe, 2200)
  const [route] = pick('使用 sales-check 核验文件', [branch])
  assert.deepEqual(
    [route.operation, route.stage, route.branch],
    ['preview', 'verify', 'app/convert']
  )
  assert.equal(pick('使用 sales-check 核验文件', []), undefined)
  assert.equal(pick('使用 sales-check-more 核验文件', [branch]), undefined)
  assert.equal(pick('app/convert', [branch])[0].operation, 'preview')
})

test('INV-57 同名查询只提示一次检索，不预编译各包声明，帧尾撤回显式覆盖', () => {
  const pick = (goals) =>
    toolRoutes(catalog, undefined, {}, goals, new Map(), () => assert.fail('compiled'), 2200)
  assert.equal(pick([{ text: 'click here to open the list' }]), undefined)
  assert.equal(pick([{ text: 'click()', earlier: true }]), undefined)
  const hints = pick([{ text: '查目录，click 有哪些组合约束' }])
  assert.deepEqual(hints[0].modules, ['velaros:browser', 'velaros:computer'])
  assert.match(hints[0].lookup, /modules.search/)
  const frame = (toolRoutes) =>
    JSON.stringify({
      frameId: 'f',
      partitions: { runtime: { environment: {}, toolRoutes }, observation: {} },
    })
  const { dynamic } = memoryFrameTail(frame(hints))
  assert.equal(dynamic.hostStateOnly, undefined)
  assert.deepEqual(JSON.parse(dynamic.text).runtime.toolRoutes, JSON.parse(JSON.stringify(hints)))
  assert.equal(
    JSON.parse(memoryFrameTail(frame(), undefined, frame(hints)).dynamic.text).replace.toolRoutes,
    null
  )
})

test('INV-57 统计按调用身份去重，未决、失败、取消和核对结果分别计入', () => {
  const record = (id, outcome) => ({
    prepared: { id, binding: { moduleId: 'velaros:office' }, operation: 'preview' },
    receipt: outcome && { outcome },
  })
  const records = [
    record('a', 'failed'),
    record('a', 'failed'),
    record('b', 'cancelled'),
    record('c'),
    { ...record('d', 'failed'), reconciliation: { outcome: 'succeeded' } },
  ]
  const [row] = executionUsage(records)
  assert.deepEqual(
    [row.calls, row.failed, row.cancelled, row.pending, row.succeeded, row.first],
    [4, 1, 1, 1, 1, 'failed']
  )
})

test('INV-57 实际请求只在动态尾部交付，账本按任务复算且离线可读', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tool-routes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const frames = []
  const implementation = Object.fromEntries(
    VelarOfficeModule.methods.map((name) => [name, () => assert.fail('unexpected operation')])
  )
  implementation.preview = async (input) => ({
    kind: 'xlsx',
    path: input.inputPath,
    summary: { sheets: 1 },
    title: 'fake',
    contentHtml: '<p>fixture</p>',
    contentTruncated: false,
  })
  const module = createCapabilityModule({
    surface: VelarOfficeModule,
    implementation,
    instanceId: 'fixture',
    context: () => ({}),
  })
  const runtime = await createTestRuntime(
    {
      storage: await createTestStorage(dir),
      modules: [module],
      context: { maintenance: false },
      protocol: { transport: 'tools' },
      model: {
        id: 'routes',
        nativeTools: true,
        estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'fixture' }),
        limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
        async *stream(request) {
          frames.push(request)
          const code = `import {modules} from 'velaros:system'
       import {preview} from 'velaros:office'
       for(let i=0;i<2;i++)await modules.search({query:'preview',module:'velaros:office'})
       await modules.describe({module:'velaros:office',exports:['preview']})
       await preview({inputPath:'secret-path.xlsx'})`
          yield {
            type: 'tool-call',
            value:
              frames.length === 1
                ? { name: 'exec', id: 'exec', input: { code } }
                : { name: 'done', id: 'done' + frames.length, input: { message: 'ok' } },
          }
          yield { type: 'finish', reason: 'stop' }
        },
      },
    },
    { cwd: dir }
  )
  let report
  try {
    const session = await runtime.openSession('main')
    const events = await Array.fromAsync(session.submit('velaros:office preview'))
    assert.equal(events.at(-1).status, 'completed')
    assert.equal(frames.length, 2)
    const [first, next] = frames
    assert.equal(first.cacheKey, next.cacheKey)
    assert.equal(first.instructions, next.instructions)
    assert.deepEqual(first.response.tools, next.response.tools)
    assert.doesNotMatch(JSON.stringify(first.history), /OfficePreviewInput/)
    assert.match(first.dynamic.text, /OfficePreviewInput/)
    assert.doesNotMatch(next.dynamic.text, /OfficePreviewInput/)
    assert.equal((await session.taskLedger()).tools.session, undefined)
    report = (await session.taskLedger({ toolUsage: true })).tools.session
    assert.equal(report.calls, 4)
    assert.equal(report.exchanges.exec, 1)
    assert.deepEqual(report.directory, { list: 0, search: 2, describe: 1, repeated: 1 })
    const row = report.operations.find((x) => x.operation === 'preview')
    assert.deepEqual(
      [row.routed, row.usedAfterRoute, row.guides, row.descriptions, row.calls, row.first],
      [1, true, 2, 1, 1, 'succeeded']
    )
    assert.doesNotMatch(JSON.stringify(report), /secret-path|OfficePreviewInput/)
  } finally {
    await runtime.close()
  }
  const lease = await openSessionControl({
    sessionId: 'main',
    storage: await createTestStorage(dir),
    binding: testBinding,
  })
  try {
    assert.deepEqual((await lease.taskLedger({ toolUsage: true })).tools.session, report)
  } finally {
    await lease.close()
  }
})
