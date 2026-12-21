import type { ContextTaskState, TaskPlan } from '@velaros-ai/context'
import { isArray, isPlainObject, isString } from '@velaros-ai/core'
import { scriptOutputs } from '@velaros-ai/script'
import type { ProgramLeaseState } from '../types/runtime.js'
import type { ReviewStep, WorkSuggestion } from '../types/segment.js'
import type { HistorySchedule } from '../types/trace.js'
import { HistoryTuning } from './tuning.js'

/** 同批位置只在接纳时有效。持久化和后续审批始终引用真实的作业身份。 */
export function bindWorkPlan(
  taskId: string,
  steps: TaskPlan['steps'],
  ids: readonly string[]
): TaskPlan {
  return {
    taskId,
    steps: steps.map((step) =>
      step.waitFor
        ? {
            ...step,
            waitFor: step.waitFor.map((id) =>
              id.startsWith('@') ? ids[Number(id.slice(1)) - 1] : id
            ),
          }
        : step
    ),
  }
}

/**
 * 一次等待只跟踪当前计划引用的回执。交付时复用完整工作树投影，
 * 让 after 的间接依赖和 waitFor 的多项依赖与模型下一帧始终一致。
 */
export function workWake(
  plan: Optional<TaskPlan>,
  active: readonly string[],
  children: unknown,
  archive: ProgramLeaseState['receipts'],
  dispatched?: number
) {
  if (!plan?.steps.length) return () => false
  const wanted = new Set(plan.steps.flatMap((step) => step.waitFor ?? []))
  const delivered = new Map<string, string>()
  return (id?: string, resultRef?: string) => {
    if (id) {
      if (!wanted.has(id) || !resultRef) return false
      delivered.set(id, resultRef)
    }
    const work = projectWork(
      plan,
      plan.taskId,
      active.map((executionId) => ({
        executionId,
        status: delivered.has(executionId) ? 'succeeded' : 'running',
        resultRef: delivered.get(executionId),
      })),
      children,
      archive
    )
    if (work?.focus?.action === 'reply' || work?.focus?.action === 'review') return true
    // 失效或歧义引用无法靠等待修复。
    if (
      Object.values(work?.blocked ?? {}).some((items) =>
        items.some((item) => isString(item) && /^(missing|ambiguous):/.test(item))
      )
    )
      return true
    return !!work?.ready?.some((n) => {
      const step = plan.steps[n - 1]
      return n !== dispatched && (step.status === 'pending' || step.waitFor?.length)
    })
  }
}

/** 只以当前任务的真实交付解除等待。步骤声明、执行成功和业务验收是三件事。 */
export function projectWork(
  plan: Optional<TaskPlan>,
  taskId: string,
  jobs: unknown,
  children: unknown,
  archived?: readonly { executionId: string; status: string; resultRef?: string }[],
  previousVisible?: readonly string[]
) {
  if (!taskId || (plan && plan.taskId !== taskId)) return
  const active =
    isArray(jobs) &&
    jobs.some(
      (item) =>
        isPlainObject(item) &&
        (!item.taskId || item.taskId === taskId) &&
        (item.status === 'running' || item.status === 'queued')
    )
  const graph = plan?.steps.some(
    (step) => step.after?.length || step.waitFor?.length || (step.status === 'pending' && active)
  )
    ? plan
    : undefined
  const receipts = new Map<string, string>()
  const seenFailures = new Set<string>()
  const latest = archived?.at(-1)
  let latestDelivered = false
  const add = (id: unknown, state: string) => {
    if (isString(id) && id) receipts.set(id, receipts.has(id) ? 'ambiguous' : state)
  }
  if (isArray(jobs))
    for (const item of jobs) {
      if (!isPlainObject(item) || (item.taskId && item.taskId !== taskId)) continue
      const succeeded = item.status === 'succeeded' && isString(item.resultRef) && item.resultRef
      if (
        succeeded &&
        item.executionId === latest?.executionId &&
        item.resultRef === latest?.resultRef
      )
        latestDelivered = true
      if (
        item.status === 'failed' &&
        isString(item.executionId) &&
        isString(item.resultRef) &&
        previousVisible?.includes(item.resultRef)
      )
        seenFailures.add(item.executionId)
      add(
        item.executionId,
        succeeded
          ? 'delivered'
          : item.status === 'queued' || item.status === 'running'
            ? 'waiting'
            : 'review'
      )
    }
  if (isArray(children))
    for (const child of children) {
      if (!isPlainObject(child) || child.parentTaskId !== taskId) continue
      const delivered =
        child.status === 'completed' &&
        !child.error &&
        isPlainObject(child.result) &&
        isString(child.result.id) &&
        child.result.id &&
        isPlainObject(child.delivery) &&
        child.delivery.status === 'completed'
      add(
        child.id,
        isArray(child.pending) && child.pending.length
          ? 'reply'
          : delivered
            ? 'delivered'
            : !child.error && (child.status === 'running' || child.status === 'queued')
              ? 'waiting'
              : 'review'
      )
    }
  const evidence: Record<string, string> = Object.create(null)
  const wanted = new Set(graph?.steps.flatMap((step) => step.waitFor ?? []))
  // 未编入计划的事项只在当前可见期间提示。归档回执不能把已处理的失败重新推到前台。
  const first = new Map<string, string>()
  const counts: Record<string, number> = {}
  let open = 0
  for (const [id, state] of receipts) {
    if (wanted.has(id) || state === 'delivered' || (state === 'review' && seenFailures.has(id)))
      continue
    const kind = state === 'ambiguous' ? 'review' : state
    if (!first.has(kind)) first.set(kind, id)
    counts[kind] = (counts[kind] ?? 0) + 1
    open++
  }
  // 仅提示上轮可见的失败之后首次送达的成功，不能凭相邻关系宣告已经修复。
  const prior = archived?.at(-2)
  const verify =
    latestDelivered &&
    latest?.resultRef &&
    latest.status === 'succeeded' &&
    receipts.get(latest.executionId) === 'delivered' &&
    prior?.status === 'failed' &&
    prior.resultRef &&
    previousVisible?.includes(prior.resultRef) &&
    !previousVisible.includes(latest.resultRef)
      ? latest.executionId
      : undefined
  if (!graph && !open && !verify) return
  if (wanted.size)
    for (const item of archived ?? []) {
      if (!wanted.has(item.executionId) || receipts.has(item.executionId) || !item.resultRef)
        continue
      add(item.executionId, item.status === 'succeeded' ? 'delivered' : 'review')
      evidence[item.executionId] = item.resultRef
    }
  const ready: number[] = []
  const blocked: Record<number, (string | number)[]> = {}
  const verified = new Set<number>()
  for (const [index, step] of graph?.steps.entries() ?? []) {
    const n = index + 1
    const missing: Array<string | number> = (step.after ?? []).filter((i) => !verified.has(i))
    for (const id of step.waitFor ?? []) {
      const state = receipts.get(id) ?? 'missing'
      if (state !== 'delivered') missing.push(state + ':' + id)
    }
    if (missing.length) blocked[n] = missing
    else if (step.status === 'done') verified.add(n)
    else if (step.status === 'blocked') blocked[n] = ['blocked']
    else ready.push(n)
  }
  const focus =
    workFocus(graph, ready, blocked, first) ??
    (verify ? { id: verify, action: 'verify', afterFailure: true } : undefined)
  return {
    ...(graph ? { ready, blocked } : {}),
    ...(focus ? { focus } : {}),
    ...(open > 1 ? { unplanned: counts } : {}),
    ...(Object.keys(evidence).length ? { evidence: { ...evidence } } : {}),
  }
}

/** 保存本轮实际送达的工作树结论。只在依赖图已确认、无等待或失败交付时允许判断收尾。 */
export function historyWork(
  runtime: {
    taskId: string
    work?: ReturnType<typeof projectWork>
    children: readonly {
      parentTaskId?: string
      status: string
      pending?: readonly unknown[]
      delivery?: { status: string }
      result?: { id?: string }
      error?: unknown
    }[]
    jobs: readonly { executionId: string; status: string; resultRef?: string }[]
  },
  plan?: TaskPlan
) {
  const { work, taskId } = runtime
  const children = runtime.children.filter((c) => c.parentTaskId === taskId)
  const results = new Map<string, string>(Object.entries(work?.evidence ?? {}))
  for (const job of runtime.jobs) if (job.resultRef) results.set(job.executionId, job.resultRef)
  return {
    taskId,
    planKey: plan ? scriptOutputs.hash(plan) : undefined,
    // 还需执行当前步骤及其后继，只有显式依赖才能为提前派发提供依据。
    continuing:
      !!plan &&
      plan.taskId === taskId &&
      Boolean(
        work?.ready?.some(
          (n) =>
            plan.steps[n - 1]?.status === 'in_progress' &&
            plan.steps.some((step) => step.status === 'pending' && step.after?.includes(n))
        )
      ),
    results,
    blocked: work?.blocked,
    collaboration: children.length
      ? {
          delivered: children.filter(
            (c) =>
              c.status === 'completed' &&
              c.delivery?.status === 'completed' &&
              c.result?.id &&
              !c.error &&
              !c.pending?.length
          ).length,
          awaitingReply: children.reduce((total, c) => total + (c.pending?.length ?? 0), 0),
          running: children.filter((c) => c.status === 'running').length,
        }
      : undefined,
    ready:
      work?.ready?.length === 1 && work.blocked && !Object.keys(work.blocked).length
        ? work.ready[0]
        : undefined,
    busy:
      runtime.jobs.some((j) => j.status !== 'succeeded' || !j.resultRef) ||
      runtime.children.some(
        (c) =>
          c.parentTaskId === taskId &&
          (c.status !== 'completed' ||
            c.error ||
            c.pending?.length ||
            !c.result?.id ||
            c.delivery?.status !== 'completed')
      ),
  }
}

/** 调度建议只依据当时可用的回执和已接纳的帧，不能参考本轮即将执行的结果。 */
export function historyTiming(
  task: ContextTaskState,
  work: Optional<ReturnType<typeof historyWork>>,
  input: Pick<HistorySchedule, 'trigger' | 'cacheRatio' | 'cacheSamples' | 'safeTurns' | 'timing'>,
  explicit: boolean,
  resumed: boolean
): HistorySchedule['reason'] {
  if (explicit) return 'explicit'
  if (input.trigger === 'runway' || input.trigger === 'faults') return 'urgent'
  if (input.trigger === 'latency') return 'latency'
  if (resumed) return 'resumed'
  if (
    input.cacheRatio === null ||
    input.cacheRatio < HistoryTuning.warmRatio ||
    input.cacheRatio > 1 ||
    input.cacheSamples < HistoryTuning.deferSamples
  )
    return 'cache'
  if (input.safeTurns < HistoryTuning.deferTurns) return 'headroom'
  if (
    input.timing &&
    (input.timing.sealMisses >= HistoryTuning.minDurations ||
      input.timing.requiredTurns >= input.safeTurns)
  )
    return 'latency'
  const plan = task.plan
  if (!plan || plan.taskId !== task.id || !plan.steps.length) return 'no-plan'
  if (
    work?.taskId !== task.id ||
    work?.ready !== plan.steps.length ||
    plan.steps.at(-1)?.status !== 'in_progress' ||
    plan.steps.slice(0, -1).some((s) => s.status !== 'done')
  )
    return 'unfinished'
  if (
    work.busy ||
    task.capsule.openQuestions.length ||
    Object.keys(task.activeExecutions ?? {}).length ||
    task.mandatory.some(
      (m) => m.outcome !== 'succeeded' || m.effect === 'unknown' || m.effect === 'partial'
    )
  )
    return 'busy'
  return 'final-step'
}

/** 使用较快的工作节奏和较慢的整理耗时估算。封段抢占只作为耗时下界，不算完成样本。 */
export function historyTimingEstimate(
  intervals: readonly number[],
  durations: readonly { ms: number; sealed: boolean }[],
  safeTurns: number
): HistorySchedule['timing'] {
  if (
    intervals.length < HistoryTuning.minIntervals ||
    durations.length < HistoryTuning.minDurations
  )
    return
  const ordered = (values: readonly number[]) => [...values].sort((a, b) => a - b)
  const intervalMs = Math.max(
    1,
    Math.floor(ordered(intervals)[Math.floor((intervals.length - 1) / 4)]!)
  )
  const completed = durations.filter((d) => !d.sealed).map((d) => d.ms)
  const sealMisses = durations.length - completed.length
  if (completed.length < HistoryTuning.minDurations && sealMisses < HistoryTuning.minDurations)
    return
  const preparationMs = Math.max(
    1,
    Math.ceil(ordered(completed)[Math.ceil(((completed.length - 1) * 3) / 4)] ?? 0),
    ...durations.filter((d) => d.sealed).map((d) => Math.ceil(d.ms))
  )
  return {
    intervalMs,
    preparationMs,
    intervalSamples: intervals.length,
    preparationSamples: completed.length,
    sealMisses,
    availableMs: intervalMs * safeTurns,
    requiredTurns: Math.ceil(preparationMs / intervalMs),
  }
}

/** 只有连续实测、且即将进入复核窗口时才移动整理时机。显式调度和冷启动沿用宿主策略。 */
export function historyWindow(
  status: {
    inputTokens: number
    inputLimit: number
    runway?: { turns: number; growthPerTurn: number }
  },
  forecast: { cacheRatio?: number; cacheSamples: number; safeTurns: number },
  timing: HistorySchedule['timing'],
  explicit: boolean
) {
  if (
    explicit ||
    !status.runway?.growthPerTurn ||
    forecast.cacheSamples < HistoryTuning.deferSamples ||
    !(
      forecast.cacheRatio !== undefined &&
      forecast.cacheRatio >= HistoryTuning.warmRatio &&
      forecast.cacheRatio <= 1
    )
  )
    return 'normal'
  const required = Math.max(1, timing?.requiredTurns ?? 1)
  if (
    forecast.safeTurns < required ||
    (forecast.safeTurns === required &&
      status.inputTokens >= status.inputLimit * HistoryTuning.prepareRatio) ||
    (forecast.safeTurns <= required + 1 &&
      status.inputTokens + status.runway.growthPerTurn * forecast.safeTurns >=
        status.inputLimit * HistoryTuning.warmPrepareRatio)
  )
    return 'late'
  if (
    forecast.safeTurns <= required + 1 &&
    status.runway.turns <= HistoryTuning.warmRunway + HistoryTuning.leadTurns &&
    status.inputTokens + status.runway.growthPerTurn * HistoryTuning.leadTurns >=
      status.inputLimit * HistoryTuning.prepareRatio
  )
    return 'advance'
  return 'normal'
}

/** 只在接近原热缓存水位时提前。 */
export function historyLead(
  input: Pick<
    HistorySchedule,
    'safeTurns' | 'cacheRatio' | 'cacheSamples' | 'timing' | 'inputTokens' | 'inputLimit' | 'growth'
  >,
  explicit: boolean
) {
  if (
    explicit ||
    !input.timing ||
    !input.growth ||
    input.cacheRatio === null ||
    input.cacheRatio < HistoryTuning.warmRatio ||
    input.cacheRatio > 1 ||
    input.cacheSamples < HistoryTuning.deferSamples ||
    input.safeTurns <= 0 ||
    (input.timing.sealMisses < HistoryTuning.minDurations &&
      input.timing.requiredTurns < input.safeTurns)
  )
    return false
  const target = input.inputLimit * HistoryTuning.warmPrepareRatio
  return (
    input.inputTokens >= input.inputLimit * HistoryTuning.prepareRatio &&
    input.inputTokens < target &&
    input.inputTokens + input.growth * HistoryTuning.leadTurns >= target
  )
}

/** 仅推荐下一项需要人或主模型判断的工作，不修改声明状态，也不对未交付的结果作成功推断。 */
function workFocus(
  plan: Optional<TaskPlan>,
  ready: number[],
  blocked: Record<number, (number | string)[]>,
  first: Map<string, string>
) {
  for (const action of ['reply', 'review']) {
    const step = Object.keys(blocked)
      .map(Number)
      .find((n) => blocked[n]?.some((value) => isString(value) && value.startsWith(action + ':')))
    if (step) return { step, action }
    const id = first.get(action)
    if (id) return { id, action }
  }
  const step = ready.find((n) => plan?.steps[n - 1]?.waitFor?.length)
  if (step) return { step, action: 'verify' }
  // 就绪的独立步骤优先于未编入计划的后台等待，避免一边唤醒一边又建议等待。
  if (ready.some((n) => plan?.steps[n - 1]?.status === 'pending')) return
  const id = first.get('waiting')
  if (id) return { id, action: 'waiting' }
}

/** 交给后台的工作树只含有限步骤和协作计数。排除已完成、等待中或未展示的直接依赖。 */
export function reviewSteps(
  plan: Optional<TaskPlan>,
  work: Optional<ReturnType<typeof historyWork>>,
  results: Set<string>
) {
  const steps: ReviewStep[] = []
  if (
    !plan ||
    !work ||
    work.taskId !== plan.taskId ||
    work.planKey !== scriptOutputs.hash(plan) ||
    !results.size
  )
    return steps
  for (const [index, item] of plan.steps.entries()) {
    if (item.status === 'done') continue
    const step = index + 1
    const blocked = work.blocked?.[step] ?? []
    if (blocked.some((v) => typeof v === 'number' || !v.startsWith('review:'))) continue
    const resultIds = item.waitFor
      ?.map((id) => work.results.get(id))
      .filter((id): id is string => !!id && results.has(id))
    if (item.waitFor?.length && !resultIds?.length) continue
    steps.push({
      step,
      title: item.title,
      status: blocked.length ? 'review' : item.status,
      resultIds: item.waitFor?.length ? resultIds : undefined,
    })
    if (steps.length === HistoryTuning.reviewSteps) break
  }
  return steps
}

/** 不能用说明文字、别的步骤的回执或目录里没有的结果作为进度依据。 */
export function supportedChecks(
  steps: readonly ReviewStep[],
  evidence: Set<string>,
  suggestions: readonly WorkSuggestion[] = []
) {
  const accepted: WorkSuggestion[] = []
  for (const item of suggestions.slice(0, HistoryTuning.reviewSteps)) {
    const step = steps.find((s) => s.step === item.step)
    if (
      !step ||
      !evidence.has(item.resultId) ||
      (step.resultIds && !step.resultIds.includes(item.resultId)) ||
      accepted.some((a) => a.step === item.step) ||
      !item.check.trim() ||
      item.check.length > HistoryTuning.checkChars
    )
      continue
    accepted.push({ step: item.step, resultId: item.resultId, check: item.check.trim() })
  }
  return accepted.length ? accepted : undefined
}
