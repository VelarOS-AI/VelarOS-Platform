import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '@velaros-ai/core/error'
import { isArray, isPlainObject, isString, Log, waitWithSignal } from '@velaros-ai/core'
import type { ModelTurnDelta } from '@velaros-ai/kernel'
import { createProviderRequestCompiler } from '@velaros-ai/model'
import type { SessionBriefOptions } from '../contract/requires.js'
import { VelarosRunLimits } from '../contract/constants.js'
import type { BriefRecord, BriefSuggestion, WorkBrief } from '../types/session-brief.js'
import type { TaskModelReceipt, ActTurnTrace } from '../types/trace.js'
import { prompt } from './prompts.generated.js'
import type { AuxiliaryAgentApi } from '../contract/provides.js'
import type { ModelDriver } from '@velaros-ai/model'
import { BriefLimits } from './tuning.js'
import { modelAccounting } from './trace-accounting.js'
import { saveMaintenanceReceipt } from './task-ledger.js'

import { briefText } from './brief-text.js'
import { readRoutingState } from './decision-context.js'
/** 按稳定身份覆盖活动回执。排除工具参数、源码、补丁、会话目录和任意调用返回值。 */
export function briefFacts(trace: ActTurnTrace) {
  const facts = new Map<string, string>()
  for (const e of trace.executions ?? []) {
    facts.set(
      'exec:' + e.executionId,
      JSON.stringify({
        execution: e.status,
        failure: briefText(e.failure?.message),
        output: briefText(e.processOutput),
      })
    )
  }
  for (const call of trace.invocations ?? []) {
    const s = call.summary
    if (!s || (s.moduleId === 'velaros:sessions' && s.operation === 'list')) continue
    const change = s.projectChange
    facts.set(
      'call:' + call.id,
      JSON.stringify({
        operation: s.moduleId + '.' + s.operation,
        status: s.status,
        effect: s.effect,
        transaction: change?.lifecycle,
        files: change?.changedFiles
          .slice(0, BriefLimits.items)
          .map((f) => briefText(f, BriefLimits.summary))
          .filter(Boolean),
      })
    )
  }
  for (const child of trace.agents ?? [])
    facts.set(
      'child:' + child.id,
      JSON.stringify({
        child: briefText(child.title ?? child.task),
        status: child.status,
        answer: briefText(child.answer),
        error: briefText(child.error),
      })
    )
  return facts
}

/** 模型无权提供身份、版本和运行状态。结构不完整时保留上一次成果。 */
export function parseBrief(data: unknown): WorkBrief | undefined {
  if (!isPlainObject(data)) return
  const summary = briefText(data.summary, BriefLimits.summary),
    objective = briefText(data.objective)
  if (!summary || !objective) return
  const lines = (v: unknown) =>
    isArray(v) && v.every(isString)
      ? v
          .map((x) => briefText(x))
          .filter(Boolean)
          .slice(0, BriefLimits.items)
      : undefined
  const completed = lines(data.completed),
    remaining = lines(data.remaining),
    blockers = lines(data.blockers),
    artifacts = lines(data.artifacts)
  if (!completed || !remaining || !blockers || !artifacts) return
  return { summary, objective, completed, remaining, blockers, artifacts }
}

/** 建议独立校验，空建议有效。 */
export function readSuggestions(data: unknown, language: 'zh' | 'en') {
  const suggestions: BriefSuggestion[] = []
  if (isArray(data))
    for (const value of data) {
      // 模型也会返回有序短句或省略置信度。无评分按原顺序排在已评分项之后。
      const row = isString(value) ? { prompt: value } : value
      if (!isPlainObject(row)) continue
      const confidence = row.confidence ?? 0
      if (typeof confidence !== 'number' || !(confidence >= 0 && confidence <= 1)) continue
      const message = briefText(row.prompt, BriefLimits.textChars)
      const title = briefText(row.title ?? message, 80)
      const reason = briefText(
        row.reason ?? (language === 'zh' ? '根据最近对话' : 'Based on recent conversation'),
        240
      )
      if (title && reason && message && !suggestions.some((s) => s.prompt === message))
        suggestions.push({ title, reason, prompt: message, confidence })
      if (suggestions.length === BriefLimits.suggestions) break
    }
  return suggestions
}

/** 只读取当前格式，异常退出时运行态转为中断。 */
export async function readBriefs(directory: string) {
  const records: BriefRecord[] = []
  try {
    const data: unknown = JSON.parse(await readFile(join(directory, 'work-briefs.json'), 'utf8'))
    if (isArray(data))
      for (const row of data.slice(0, BriefLimits.history)) {
        if (
          !isPlainObject(row) ||
          !isString(row.inputId) ||
          !isString(row.taskId) ||
          typeof row.startedAt !== 'number'
        )
          continue
        const { status, language } = row
        if (
          status !== 'running' &&
          status !== 'completed' &&
          status !== 'cancelled' &&
          status !== 'failed' &&
          status !== 'waiting' &&
          status !== 'interrupted'
        )
          continue
        if (language !== 'zh' && language !== 'en') continue
        const brief = parseBrief(row.brief)
        const stale = !brief || row.stale !== false || status === 'running'
        records.push({
          scope: isString(row.scope) ? row.scope : undefined,
          routing: records.length === 0 ? readRoutingState(row.routing, parseBrief) : undefined,
          taskId: row.taskId,
          inputId: row.inputId,
          language,
          startedAt: row.startedAt,
          status: status === 'running' ? 'interrupted' : status,
          summary: brief?.summary ?? '',
          brief,
          stale,
          suggestions:
            !stale && status === 'completed' ? readSuggestions(row.suggestions, language) : [],
        })
      }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      Log.tag('WorkBrief').debug('会话工作简报不可读')
  }
  return records
}

/** 只在现有会话目录原子替换，删除会话后迟到的写入无法重建目录。 */
export async function writeBriefs(
  directory: string,
  records: BriefRecord[],
  current: () => boolean
) {
  const file = join(directory, 'work-briefs.json'),
    temp = file + '.' + crypto.randomUUID()
  try {
    await writeFile(temp, JSON.stringify(records), { flag: 'wx', mode: 0o600 })
    if (current()) await rename(temp, file)
  } catch (error) {
    Log.tag('WorkBrief').caught('简报持久化失败', error)
  } finally {
    await rm(temp, { force: true }).catch((error) =>
      Log.tag('WorkBrief').caught('清理简报临时文件失败', error)
    )
  }
}

/** 复盘共用一个作业。默认一次完成，确有缺口时只追加已冻结的证据。 */
export async function generateBrief(
  createAgent: (driver: ModelDriver, signal: AbortSignal) => AuxiliaryAgentApi,
  options: SessionBriefOptions,
  taskId: string,
  evidence: (
    detail: 'full' | 'compact' | 'essential' | 'excerpt',
    available: Map<string, unknown>
  ) => string,
  signal: AbortSignal,
  adopt: (
    brief: WorkBrief,
    suggestions: BriefSuggestion[],
    continues: boolean,
    review: unknown
  ) => boolean
) {
  const { model, language, authorized } = options
  if (!model || !authorized()) return
  const driver =
    typeof model === 'function' ? await waitWithSignal(model(signal, 'decision'), signal) : model
  signal.throwIfAborted()
  const initial = BriefLimits.finalOutputTokens + (driver.limits.reasoningReserveTokens ?? 0)
  const agent = createAgent(driver, signal)
  const available = new Map<string, unknown>()
  let material = evidence('full', available)
  let reads = 0,
    retries = 0
  let essential = false
  let prior: { output: string; limit: number } | undefined
  for (;;) {
    signal.throwIfAborted()
    if (!authorized()) return
    const result = await dispatch(prior)
    if (!result || typeof result === 'function') return result
    if (result.supplement !== undefined) {
      material = result.supplement
      prior = undefined
      continue
    }
    if (retries++ >= BriefLimits.truncationRetries) return
    prior = result
  }

  async function dispatch(previous?: { output: string; limit: number }) {
    const compile = async (text: string, excerpt = previous?.output) => {
      const prepare = (output: number) =>
        waitWithSignal(
          createProviderRequestCompiler().compileModelTurn(
            {
              promptLanguage: language,
              instructions: essential
                ? prompt(language, 'maintenance.routing.summary')
                : prompt(language, 'maintenance.routing.brief') +
                  (options.reflection
                    ? '\n' + prompt(language, 'maintenance.routing.reflection')
                    : ''),
              cacheKey:
                (essential
                  ? 'session-summary-v1-'
                  : options.reflection
                    ? 'session-reflection-v3-'
                    : 'session-brief-v7-') + language,
              mode: 'maintenance',
              background: 'brief',
              history: agent.history,
              protocol: previous
                ? prompt(
                    language,
                    'maintenance.routing.truncated',
                    previous.limit,
                    JSON.stringify(excerpt)
                  )
                : undefined,
              materials: [{ ref: 'work', origin: 'work-brief', text, totalChars: text.length }],
              compiledPrompt: text,
              response: { type: 'text' },
              outputTokens: Math.min(driver.limits.outputTokens, output),
            },
            driver,
            VelarosRunLimits.safetyTokens
          ),
          signal
        )
      const result = await prepare(previous ? Math.max(initial, previous.limit * 2) : initial)
      if (result.okToSend) return result
      // 先按实际剩余窗口缩小输出，避免仅因增加推理余量就丢掉技能和记忆证据。
      const space =
        driver.limits.contextTokens - result.estimate.tokens - VelarosRunLimits.safetyTokens
      return space >= BriefLimits.outputTokens && space < result.request.outputTokens
        ? prepare(space)
        : result
    }
    let compiled = await compile(material)
    const overBudget = () =>
      !compiled.okToSend || compiled.estimate.tokens > BriefLimits.inputTokens
    // 重试保留首次实际采用的证据和指令，只缩减动态尾部的上次输出。
    if (previous) {
      for (const size of [BriefLimits.textChars, 200, 40]) {
        if (!overBudget()) break
        if (previous.output.length <= size) continue
        signal.throwIfAborted()
        if (!authorized()) return
        compiled = await compile(
          material,
          previous.output.slice(0, size / 2) + '…' + previous.output.slice(-size / 2)
        )
      }
    } else if (!agent.history.length) {
      for (const detail of ['compact', 'essential', 'excerpt'] as const) {
        if (!overBudget()) break
        signal.throwIfAborted()
        if (!authorized()) return
        available.clear()
        material = evidence(detail, available)
        essential = detail !== 'compact'
        compiled = await compile(material)
      }
    }
    if (overBudget()) return
    const requestId = crypto.randomUUID(),
      start = performance.now()
    const meter: { dispatched: boolean; usage?: Extract<ModelTurnDelta, { type: 'usage' }> } = {
      dispatched: false,
    }
    const observe = (event: Parameters<NonNullable<SessionBriefOptions['onReflection']>>[0]) => {
      try {
        options.onReflection?.(event)
      } catch (error) {
        Log.tag('WorkBrief').debug('复盘统计失败', error)
      }
    }
    let suggestionCount: Optional<number>
    let memory: unknown, skill: unknown
    let receipt: TaskModelReceipt
    let finishReason: 'length' | 'stop' | null = null
    let adopted = false,
      reading = false
    try {
      const response = await agent.text(
        {
          ...compiled.request,
          budgetRequestId: requestId,
          backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
        },
        async () => {
          signal.throwIfAborted()
          if (!authorized()) throw new AppError('PERMISSION', '工作简报权限已变更')
          meter.dispatched = true
        },
        (delta) => {
          meter.usage = delta
        }
      )
      if (!response || !authorized()) return
      const { answer, oversized } = response
      finishReason = response.finishReason
      if (finishReason === 'length') return { output: answer, limit: compiled.request.outputTokens }
      if (oversized) return
      const data: unknown = JSON.parse(answer)
      if (isPlainObject(data) && isArray(data.read)) {
        if (essential || reads >= BriefLimits.readBatches || Object.keys(data).length !== 1) return
        const results = []
        for (const key of data.read) {
          if (!isString(key) || !available.has(key)) continue
          results.push({ key, value: available.get(key) })
          available.delete(key)
        }
        if (!results.length) return
        reading = true
        response.accept()
        return {
          supplement: JSON.stringify({
            results,
            final: ++reads >= BriefLimits.readBatches || !available.size,
          }),
        }
      }
      const brief = parseBrief(data)
      if (brief && isPlainObject(data)) {
        const suggestions = readSuggestions(data.suggestions, language)
        // 极简材料未携带完整历史，禁止根据它合并旧目标或改写约定。
        adopted = adopt(
          brief,
          suggestions,
          !essential && data.continues === true,
          essential ? undefined : data.review
        )
        if (adopted && !essential && options.reflection) {
          const candidate = options.reflection.memory?.candidate
          if (candidate && 'scopes' in candidate) {
            if (
              isPlainObject(data.memory) &&
              isString(data.memory.scope) &&
              candidate.scopes.includes(data.memory.scope)
            )
              memory = data.memory
          } else if (isString(data.memory) && candidate?.labels.includes(data.memory))
            memory = data.memory
          if (options.reflection.skill && isPlainObject(data.skill)) skill = data.skill
        }
        if (adopted && options.suggestions && !options.origin) suggestionCount = suggestions.length
      }
    } finally {
      receipt = {
        memoryResult:
          !reading && options.reflection?.memory ? (memory ? 'pending' : 'skipped') : undefined,
        skillResult:
          !reading && options.reflection?.skill ? (skill ? 'pending' : 'skipped') : undefined,
        role: 'brief',
        purpose: 'brief',
        finishReason,
        suggestions: suggestionCount,
        requestId,
        model: driver.id,
        adopted,
        usage: modelAccounting(meter, false).usage,
        durationMs: performance.now() - start,
      }
      if (meter.dispatched) {
        await saveMaintenanceReceipt(options.ledgerDirectory, options.sessionId, taskId, receipt)
        observe({
          adopted,
          durationMs: receipt.durationMs,
          suggestions: suggestionCount,
          usage: receipt.usage,
        })
      }
    }
    if (!memory && !skill) return
    return async (lifetime: AbortSignal) => {
      // 共用一条派发回执，按原请求 ID 原子更新。落地失败不影响其它结果。
      const update = async (patch: Pick<TaskModelReceipt, 'memoryResult' | 'skillResult'>) => {
        if (lifetime.aborted) return
        receipt = { ...receipt, ...patch }
        await saveMaintenanceReceipt(
          options.ledgerDirectory,
          options.sessionId,
          taskId,
          receipt
        ).catch((error: unknown) => Log.tag('WorkBrief').debug('复盘状态未更新', error))
      }
      if (memory && options.reflection?.memory && !lifetime.aborted && authorized()) {
        const result = await options.reflection.memory
          .apply(memory, lifetime)
          .then((saved) => (saved ? ('saved' as const) : ('skipped' as const)))
          .catch((error: unknown) => {
            Log.tag('WorkBrief').debug('未应用记忆', error)
            return 'failed' as const
          })
        if (result === 'saved') observe('memorySaved')
        await update({ memoryResult: result })
      }
      if (skill && options.reflection?.skill && !lifetime.aborted && authorized()) {
        const result = await options.reflection.skill
          .apply(skill, lifetime, { taskId, requestId })
          .catch((error: unknown) => {
            if (lifetime.aborted) return 'skipped' as const
            Log.tag('WorkBrief').debug('未应用技能', error)
            return 'failed' as const
          })
        if (result !== 'pending') await update({ skillResult: result })
      } else if (skill) await update({ skillResult: 'skipped' })
    }
  }
}
