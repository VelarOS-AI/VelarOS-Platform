import type { ActFrameSegment } from '@velaros-ai/agent'
import type { ContextRef, ContextRuntime, ContextState, ContextStorage } from '@velaros-ai/context'
import { createContextRuntime } from '@velaros-ai/context'
import { isBoolean, isEmpty, isUndefined, Log, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type {
  ModelContextStatus,
  ModelContinuation,
  ModelToolCall,
  ModelToolResult,
  ModelTurnDelta,
} from '@velaros-ai/kernel'
import { createAuxiliaryAgent } from './AuxiliaryAgent.js'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { scriptOutputs } from '@velaros-ai/script'
import type { ModelDriver } from '@velaros-ai/model'
import { createProviderRequestCompiler } from '@velaros-ai/model'

import { VelarContextMaterialsModule } from '../../system/contract/surface.js'
import type { VolumeNarrative } from '../../system/types/history.js'
import type { ContextMaterialsReadInput } from '../../system/types/maintenance.js'
import { VelarosRunLimits } from '../contract/constants.js'
import type { ContextMaintenanceOptions, VelarosContextOptions } from '../contract/requires.js'
import type {
  ContextSegment,
  ContextVolume,
  PreparedHistory,
  HistoryForecast,
  HistoryDeclined,
  ReviewStep,
  WorkSuggestion,
} from '../types/segment.js'
import { contextMaterialInput, historyNarrativeInput } from '../utils/context-materials.js'
import { memoryPolicy } from '../utils/context-memory.js'
import { prompt } from '../utils/prompts.generated.js'
import { goalExcerpt, historyResultText, responseProseText } from '../utils/segment.js'
import { ActRuntimeTuning, HistoryTuning } from '../utils/tuning.js'

import type { HistorySchedule } from '../types/trace.js'
import {
  reviewSteps,
  supportedChecks,
  historyLead,
  historyTimingEstimate,
  historyWindow,
  historyTiming,
  type historyWork,
} from '../utils/work-tree.js'

import { BudgetedModelDriver } from './BudgetedModelDriver.js'
import type { ModelToolRuntimeApi } from './ModelToolRuntime.js'
import type { RecentContextApi } from './RecentContext.js'

/** 会话历史整理。候选没有当前状态的写权限。 */
export interface AutomaticContextApi {
  /** 只有应用模式能更换封段展示。 */
  readonly apply: boolean
  /** 最近一次接纳时的串行保留比例，只适用于同一段和修订。 */
  readonly retention?: { segment: string; revision: number; share: number }
  /** 提交前仅恢复同一路由在授权重置之后的耗时样本。 */
  restoreTiming(signal: AbortSignal): Promise<void>
  /** 业务轮接纳后更新调度信息，串行模式只记录压力和工作状态。 */
  schedule(
    history: RecentContextApi,
    status: ModelContextStatus,
    segment: ActFrameSegment,
    signal: AbortSignal,
    forecast: HistoryForecast,
    work: Optional<ReturnType<typeof historyWork>>
  ): void
  /** 串行模式仅在确定封卷区间后等待一次整理。 */
  beforeSeal(through: number, signal: AbortSignal): Promise<void>
  /** 封段或紧急处置时撤回当前与排队作业。 */
  cancel(reason?: 'seal'): void
  /** 提交结束时等待归还预算与并发位置。 */
  stop(): Promise<void>
  /** 按当前授权和段内原文身份重新核验候选。 */
  candidate(
    state: ContextState,
    from: number,
    through: number,
    reset: number,
    reject?: HistoryDeclined
  ): Promise<Optional<PreparedHistory['digest']>>
}

export class AutomaticContext implements AutomaticContextApi {
  public readonly apply
  private readonly policy
  private readonly context: ContextRuntime
  private readonly keep
  private readonly instructions
  private model?: ModelDriver
  public retention?: AutomaticContextApi['retention']
  private readonly serial: boolean
  private pendingSeal?: (through: number, signal: AbortSignal) => Promise<void>
  private readonly fixedRunway: boolean
  private readonly defer: boolean
  private backoff = 1
  private accepted = 0
  private last = -Infinity
  private cadence?: { segment: string; revision: number; at: number; intervals: number[] }
  private durations: { ms: number; sealed: boolean }[] = []
  private readonly route?: string
  private timingKey?: string
  private timingChanged = false
  private dispatchAt?: number
  private running?: { controller: AbortController; signal: AbortSignal; result: Promise<void> }
  private queued?: () => void

  public constructor(
    private readonly id: string,
    private readonly storage: ContextStorage,
    private readonly tools: ModelToolRuntimeApi,
    options: NonNullable<ContextMaintenanceOptions['automatic']>,
    private readonly selection: ContextMaintenanceOptions['model'],
    private readonly config: Optional<VelarosContextOptions>,
    private readonly language?: 'en' | 'zh',
    private readonly workModel?: string
  ) {
    const { mode, deferFinalStep, ...limits } = options
    this.defer = deferFinalStep === true
    const defaults = {
      prepareRunwayTurns: HistoryTuning.prepareRunwayTurns,
      minIntervalTurns: HistoryTuning.minIntervalTurns,
      maxCallsPerJob: mode === 'serial' ? HistoryTuning.serialCalls : HistoryTuning.maxCallsPerJob,
      maxTokensPerJob:
        mode === 'serial' ? HistoryTuning.serialJobTokens : HistoryTuning.maxTokensPerJob,
      timeoutMs: HistoryTuning.timeoutMs,
    }
    if (
      !['apply', 'shadow', 'serial'].includes(mode) ||
      (deferFinalStep !== undefined && typeof deferFinalStep !== 'boolean') ||
      (limits.timeoutMs ?? defaults.timeoutMs) > 2_147_483_647 ||
      Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 1) ||
      (limits.maxCallsPerJob ?? defaults.maxCallsPerJob) > defaults.maxCallsPerJob
    )
      throw new AppError('VALIDATION', '自动整理配置无效')
    this.fixedRunway = limits.prepareRunwayTurns !== undefined
    this.policy = { ...defaults, ...limits }
    this.serial = mode === 'serial'
    this.apply = mode !== 'shadow'
    if (typeof selection !== 'function' && selection?.nativeTools) this.model = selection
    this.keep = memoryPolicy(config?.memory).recentRecords
    this.context = createContextRuntime({ sessionId: id, storage })
    this.instructions = prompt(language, 'maintenance.automatic')
    if (config?.maintenance) this.route = config.maintenance.routeKey
  }

  public async restoreTiming(signal: AbortSignal) {
    if (this.serial || !this.keep || (!this.model && typeof this.selection !== 'function')) return
    // 不为读取调度样本而唤醒按需解析器。没有稳定路由的实例仅保留进程内观测。
    if (typeof this.selection === 'function' && !this.route) return
    this.durations = []
    this.timingKey = undefined
    this.timingChanged = false
    try {
      const snapshot = await this.storage.selectSnapshot(this.id, [
        { title: 'search:history-reset', latest: true },
        { title: 'context-maintenance:timing', latest: true },
      ])
      signal.throwIfAborted()
      const reset = snapshot?.records.find((r) => r.title === 'search:history-reset')?.sequence ?? 0
      this.timingKey = await sha256Hex(
        JSON.stringify([
          this.id,
          reset,
          this.workModel,
          this.route,
          typeof this.selection === 'function' ? null : this.selection?.id,
          this.apply,
          this.policy,
          this.instructions,
          prompt(this.language, 'maintenance.history-review'),
          prompt(this.language, 'maintenance.history-submit'),
        ])
      )
      const stored = snapshot?.records.find((r) => r.title === 'context-maintenance:timing')
      if (!stored || stored.sequence <= reset) return
      const raw = await this.storage.get(this.id, stored.objectId)
      signal.throwIfAborted()
      if (!raw) return
      const data = JSON.parse(raw)
      if (data?.key !== this.timingKey || !Array.isArray(data.samples)) return
      for (const sample of data.samples.slice(-HistoryTuning.timingSamples)) {
        if (Number.isFinite(sample?.ms) && sample.ms >= 0 && isBoolean(sample.sealed))
          this.durations.push({ ms: sample.ms, sealed: sample.sealed })
      }
    } catch (error) {
      signal.throwIfAborted()
      Log.tag('ActRuntime').debug('未恢复历史整理耗时，沿用默认调度', error)
    }
  }

  public schedule(
    history: RecentContextApi,
    status: ModelContextStatus,
    segment: ActFrameSegment,
    signal: AbortSignal,
    forecast: HistoryForecast,
    work: Optional<ReturnType<typeof historyWork>>
  ) {
    const turn = ++this.accepted
    if (this.serial) {
      // 接纳时只保留最近一帧的压力与工作状态。没有实际封段就不解析驱动、不请求模型。
      const target = Math.min(
        HistoryTuning.recentTokens,
        status.inputLimit * HistoryTuning.recentWindowRatio
      )
      this.retention = {
        segment: segment.id,
        revision: segment.revision,
        share: Math.min(0.25, target / Math.max(1, status.inputTokens)),
      }
      this.pendingSeal = (through, sealSignal) =>
        this.prepare(history, status, segment, sealSignal, forecast, work, turn, { through })
      return
    }
    const now = performance.now()
    const prior = this.cadence
    const intervals =
      prior?.segment === segment.id && prior.revision === segment.revision
        ? [...prior.intervals, now - prior.at].slice(-HistoryTuning.timingSamples)
        : []
    this.cadence = { segment: segment.id, revision: segment.revision, at: now, intervals }
    const { cacheRatio } = forecast
    const warm =
      cacheRatio !== undefined && cacheRatio >= HistoryTuning.warmRatio && cacheRatio <= 1
    const ratio = warm ? HistoryTuning.warmPrepareRatio : HistoryTuning.prepareRatio
    const runway =
      warm && !this.fixedRunway ? HistoryTuning.warmRunway : this.policy.prepareRunwayTurns
    const urgent =
      (status.runway?.turns ?? Infinity) <= runway || (segment.faults ?? 0) >= HistoryTuning.faults
    const interval = this.policy.minIntervalTurns * (urgent ? 1 : this.backoff)
    if (
      (!this.model && typeof this.selection !== 'function') ||
      !this.keep ||
      signal.aborted ||
      this.accepted - this.last < interval
    )
      return
    const timing = historyTimingEstimate(intervals, this.durations, forecast.safeTurns)
    // 稳定热前缀上，给整理至少留一个完整业务轮。余量已经耗尽时由封段路径直接交接。
    const window = historyWindow(status, forecast, timing, this.fixedRunway)
    const lead = historyLead(
      {
        ...forecast,
        cacheRatio: cacheRatio ?? null,
        timing,
        inputTokens: status.inputTokens,
        inputLimit: status.inputLimit,
        growth: status.runway?.growthPerTurn ?? null,
      },
      this.fixedRunway
    )
    if (
      window !== 'advance' &&
      !(lead && work?.continuing) &&
      (status.runway?.turns ?? Infinity) > runway &&
      (status.inputTokens < status.inputLimit * ratio || !status.runway?.growthPerTurn) &&
      (segment.faults ?? 0) < HistoryTuning.faults
    )
      return
    const start = () => {
      if (signal.aborted || this.accepted - this.last < interval) return
      const controller = new AbortController()
      const combined = AbortSignal.any([
        controller.signal,
        signal,
        AbortSignal.timeout(this.policy.timeoutMs),
      ])
      const result = this.prepare(history, status, segment, combined, forecast, work, turn, {
        ratio,
        runway,
        timing,
        lead: window === 'advance' || (lead && Boolean(work?.continuing)),
      })
        .catch((error) => {
          if (!controller.signal.aborted && !signal.aborted)
            this.backoff = Math.min(HistoryTuning.maxBackoff, this.backoff * 2)
          if (!combined.aborted) Log.tag('ActRuntime').debug('后台整理未采用，保留机械交接', error)
        })
        .finally(() => {
          this.dispatchAt = undefined
          this.running = undefined
          const queued = this.queued
          this.queued = undefined
          queued?.()
        })
      this.running = { controller, signal: combined, result }
    }
    if (this.running) this.queued = start
    else start()
  }

  public async beforeSeal(through: number, signal: AbortSignal) {
    const pending = this.pendingSeal
    this.pendingSeal = undefined
    if (!pending || !this.keep || (!this.model && typeof this.selection !== 'function')) return
    // 主线同步等待，不继承后台预整理的倒计时。取消直接沿用当前运行信号。
    try {
      await pending(through, signal)
    } catch (error) {
      signal.throwIfAborted()
      Log.tag('ActRuntime').debug('串行整理未生成可用摘要，继续按原始记录封卷', error)
    } finally {
      this.dispatchAt = undefined
    }
    signal.throwIfAborted()
  }

  private recordDuration(sealed: boolean) {
    if (this.dispatchAt === undefined) return
    this.timingChanged = true
    this.durations = [...this.durations, { ms: performance.now() - this.dispatchAt, sealed }].slice(
      -HistoryTuning.timingSamples
    )
    this.dispatchAt = undefined
  }

  public cancel(reason?: 'seal') {
    if (reason === 'seal' && this.running && !this.running.signal.aborted) this.recordDuration(true)
    this.cadence = undefined
    this.pendingSeal = undefined
    this.queued = undefined
    this.running?.controller.abort()
  }

  public async stop() {
    this.cancel()
    await this.running?.result
    if (!this.timingKey || !this.timingChanged) return
    this.timingChanged = false
    try {
      await this.context.append({
        kind: 'audit',
        title: 'context-maintenance:timing',
        body: JSON.stringify({ key: this.timingKey, samples: this.durations }),
        sources: [],
      })
    } catch (error) {
      Log.tag('ActRuntime').debug('未保存历史整理耗时，保留本次任务结果', error)
    }
  }

  private async key(candidate: Omit<PreparedHistory, 'key' | 'digest'>) {
    // 重开时跟随主模型的工厂可能尚未调用。必须同时匹配原驱动身份和宿主路由，不能为封段阻塞解析。
    return sha256Hex(
      JSON.stringify([
        this.id,
        this.model?.id ?? this.workModel,
        this.route,
        this.instructions,
        candidate,
      ])
    )
  }

  /** 只从已接纳的冻结条目取正文。切点外、授权前和纯引用材料均不可读。 */
  private async prepare(
    history: RecentContextApi,
    status: ModelContextStatus,
    frame: ActFrameSegment,
    signal: AbortSignal,
    forecast: HistoryForecast,
    work: Optional<ReturnType<typeof historyWork>>,
    turn: number,
    window:
      | { through: number }
      | { ratio: number; runway: number; timing: HistorySchedule['timing']; lead: boolean }
  ) {
    const background = 'through' in window ? undefined : window
    const segment = await history.segment(signal)
    if (!segment || segment.id !== frame.id || segment.revision !== frame.revision) return
    const reset = await history.currentBoundary(signal)
    const state = await this.storage.selectSnapshot(this.id, [
      {
        title: this.apply ? 'context-maintenance:prepared' : 'context-maintenance:shadow',
        latest: true,
      },
      { title: 'context-maintenance:deferred', latest: true },
      { title: 'context-maintenance:budget', latest: true },
      { title: 'context-maintenance:capacity', latest: true },
      { titlePrefix: 'context:fault:' + segment.id + ':', last: ActRuntimeTuning.recentFaults },
    ])
    const task = state?.metadata.task
    const goal = task?.goals.at(-1)
    if (!task?.id || !goal || segment.from < reset) return
    const trigger: HistorySchedule['trigger'] = !background
      ? 'boundary'
      : (frame.faults ?? 0) >= HistoryTuning.faults
        ? 'faults'
        : (status.runway?.turns ?? Infinity) <= background.runway
          ? 'runway'
          : status.inputTokens >= status.inputLimit * background.ratio &&
              status.runway?.growthPerTurn
            ? 'occupancy'
            : background.lead &&
                (!task.plan ||
                  (work?.taskId === task.id && work.planKey === scriptOutputs.hash(task.plan)))
              ? 'latency'
              : 'boundary'
    // 目标变更本身不消耗模型。状态变化导致提前量失效时也继续沿用当前窗口。
    if (background && trigger === 'boundary') return
    const timing = background?.timing
    const through =
      'through' in window ? window.through : await history.cut(segment, this.keep, signal)
    if (isUndefined(through)) return
    const seen = (reason: string) =>
      state?.records.some(
        (r) =>
          r.title === 'context-maintenance:' + reason && r.sequence > (task.startedSequence ?? 0)
      )
    const reason = historyTiming(
      task,
      task.goals.length > segment.goals || task.capsule.nextObjective !== segment.objective
        ? undefined
        : work,
      { ...forecast, cacheRatio: forecast.cacheRatio ?? null, trigger, timing },
      this.serial || this.fixedRunway,
      Boolean(seen('deferred'))
    )
    const schedule: HistorySchedule = {
      segment: segment.id,
      revision: segment.revision,
      from: segment.from,
      turn,
      inputTokens: status.inputTokens,
      inputLimit: status.inputLimit,
      growth: status.runway?.growthPerTurn ?? null,
      runway: status.runway?.turns ?? null,
      ...forecast,
      timing,
      cacheRatio: forecast.cacheRatio ?? null,
      trigger,
      reason,
      steps: task.plan?.steps.length ?? 0,
      remainingSteps: task.plan?.steps.filter((s) => s.status !== 'done').length ?? 0,
    }
    const skip = async (outcome: 'deferred' | 'budget' | 'capacity') => {
      if (seen(outcome)) return
      signal.throwIfAborted()
      await this.context.append(
        {
          kind: 'audit',
          title: 'context-maintenance:' + outcome,
          body: JSON.stringify({ task: task.id, schedule }),
          sources: [goal],
        },
        signal
      )
    }
    if (
      !this.serial &&
      trigger !== 'faults' &&
      historyWindow(status, forecast, timing, this.fixedRunway) === 'late'
    )
      return skip('deferred')
    const limits = this.config?.limits
    const availableCalls =
      (limits?.modelCalls ?? Infinity) - task.usage.mainCalls - task.usage.contextCalls - 1
    const maxCalls = Math.min(
      availableCalls,
      this.serial || this.tools.canContinueHistory ? this.policy.maxCallsPerJob : 1
    )
    if (
      maxCalls < 1 ||
      (task.usage.budgetTokens ?? 0) +
        this.policy.maxTokensPerJob +
        status.inputTokens +
        status.outputReserve >
        (limits?.modelTokens ?? Infinity)
    )
      return skip('budget')
    if (!this.serial && !this.tools.canStartHistory) return skip('capacity')
    if (!this.model && typeof this.selection === 'function') {
      const resolved = await waitWithSignal(this.selection(signal), signal).catch((error) => {
        this.last = this.accepted
        throw error
      })
      signal.throwIfAborted()
      if (!resolved.nativeTools) {
        this.last = this.accepted
        return
      }
      this.model = resolved
    }
    if (!this.model) return
    const stored = state?.records.findLast(
      (r) =>
        r.title === (this.apply ? 'context-maintenance:prepared' : 'context-maintenance:shadow')
    )
    const faults =
      state?.records
        .filter((r) => r.title.startsWith('context:fault:'))
        .map((r) => r.sources[0]?.id) ?? []
    const frequent = new Set(
      faults.filter((id) => faults.filter((ref) => ref === id).length >= HistoryTuning.faults)
    )
    const previous: Optional<PreparedHistory> = stored
      ? JSON.parse((await this.storage.get(this.id, stored.objectId))!)
      : undefined
    const entries = segment.entries.filter(
      (item) => item.sequence > segment.from && item.sequence <= through
    )
    const base = {
      task: task.id,
      goal: goal.id,
      reset,
      segment: segment.id,
      revision: segment.revision,
      from: segment.from,
      planKey: task.plan ? scriptOutputs.hash(task.plan) : undefined,
    }
    const reusable =
      previous &&
      previous.key ===
        (await this.key({ ...base, planKey: previous.planKey, sources: previous.sources })) &&
      previous.sources.every((s) =>
        entries.some(
          (e) => e.ref === s.ref && e.sequence === s.sequence && e.objectId === s.objectId
        )
      )
    if (trigger === 'latency' && reusable) return
    const after = reusable ? previous.digest.through : segment.from
    const fresh = entries.filter((item) => item.sequence > after)
    // 串行整理只有一次机会。为工作树依赖、反复召回和区间开头的记录留位，其余取最近回执。
    const count = this.serial ? HistoryTuning.serialEntries : HistoryTuning.entries
    const important = new Set(this.serial && work?.taskId === task.id ? work.results.values() : [])
    const opening = this.serial ? (fresh[Math.floor(count / 8) - 1]?.sequence ?? 0) : 0
    const priority = (entry: ContextSegment['entries'][number]) =>
      frequent.has(entry.ref) ||
      important.has(entry.ref) ||
      (this.serial && entry.outputProofs?.length)
        ? 2
        : entry.sequence <= opening
          ? 1
          : 0
    const batch = fresh
      .sort((a, b) => priority(a) - priority(b))
      .slice(-count)
      .sort((a, b) => a.sequence - b.sequence)
    if (isEmpty(batch)) return
    const texts = new Map<string, string>()
    for (const entry of batch) {
      signal.throwIfAborted()
      const body = await this.storage.get(this.id, entry.objectId)
      if (!body) continue
      // 去掉冻结记录的宿主元数据，执行结果只交付输出部分。
      const text =
        entry.role === 'assistant'
          ? responseProseText(
              entry.representation === 'excerpt' ? body.slice(body.indexOf('\n') + 1) : body
            )
          : historyResultText(this.id, entry, body)
      if (text) texts.set(entry.ref, text)
    }
    const sources = batch
      .filter((e) => texts.has(e.ref))
      .map(({ ref, sequence, objectId }) => ({ ref, sequence, objectId }))
    if (isEmpty(sources)) return
    // 只推迟当前机会。下一次接纳时重新检查所有条件，不创建计时器或占用模型预算。
    if (this.defer && reason === 'final-step' && turn === this.accepted) return skip('deferred')
    const prior = reusable ? previous.digest : undefined
    const deps = {
      ...base,
      sources: [...(reusable ? previous.sources : []), ...sources].slice(-count),
    }
    const key = await this.key(deps)
    const goalText = await goalExcerpt(this.context, goal, HistoryTuning.entryChars)
    const original = task.goals[0]
    const initialGoal =
      this.serial && original && original.id !== goal.id && (task.startedSequence ?? 0) >= reset
        ? await goalExcerpt(this.context, original, HistoryTuning.entryChars)
        : undefined
    signal.throwIfAborted()
    const id = 'context:' + crypto.randomUUID()
    this.last = this.accepted
    const activity = await this.tools.begin(
      id,
      this.id,
      'context',
      this.serial ? 'parent' : this.policy.timeoutMs,
      signal,
      status.inputTokens + status.outputReserve
    )
    const driver = new BudgetedModelDriver({
      model: this.model,
      parent: activity.budget,
      signal: activity.signal,
    })
    try {
      const model = this.tools.model(id, driver, this.serial ? 'serial' : 'background')
      const records = sources.map(({ ref, sequence }) => ({
        ref: { sessionId: this.id, id: ref },
        sequence,
        kind: batch.find((e) => e.ref === ref)!.role === 'user' ? 'result' : 'assistant',
        chars: texts.get(ref)!.length,
        frequentlyRecalled: frequent.has(ref) || undefined,
      }))
      const validate = async () => {
        activity.signal.throwIfAborted()
        const current = await history.segment(activity.signal)
        const latest = await this.storage.loadMetadata(this.id)
        if (
          current?.id !== segment.id ||
          current.revision !== segment.revision ||
          latest?.task?.id !== task.id ||
          latest?.task?.goals.at(-1)?.id !== goal.id ||
          reset !== (await history.currentBoundary(activity.signal))
        )
          throw new AppError('STALE_VIEW', '后台整理期间任务或材料授权已变化')
      }
      const steps = reviewSteps(
        task.plan,
        work,
        new Set(records.filter((r) => r.kind === 'result').map((r) => r.ref.id))
      )
      const digest = await this.exchange(
        id,
        model,
        activity.signal,
        texts,
        records,
        initialGoal ? { initial: initialGoal, latest: goalText } : goalText,
        prior?.narrative.summary.slice(0, ActRuntimeTuning.volumeDigestChars),
        through,
        reset,
        maxCalls,
        schedule,
        steps.length ? { steps, collaboration: work?.collaboration } : undefined,
        validate
      )
      activity.signal.throwIfAborted()
      if (!digest) {
        await skip('budget')
        return
      }
      await validate()
      const earlier =
        prior && prior.narrative.evidence.every((ref) => deps.sources.some((s) => s.ref === ref.id))
          ? {
              through: prior.through,
              summary: prior.narrative.summary.slice(0, ActRuntimeTuning.volumeDigestChars),
              evidence: prior.narrative.evidence,
            }
          : undefined
      const candidate: PreparedHistory = {
        ...deps,
        key,
        digest: {
          ...digest,
          earlier,
          activities: [...(earlier ? (prior?.activities?.slice(-1) ?? []) : []), id],
        },
      }
      this.backoff = 1
      await this.context.append(
        {
          kind: 'audit',
          title: this.apply ? 'context-maintenance:prepared' : 'context-maintenance:shadow',
          body: JSON.stringify(candidate),
          sources: digest.narrative.evidence,
        },
        activity.signal
      )
      if (!this.serial) this.recordDuration(false)
    } finally {
      try {
        await driver.close()
      } finally {
        await activity.close()
      }
    }
  }

  /** 在自然封段的一致快照中复核身份，允许同段追加。 */
  public async candidate(
    state: ContextState,
    from: number,
    through: number,
    reset: number,
    reject?: HistoryDeclined
  ) {
    if (
      !this.apply ||
      (!this.model && !(this.route && this.workModel && typeof this.selection === 'function'))
    )
      return
    const stored = state.records.findLast(
      (r) => r.title === 'context-maintenance:prepared' && r.sequence > reset
    )
    const head = state.records.findLast((r) => r.title === 'context:segment' && r.sequence > reset)
    if (!stored || !head) return
    const raw = await this.storage.get(this.id, stored.objectId)
    const current = await this.storage.get(this.id, head.objectId)
    if (!raw || !current) return
    const segment: ContextSegment = JSON.parse(current)
    const { key, digest: original, ...base }: PreparedHistory = JSON.parse(raw)
    const digest =
      original.suggestedChecks &&
      (!state.task?.plan || base.planKey !== scriptOutputs.hash(state.task.plan))
        ? { ...original, suggestedChecks: undefined }
        : original
    if (base.task !== state.task?.id || base.from !== from) return
    const decline = (reason: NonNullable<ContextVolume['historyRejection']>['reason']) => {
      const activityId = digest.activities?.at(-1)
      if (activityId) reject?.({ activityId, reason })
      return undefined
    }
    if (
      base.goal !== state.task.goals.at(-1)?.id ||
      base.reset !== reset ||
      segment.id !== base.segment ||
      segment.revision !== base.revision ||
      digest.through > through ||
      digest.through <= from ||
      key !== (await this.key(base))
    )
      return decline('stale')
    const frozen = new Map(segment.entries.map((e) => [e.ref, e]))
    let chars = 0
    for (const source of base.sources) {
      const entry = frozen.get(source.ref)
      if (
        !entry ||
        entry.sequence !== source.sequence ||
        entry.sequence <= from ||
        entry.sequence > digest.through ||
        entry.objectId !== source.objectId
      )
        return decline('invalid-evidence')
      chars += entry.chars
    }
    // 以实际冻结正文作保守的字符检查，短历史不引入比来源更长的叙事。
    if (JSON.stringify(digest).length >= chars) return decline('not-shorter')
    return digest
  }

  /** 每轮至多一次受限补读或一次提交，提交合同直接取自生成的卷叙事。 */
  private async exchange(
    id: string,
    model: ModelDriver,
    signal: AbortSignal,
    texts: Map<string, string>,
    records: readonly { ref: ContextRef; sequence: number; kind: string; chars: number }[],
    goal: string | { initial: string; latest: string },
    previousSummary: Optional<string>,
    through: number,
    reset: number,
    maxCalls: number,
    schedule: HistorySchedule,
    work: Optional<{
      steps: ReviewStep[]
      collaboration: ReturnType<typeof historyWork>['collaboration']
    }>,
    validate: () => Promise<void>
  ) {
    const context = createContextRuntime({ sessionId: id, storage: this.storage })
    const compiler = createProviderRequestCompiler()
    const operations = VelarContextMaterialsModule.operations
    const schemas = {
      read: contextMaterialInput(operations.read.input),
      submit: historyNarrativeInput(operations.submit.input, !!work),
    }
    const cacheKey = (
      await sha256Hex(JSON.stringify(['history', this.id, reset, model.id, this.instructions]))
    ).slice(0, 32)
    let remaining = this.policy.maxTokensPerJob
    let outputLimit = Math.min(
      this.serial ? HistoryTuning.serialOutputTokens : HistoryTuning.outputTokens,
      model.limits.outputTokens
    )
    const agent = createAuxiliaryAgent(model, signal)
    let size = Math.min(
      HistoryTuning.entryChars,
      Math.floor(
        (this.serial ? HistoryTuning.serialSourceChars : HistoryTuning.sourceChars) / records.length
      )
    )
    for (let turn = 1; turn <= maxCalls; turn++) {
      const final = turn === maxCalls || records.every((r) => r.chars <= size)
      // 工具定义是供应商前缀的一部分。补读中的最后一轮只在动态尾部收口，接收侧仍拒绝 read。
      const names: ('submit' | 'read')[] =
        final && !agent.history.length ? ['submit'] : ['submit', 'read']
      const text = JSON.stringify(
        isEmpty(agent.history)
          ? {
              goal,
              previousSummary,
              work,
              through,
              final,
              records: records.map((r) => ({ ...r, text: texts.get(r.ref.id)!.slice(0, size) })),
            }
          : { final }
      )
      const compiled = await waitWithSignal(
        compiler.compileModelTurn(
          {
            instructions: this.instructions,
            promptLanguage: this.language,
            cacheKey,
            mode: 'maintenance',
            background: 'history',
            history: agent.history,
            materials: [{ ref: id, origin: 'context-maintenance', text, totalChars: text.length }],
            compiledPrompt: text,
            response: {
              type: 'tools',
              tools: names.map((name) => ({
                name,
                description:
                  name === 'submit'
                    ? prompt(
                        this.language,
                        work ? 'maintenance.history-review' : 'maintenance.history-submit'
                      )
                    : operations.read.summary,
                schema: schemas[name],
              })),
            },
            outputTokens: outputLimit,
          },
          model,
          VelarosRunLimits.safetyTokens
        ),
        signal
      )
      const tokens = compiled.estimate.tokens + compiled.request.outputTokens
      // 小窗口或自定义作业预算优先缩减输出预留，不挤掉原来能容纳的输入。
      if (
        (!compiled.okToSend || tokens > remaining) &&
        outputLimit > HistoryTuning.compactOutputTokens
      ) {
        outputLimit = HistoryTuning.compactOutputTokens
        turn--
        continue
      }
      if (
        !compiled.okToSend ||
        tokens > remaining ||
        (isEmpty(agent.history) &&
          compiled.estimate.tokens >
            (this.serial ? HistoryTuning.serialInputTokens : HistoryTuning.inputTokens))
      ) {
        if (!isEmpty(agent.history)) throw new AppError('LIMIT', '后台整理超出预算')
        if (size <= 1 || compiled.request.outputTokens >= remaining) return
        // 先让出非必需的工作树建议空间，保留原本可用的历史节选。
        if (work) {
          work = undefined
          schemas.submit = historyNarrativeInput(operations.submit.input)
        } else size = Math.floor(size / 2)
        turn--
        continue
      }
      await validate()
      const requestId = crypto.randomUUID()
      const audit = await context.append(
        {
          kind: 'audit',
          title: 'model-request',
          body: JSON.stringify({
            runId: id,
            turn,
            automatic: true,
            historySchedule: schedule,
            requestAudit: compiled.requestAudit,
            budgetRequest: { requestId },
            prompts: {
              language: this.language ?? 'en',
              active: [
                'maintenance.automatic',
                work ? 'maintenance.history-review' : 'maintenance.history-submit',
              ],
            },
          }),
          sources: [],
        },
        signal
      )
      const start = performance.now()
      let usage: Optional<Extract<ModelTurnDelta, { type: 'usage' }>>
      let finish: Optional<Extract<ModelTurnDelta, { type: 'finish' }>>
      const calls: ModelToolCall[] = []
      let accepted = false
      let dispatched = false
      let overflow = false
      let continuation: ModelContinuation | undefined
      let failure: Optional<{ code: string; message: string }>
      try {
        for await (const part of model.stream(
          {
            ...compiled.request,
            budgetRequestId: requestId,
            backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
          },
          signal,
          async () => {
            await validate()
            signal.throwIfAborted()
            this.dispatchAt ??= performance.now()
            dispatched = true
          }
        )) {
          if (part.type === 'usage') usage = part
          else if (finish || part.type === 'error' || part.type === 'output')
            throw new AppError('PROTOCOL', '后台整理模型响应无效')
          else if (part.type === 'continuation') continuation = part.value
          else if (part.type === 'tool-call') {
            // 超限后不执行任何调用，仍在原超时内收取流尾用量。
            if (calls.length >= HistoryTuning.reads) overflow = true
            else calls.push(part.value)
          } else if (part.type === 'finish') finish = part
        }
        signal.throwIfAborted()
        if (overflow) throw new AppError('LIMIT', '后台整理调用过多')
        remaining -= usage ? usage.inputTokens + usage.outputTokens : tokens
        if (
          finish?.reason !== 'stop' ||
          !calls.length ||
          remaining < 0 ||
          new Set(calls.map((c) => c.id)).size !== calls.length
        )
          throw new AppError('PROTOCOL', '后台整理需要完整的材料响应')
        const results: ModelToolResult[] = []
        for (const call of calls) {
          const name = call.name as 'read' | 'submit'
          if (!call.id || !names.includes(name) || (final && name === 'read'))
            throw new AppError('PROTOCOL', '不支持的后台整理操作')
          const input = modelRequestEncoder.output(
            { type: 'json', name, description: '', schema: schemas[name] },
            call.input
          )
          const visible = (ref: ContextRef) => ref.sessionId === this.id && texts.has(ref.id)
          if (name === 'submit') {
            const { suggestedChecks: proposed, ...narrative } = input as VolumeNarrative & {
              suggestedChecks?: WorkSuggestion[]
            }
            if (
              calls.length !== 1 ||
              !narrative.summary.trim() ||
              JSON.stringify(narrative).length > HistoryTuning.resultChars ||
              !narrative.evidence.length ||
              !narrative.evidence.every(visible)
            )
              throw new AppError('VALIDATION', '后台摘要缺少可见证据或超过上限')
            const excerpts = narrative.evidence
              .filter((ref) => records.some((r) => r.kind === 'result' && r.ref.id === ref.id))
              .slice(0, this.serial ? HistoryTuning.serialExcerpts : 1)
              .map((ref) => ({
                ref,
                text: texts.get(ref.id)!.slice(0, Math.min(size, HistoryTuning.recallChars)),
              }))
            const suggestedChecks = supportedChecks(
              work?.steps ?? [],
              new Set(
                narrative.evidence
                  .filter((ref) => records.some((r) => r.kind === 'result' && r.ref.id === ref.id))
                  .map((ref) => ref.id)
              ),
              proposed
            )
            accepted = true
            return {
              through,
              narrative,
              excerpts,
              suggestedChecks:
                JSON.stringify({ narrative, suggestedChecks }).length <= HistoryTuning.resultChars
                  ? suggestedChecks
                  : undefined,
            }
          }
          const {
            ref,
            offset = 0,
            limit = HistoryTuning.readChars,
          } = input as ContextMaterialsReadInput
          if (
            !visible(ref) ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            !Number.isSafeInteger(limit) ||
            limit <= 0
          )
            throw new AppError('PERMISSION', '后台补读超出材料范围')
          const page = texts
            .get(ref.id)!
            .slice(offset, offset + Math.min(HistoryTuning.readChars, limit))
          results.push({ id: call.id, name, output: { ref, offset, text: page } })
        }
        agent.append(compiled.request, {
          role: 'assistant',
          content: '',
          toolExchange: { text: '', calls, results },
          continuation,
        })
        accepted = true
      } catch (error) {
        // 只存分类和固定说明，避免把模型输出或原始异常复制到审计记录。
        failure = signal.aborted
          ? { code: 'CANCELLED', message: 'Context preparation cancelled.' }
          : finish?.reason === 'length'
            ? {
                code: 'OUTPUT_LIMIT',
                message: `Context summary truncated at the output limit (${compiled.request.outputTokens} tokens).`,
              }
            : overflow
              ? { code: 'LIMIT', message: 'Too many context reads.' }
              : {
                  code: error instanceof AppError ? error.code : 'UNAVAILABLE',
                  message: 'Context preparation failed before a valid submission.',
                }
        throw error
      } finally {
        await context.append({
          kind: 'audit',
          title: 'model-response',
          sources: [audit.ref],
          body: JSON.stringify({
            runId: id,
            turnId: audit.ref.id,
            status: accepted ? 'accepted' : 'rejected',
            error: failure,
            dispatched,
            history: {
              mode: this.apply ? 'apply' : 'shadow',
              readOffered: !final,
              outcome: accepted
                ? calls[0].name
                : signal.aborted
                  ? 'cancelled'
                  : overflow
                    ? 'call-limit'
                    : 'rejected',
            },
            // 只记录收据，影子候选和补读材料不再复制进另一份原文。
            responseOmitted: true,
            usage,
            finish,
            timing: { modelMs: performance.now() - start, firstTextMs: null },
          }),
        })
      }
    }
    throw new AppError('LIMIT', '后台整理未交付')
  }
}
