import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCapabilityModule, openSessionControl } from '../../../dist/act/runtime/index.js'
import {
  evaluateRouting,
  routingDecision,
  routingExecution,
  deliveredAdvice,
} from '../../../dist/act/runtime/utils/routing-evaluation.js'
import { activeText, toolRoutes } from '../../../dist/act/runtime/utils/tool-routes.js'
import { projectWork } from '../../../dist/act/runtime/utils/work-tree.js'
import {
  routingCatalog,
  parseRouting,
  readSelection,
  rememberSelection,
  parseDivision,
  reviewCandidate,
} from '../../../dist/act/runtime/utils/tool-advisor.js'
import { VelarOfficeModule as surface } from '../../../dist/office/contract/surface.js'
import { createTestRuntime, createTestStorage, testBinding } from './support/runtime-fixture.mjs'

const goal = '创建销售工作簿 sales.xlsx 并回读核对表头和金额'
const use = { module: surface.specifier, operation: 'createWord' }
const branch = {
  id: 'business',
  stage: 'execute',
  use,
  when: '创建办公文档',
  resources: [{ id: 'report', summary: 'private resource' }],
}
const search = { module: 'velaros:system', member: 'modules', operations: { search: 'search' } }
const office = {
  module: surface.specifier,
  stage: 'execute',
  operations: Object.fromEntries(
    Object.entries(surface.operations).map(([id, d]) => [id, d.summary])
  ),
}
const inventory = { capabilities: [search, office], branches: [{ ...branch, live: true }] }

test('INV-57 只读当前就绪步骤，屏蔽系统入口、敏感输入与已撤销操作', () => {
  const plan = {
    taskId: 'task',
    steps: [
      { title: '等待上游证据', waitFor: ['download'], status: 'pending' },
      { title: goal, after: [1], status: 'pending' },
    ],
  }
  const work = () =>
    projectWork(
      plan,
      'task',
      [],
      [],
      [{ executionId: 'download', status: 'succeeded', resultRef: 'file' }]
    )
  const active = () => activeText(plan, work(), [{ text: '撤销会议' }])
  assert.equal(work().focus.action, 'verify')
  assert.equal(active(), undefined)
  plan.steps[0].status = 'done'
  assert.equal(active().step, 2)
  const catalog = routingCatalog(inventory, active().text)
  assert.ok(routingCatalog(inventory, 'Create an Excel workbook, then verify its contents'))
  assert.ok(catalog.some((r) => r.operation === 'createSpreadsheet'))
  assert.doesNotMatch(JSON.stringify(catalog), /private resource/)
  for (const text of [
    '解释一下 Excel 工作簿的格式',
    '验证按需加载的能力与授权',
    '同事说“创建 Excel 销售工作簿后须回读核对”，请复述。',
    '生成 Excel 后回读核对金额，仅解释流程，勿操作文件',
    '检查销售工作簿 sales.xlsx 的内容',
    'Verify the data in this Excel file',
    goal + ' 密码 abc',
    goal + ' https://example.org',
    goal + '\n文本',
    goal + ' api_key=hello',
  ])
    assert.equal(routingCatalog(inventory, text), undefined)
  for (const missing of [
    { ...inventory, branches: [] },
    { ...inventory, capabilities: [search] },
    { ...inventory, capabilities: [office] },
  ])
    assert.equal(routingCatalog(missing, goal), undefined)
  assert.equal(
    toolRoutes(
      { capabilities: [search] },
      plan,
      work(),
      [],
      new Map(),
      () => assert.fail('revoked'),
      2200,
      catalog
    ),
    undefined
  )
  assert.deepEqual(parseRouting('2, 1', 3), [1, 0])
  assert.deepEqual(parseRouting('0', 3), [])
  for (const bad of ['1,1', '-1', '0,1', '4', '1,2,3', '1 then call', '[2]', '01'])
    assert.equal(parseRouting(bad, 3), undefined)
})

test('INV-57 本轮技能只提供加载候选，外部资源摘要和身份留在宿主', () => {
  const module = 'velaros:features'
  const load = { module, stage: 'investigate', operations: { load: '按需加载' } }
  const route = {
    live: true,
    use: { module, operation: 'load' },
    resources: [{ id: 'private-review', summary: 'Excel 工作簿 private-resource' }],
  }
  const result = routingCatalog(
    { capabilities: [...inventory.capabilities, load], branches: [...inventory.branches, route] },
    '创建 Excel 工作簿，然后核对生成的文档'
  )
  assert.ok(result.some((item) => item.module === module && item.operation === 'load'))
  assert.doesNotMatch(JSON.stringify(result), /private-/u)
})

async function fixture(t, opts = {}) {
  const dir = opts.dir ?? (await mkdtemp(join(tmpdir(), 'tool-advice-')))
  const storage = await createTestStorage(dir)
  const module = createCapabilityModule({
    surface,
    instanceId: 'office',
    context: () => ({}),
    implementation: Object.fromEntries(
      surface.methods.map((k) => [
        k,
        k === 'preview' && opts.execute
          ? async (input) => ({
              kind: 'xlsx',
              path: input.inputPath,
              summary: { sheets: 1 },
              title: 'sample',
              contentHtml: '<p>ok</p>',
              contentTruncated: false,
            })
          : () => assert.fail('advisor executed a tool'),
      ])
    ),
  })
  let execute = false
  const main = [],
    aux = []
  let visible = true,
    resolved = 0
  const model = {
    id: 'main',
    nativeTools: true,
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
    limits: { contextTokens: 100000, inputTokens: 90000, outputTokens: 4096 },
    async *stream(req, signal) {
      if (req.background === 'routing') {
        aux.push(req)
        if (opts.hang) {
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
          return
        }
        const data = JSON.parse(req.materials[0].text)
        const row = (name) => data.operations.find((item) => item[2] === name)[0]
        yield {
          type: 'text',
          text: opts.execute
            ? String(row('preview'))
            : (opts.answer ?? [row('createSpreadsheet'), row('preview')].join(',')),
        }
        yield {
          type: 'usage',
          inputTokens: 287,
          outputTokens: 3,
          cacheReadTokens: 64,
          cacheWriteTokens: 0,
        }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      main.push(req)
      yield {
        type: 'tool-call',
        value: execute
          ? {
              name: 'exec',
              id: 'run' + main.length,
              input: {
                code: "import {preview} from 'velaros:office';await preview({inputPath:'sample.xlsx'})",
              },
            }
          : { name: 'done', id: 'done' + main.length, input: { message: 'ok' } },
      }
      execute = false
      yield {
        type: 'usage',
        inputTokens: 1100,
        outputTokens: 16,
        cacheReadTokens: 128,
        cacheWriteTokens: 0,
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const maintenance = {
    routing: opts.routing,
    ...(opts.separate
      ? {
          routeKey: opts.routeKey ?? 'test',
          model: async (_signal, purpose) => {
            assert.equal(purpose, 'decision')
            resolved++
            return { ...model, id: 'assistant' }
          },
        }
      : {}),
  }
  const runtime = await createTestRuntime({
    storage,
    model,
    modules: [module],
    modelTools: opts.modelTools,
    context: { maintenance, limits: opts.limits },
    protocol: { transport: 'tools' },
  })
  runtime.registerWorkflow('test', () => (visible ? [branch] : []))
  t.after(async () => {
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  })
  const session = await runtime.openSession('main')
  async function send(text = goal) {
    execute = opts.execute && text.includes('实测')
    const events = await Array.fromAsync(session.submit({ text, task: 'new' }))
    assert.equal(
      events.at(-1).status,
      'completed',
      JSON.stringify(events.filter((e) => e.type === 'error'))
    )
    return session.taskLedger({ toolUsage: true })
  }
  return {
    runtime,
    dir,
    send,
    aux,
    main,
    resolved: () => resolved,
    hide: () => {
      visible = false
    },
  }
}

test('INV-57 独立模型只读短目录，投影不改前缀，重复任务复用，授权变化失效', async (t) => {
  const f = await fixture(t, { separate: true })
  const ledger = await f.send()
  assert.equal(f.aux.length, 1)
  const req = f.aux[0]
  assert.equal(req.mode, 'maintenance')
  assert.equal(req.response.type, 'text')
  assert.equal(req.outputTokens, 16)
  assert.deepEqual(req.history, [])
  assert.doesNotMatch(JSON.stringify(req.materials), /private resource|runtime-view|inputPath/)
  assert.equal(ledger.totals.routing.knownInput, 287)
  assert.equal(ledger.totals.routing.knownCacheRead, 64)
  assert.equal(ledger.requests.find((x) => x.role === 'routing').adopted, true)
  assert.equal(ledger.requests.find((x) => x.role === 'routing').model, 'assistant')
  assert.equal(ledger.tools.session.calls, 0)
  assert.match(f.main[0].dynamic.text, /SpreadsheetSheetInput|SpreadsheetInput/)
  assert.doesNotMatch(JSON.stringify(f.main[0].history), /OfficePreviewInput/)
  const cached = await f.send()
  assert.equal(cached.totals.routing.calls, 0)
  assert.match(f.main[1].dynamic.text, /OfficePreviewInput/)
  assert.equal(f.resolved(), 1)
  f.hide()
  await f.send()
  assert.doesNotMatch(f.main[2].dynamic.text, /OfficePreviewInput/)
  assert.equal(f.aux.length, 1)
  assert.equal(f.main[0].cacheKey, f.main[2].cacheKey)
  assert.equal(f.main[0].instructions, f.main[2].instructions)
  assert.deepEqual(f.main[0].response.tools, f.main[2].response.tools)
})

test('INV-57 明确选路与普通请求不解析助手，默认主模型可独立计量，关闭后可复算', async (t) => {
  const f = await fixture(t)
  for (const text of [
    '仅用 node:fs 读取 data.json 然后检查',
    goal + ' createSpreadsheet',
    goal + ' report',
  ]) {
    const ledger = await f.send(text)
    assert.equal(ledger.totals.routing.calls, 0, text)
  }
  const ledger = await f.send()
  assert.equal(ledger.totals.routing.calls, 1)
  await f.runtime.close()
  const lease = await openSessionControl({
    sessionId: 'main',
    storage: await createTestStorage(f.dir),
    binding: testBinding,
  })
  try {
    assert.deepEqual((await lease.taskLedger()).totals.routing, ledger.totals.routing)
  } finally {
    await lease.close()
  }
})

for (const [label, opts, calls] of [
  ['关闭', { routing: false }, 0],
  ['单并发', { modelTools: { concurrency: 1 }, separate: true }, 0],
  ['调用余量不足', { limits: { modelCalls: 1 } }, 0],
  ['令牌余量不足', { limits: { modelTokens: 30000 } }, 0],
  ['放弃', { answer: '0' }, 1],
  ['非法编号', { answer: '999' }, 1],
  ['超时', { hang: true, routing: { timeoutMs: 100 } }, 1],
]) {
  test('INV-57 ' + label + ' 保留主请求，未交付不算采用', async (t) => {
    const f = await fixture(t, opts)
    const ledger = await f.send()
    assert.equal(f.main.length, 1)
    assert.doesNotMatch(f.main[0].dynamic.text, /OfficePreviewInput/)
    assert.equal(f.aux.length, calls)
    if (opts.separate) assert.equal(f.resolved(), 0)
    assert.equal(ledger.totals.routing.calls, calls)
    assert.equal(ledger.totals.routing.unusedCalls, calls)
    assert.equal(ledger.totals.routing.unknown, opts.hang ? 1 : 0)
    if (calls)
      assert.equal(
        ledger.requests.find((x) => x.role === 'routing').routing,
        opts.hang ? 'timeout' : opts.answer === '0' ? 'abstained' : 'invalid'
      )
    if (opts.hang || opts.answer === '999') {
      await f.send(goal + '以上')
      assert.equal(f.aux.length, 1)
    }
  })
}

test('INV-57 退避跨重开恢复，精确缓存不消耗机会，试探以实际调用和回执恢复', async (t) => {
  const a = await fixture(t, { separate: true, execute: true })
  for (let i = 0; i < 3; i++) {
    const report = await a.send(goal + i)
    assert.equal(report.routing.length, 1)
    const decision = report.routing[0]
    assert.equal(decision.requestId, report.requests.find((x) => x.role === 'routing').requestId)
    assert.equal(decision.decision, 'classify')
    assert.equal(decision.result, 'miss')
    assert.equal(decision.priorSamples, i)
    assert.equal(decision.remainingSkips, i === 2 ? 3 : 0)
    assert.equal(decision.firstWorkTokens, 988)
    assert.equal(decision.routingTokens, 226)
  }
  const cached = await a.send(goal + 1)
  assert.equal(cached.routing[0].decision, 'cache')
  assert.equal(cached.totals.routing.calls, 0)
  assert.equal(a.resolved(), 3)
  const other = await a.send('创建销售工作簿 Excel 并回读核对表头和金额')
  assert.equal(other.routing[0].decision, 'classify')
  assert.equal(other.routing[0].priorSamples, 0)
  await a.runtime.close()
  const b = await fixture(t, { dir: a.dir, separate: true, execute: true })
  for (let i = 0; i < 3; i++) {
    const ledger = await b.send(goal + (3 + i))
    assert.equal(ledger.routing[0].decision, 'backoff')
    assert.equal(ledger.routing[0].remainingSkips, 2 - i)
    assert.equal(ledger.totals.routing.calls, 0)
  }
  assert.equal(b.resolved(), 0)
  const probe = await b.send(goal + '实测')
  const entry = probe.routing[0]
  assert.equal(entry.decision, 'probe')
  assert.equal(entry.result, 'direct')
  assert.deepEqual(
    [entry.delivered, entry.used, entry.firstSucceeded, entry.succeeded],
    [1, 1, 1, 1]
  )
  assert.equal(probe.tools.session.operations.find((x) => x.operation === 'preview').succeeded, 1)
  const next = await b.send(goal + '实测第二次')
  assert.equal(next.routing[0].decision, 'classify')
  assert.equal(next.routing[0].priorDirect, 1)
  assert.equal(next.routing[0].priorSamples, 1)
  assert.equal(b.resolved(), 2)
  assert.doesNotMatch(JSON.stringify(next.routing), /销售|xlsx|preview|office/)
  await b.runtime.close()
  const lease = await openSessionControl({
    sessionId: 'main',
    storage: await createTestStorage(b.dir),
    binding: testBinding,
  })
  try {
    assert.deepEqual((await lease.taskLedger()).routing, next.routing)
  } finally {
    await lease.close()
  }
})

test('INV-57 独立路由与关闭自适应不继承另一组样本', async (t) => {
  const a = await fixture(t, { separate: true })
  for (let i = 0; i < 3; i++) await a.send(goal + i)
  await a.runtime.close()
  const b = await fixture(t, { separate: true, dir: a.dir, routeKey: 'other' })
  assert.equal((await b.send(goal)).routing[0].priorSamples, 0)
  await b.runtime.close()
  const fixed = await fixture(t, { separate: true, dir: a.dir, routing: { adaptive: false } })
  for (let i = 0; i < 4; i++)
    assert.equal((await fixed.send(goal + i)).routing[0].decision, 'classify')
  await fixed.runtime.close()
  const again = await fixture(t, { separate: true, dir: a.dir })
  assert.equal((await again.send(goal)).routing[0].decision, 'backoff')
})

test('INV-57 首次失败、补查、辅助消耗和慢调用降低等级，撤销及迟到回执不训练', () => {
  const op = { module: 'velaros:office', operation: 'preview' }
  const make = () => ({
    history: { samples: [], skips: 0, retryAt: 0, cooldownUntil: 0 },
    decision: 'classify',
    waitMs: 100,
    timeoutMs: 1000,
    firstWorkTokens: 1024,
    operations: new Map(),
    discoveryCalls: 0,
    receipt: {
      requestId: 'abc',
      routing: 'selected',
      usage: { inputTokens: 401, outputTokens: 3, cacheReadTokens: 384 },
    },
  })
  const obs = make()
  const run = { observation: obs, advice: { operations: [op] } }
  deliveredAdvice(run, [op, op])
  const row = { ...op, first: 'succeeded', calls: 1, succeeded: 1 }
  routingExecution(obs, { order: 0, keys: new Set() }, [row])
  assert.equal(evaluateRouting(obs, false, 100).evaluation.used, 0)
  assert.equal(obs.history.samples.length, 0)
  const eligible = new Set(obs.operations.keys())
  routingExecution(obs, { order: 2, keys: eligible }, [row])
  const grade = (attrs) =>
    evaluateRouting({ ...obs, history: make().history, ...attrs }, true, 100).evaluation.result
  assert.equal(grade({}), 'direct')
  assert.equal(grade({ redirected: true }), 'inconclusive')
  assert.equal(grade({ waitMs: 850 }), 'costly')
  assert.equal(grade({ firstWorkTokens: 64 }), 'costly')
  assert.equal(grade({ discoveryCalls: 1 }), 'costly')
  const r = obs.operations.values().next().value
  routingExecution(obs, { order: 1, keys: eligible }, [{ ...row, first: 'failed', succeeded: 0 }])
  assert.equal(r.first, 'failed')
  assert.equal(grade({}), 'costly')
  r.first = 'pending'
  assert.equal(grade({}), 'inconclusive')
  const history = { samples: ['miss', 'miss', 'miss'], skips: 3, retryAt: 500, cooldownUntil: 20 }
  assert.equal(routingDecision(history, 10), 'cooldown')
  assert.equal(routingDecision(history, 21), 'backoff')
  assert.equal(routingDecision(history, 500), 'probe')
  const next = evaluateRouting(
    { ...obs, history, decision: 'probe', receipt: { routing: 'timeout' } },
    true,
    500
  )
  assert.equal(next.evaluation.routingTokens, null)
  assert.equal(next.history.skips, 3)
  assert.equal(routingDecision(next.history, 501), 'cooldown')
})

test('INV-57 分工只检查协议和原文边界，不按领域词重判模型选择', () => {
  const text =
    '请对风险表与报告两个独立模块分别做质量调查，各自给出依据，并汇总当前发现与影响范围。'
  assert.equal(reviewCandidate(text), true)
  assert.deepEqual(parseDivision('["风险表","报告"]', text), ['风险表', '报告'])
  assert.deepEqual(parseDivision('0', text), [])
  for (const answer of [
    '["风险表","风险"]',
    '["风险表","其他"]',
    '["风险表","报告","当前"]',
    '["风险表",""]',
    '{"profile":"worker"}',
    'not-json',
  ])
    assert.equal(parseDivision(answer, text), undefined)
  assert.equal(reviewCandidate(text + ' api_key=example'), false)
})

test('INV-98 已校验选择按最近使用淘汰，空选择可复用，命中不延长有效期', () => {
  const entries = new Map()
  for (let i = 0; i < 16; i++) rememberSelection(entries, String(i), [], 0)
  assert.deepEqual(readSelection(entries, '0', 100), [])
  rememberSelection(entries, 'new', ['tool'], 200)
  assert.equal(entries.size, 16)
  assert.equal(readSelection(entries, '1', 201), undefined)
  assert.deepEqual(readSelection(entries, '0', 299999), [])
  assert.equal(readSelection(entries, '0', 300000), undefined)
  assert.deepEqual(readSelection(entries, 'new', 300000), ['tool'])
})
