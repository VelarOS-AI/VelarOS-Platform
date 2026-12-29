import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '@velaros-ai/core/error'
import { isArray, isPlainObject, isString, Log, waitWithSignal } from '@velaros-ai/core'
import type { ModelTurnDelta } from '@velaros-ai/kernel'
import { createProviderRequestCompiler, modelRequestDispatcher } from '@velaros-ai/model'
import type { SessionBriefOptions } from '../contract/requires.js'
import { VelarosRunLimits } from '../contract/constants.js'
import type { BriefRecord, BriefSuggestion, WorkBrief } from '../types/session-brief.js'
import type { TaskModelReceipt, ActTurnTrace } from '../types/trace.js'
import { prompt } from './prompts.generated.js'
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
export function readSuggestions(data: unknown) {
  const suggestions: BriefSuggestion[] = []
  if (isArray(data))
    for (const row of data) {
      if (
        !isPlainObject(row) ||
        typeof row.confidence !== 'number' ||
        !(row.confidence >= 0 && row.confidence <= 1)
      )
        continue
      const title = briefText(row.title, 80),
        reason = briefText(row.reason, 240),
        message = briefText(row.prompt, BriefLimits.textChars)
      if (title && reason && message && !suggestions.some((s) => s.prompt === message))
        suggestions.push({ title, reason, prompt: message, confidence: row.confidence })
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
          suggestions: !stale && status === 'completed' ? readSuggestions(row.suggestions) : [],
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

/** 仅使用无历史、无工具的维护请求，一次同时产出简报和私有建议。 */
export async function generateBrief(
  options: SessionBriefOptions,
  taskId: string,
  evidence: (detail: 'full' | 'compact' | 'essential' | 'excerpt') => string,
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
  let essential = false
  const compile = (text: string, output: number = BriefLimits.finalOutputTokens) =>
    waitWithSignal(
      createProviderRequestCompiler().compileModelTurn(
        {
          promptLanguage: language,
          instructions: essential
            ? prompt(language, 'maintenance.routing.summary')
            : prompt(language, 'maintenance.routing.brief') +
              (options.reflection ? '\n' + prompt(language, 'maintenance.routing.reflection') : ''),
          cacheKey:
            (essential
              ? 'session-summary-v1-'
              : options.reflection
                ? 'session-reflection-v2-'
                : 'session-brief-v7-') + language,
          mode: 'maintenance',
          background: 'brief',
          history: [],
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
  // 长任务只重算本地估算，压缩后仍超预算则不派发。
  let material = evidence('full')
  let compiled = await compile(material)
  const overBudget = () => !compiled.okToSend || compiled.estimate.tokens > BriefLimits.inputTokens
  for (const detail of ['compact', 'essential', 'excerpt'] as const) {
    if (!overBudget()) break
    signal.throwIfAborted()
    if (!authorized()) return
    material = evidence(detail)
    essential = detail !== 'compact'
    compiled = await compile(material)
  }
  if (!compiled.okToSend && compiled.request.outputTokens > BriefLimits.outputTokens)
    compiled = await compile(material, BriefLimits.outputTokens)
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
  let memory: Optional<string>, skill: unknown
  let receipt: TaskModelReceipt
  let finishReason: 'length' | 'stop' | null = null
  let answer = '',
    done = false,
    adopted = false
  try {
    for await (const delta of modelRequestDispatcher.stream(
      driver,
      {
        ...compiled.request,
        budgetRequestId: requestId,
        backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
      },
      signal,
      async () => {
        signal.throwIfAborted()
        if (!authorized()) throw new AppError('PERMISSION', '工作简报权限已变更')
        meter.dispatched = true
      }
    )) {
      signal.throwIfAborted()
      if (delta.type === 'usage') {
        meter.usage = delta
        continue
      }
      if (delta.type === 'finish' && (delta.reason === 'stop' || delta.reason === 'length'))
        finishReason = delta.reason
      if (delta.type === 'reasoning' || delta.type === 'continuation') continue
      if (done) return
      if (delta.type === 'text') answer += delta.text
      else if (delta.type === 'finish' && delta.reason === 'stop') done = true
      else return
      if (answer.length > BriefLimits.answerChars) return
    }
    if (!done || signal.aborted || !authorized()) return
    const data: unknown = JSON.parse(answer)
    const brief = parseBrief(data)
    if (brief && isPlainObject(data)) {
      const suggestions = readSuggestions(data.suggestions)
      // 极简材料未携带完整历史，禁止根据它合并旧目标或改写约定。
      adopted = adopt(
        brief,
        suggestions,
        !essential && data.continues === true,
        essential ? undefined : data.review
      )
      if (adopted && !essential && options.reflection) {
        const labels = options.reflection.memory?.candidate.labels
        if (isString(data.memory) && labels?.includes(data.memory)) memory = data.memory
        if (options.reflection.skill && isPlainObject(data.skill)) skill = data.skill
      }
      if (adopted && options.suggestions && !options.origin) suggestionCount = suggestions.length
    }
  } finally {
    receipt = {
      memoryResult: options.reflection?.memory ? (memory ? 'pending' : 'skipped') : undefined,
      skillResult: options.reflection?.skill ? (skill ? 'pending' : 'skipped') : undefined,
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
        .apply(skill, lifetime)
        .catch((error: unknown) => {
          if (lifetime.aborted) return 'skipped' as const
          Log.tag('WorkBrief').debug('未应用技能', error)
          return 'failed' as const
        })
      await update({ skillResult: result })
    } else if (skill) await update({ skillResult: 'skipped' })
  }
}
