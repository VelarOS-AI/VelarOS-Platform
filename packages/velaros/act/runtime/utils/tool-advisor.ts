import type { ContextViewApi } from '@velaros-ai/context'
import {
  resourceScorer,
  waitWithSignal,
  Log,
  isArray,
  isPlainObject,
  isString,
} from '@velaros-ai/core'
import type { ModelTurnDelta } from '@velaros-ai/kernel'
import {
  createProviderRequestCompiler,
  modelRequestDispatcher,
  type ModelDriver,
} from '@velaros-ai/model'
import { scriptOutputs } from '@velaros-ai/script'
import { VelarosRunLimits } from '../contract/constants.js'
import type { RuntimeInventory } from '../types/inventory.js'
import type { TaskModelReceipt } from '../types/trace.js'
import type {
  CachedSelection,
  ToolAdvice,
  ToolAdvisorRun,
  ToolAdvisorCache,
  RoutingHistory,
  RoutingObservation,
} from '../types/tool-advisor.js'
import { prompt } from './prompts.generated.js'
import { routingDecision } from './routing-evaluation.js'
import { namedToolBranches } from './tool-routes.js'
import { modelAccounting } from './trace-accounting.js'
import { ActRuntimeTuning } from './tuning.js'

/** 只接收短任务，不复制历史、材料或工作流资源内容。精确选路由调用方先处理。 */
export function routingCatalog(inventory: RuntimeInventory, text: string) {
  if (text.length < 12 || text.length > 480) return
  const intent = text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, ' ')
  if (
    !intent.trim() ||
    namedToolBranches(inventory, text)?.length ||
    /[a-zA-Z]+\(|\b(?:node:|API\b)/u.test(text) ||
    /[\r\n{}<>]|https?:|[\\/]|@|密码|密钥|令牌|凭据|口令|验证码|私钥|secret|password|passwd|token|bearer|api[-_ ]?key|[a-z0-9_-]{24}|velaros:|只解释|不要执行|禁止操作|(?:勿|不要|禁止|无需)(?:实际)?(?:操作|读写|创建|生成)文件|do not (?:create|write|modify|access) files/iu.test(
      text
    ) ||
    !/生成|制作|创建|新建|写入|修改|转换|导出|编辑|整理|打开|搜索|查询|下载|提取|绘制|填入|填写|\b(?:create|make|write|edit|update|convert|export|build|open|search|find|download|extract|draw|fill)\b/iu.test(
      intent
    ) ||
    !/核对|验证|校验|回读|检查|然后|并将|再把|接着|预览|\b(?:then|verify|validate|check|preview|confirm)\b/iu.test(
      intent
    )
  )
    return
  if (
    !inventory.capabilities.some(
      (c) =>
        c.module === 'velaros:system' &&
        c.member === 'modules' &&
        Object.hasOwn(c.operations, 'search')
    )
  )
    return
  const explicit = text.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/gu) ?? []
  if (
    explicit.some(
      (word) =>
        /[a-z][A-Z_]/u.test(word) &&
        inventory.capabilities.some((card) => Object.hasOwn(card.operations, word))
    )
  )
    return
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9]{2,}/gu))
  // 同一个二字短语重复出现不增加相关度，通用动词不代表业务领域。
  const phrases = [
    ...new Set([...text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map((m) => m[1]!)),
  ].filter(
    (w) =>
      !/^(?:生成|新建|实际|文件|创建|当前|核对|回读|验证|检查|校验|预览|使用|需要|工作|目录|一个|读取|内容|然后|数据)$/u.test(
        w
      )
  )
  const options = []
  // 外部摘要只在本机打分。辅助模型只选择已授权的加载操作，具体资源留在当前工作帧。
  const load = inventory.capabilities.find(
    (card) =>
      card.module === 'velaros:features' && !card.member && Object.hasOwn(card.operations, 'load')
  )
  if (load) {
    const score = resourceScorer(intent)
    let best = 0
    for (const branch of inventory.branches ?? []) {
      if (
        !branch.live ||
        branch.use?.module !== load.module ||
        branch.use.operation !== 'load' ||
        branch.use.member
      )
        continue
      for (const resource of branch.resources ?? [])
        best = Math.max(best, score(resource.id, resource.summary))
    }
    if (best >= 2)
      options.push({
        module: load.module,
        operation: 'load',
        label: 'Load matching task skill',
        stage: load.stage,
        score: best,
        linked: true,
      })
  }
  for (const card of inventory.capabilities) {
    if (
      card.member ||
      !card.module.startsWith('velaros:') ||
      /^velaros:(?:system|sessions|agents?|memory|interaction|context|search|features|feedback|conversation|console)(?:-|$)/u.test(
        card.module
      )
    )
      continue
    const branches = inventory.branches?.filter(
      (b) =>
        b.live &&
        b.use?.module === card.module &&
        !b.use.member &&
        Object.hasOwn(card.operations, b.use.operation)
    )
    if (!branches?.length) continue
    // 工作树可能只挂一个包入口。按目录补充同包已授权的细分操作（例如不同Office格式）。
    const rows = Object.entries(card.operations).map(([operation, summary]) => {
      const branch = branches.find((b) => b.use?.operation === operation)
      const label = summary.slice(0, 36)
      // 分支条件只参与本地召回，不把宿主的自由文本送给辅助模型。
      const clues = label + ' ' + (branch?.when.slice(0, 80) ?? '')
      const tokens = clues.toLowerCase().match(/[a-z][a-z0-9]{2,}/gu) ?? []
      const score =
        tokens.filter(
          (t) =>
            words.has(t) &&
            !/^(?:the|this|that|and|from|for|then|file|with|read|create|when|write|verify|check|open|use|into|data|current|task|user|are|not|new|has|can)$/u.test(
              t
            )
        ).length *
          3 +
        phrases.filter((p) => clues.includes(p)).length
      return {
        module: card.module,
        operation,
        label,
        stage: branch?.stage ?? card.stage,
        score,
        linked: !!branch,
      }
    })
    if (rows.some((r) => r.score >= 2)) options.push(...rows)
  }
  if (options.length < 2) return
  return options
    .sort((a, b) => b.score - a.score || Number(b.linked) - Number(a.linked))
    .slice(0, 8)
    .map(({ module, operation, label, stage }) => ({ module, operation, label, stage }))
}

/** 首轮只按请求大小与敏感信息边界控制分类成本，不按业务用词推断可拆分性。 */
export function reviewCandidate(text: string) {
  return (
    text.length >= ActRuntimeTuning.divisionMinChars &&
    text.length <= ActRuntimeTuning.divisionMaxChars &&
    !/https?:|密码|密钥|令牌|凭据|口令|验证码|私钥|secret|password|passwd|token|bearer|api[-_ ]?key|[a-z0-9_-]{24}/iu.test(
      text
    )
  )
}

/** 可选目录读取有独立时限。只选非自身、空闲且有近期任务的会话，不复制整个目录或历史。 */
export async function reviewPeers(
  read: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal
) {
  const scoped = AbortSignal.any([signal, AbortSignal.timeout(ActRuntimeTuning.peerReadMs)])
  try {
    const rows = await waitWithSignal(read(scoped), scoped)
    if (!isArray(rows)) return []
    const candidates = []
    for (const row of rows) {
      if (
        !isPlainObject(row) ||
        row.self !== false ||
        row.running !== false ||
        !isString(row.id) ||
        !row.id ||
        !isArray(row.recentTasks)
      )
        continue
      const task = row.recentTasks[0]
      if (
        !isPlainObject(task) ||
        typeof task.startedAt !== 'number' ||
        !isString(task.summary) ||
        !task.summary ||
        task.stale !== false ||
        !isString(task.status) ||
        task.status === 'running'
      )
        continue
      candidates.push({
        id: row.id,
        title: isString(row.title) ? row.title.slice(0, ActRuntimeTuning.divisionScopeChars) : '',
        summary: task.summary.slice(0, ActRuntimeTuning.divisionScopeChars),
        status: task.status,
        startedAt: task.startedAt,
      })
    }
    return candidates
      .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
      .slice(0, ActRuntimeTuning.peerCandidates)
  } catch {
    signal.throwIfAborted()
    Log.tag('ActRuntime').debug('会话目录不可用，跳过会话推荐')
    return []
  }
}

/** 只校验输出协议和两个不重叠的原文范围，不判断其语义。 */
export function parseDivision(answer: string, text: string, peerCount = 0): string[] | undefined {
  if (/^[1-9]$/u.test(answer.trim()) && Number(answer) <= peerCount) return [answer.trim()]
  if (answer.trim() === '0') return []
  let value: unknown
  try {
    value = JSON.parse(answer)
  } catch {
    return
  }
  if (
    !isArray(value) ||
    value.length !== 2 ||
    !value.every(isString) ||
    value.some(
      (s) =>
        !s || s.length > ActRuntimeTuning.divisionScopeChars || s.trim() !== s || /[\r\n]/u.test(s)
    )
  )
    return
  const [a, b] = value
  const first = text.indexOf(a),
    second = text.indexOf(b)
  if (first < 0 || second < 0 || (first + a.length > second && second + b.length > first)) return
  return value
}

/** 只采纳有效序号。空选可缓存，协议错误与部分返回不可缓存。 */
export function parseRouting(answer: string, count: number) {
  const value = answer.trim()
  if (value === '0') return []
  if (!/^[1-9]\d?(?:,\s*[1-9]\d?)?$/u.test(value)) return
  const indices = value.split(',').map((n) => Number(n) - 1)
  if (new Set(indices).size === indices.length && indices.every((n) => n < count)) return indices
}

/** 主帧仅等待一次短分类。预算与前台共享，丢失 usage 时保留派发占位。 */
export async function adviseTools(input: {
  run: ToolAdvisorRun
  cache: ToolAdvisorCache
  catalog: NonNullable<ReturnType<typeof routingCatalog>>
  text: string
  step?: number
  taskId: string
  scope: string
  profileScope: string
  adaptive: boolean
  history: (title: string) => Promise<RoutingHistory>
  routeKey?: string
  reusable: boolean
  language: 'zh' | 'en'
  resolve: (signal: AbortSignal) => Promise<ModelDriver | undefined>
  view: ContextViewApi
  save: (receipt: TaskModelReceipt) => Promise<void>
  signal: AbortSignal
  timeoutMs: number
  reserveForMain: number
}): Promise<ToolAdvice | undefined> {
  const { run, catalog, language, taskId } = input
  const cache = input.cache.entries
  const instructions = prompt(language, 'maintenance.routing.worker')
  const text = JSON.stringify({
    operations: catalog.map(({ module, operation, label, stage }, i) => [
      i + 1,
      module,
      operation,
      stage,
      label,
    ]),
    task: input.text,
  })
  const key = scriptOutputs.hash([
    input.scope,
    input.routeKey,
    language,
    instructions,
    input.step,
    text,
  ])
  if (run.attempted) return run.advice?.key === key ? run.advice : undefined
  run.attempted = true
  const cached = input.reusable ? readSelection(cache, key) : undefined
  const start = performance.now()
  const profile = scriptOutputs.hash([
    input.profileScope,
    input.routeKey,
    language,
    instructions,
    !!input.step,
    input.timeoutMs,
    // 明确产物的请求与泛流程讨论分开学习，键内不保留文件名。
    /\.[a-z0-9]{2,8}\b/iu.test(input.text),
  ])
  const adaptive = input.adaptive && input.reusable
  const title = 'routing:evaluation:' + (cached ? 'cache' : adaptive ? profile : 'fixed')
  const observation: RoutingObservation = {
    title: adaptive && !cached ? 'routing:evaluation:unavailable' : title,
    taskId,
    history: { samples: [], skips: 0, retryAt: 0, cooldownUntil: 0 },
    timeoutMs: input.timeoutMs,
    waitMs: 0,
    decision: 'unavailable',
    operations: new Map(),
    discoveryCalls: 0,
    executions: 0,
  }
  run.observation = observation
  if (cached) {
    observation.decision = 'cache'
    return (run.advice = cached)
  }
  const timeout = input.timeoutMs
  if (!Number.isSafeInteger(timeout) || timeout <= 0) return
  try {
    const result = await classifyRouting({
      ...input,
      start,
      instructions,
      text,
      role: 'routing',
      cacheKey: 'tool-routing-v1-',
      outputTokens: ActRuntimeTuning.routingOutputTokens,
      maxChars: ActRuntimeTuning.routingAnswerChars,
      parse: (answer) => parseRouting(answer, catalog.length),
      save: async (receipt) => {
        observation.receipt = receipt
        await input.save(receipt)
      },
      ready: async (signal) => {
        if (adaptive) {
          observation.history = await waitWithSignal(input.history(title), signal)
          // 读取失败或超时时不以空窗口覆盖已有样本。
          observation.title = title
        }
        const decision =
          start < input.cache.resumeAt
            ? 'cooldown'
            : routingDecision(observation.history, Date.now())
        observation.decision = decision
        return decision !== 'cooldown' && decision !== 'backoff'
      },
    })
    if (!result) return
    const { picks, requestId } = result
    const operations = picks.map((i) => ({
      module: catalog[i]!.module,
      operation: catalog[i]!.operation,
    }))
    if (input.reusable) rememberSelection(cache, key, { key, operations })
    return (run.advice = { key, operations, requestId })
  } finally {
    if (
      !observation.receipt &&
      (observation.decision === 'classify' || observation.decision === 'probe')
    )
      observation.decision = 'unavailable'
    observation.waitMs = Math.round(performance.now() - start)
  }
}

/** 工具选择和任务拆分共用一次有界、可撤销的只读分类。派发前占位，派发后即使协议无效也记账。 */
export async function classifyRouting<T>(input: {
  start: number
  text: string
  instructions: string
  role: 'routing' | 'division'
  cacheKey: string
  taskId: string
  cache: ToolAdvisorCache
  language: 'zh' | 'en'
  signal: AbortSignal
  timeoutMs: number
  maxChars: number
  outputTokens: number
  reserveForMain: number
  view: ContextViewApi
  resolve: (signal: AbortSignal) => Promise<ModelDriver | undefined>
  save: (receipt: TaskModelReceipt) => Promise<void>
  ready?: (signal: AbortSignal) => Promise<boolean>
  parse: (answer: string) => T[] | undefined
}) {
  const { start, taskId, language, text, instructions, view, timeoutMs: timeout } = input
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeout)])
  const requestId = crypto.randomUUID()
  const identity = { taskId, requestId, reserveForMain: input.reserveForMain }
  let outcome: TaskModelReceipt['routing'] = 'failed'
  let reserved = 0,
    dispatched = false
  let dispatch: Promise<void> | undefined
  let usage: Extract<ModelTurnDelta, { type: 'usage' }> | undefined
  let model: ModelDriver | undefined
  try {
    if (input.ready && !(await input.ready(signal))) return
    model = await waitWithSignal(input.resolve(signal), signal)
    if (!model) return
    const compiled = await waitWithSignal(
      createProviderRequestCompiler().compileModelTurn(
        {
          promptLanguage: language,
          instructions,
          cacheKey: input.cacheKey + language,
          mode: 'maintenance',
          background: input.role,
          history: [],
          materials: [{ ref: 'routing', origin: 'workflow', text, totalChars: text.length }],
          compiledPrompt: text,
          response: { type: 'text' },
          outputTokens: Math.min(model.limits.outputTokens, input.outputTokens),
        },
        model,
        VelarosRunLimits.safetyTokens
      ),
      signal
    )
    if (!compiled.okToSend || compiled.estimate.tokens > ActRuntimeTuning.routingInputTokens) return
    const tokens = compiled.estimate.tokens + compiled.request.outputTokens
    await view.reserveModel('context', tokens, identity)
    reserved = tokens
    signal.throwIfAborted()
    let answer = '',
      done = false,
      invalid = false
    for await (const delta of modelRequestDispatcher.stream(
      model,
      {
        ...compiled.request,
        budgetRequestId: requestId,
        backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
      },
      signal,
      async () => {
        signal.throwIfAborted()
        dispatch = view.dispatchModel(identity).then(() => {
          dispatched = true
        })
        await dispatch
      }
    )) {
      if (delta.type === 'usage') {
        usage = delta
        continue
      }
      signal.throwIfAborted()
      if (delta.type === 'reasoning' || delta.type === 'continuation') continue
      if (done) invalid = true
      else if (delta.type === 'finish' && delta.reason === 'stop') done = true
      else if (delta.type === 'text' && answer.length <= input.maxChars) answer += delta.text
      else invalid = true
    }
    signal.throwIfAborted()
    const picks =
      done && !invalid && answer.length <= input.maxChars ? input.parse(answer) : undefined
    if (!picks || !dispatched) {
      outcome = 'invalid'
      return
    }
    outcome = picks.length ? 'selected' : 'abstained'
    return { picks, requestId }
  } catch {
    outcome = input.signal.aborted ? 'cancelled' : signal.aborted ? 'timeout' : 'failed'
    input.signal.throwIfAborted()
    Log.tag('ActRuntime').debug('可选工具选路未完成，继续常规发现')
    return
  } finally {
    if (outcome === 'timeout' || (dispatched && (outcome === 'failed' || outcome === 'invalid')))
      input.cache.resumeAt = performance.now() + ActRuntimeTuning.backgroundCooldownMs
    // 超时可能落在持久化派发期间，等登记完成再决定是否可退款。
    if (dispatch && !dispatched)
      await dispatch.catch((error) =>
        Log.tag('ActRuntime').caught('选路派发登记失败，归还未派发占位', error)
      )
    if (reserved && !dispatched) await view.releaseModel('context', reserved, identity, true)
    if (dispatched) {
      const receipt = modelAccounting({ usage }, false).usage
      if (receipt.inputTokens !== null && receipt.outputTokens !== null)
        await view.recordUsage(receipt.inputTokens, receipt.outputTokens, identity)
      await input.save({
        requestId,
        model: model!.id,
        role: 'routing',
        durationMs: Math.round(performance.now() - start),
        usage: receipt,
        adopted: false,
        routing: outcome,
      })
    }
  }
}

/** 只命中同一会话与授权身份的未过期选择。命中刷新淘汰次序，不延期。 */
export function readSelection<T>(
  cache: Map<string, CachedSelection<T>>,
  key: string,
  now = performance.now()
) {
  const entry = cache.get(key)
  if (!entry) return
  cache.delete(key)
  if (entry.expires <= now) return
  cache.set(key, entry)
  return entry.value
}

/** 缓存已通过协议校验的操作或分工结果，不保存原始请求与响应。 */
export function rememberSelection<T>(
  cache: Map<string, CachedSelection<T>>,
  key: string,
  value: T,
  now = performance.now()
) {
  cache.delete(key)
  for (const [k, entry] of cache) if (entry.expires <= now) cache.delete(k)
  if (cache.size >= ActRuntimeTuning.routingCacheSize) cache.delete(cache.keys().next().value!)
  cache.set(key, { value, expires: now + ActRuntimeTuning.routingCacheMs })
}
