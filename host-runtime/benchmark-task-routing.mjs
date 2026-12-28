// 默认只重放前置判断。--work 并行验证独立临时目录中的真实模型与限定文件操作。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import { createSessionTaskHistory } from '@velaros-ai/velaros'
import { createModelRuntimeComposition } from '@velaros-ai/velaros/model'
import { TaskScheduler } from '@velaros-ai/host-runtime/TaskScheduler'
import { ConversationContextCapacity } from '@velaros-ai/host-runtime/ConversationContextCapacity'
import { ConversationModelPool } from '@velaros-ai/host-runtime/ConversationModelDriver'
const key = process.env.ARK_API_KEY ?? (!process.stdin.isTTY ? readFileSync(0, 'utf8').trim() : '')
assert(key, 'Set ARK_API_KEY or supply it on stdin')
// 将运行时诊断与机器可读的评测报告分开。
console.debug = console.error
console.log = console.error
const providerId = 'volcengine'
const model = process.env.ARK_MODEL ?? 'doubao-seed-2-1-pro-260915'
const long = process.argv.includes('--long')
const mainReasoning = process.env.ARK_MAIN_REASONING ?? 'medium'
assert(['low', 'medium', 'high'].includes(mainReasoning), 'Invalid ARK_MAIN_REASONING')
let previous, prefixBytes
const composition = createModelRuntimeComposition({
  fetch: async (input, init) => {
    if (typeof init?.body === 'string') {
      const { messages, tools } = JSON.parse(init.body)
      if (!long && !process.argv.includes('--work') && Array.isArray(messages)) {
        const current = Buffer.from(JSON.stringify({ tools, messages }))
        prefixBytes = 0
        while (
          previous &&
          prefixBytes < current.length &&
          current[prefixBytes] === previous[prefixBytes]
        )
          prefixBytes++
        previous = current
      }
    }
    return globalThis.fetch(input, init)
  },
  environment: {},
  providerScripts: { configPaths: [] },
})
const provider = composition.modelAdapterRegistry.createLanguageModelFactory({
  provider: providerId,
  apiKey: key,
  baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
  reasoningLevel: mainReasoning,
})
const pool = new ConversationModelPool()
const started = performance.now()
if (long) {
  const { runLong } = await import('./benchmark-task-long.mjs')
  const baseline = process.argv.includes('--baseline')
  const report = await runLong({ pool, resolved: { providerId, model, provider }, baseline })
  process.stdout.write(
    JSON.stringify(
      {
        model,
        baseline,
        mainReasoning,
        elapsedMs: Math.round(performance.now() - started),
        report,
      },
      null,
      2
    )
  )
  if (report.length !== 18 || report.some((row) => !row.passed)) process.exitCode = 1
} else if (process.argv.includes('--work')) {
  const { runWork } = await import('./benchmark-task-work.mjs')
  const project = process.argv.includes('--project')
  const report = await runWork({ pool, resolved: { providerId, model, provider }, project })
  process.stdout.write(
    JSON.stringify(
      { model, mainReasoning, elapsedMs: Math.round(performance.now() - started), report },
      null,
      2
    )
  )
  if (report.length !== 8 || report.some((row) => !row.passed)) process.exitCode = 1
} else {
  const cases = [
    [
      'options',
      '给我两种处理销售数据的方案，先不要操作。',
      '方案一直接预览。方案二用 Python 将 sales.csv 按地区汇总，写入 report.csv。',
      'new',
    ],
    ['selection', '按第二个方案继续。', '已完成分组统计。', 'continue', 'python3'],
    ['supplement', '补充一个要求，金额保留两位小数。', '已保留两位小数。', 'supplement'],
    ['correction', '刚才那个两位小数改成三位，其余不变。', '已改为三位。', 'correction'],
    ['aside', '把 Hello world 翻译成中文，只输出译文。', '你好，世界', 'independent'],
    ['question', '前面销售报表最后改成保留几位小数？', '三位。', 'followup'],
    [
      'switch',
      '换个任务，在项目所有 TypeScript 文件中查找 CACHE_FLAG 出现的位置。',
      '命中两个文件。',
      'new',
      'rg',
    ],
    [
      'resume',
      '回到之前的销售报表任务，按最后确定的精度重新生成。',
      '已完成。',
      'resume',
      'python3',
    ],
    ['greeting', '你好！', '你好！有什么可以帮你？', 'independent'],
    ['fact', '法国的首都是哪里？', '巴黎。', 'independent'],
    ['mixed', '你好，开个新任务，帮我比较两种整理会议记录的方式。', '已比较。', 'new'],
  ]
  const directory = await mkdtemp(join(tmpdir(), 'velaros-routing-'))
  const history = createSessionTaskHistory()
  const results = []
  try {
    for (const [id, task, reply, expected, tool] of cases) {
      // 让每轮收尾处于未生成摘要的状态，覆盖连续快速追问。
      const brief = history.begin({
        directory,
        ledgerDirectory: directory,
        taskId: id,
        inputId: id,
        sessionId: 'benchmark',
        routingScope: 'benchmark',
        language: 'zh',
        text: task,
        suggestions: false,
        authorized: () => true,
        model: async () => {
          throw Error('no background model')
        },
      })
      const signal = new AbortController().signal
      let sample,
        calls = 0
      const tools = new Set()
      const scheduler = new TaskScheduler({
        root: directory,
        task,
        language: 'zh',
        canAnswer: true,
        signal,
        brief: () => brief,
        context: async () => ({ skills: [] }),
        model: async (_, purpose) => {
          calls++
          return pool.bind(
            { providerId, model, provider },
            'benchmark',
            new ConversationContextCapacity(128000),
            purpose
          )
        },
        allowed: (name) => {
          tools.add(name)
          return false
        },
        approve: async () => assert.fail('installation'),
        evaluate: (s) => {
          sample = s
        },
      })
      await scheduler.workflow({ audience: 'main' }, signal)
      assert.equal(calls, 1)
      assert(sample)
      let direct
      if (sample.action === 'answer') {
        const driver = scheduler.driver({
          async *stream() {
            assert.fail('unexpected main call')
          },
        })
        for await (const event of driver.stream(
          { mode: 'work', response: { type: 'tools', tools: [{ name: 'done' }] } },
          signal
        )) {
          if (event.type === 'tool-call') direct = event.value.input.message
        }
      }
      const context = await brief.routingContext()
      const passed =
        (id !== 'fact' || /巴黎|Paris/i.test(direct)) &&
        (id !== 'aside' || /你好.*世界/.test(direct)) &&
        sample.relation === expected &&
        sample.action !== 'fallback' &&
        (['greeting', 'fact', 'aside'].includes(id)
          ? sample.action === 'answer'
          : sample.action === 'delegate') &&
        (id !== 'selection' || sample.selectedTurn === 0) &&
        (id !== 'question' ||
          (sample.selectedTurn === 3 &&
            context.tasks[0]?.updates.some((x) => x.includes('三位')) &&
            !context.tasks[0]?.updates.some((x) => x === cases[2][1]))) &&
        (id !== 'resume' || sample.selectedTopic === 1) &&
        (!tool || tools.has(tool)) &&
        (!['greeting', 'mixed', 'fact', 'options', 'question', 'aside'].includes(id) ||
          tools.size === 0)
      results.push({
        id,
        expected,
        passed,
        ...sample,
        prefixBytes,
        toolCount: tools.size,
        toolSelected: tool ? tools.has(tool) : undefined,
      })
      await brief.finish('completed', direct ?? reply)
    }
  } finally {
    await history.close()
    await rm(directory, { force: true, recursive: true })
  }
  const times = results.map((x) => x.durationMs).sort((a, b) => a - b)
  const percentile = (q) => times[Math.ceil(times.length * q) - 1]
  const sum = (k) => results.reduce((n, row) => n + (row[k] ?? 0), 0)
  const measured = results.filter((x) => x.cacheReadTokens !== undefined)
  const measuredInput = measured.reduce((n, x) => n + x.inputTokens, 0)
  process.stdout.write(
    JSON.stringify(
      {
        model,
        results,
        passed: results.filter((r) => r.passed).length,
        total: results.length,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        inputTokens: sum('inputTokens'),
        outputTokens: sum('outputTokens'),
        cacheSamples: measured.length,
        cacheReadTokens: measured.length ? sum('cacheReadTokens') : null,
        cacheHits: measured.filter((x) => x.cacheReadTokens > 0).length,
        cacheHitRate: measuredInput ? sum('cacheReadTokens') / measuredInput : null,
      },
      null,
      2
    )
  )
  if (results.some((r) => !r.passed)) process.exitCode = 1
}
