import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { readTaskLedger } from '../../../dist/act/runtime/utils/task-ledger.js'
import { createSessionTaskHistory } from '../../../dist/act/runtime/index.js'

const suggestion = { title: '重试', reason: '回归失败', prompt: '修复后再测试', confidence: 0.9 }
const brief = (summary, continues = false) => ({
  summary,
  objective: '核验',
  completed: [],
  remaining: [],
  blockers: [],
  artifacts: [],
  continues,
  suggestions: [suggestion],
})

async function fixture(t, respond = () => brief('订单测试失败')) {
  const directory = await mkdtemp(join(tmpdir(), 'work-brief-'))
  const history = createSessionTaskHistory()
  t.after(async () => {
    await history.close()
    await rm(directory, { recursive: true, force: true })
  })
  const calls = []
  const model = {
    id: 'assistant',
    limits: { contextTokens: 32768, inputTokens: 24000, outputTokens: 1024 },
    estimate: async () => ({ tokens: 500, precision: 'exact', basis: 'test' }),
    async *stream(request, signal) {
      const input = JSON.parse(request.compiledPrompt)
      calls.push({ input, request, signal })
      yield { type: 'text', text: JSON.stringify(await respond(input, calls.length)) }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const begin = (inputId, options = {}) =>
    history.begin({
      directory,
      ledgerDirectory: directory,
      taskId: 'shared',
      sessionId: 'session',
      inputId,
      language: 'zh',
      text: '请检查订单',
      suggestions: true,
      authorized: () => true,
      model,
      ...options,
    })
  const suggestions = (id, lang = 'zh') => history.suggestions(directory, id, lang)
  return { directory, history, calls, begin, suggestions, model }
}

test('INV-97 同一维护请求消费真实工作树和去重回执，私有建议只交付原输入', async (t) => {
  const { begin, directory, history, calls, suggestions } = await fixture(t)
  const run = begin('one')
  run.checkpoint({
    taskId: 'shared',
    plan: { steps: [{ title: '检查回归', status: 'blocked' }] },
    blocked: { 1: ['err'] },
    collaboration: { running: 1, delivered: 1, awaitingReply: 0 },
  })
  run.checkpoint({ taskId: 'other', plan: { steps: [{ title: '其他任务' }] } })
  const trace = {
    sessionId: 'session',
    executions: [{ executionId: 'one', status: 'failed', processOutput: 'FAIL duplicate' }],
    invocations: [
      {
        id: 'edit',
        summary: {
          moduleId: 'project',
          operation: 'edit',
          effect: 'write',
          status: 'ok',
          projectChange: {
            lifecycle: 'applied',
            changedFiles: ['src/payment.ts', '/Users/example/private'],
          },
        },
      },
    ],
    agents: [{ id: 'child', status: 'completed', title: '核验', answer: '发现重复' }],
  }
  run.trace(trace)
  run.trace(trace)
  run.trace({ ...trace, sessionId: 'foreign', agents: [{ id: 'other', answer: '其他会话' }] })
  run.steer('secret=hidden')
  await run.finish('completed', '已通过')
  assert.deepEqual(await suggestions('one'), [suggestion])
  assert.deepEqual(await suggestions('one', 'en'), [])
  assert.deepEqual(await suggestions('other'), [])
  assert.equal(calls.length, 1)
  const { request, input } = calls[0]
  assert.equal(request.mode, 'maintenance')
  assert.equal(input.suggest, true)
  assert.equal(input.work.steps[0].status, 'blocked')
  assert.equal(input.changes.length, 4)
  assert.equal(input.changes[0].output, 'FAIL duplicate')
  assert.deepEqual(input.changes[1].files, ['src/payment.ts'])
  assert.equal(input.changes[2].answer, '发现重复')
  assert.doesNotMatch(request.compiledPrompt, /hidden|其他会话|private/)
  assert.equal((await history.recent(directory))[0].summary, '订单测试失败')
  const detail = await history.detail(directory)
  assert.equal(detail.suggestions, undefined)
  const reopened = createSessionTaskHistory()
  assert.deepEqual(await reopened.detail(directory), detail)
  assert.deepEqual(await reopened.suggestions(directory, 'one', 'zh'), [suggestion])
  await reopened.close()
  const receipt = (await readdir(directory)).find((f) => f.startsWith('memory-usage-'))
  const cost = JSON.parse(await readFile(join(directory, receipt), 'utf8'))
  assert.equal(cost.role, 'brief')
  assert.equal(cost.adopted, true)
})

test('INV-97 简报保留计量语义，局部去除引用，凭据不进入请求、落盘和共享结果', async (t) => {
  const hash = 'ab'.repeat(20)
  const text = '统计 https://example.org/private?q=hidden 的 token 用量'
  const { begin, directory, history, calls, suggestions } = await fixture(t, () => ({
    ...brief(text),
    objective: '核对提交 ' + hash + ' 的成本',
    completed: [
      '检查 "/Users/example/demo/private hidden" 的结果',
      '核对 C:\\demo\\hidden 的结果',
      'Token usage verified',
    ],
    artifacts: [
      'access_token=hidden',
      '密码 hidden',
      'Bearer hidden',
      'token: hidden',
      'x'.repeat(28),
    ],
    suggestions: [{ ...suggestion, prompt: 'api_key=hidden' }],
  }))
  const run = begin('safe', { text })
  run.steer('token=hidden')
  await run.finish('completed', '检查 /home/demo/private 完成')
  assert.deepEqual(await suggestions('safe'), [])
  assert.equal(calls[0].input.request, '统计 … 的 token 用量')
  assert.equal(calls[0].input.answer, '检查 … 完成')
  const detail = await history.detail(directory)
  assert.equal(detail.summary, '统计 … 的 token 用量')
  assert.equal(detail.objective, '核对提交 … 的成本')
  assert.deepEqual(detail.completed, ['检查 … 的结果', '核对 … 的结果', 'Token usage verified'])
  assert.deepEqual(detail.artifacts, [])
  for (const value of [
    calls[0].request.compiledPrompt,
    await readFile(join(directory, 'work-briefs.json'), 'utf8'),
    JSON.stringify(await history.recent(directory)),
    JSON.stringify(detail),
  ])
    assert.doesNotMatch(value, /example\.org|private|demo|hidden|abababab|xxxxxxxx/)
})

test('INV-97 同一上下文可以换题，明确延续才合并且不挤掉第三项', async (t) => {
  const { begin, directory, history, calls, suggestions } = await fixture(t, (_, n) =>
    brief('成果' + n, n === 4)
  )
  for (const id of ['a', 'b', 'c', 'd']) {
    await begin(id).finish('completed', '已完成')
    await suggestions(id)
  }
  assert.equal(calls[3].input.priorTask.summary, '成果3')
  assert.deepEqual(
    (await history.recent(directory)).map((r) => r.summary),
    ['成果4', '成果2', '成果1']
  )
  assert.deepEqual(await suggestions('c'), [])
})

test('INV-97 禁用、拒绝、坏响应均不截用户输入，委派、取消不产生可用建议', async (t) => {
  const { begin, directory, history, calls, suggestions } = await fixture(t, (_, n) =>
    n === 1 ? {} : brief('已记录')
  )
  for (const [id, opts] of [
    ['off', { model: false }],
    ['deny', { authorized: () => false }],
    ['bad', {}],
  ]) {
    await begin(id, opts).finish('completed', '已完成')
    assert.deepEqual(await suggestions(id), [])
    assert.equal(await history.detail(directory), null)
    const [row] = await history.recent(directory)
    assert.equal(row.stale, true)
    assert.equal(row.summary, '')
  }
  assert.equal(calls.length, 1)
  for (const [id, opts] of [
    ['cancel', {}],
    ['peer', { origin: 'sender' }],
    ['disabled', { suggestions: false }],
  ]) {
    await begin(id, opts).finish(id === 'cancel' ? 'cancelled' : 'completed', '')
    assert.deepEqual(await suggestions(id), [])
    assert.equal(calls.at(-1).input.suggest, false)
  }
})

test('INV-97 新输入撤销未完成的收尾，迟到结果不能覆盖新简报', async (t) => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { begin, directory, history, suggestions } = await fixture(t, (_, n) => {
    if (n !== 1) return brief('新任务')
    started.resolve()
    return pending.promise
  })
  await begin('a').finish('completed', '')
  await started.promise
  const old = suggestions('a')
  await begin('b').finish('completed', '')
  assert.deepEqual(await old, [])
  pending.resolve(brief('迟到'))
  await suggestions('b')
  assert.equal((await history.detail(directory)).summary, '新任务')
  await history.invalidate(directory)
  assert.deepEqual(await suggestions('a'), [])
})

test('INV-97 大量证据只在本地缩减预算，保留最近回执且只派发一次', async (t) => {
  const { begin, model, calls, suggestions } = await fixture(t)
  let estimates = 0
  model.estimate = async () => ({
    tokens: ++estimates === 1 ? 5800 : 600,
    precision: 'exact',
    basis: 'test',
  })
  const run = begin('many')
  run.trace({
    sessionId: 'session',
    executions: Array.from({ length: 30 }, (_, i) => ({
      executionId: String(i),
      status: 'failed',
      processOutput: '错误' + i,
    })),
  })
  await run.finish('completed', '')
  await suggestions('many')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input.changes.length, 4)
  assert.equal(calls[0].input.changes.at(-1).output, '错误29')
})

test('INV-97 长任务的进度只在本地更新，收尾一次生成简报与建议', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { begin, calls, model, suggestions } = await fixture(t)
  model.limits.outputTokens = 4096
  const run = begin('one')
  for (let n = 0; n < 20; n++) {
    run.steer('步骤' + n)
    t.mock.timers.tick(60000)
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.equal(calls.length, 0)
  await run.finish('completed', '完成')
  await run.finish('completed', '重复事件')
  assert.deepEqual(await suggestions('one'), [suggestion])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.outputTokens, 4096)
  assert.equal(calls[0].input.suggest, true)
  assert.deepEqual(calls[0].input.changes, [{ direction: '步骤19' }])
})

test('INV-97 推理和较长简报共享一次请求，小窗口保留完整复盘材料', async (t) => {
  const { begin, suggestions, model } = await fixture(t)
  const budgets = []
  model.limits.outputTokens = 8192
  model.stream = async function* (request) {
    budgets.push(request.outputTokens)
    assert.ok(JSON.parse(request.compiledPrompt).skill)
    yield { type: 'reasoning', text: 'x'.repeat(9000) }
    yield {
      type: 'text',
      text: JSON.stringify({ ...brief('完成'), completed: Array(5).fill('item'.repeat(225)) }),
    }
    yield { type: 'finish', reason: 'stop' }
  }
  for (const id of ['large', 'small']) {
    if (id === 'small') model.limits.contextTokens = 4096
    const run = begin(id, {
      reflection: { skill: { evidence: async () => ({ actions: [], existing: [] }) } },
    })
    await run.finish('completed', '已提交')
    assert.deepEqual(await suggestions(id), [suggestion])
  }
  assert.equal(budgets[0], 4096)
  assert.ok(budgets[1] >= 800 && budgets[1] < 4096)
  assert.equal(budgets.length, 2)
})

test('INV-97 连续截断最多重试三次，不应用半份复盘，保留各次请求用量', async (t) => {
  const { begin, suggestions, model, directory } = await fixture(t)
  model.stream = async function* () {
    yield { type: 'text', text: JSON.stringify({ ...brief('不可采用'), memory: 'report' }) }
    yield { type: 'usage', inputTokens: 400, outputTokens: 1024 }
    yield { type: 'finish', reason: 'length' }
  }
  const run = begin('cut', {
    reflection: {
      memory: { candidate: { labels: ['report'] }, apply: () => assert.fail('truncated') },
    },
  })
  await run.finish('completed', '已提交')
  assert.deepEqual(await suggestions('cut'), [])
  const receipts = (await readdir(directory)).filter((f) => f.startsWith('memory-usage-'))
  assert.equal(receipts.length, 4)
  const receipt = JSON.parse(await readFile(join(directory, receipts[0]), 'utf8'))
  assert.equal(receipt.adopted, false)
  assert.equal(receipt.finishReason, 'length')
  assert.equal(receipt.usage.outputTokens, 1024)
})

test('INV-97 复盘按推理余量扩容并只回传上次可见输出，完整答复只采纳一次', async (t) => {
  const { begin, suggestions, model, directory, history } = await fixture(t)
  Object.assign(model.limits, { outputTokens: 26000, reasoningReserveTokens: 3072 })
  const sent = []
  model.stream = async function* (request) {
    sent.push(request)
    yield { type: 'reasoning', text: 'private-reasoning' }
    if (sent.length < 3) {
      yield { type: 'text', text: 'partial-' + sent.length }
      yield { type: 'finish', reason: 'length' }
      yield { type: 'usage', inputTokens: 50, outputTokens: request.outputTokens }
    } else {
      yield { type: 'text', text: JSON.stringify(brief('恢复成功')) }
      yield { type: 'finish', reason: 'stop' }
    }
  }
  await begin('recover').finish('completed', '已提交')
  assert.deepEqual(await suggestions('recover'), [suggestion])
  assert.equal((await history.detail(directory)).summary, '恢复成功')
  assert.deepEqual(
    sent.map((r) => r.outputTokens),
    [7168, 14336, 26000]
  )
  assert.equal(new Set(sent.map((r) => r.budgetRequestId)).size, 3)
  assert.equal(new Set(sent.map((r) => r.cacheKey)).size, 1)
  assert.equal(new Set(sent.map((r) => r.instructions)).size, 1)
  assert.match(sent[1].protocol, /7168.*截断/s)
  assert.match(sent[1].protocol, /partial-1/)
  assert.match(sent[2].protocol, /partial-2/)
  assert.doesNotMatch(sent[2].protocol, /partial-1|private-reasoning/)
})

test('INV-97 删除取消在途维护，异步回执不能重建目录', async (t) => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { begin, history, directory, suggestions, calls } = await fixture(t, () => {
    started.resolve()
    return pending.promise
  })
  await begin('one').finish('completed', '收尾')
  await started.promise
  const result = suggestions('one')
  await history.invalidate(directory)
  assert.equal(calls[0].signal.aborted, true)
  await rm(directory, { recursive: true })
  pending.resolve(brief('撤销'))
  assert.deepEqual(await result, [])
  await assert.rejects(readdir(directory), { code: 'ENOENT' })
})

test('INV-97 调度先看本轮之前的对话，后台简报取消或迟到不丢失方案原文', async (t) => {
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers()
  const { begin, history, directory, suggestions } = await fixture(t, (_, i) => {
    if (i === 1) {
      started.resolve()
      return pending.promise
    }
    return brief('本轮摘要')
  })
  const first = begin('a', { routingScope: 'scope', text: '给出两个方案' })
  first.recordRelation({ relation: 'new' })
  await first.finish('completed', '第一种直接执行。第二种先生成预览。')
  await started.promise
  const second = begin('b', { routingScope: 'scope', text: '第二个' })
  const context = await second.routingContext()
  assert.deepEqual(context.turns, [
    { user: '给出两个方案', assistant: '第一种直接执行。第二种先生成预览。' },
  ])
  assert.deepEqual(context.recent, [])
  assert.equal(context.tasks[0].goal, '给出两个方案')
  context.tasks[0].goal = '污染'
  second.recordRelation({ relation: 'supplement' })
  second.recordRelation({ relation: 'new' })
  pending.resolve(brief('迟到摘要'))
  await second.finish('completed', '已生成预览')
  await suggestions('b')
  const third = begin('c', { routingScope: 'scope', text: '继续' })
  const next = await third.routingContext()
  assert.deepEqual(next.tasks[0].updates, ['第二个'])
  assert.equal(next.tasks[0].goal, '给出两个方案')
  assert.equal(next.tasks[0].brief.summary, '本轮摘要')
  assert.doesNotMatch(JSON.stringify(next), /污染|迟到摘要|修复后再测试/)
  assert.doesNotMatch(JSON.stringify(await history.recent(directory)), /预览|第二个/)
})
test('INV-97 修正、插话和切回历史任务跨重启保留，公开目录仍只有三条', async (t) => {
  const { begin, history, directory, suggestions, model } = await fixture(t)
  let i = 0
  const step = async (text, selection, answer = '收到') => {
    const id = String(++i)
    const run = begin(id, { routingScope: 'owner', text })
    run.recordRelation(selection)
    await run.finish('completed', answer)
    await suggestions(id)
  }
  await step('修改调度策略', { relation: 'new' })
  await step('设置四秒超时', { relation: 'supplement' })
  await step('移除前置超时', { relation: 'correction', replace: 0 })
  await step('你好', { relation: 'independent' })
  await step('更新文档', { relation: 'new' })
  await step('继续文档', { relation: 'continue' })
  await step('回到调度', { relation: 'resume', topic: 1 })
  await history.close()
  const reopened = createSessionTaskHistory()
  t.after(() => reopened.close())
  const current = reopened.begin({
    directory,
    ledgerDirectory: directory,
    sessionId: 'session',
    taskId: 'shared',
    inputId: '8',
    text: '继续',
    language: 'zh',
    authorized: () => true,
    model,
    routingScope: 'owner',
    suggestions: false,
  })
  const state = await current.routingContext()
  assert.equal(state.turns.length, 6)
  assert.deepEqual(
    state.tasks.map((t) => t.goal),
    ['修改调度策略', '更新文档']
  )
  assert.deepEqual(state.tasks[0].updates, ['移除前置超时'])
  assert.equal(state.recent.length, 3)
  assert.equal((await reopened.recent(directory)).length, 3)
})
test('INV-97 私有调度窗口过滤代码与凭据，取消、权限撤回和作用域变更隔离', async (t) => {
  const { begin, directory, suggestions } = await fixture(t)
  const step = (id, extra = {}) => begin(id, { routingScope: 'scope', text: '报告示例', ...extra })
  const a = step('1')
  a.recordRelation({ relation: 'new' })
  await a.finish('completed', '选择第二个\n```js\nconst danger=1\n```\n<think>private</think>')
  await suggestions('1')
  const b = step('2', { text: 'secret=hidden' })
  assert.deepEqual((await b.routingContext()).turns, [
    { user: '报告示例', assistant: '选择第二个 … …' },
  ])
  await b.finish('completed', 'private')
  await suggestions('2')
  const c = step('3', { text: '取消这个更改' })
  await c.finish('cancelled', '没有完成')
  await suggestions('3')
  let allowed = true
  const d = step('4', { authorized: () => allowed })
  assert.equal((await d.routingContext()).turns.length, 1)
  assert.doesNotMatch(
    await readFile(join(directory, 'work-briefs.json'), 'utf8'),
    /danger|hidden|private|取消这个更改/
  )
  allowed = false
  assert.deepEqual(await d.routingContext(), { recent: [], tasks: [], turns: [] })
  const e = step('5', { routingScope: 'other' })
  assert.deepEqual(await e.routingContext(), { recent: [], tasks: [], turns: [] })
})

test('INV-97 跨任务身份的确认、撤销、假设和切回由收尾核对，不污染公开简报', async (t) => {
  let review
  const { begin, suggestions, history, directory, calls } = await fixture(t, () => ({
    ...brief('核对'),
    review,
  }))
  async function step(i, text, topic, confirmed, revoked = []) {
    review =
      topic === null
        ? null
        : { topic, confirmed, revoked, criteria: ['列合计'], gaps: ['未列总数'] }
    const run = begin(String(i), { taskId: String(i), routingScope: 'owner', text })
    const before = await run.routingContext()
    run.response({ type: 'accepted', text: '中间说明' })
    run.response({ type: 'turn' })
    assert.equal(run.delivery().status, 'missing')
    run.response({ type: 'accepted', text: '最终分项' })
    assert.deepEqual(run.delivery(), { status: 'submitted', answer: '最终分项' })
    await run.finish('completed', '中间说明和最终分项')
    await suggestions(String(i))
    return before.tasks
  }
  await step(1, '运费5元', 0, ['运费5元'])
  assert.equal(calls[0].input.topics[0].goal, '运费5元')
  await step(2, '改3元', 0, ['运费3元', '运费5元'], ['运费5元'])
  const amended = await step(3, '如果免运费呢', null)
  assert.deepEqual(amended[0].review.confirmed, ['运费3元'])
  assert.deepEqual(amended[0].review.revoked, ['运费5元'])
  assert.equal(calls[2].input.answer, '最终分项')
  assert.deepEqual(calls[2].input.topics[0].gaps, ['未列总数'])
  const unchanged = await step(4, '改做排期', 'new', ['明天交付'])
  assert.deepEqual(unchanged, amended)
  await step(5, '回到订单', 1, ['运费3元'])
  const resumed = await step(6, '越界引用', 7, ['错误'])
  assert.deepEqual(
    resumed.map((x) => x.goal),
    ['运费5元', '改做排期']
  )
  assert.doesNotMatch(JSON.stringify(await history.detail(directory)), /运费|明天交付|未列总数/)
  const safe = await step(7, '无效数据', 'new', ['secret=hidden'])
  assert.ok(safe.every((t) => !t.review))
  assert.doesNotMatch(
    await readFile(join(directory, 'work-briefs.json'), 'utf8'),
    /secret=hidden|错误/
  )
  assert.equal(calls.length, 7)
})
test('INV-97 收尾检查包括超出简报条数的计划、协作及最后被接纳的回答', async (t) => {
  const { begin, calls, suggestions } = await fixture(t)
  const run = begin('x', { routingScope: 'owner' })
  run.response({ type: 'accepted', text: '完成' })
  const steps = Array.from({ length: 30 }, () => ({ title: 'a', status: 'done' }))
  run.checkpoint({
    taskId: 'shared',
    plan: { steps: [...steps, { title: 'b', status: 'pending' }] },
  })
  assert.equal(run.delivery().status, 'unfinished')
  run.checkpoint({
    taskId: 'shared',
    plan: { steps },
    collaboration: { running: 0, delivered: 1, awaitingReply: 1 },
  })
  assert.equal(run.delivery().status, 'unfinished')
  run.checkpoint({ taskId: 'shared', plan: { steps } })
  assert.equal(run.delivery().status, 'submitted')
  run.response({ type: 'rejected' })
  await run.finish('completed', '投影中的旧消息')
  assert.deepEqual(await suggestions('x'), [])
  assert.equal(calls[0].input.suggest, false)
  assert.equal(calls[0].input.delivery, 'missing')
  assert.equal(calls[0].input.answer, '')
})

test('host auxiliary calls persist only accounting fields under the current task', async (t) => {
  const { begin, directory } = await fixture(t)
  const run = begin('aux')
  await run.recordAuxiliary({
    purpose: 'task-decision',
    model: 'assistant',
    durationMs: 8,
    finishReason: 'length',
    input: 'PRIVATE',
    usage: {
      coverage: 'known',
      inputTokens: 44,
      outputTokens: 11,
      cacheReadTokens: 8,
      cacheWriteTokens: null,
      text: 'PRIVATE',
    },
  })
  const file = (await readdir(directory)).find((name) => name.startsWith('memory-usage-'))
  const raw = await readFile(join(directory, file), 'utf8')
  assert.doesNotMatch(raw, /PRIVATE/)
  const data = JSON.parse(raw)
  assert.equal(data.role, 'auxiliary')
  assert.equal(data.usage.inputTokens, 44)
  assert.equal(data.finishReason, 'length')
})

test('INV-97 跳过开场判断不计请求，简报与建议只结算一次', async (t) => {
  const { begin, directory, suggestions } = await fixture(t)
  const run = begin('follow')
  await run.skipPreflight('continuation')
  const ledger = () =>
    readTaskLedger(
      'session',
      {
        load: async () => ({
          version: 1,
          task: { id: 'shared', status: 'completed' },
          records: [],
        }),
        loadMetadata: async () => ({ version: 1 }),
      },
      async () => ({
        branches: [],
        turns: [],
        nextAfter: null,
        sessionActivity: { entries: [], nextAfter: null },
      }),
      directory,
      {}
    )
  const before = await ledger()
  assert.equal(before.skippedPreflight, 'continuation')
  assert.equal(before.requests.length, 0)
  await run.finish('completed', '完成')
  await suggestions('follow')
  const after = await ledger()
  assert.equal(after.requests.length, 1)
  assert.equal(after.requests[0].suggestions, 1)
  assert.equal(after.totals.brief.calls, 1)
  assert.equal(after.totals.auxiliary.calls, 0)
})

test('INV-97 压缩后仍超预算只用最新证据生成建议，不接受局部材料重写目标', async (t) => {
  const { begin, model, calls, suggestions } = await fixture(t, () => ({
    ...brief('已核验', true),
    review: { topic: 'new', confirmed: ['错误改写'], revoked: [], criteria: [], gaps: [] },
  }))
  let estimates = 0
  model.estimate = async () => ({
    tokens: ++estimates <= 2 ? 6800 : 3500,
    precision: 'estimate',
    basis: 'test',
  })
  const run = begin('large', { routingScope: 'owner', text: '请核验批次' })
  run.trace({
    sessionId: 'session',
    executions: ['首次', '最终核对一致'].map((processOutput, i) => ({
      executionId: String(i),
      status: 'succeeded',
      processOutput,
    })),
  })
  await run.finish('completed', '全部一致，后续要评估延误')
  assert.deepEqual(await suggestions('large'), [suggestion])
  assert.equal(calls.length, 1)
  const { input, request } = calls[0]
  assert.equal(input.answer, '全部一致，后续要评估延误')
  assert.deepEqual(
    input.changes.map((c) => c.output),
    ['最终核对一致']
  )
  assert.equal(input.topics, undefined)
  assert.match(request.cacheKey, /session-summary/)
  assert.doesNotMatch(
    JSON.stringify(await begin('next', { routingScope: 'owner' }).routingContext()),
    /错误改写/
  )
})

test('INV-97 极小预算仅保留脱敏首尾，仍不足时不派发', async (t) => {
  const { begin, model, calls, suggestions } = await fixture(t)
  let estimates = 0
  model.estimate = async () => ({
    tokens: ++estimates === 4 ? 4100 : 7500,
    precision: 'estimate',
    basis: 'test',
  })
  const text = '起始 secret=hidden ' + '核对。'.repeat(160) + '结束'
  await begin('short', { text }).finish('completed', text.replace('secret=hidden', ''))
  assert.deepEqual(await suggestions('short'), [suggestion])
  assert.equal(calls.length, 1)
  assert.match(calls[0].input.answer, /^起始.*….*结束$/)
  assert.doesNotMatch(calls[0].request.compiledPrompt, /hidden/)
  await begin('oversize', { text }).finish('completed', text)
  assert.deepEqual(await suggestions('oversize'), [])
  assert.equal(calls.length, 1)
})

test('INV-97 一次后台复盘先交付建议，再按同一身份结算两项独立写入', {
  timeout: 5000,
}, async (t) => {
  const ready = Promise.withResolvers(),
    approval = Promise.withResolvers(),
    started = Promise.withResolvers()
  const events = [],
    writes = []
  const { directory, history, calls, begin, suggestions } = await fixture(t, () => ({
    ...brief('完成验收'),
    memory: 'report',
    skill: { name: 'private-draft' },
  }))
  const run = begin('joint', {
    onReflection: (event) => events.push(event),
    reflection: {
      ready: ready.promise,
      memory: {
        candidate: { scope: 'user', statement: 'private-statement', labels: ['report'] },
        apply: async (label) => {
          writes.push(label)
          return true
        },
      },
      skill: {
        evidence: async () => ({
          actions: [{ operation: 'exec', status: 'succeeded' }],
          existing: [],
        }),
        apply: async (value) => {
          started.resolve(value)
          return approval.promise
        },
      },
    },
  })
  await run.finish('completed', '已交付')
  assert.equal(calls.length, 0)
  ready.resolve(true)
  assert.deepEqual(await suggestions('joint'), [suggestion])
  assert.equal((await history.detail(directory)).summary, '完成验收')
  assert.deepEqual(await started.promise, { name: 'private-draft' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input.memory.scope, 'user')
  assert.equal(calls[0].input.skill.actions.length, 1)
  assert.deepEqual(writes, ['report'])
  const read = async () => {
    const receipts = (await readdir(directory)).filter(
      (f) => f.startsWith('memory-usage-') && f.endsWith('.json')
    )
    assert.equal(receipts.length, 1)
    return JSON.parse(await readFile(join(directory, receipts[0]), 'utf8'))
  }
  const initial = await read()
  assert.equal(initial.skillResult, 'pending')
  assert.equal(initial.memoryResult, 'saved')
  approval.resolve('declined')
  let settled = await read()
  while (settled.skillResult === 'pending') settled = await read()
  assert.equal(settled.skillResult, 'declined')
  assert.equal(initial.requestId, settled.requestId)
  assert.equal(initial.durationMs, settled.durationMs)
  assert.equal(events.length, 2)
  assert.equal(events[1], 'memorySaved')
  assert.doesNotMatch(
    JSON.stringify([settled, events, await history.detail(directory)]),
    /private-/
  )
})

test('INV-97 只在完整、已发布的本地交付上开放候选，模型无权自行增加写入', async (t) => {
  const { begin, calls, suggestions } = await fixture(t, () => ({
    ...brief('已复核'),
    memory: 'injected',
    skill: { save: true },
  }))
  const writes = []
  const reflection = {
    memory: {
      candidate: { scope: 'user', statement: '原话', labels: ['verified'] },
      apply: async () => writes.push('memory'),
    },
    skill: {
      evidence: async () => ({ actions: [], existing: [] }),
      apply: async () => writes.push('skill'),
    },
  }
  for (const id of ['failed', 'origin', 'unfinished', 'unpublished', 'missing']) {
    const run = begin(id, {
      origin: id === 'origin' ? 'peer' : undefined,
      reflection: { ...reflection, ready: Promise.resolve(id !== 'unpublished') },
    })
    if (id === 'unfinished')
      run.checkpoint({ taskId: 'shared', plan: { steps: [{ title: '检查', status: 'blocked' }] } })
    await run.finish(id === 'failed' ? 'failed' : 'completed', id === 'missing' ? '' : '交付')
    await suggestions(id)
    assert.equal(calls.at(-1).input.memory, undefined)
    assert.equal(calls.at(-1).input.skill, undefined)
  }
  const run = begin('invalid', { reflection: { memory: reflection.memory }, suggestions: false })
  await run.finish('completed', '交付')
  assert.deepEqual(await suggestions('invalid'), [])
  assert.deepEqual(writes, [])
})

test('INV-97 记忆提交失败不丢简报、建议或技能，审批中的新输入撤销旧复盘', {
  timeout: 5000,
}, async (t) => {
  const started = Promise.withResolvers()
  const { begin, suggestions } = await fixture(t, () => ({
    ...brief('已完成'),
    memory: 'rule',
    skill: { save: true },
  }))
  const run = begin('old', {
    reflection: {
      memory: {
        candidate: { scope: 'project', statement: '项目约定', labels: ['rule'] },
        apply: async () => {
          throw new Error('storage')
        },
      },
      skill: {
        evidence: async () => ({ actions: [], existing: [] }),
        apply: async (_, signal) => {
          started.resolve(signal)
          return new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve('skipped'), { once: true })
          )
        },
      },
    },
  })
  await run.finish('completed', '已完成')
  assert.deepEqual(await suggestions('old'), [suggestion])
  const signal = await started.promise
  begin('new')
  assert.equal(signal.aborted, true)
})

test('INV-97 独立复盘可跨过新输入和技能审批，只发布原回合卡片', { timeout: 5000 }, async (t) => {
  const pending = Promise.withResolvers(),
    started = Promise.withResolvers(),
    approval = Promise.withResolvers()
  const { begin, suggestions, history, directory, calls } = await fixture(t, (_, i) =>
    i === 1 ? pending.promise : brief('最新任务')
  )
  const run = begin('one', {
    reflection: {
      independent: true,
      skill: {
        evidence: async () => ({ actions: [], existing: [] }),
        apply: async (_, signal) => {
          started.resolve(signal)
          return approval.promise
        },
      },
    },
  })
  await run.finish('completed', 'first')
  while (!calls.length) await new Promise((resolve) => setImmediate(resolve))
  const obsolete = suggestions('one')
  await begin('two').finish('completed', 'second')
  assert.deepEqual(await obsolete, [])
  assert.equal(calls[0].signal.aborted, false)
  assert.deepEqual(await suggestions('two'), [suggestion])
  pending.resolve({ ...brief('原回合'), skill: { save: true } })
  const signal = await started.promise
  assert.equal((await history.detail(directory)).summary, '最新任务')
  await begin('three').finish('completed', 'third')
  await suggestions('three')
  assert.equal(signal.aborted, false)
  await history.invalidate(directory)
  assert.equal(signal.aborted, true)
  approval.resolve('skipped')
})

test('INV-97 同次复盘提供三种后续方向，只采集本上下文既往可见发言', async (t) => {
  const choices = ['先看看效果', '补上验证', '整理使用说明'].map((prompt) => ({
    ...suggestion,
    prompt,
  }))
  const { begin, calls, suggestions } = await fixture(t, () => ({
    ...brief('done'),
    suggestions: choices,
  }))
  for (const [id, scope, text, enabled] of [
    ['one', 's', '喜欢先看预览', true],
    ['two', 's', '继续做', true],
    ['off', 's', '确认', false],
    ['other', 'another', '开始', true],
  ]) {
    await begin(id, { routingScope: scope, text, suggestions: enabled }).finish(
      'completed',
      '已调整 <think>隐藏内容</think>'
    )
    const items = await suggestions(id)
    assert.deepEqual(items, enabled ? choices : [])
  }
  assert.equal(calls.length, 4)
  assert.equal(calls[1].input.recent[0].user, '喜欢先看预览')
  assert.doesNotMatch(JSON.stringify(calls[1].input.recent), /隐藏内容|继续做/)
  assert.match(calls[1].request.instructions, /3 条不同方向/)
  assert.equal(calls[2].input.recent, undefined)
  assert.equal(calls[3].input.recent, undefined)
})

test('INV-97 纯文本建议也按顺序过滤敏感项、去重并限制三条', async (t) => {
  const { begin, suggestions } = await fixture(t, () => ({
    ...brief('完成'),
    suggestions: [
      '给我看看预览',
      '给我看看预览',
      'api_key=private',
      { title: '真机测试', prompt: '检查真机', reason: '未验证真机' },
      '看一下性能数据',
      '第四条',
    ],
  }))
  await begin('s').finish('completed', '已验证')
  assert.deepEqual(
    (await suggestions('s')).map((s) => s.prompt),
    ['给我看看预览', '检查真机', '看一下性能数据']
  )
})

test('INV-97 重启后凭原请求结算技能，重复操作不改写结果或用量', async (t) => {
  const { begin, history, directory, suggestions } = await fixture(t, () => ({
    ...brief('已复核'),
    skill: { save: true },
  }))
  const ready = Promise.withResolvers()
  const run = begin('one', {
    reflection: {
      independent: true,
      skill: {
        evidence: async () => ({ actions: [], existing: [] }),
        apply: async (_value, _signal, receipt) => {
          ready.resolve(receipt)
          return 'pending'
        },
      },
    },
  })
  await run.finish('completed', '已交付')
  await suggestions('one')
  const { taskId, requestId } = await ready.promise
  await history.close()
  const reopened = createSessionTaskHistory()
  const file = (await readdir(directory)).find((name) => name.endsWith(requestId + '.json'))
  const read = async () => JSON.parse(await readFile(join(directory, file), 'utf8'))
  const pending = await read()
  assert.equal(pending.skillResult, 'pending')
  await assert.rejects(reopened.settleSkill(directory, 'session', taskId, '../bad', 'saved'))
  await reopened.settleSkill(directory, 'session', taskId, requestId, 'saved')
  await reopened.settleSkill(directory, 'session', taskId, requestId, 'declined')
  assert.deepEqual(await read(), { ...pending, skillResult: 'saved' })
  await reopened.close()
})

test('复盘按需补读时逐轮保留原始消息与缓存键，最后一次才提交建议', async (t) => {
  const { begin, calls, suggestions } = await fixture(t, (_, n) =>
    n === 3 ? { read: ['turn-0'] } : n === 4 ? { read: ['turn-1'] } : brief('结束')
  )
  for (const id of ['a', 'b', 'c']) {
    await begin(id, { routingScope: 'same', text: id + '检查'.repeat(100) }).finish(
      'completed',
      '已检查'
    )
    assert.deepEqual(await suggestions(id), [suggestion])
  }
  assert.equal(calls.length, 5)
  for (const i of [3, 4]) {
    const prior = calls[i - 1].request,
      next = calls[i].request
    const messages = modelRequestEncoder.messages(prior)
    assert.deepEqual(next.history.slice(0, -1), messages)
    assert.equal(next.instructions, prior.instructions)
    assert.equal(next.cacheKey, prior.cacheKey)
    assert.equal(calls[i].input.request, undefined)
    assert.equal(calls[i].input.results.length, 1)
  }
  assert.equal(calls[4].input.final, true)
})
