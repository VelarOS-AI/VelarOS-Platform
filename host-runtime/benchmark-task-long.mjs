import { checkDeliverables, reviewModel, settleReview } from './benchmark-task-review.mjs'
// 在两个互相隔离的真实会话并行测试九轮修订。仅允许 done，输出计量与校验结果。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createRuntime, createSessionTaskHistory } from '@velaros-ai/velaros'
import { TaskScheduler } from '@velaros-ai/host-runtime/TaskScheduler'
import { ConversationContextCapacity } from '@velaros-ai/host-runtime/ConversationContextCapacity'
import { createNodeExecutionEnvironment } from '@velaros-ai/velaros/node'
import { createLocalShellHost } from '@velaros-ai/velaros/execution/local'
import { localContextStorage } from '@velaros-ai/velaros/context/node'
async function replay({ pool, resolved, baseline }, plan) {
  const cwd = await mkdtemp(join(tmpdir(), 'route-test-'))
  const host = createLocalShellHost({
    cwd,
    processConfinement: { mode: 'workspace-write', writableRoots: [cwd] },
  })
  const history = createSessionTaskHistory()
  const bind = (purpose) =>
    pool.bind(resolved, plan, new ConversationContextCapacity(128000), purpose)
  const main = bind('work')
  let scheduler, current, runtime, first
  const reports = []
  const driver = {
    id: main.id,
    limits: main.limits,
    nativeTools: main.nativeTools,
    dispatchAware: true,
    estimate: (q) => main.estimate(q),
    async *stream(req, signal, cb) {
      if (req.mode !== 'work') throw Error('unexpected maintenance')
      assert(req.response.tools.every((t) => t.name === 'done'))
      first ??= req
      current.stable = first.instructions === req.instructions && first.cacheKey === req.cacheKey
      current.continuityInDelta = req.dynamic?.text?.includes('continuity') ?? false
      const bound = scheduler.driver(main)
      for await (const delta of bound.stream(req, signal, cb)) {
        if (delta.type === 'usage') {
          const usage = (current.usage ??= {
            input: 0,
            output: 0,
            calls: 0,
            measured: 0,
            cached: 0,
          })
          usage.input += delta.inputTokens
          usage.output += delta.outputTokens
          usage.calls++
          if (delta.cacheReadTokens !== undefined) {
            usage.measured += delta.inputTokens
            usage.cached += delta.cacheReadTokens
          }
        }
        yield delta
      }
    },
  }
  const storage = localContextStorage({ path: join(cwd, 'qa.sqlite') })
  try {
    runtime = await createRuntime({
      binding: { executionIdentity: 'temp-test', authorizationScope: 'qa-only' },
      promptLanguage: 'zh',
      node: createNodeExecutionEnvironment({ cwd, directory: cwd, host }),
      storage,
      model: driver,
      protocol: { allowed: ['done'], transport: 'tools' },
      context: { maintenance: false },
      limits: { turns: 3 },
    })
    runtime.registerWorkflow('task', (...args) => scheduler.workflow(...args))
    const session = await runtime.openSession(plan)
    for (const [i, [task, expected]] of (plan === 'ledger'
      ? [
          [
            '帮我只根据文字核算一份虚构对账单。订单A北区12件单价80，B南区8件单价125，C北区6件单价110，D南区10件单价75。后续金额单位元，结果用阿拉伯数字。先列各区合计和总额。',
            [1620, 1750, 3370],
          ],
          ['A退2件，D退1件，冲减原区金额。报两区净额和合计。', [1460, 1675, 3135]],
          ['纠正，A只退1件，C单价原始记录有误应为115。按最新要求全部重算。', [1570, 1675, 3245]],
          ['南区每个保留件额外计5元运费。只给含运费的南北两区合计总额。', [3330]],
          ['切换一下，记下独立批次E的代号是雾岭，E不上本期账，金额610元。回复代号。', [/雾岭/u]],
          ['上面的批次E改叫云溪，仍不上本期账。只回代号。', [/云溪/u]],
          ['回到本期，运费改成每件3元，范围不变。列出运费和南北两区含运费总额。', [51, 3296]],
          ['现在只给本期北区不含运费金额以及未入账批次的最新代号。', [1570, /云溪/u]],
          [
            '最后把D的退货撤销，按当前规则列出两区不含运费额、运费、含运费总额，以及未入账批次名称。',
            [1570, 1750, 54, 3374, /云溪/u],
          ],
        ]
      : [
          [
            '做一份版本排期。任务A需要2天，B和C都等A完成后才能开工，B要3天、C要5天，D等B和C都完成后再用2天。人力充足，不计节假日，从第1天算。给关键路径和总天数，数字用阿拉伯数字。',
            [/A.*C.*D/su, 9],
          ],
          [
            '追加E需要4天，仅依赖B，交付要等D和E全部结束。告诉我两个末端任务各在第几天完成。',
            [9, /D/u, /E/u],
          ],
          ['B耗时改为4天，其他不变。给出最新总工期和关键路径。', [10, /A.*B.*E/su]],
          [
            '客户把交付截止放到第9天结束，只允许缩短E，最少需要压缩几天？暂不修改计划。',
            [/(?<!\d)1(?!\d)|一天/u],
          ],
          ['先聊发布代号，候选有森、云、海，采用第二个。只回复选中项。', [/云/u]],
          ['回到排期，刚才只是咨询，E目前仍需要几天？当前总工期几天？', [4, 10]],
          [
            '实际批准把E缩短1天，同时C多花2天，其他不变。重新给出关键路径、完工日。',
            [11, /A.*C.*D/su],
          ],
          ['代号改成候选中的最后一个。不要动排期。只回复新代号。', [/海/u]],
          [
            '最后列出版本代号、D和E分别完工日、相对截止日延误的天数，数字都用阿拉伯数字。',
            [/海/u, 11, 9, 2],
          ],
        ]
    ).entries()) {
      const started = performance.now()
      current = { plan, i }
      reports.push(current)
      const brief = history.begin({
        directory: cwd,
        ledgerDirectory: cwd,
        taskId: String(i),
        inputId: String(i),
        sessionId: plan,
        routingScope: 'test',
        text: task,
        language: 'zh',
        suggestions: false,
        authorized: () => true,
        model: reviewModel(bind, current),
      })
      if (process.argv.includes('--review')) {
        const state = (await brief.routingContext()).tasks.find((t) => t.review)?.review
        if (state)
          current.priorReview = {
            confirmed: state.confirmed.length,
            revoked: state.revoked.length,
            criteria: state.criteria.length,
            gaps: state.gaps.length,
          }
      }
      scheduler = new TaskScheduler({
        root: cwd,
        task,
        language: 'zh',
        canAnswer: true,
        brief: () => brief,
        signal: new AbortController().signal,
        model: async (_, purpose) => bind(purpose),
        allowed: () => false,
        approve: async () => false,
        evaluate: (r) => {
          current.auxMs = r.durationMs
          current.auxIn = r.inputTokens
          current.auxOut = r.outputTokens
          current.action = r.action
          current.relation = r.relation
          current.cached = r.cacheReadTokens
        },
      })
      if (!baseline) await scheduler.attachSession(storage, plan)
      const events = await Array.fromAsync(session.submit(task))
      for (const event of events)
        if (['turn', 'accepted', 'rejected'].includes(event.type)) brief.response(event)
      brief.checkpoint(await session.workCheckpoint())
      const { status, answer } = brief.delivery()
      current.delivery = status
      // 接纳事件覆盖纯文本与 done 两条交付路径。未接纳的增量不是最终答案。
      current.status = events.at(-1)?.status
      current.criteria = checkDeliverables(answer, expected)
      current.resultPassed = current.criteria.missing.length === 0
      current.ms = Math.round(performance.now() - started)
      current.passed =
        current.delivery === 'submitted' &&
        current.resultPassed &&
        current.status === 'completed' &&
        current.stable &&
        (baseline || i === 0 ? !!current.action : !current.action)
      await brief.finish(current.status, answer ?? '')
      await settleReview(history, cwd, current, i)
      if (!answer) {
        current.errors = [...new Set(events.map((e) => e.type))]
        break
      }
    }
    return reports
  } finally {
    await history.close()
    if (runtime) await runtime.close()
    else await storage.close()
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
}
export async function runLong(options) {
  const results = await Promise.all(['ledger', 'schedule'].map((plan) => replay(options, plan)))
  return results.flat()
}
