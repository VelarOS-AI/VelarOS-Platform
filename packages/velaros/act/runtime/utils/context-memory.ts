import type { ContextContent, ContextFeedback, ContextRef, ContextState } from '@velaros-ai/context'
import type { ContextRecord } from '@velaros-ai/context'
import {
  isArray,
  isEmpty,
  isNumber,
  isPlainObject,
  isString,
  isTrue,
  toNullable,
} from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModelDynamicInput, ModelHistoryMessage } from '@velaros-ai/kernel'
import type { ScriptOutputFormat } from '@velaros-ai/script'
import { scriptOutputs } from '@velaros-ai/script'

import { ObservationLimits } from '../contract/constants.js'
import type { ContextMemoryPolicy, MemoryFrameDisplay, MemoryFrameResult } from '../types/memory.js'
import type { SegmentFeedback, SegmentHistory, SegmentOutputProof } from '../types/segment.js'

import { decisionStateProjection } from './decision-state.js'
import { inventoryForFrame } from './inventory.js'
import { nodeFrameState, nodeGoalState } from './node-context.js'
import { prompt } from './prompts.generated.js'
import { ActRuntimeTuning } from './tuning.js'

/** 固定宿主分区配置并验证所有配额，防止 NaN 或超额正文绕过预算。 */
export function memoryPolicy(input: ContextMemoryPolicy = {}): Required<ContextMemoryPolicy> {
  const result = {
    recentRecords: 8,
    workspaceShare: 0.2,
    recentShare: 0.2,
    stateDetails: 'budgeted' as const,
    ...input,
  }
  if (
    !Number.isSafeInteger(result.recentRecords) ||
    result.recentRecords < 0 ||
    result.recentRecords > 64 ||
    !Number.isFinite(result.workspaceShare) ||
    result.workspaceShare < 0.05 ||
    result.workspaceShare > 0.5 ||
    !Number.isFinite(result.recentShare) ||
    result.recentShare < 0 ||
    result.recentShare > 0.5 ||
    result.workspaceShare + result.recentShare > 0.8 ||
    !['budgeted', 'full'].includes(result.stateDetails)
  )
    throw new AppError('VALIDATION', '上下文分区配置无效')
  return Object.freeze(result)
}

/**
 * 封段时按上一段的缺页调整笔记份额：笔记缺页多就提高，执行结果缺页多而笔记没有就降低，
 * 两边都没有缺页就向宿主配置回落一步；始终在分区配置的合法范围内。
 */
export function adjustedWorkspaceShare(
  share: number,
  faults: { readonly workspace: number; readonly results: number },
  policy: Required<ContextMemoryPolicy>
): number {
  const step = ActRuntimeTuning.shareStep
  const next =
    faults.workspace >= ActRuntimeTuning.shareFaults && faults.workspace >= faults.results
      ? share + step
      : faults.results >= ActRuntimeTuning.shareFaults && faults.workspace === 0
        ? share - step
        : faults.workspace + faults.results === 0
          ? share +
            Math.sign(policy.workspaceShare - share) *
              Math.min(step, Math.abs(policy.workspaceShare - share))
          : share
  const ceiling = Math.min(0.5, 0.8 - policy.recentShare)
  return Math.round(Math.min(ceiling, Math.max(0.05, next)) * 100) / 100
}

/** 新文本投影按计量结果直接交付；旧 JSON 材料继续展开原来的块正文。 */
export function memoryOutput(text: string, format: ScriptOutputFormat = 'json'): string {
  if (format === 'text') return text
  const { blocks, ...metadata } = JSON.parse(text)
  return [
    JSON.stringify(metadata),
    ...blocks.flatMap((block: { text?: string }) => {
      const { text, ...metadata } = block
      return [JSON.stringify(metadata), ...(text ? [text] : [])]
    }),
  ].join('\n')
}

/** 同类已确认操作按次数和首尾回执展示，完整决策数据仍保留在调用日志。 */
export function memoryReadGroups(
  items: ReadonlyArray<Record<string, unknown>>,
  keys: readonly string[],
  id: string,
  minCount: number = ActRuntimeTuning.receiptGroupCount
): ReadonlyArray<Record<string, unknown>> {
  const fields = new Set([...keys, id, 'executionId'])
  const eligible = (item: Record<string, unknown>) =>
    item.outcome === 'succeeded' &&
    (item.effect === 'none' || item.effect === 'committed') &&
    isString(item[id]) &&
    Object.keys(item).every((key) => fields.has(key))
  const groups = new Map<string, Array<Record<string, unknown>>>()
  for (const item of items) {
    if (!eligible(item)) continue
    const key = JSON.stringify(keys.map((key) => item[key]))
    const group = groups.get(key) ?? []
    group.push(item)
    groups.set(key, group)
  }
  const summaries = new Map<string, Record<string, unknown>>()
  for (const [key, group] of groups) {
    if (group.length < minCount || new Set(group.map((item) => item[id])).size !== group.length)
      continue
    const summary = {
      ...Object.fromEntries(keys.map((key) => [key, group[0][key]])),
      representation: 'grouped-receipts',
      count: group.length,
      firstId: group[0][id],
      lastId: group.at(-1)![id],
    }
    if (JSON.stringify(summary).length < JSON.stringify(group).length) summaries.set(key, summary)
  }
  const emitted = new Set<string>()
  return items.flatMap((item) => {
    if (!eligible(item)) return [item]
    const key = JSON.stringify(keys.map((key) => item[key]))
    const summary = summaries.get(key)
    if (!summary) return [item]
    if (emitted.has(key)) return []
    emitted.add(key)
    return [summary]
  })
}

/** 连续成功作业按执行身份映射结果引用；只复用明确在历史里的正文，保留每个身份与顺序。 */
export function memoryJobGroups(
  jobs: ReadonlyArray<Record<string, unknown>>,
  history: ReadonlySet<string>,
  promptLanguage?: 'en' | 'zh'
): ReadonlyArray<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = []
  const pending: Array<Record<string, unknown>> = []
  const flush = () => {
    if (isEmpty(pending)) return
    const ids = pending.map((job) => String(job.executionId))
    const summary = {
      representation: 'completed-jobs',
      status: 'succeeded',
      results: Object.fromEntries(pending.map((job) => [String(job.executionId), job.resultRef])),
    }
    if (
      pending.length > 1 &&
      new Set(ids).size === pending.length &&
      Object.keys(summary.results).every((id, index) => id === ids[index]) &&
      JSON.stringify(summary).length + prompt(promptLanguage, 'context.jobs.completed').length + 1 <
        JSON.stringify(pending).length
    )
      result.push(summary)
    else result.push(...pending)
    pending.length = 0
  }
  for (const job of jobs) {
    if (
      job.status === 'succeeded' &&
      isString(job.executionId) &&
      !isEmpty(job.executionId) &&
      isString(job.resultRef) &&
      history.has(job.resultRef) &&
      Object.keys(job).length === 3 &&
      Object.keys(job).every((key) => ['executionId', 'status', 'resultRef'].includes(key))
    )
      pending.push(job)
    else {
      flush()
      result.push(job)
    }
  }
  flush()
  return result
}

/** 诊断正文的交付指纹；状态或效果变化时旧历史不能代替当前完整反馈。 */
export function memoryFeedbackKey(item: ContextFeedback): string {
  return scriptOutputs.hash([
    item.id,
    item.executionId,
    item.operation,
    item.outcome,
    item.effect,
    toNullable(item.code),
    toNullable(item.detail),
  ])
}

/** 在已有结果正文余量内附加完整诊断；容纳不了的条目继续由当前帧交付。 */
export function memoryFeedbackHistory(
  original: string,
  items: readonly ContextFeedback[],
  maxChars: number,
  promptLanguage?: 'en' | 'zh'
): { content: string; feedback: readonly SegmentFeedback[] } {
  let content = original
  const feedback: SegmentFeedback[] = []
  for (const item of items) {
    if (!item.detail || item.outcome === 'unknown' || item.effect === 'unknown') continue
    const { detail, ...metadata } = item
    const addition = [
      '',
      prompt(promptLanguage, 'context.history.receipt'),
      JSON.stringify(metadata),
      detail,
    ].join('\n')
    if (content.length + addition.length > maxChars) continue
    content += addition
    feedback.push({ id: item.id, fingerprint: memoryFeedbackKey(item) })
  }
  return { content, feedback }
}

/** 已成功提交的同类回执按次数展示；失败、部分提交和未知效果逐条保留。 */
export function memoryCommittedGroups(
  items: ReadonlyArray<Record<string, unknown>>,
  minCount: number = ActRuntimeTuning.receiptGroupCount
): ReadonlyArray<Record<string, unknown>> {
  const committed = (item: Record<string, unknown>) =>
    item.outcome === 'succeeded' && item.effect === 'committed'
  const grouped = memoryReadGroups(
    items.filter(committed),
    ['operation', 'outcome', 'effect'],
    'id',
    minCount
  )
  const kept = new Set(grouped)
  const original = new Set(items)
  const summaries = new Map(
    grouped.filter((item) => !original.has(item)).map((item) => [item.firstId, item])
  )
  return items.flatMap((item) =>
    !committed(item) || kept.has(item)
      ? [item]
      : summaries.has(item.id)
        ? [summaries.get(item.id)!]
        : []
  )
}

/** 用户输入按原始序号与响应、回执合并；段底座跟在开头的用户输入之后，使封段保留这些原文的前缀。 */
export function memoryTaskHistory(
  goals: readonly ContextContent[],
  history: SegmentHistory,
  base: string,
  promptLanguage?: 'en' | 'zh'
): readonly ModelHistoryMessage[] {
  const ordered = [
    ...history.messages.map((message, index) => ({
      sequence: history.items[index]!.sequence,
      input: false,
      message,
    })),
    ...goals.map(({ record, text, totalChars, offset }) => ({
      sequence: record.sequence,
      input: true,
      message: {
        role: 'user' as const,
        content: [
          prompt(promptLanguage, 'context.history.input'),
          // 召回使用记录引用。底层对象身份保留在存储和审计帧，不在每轮用户消息里重复。
          JSON.stringify({
            record: {
              ref: record.ref,
              sequence: record.sequence,
              createdAt: record.createdAt,
              title: record.title || undefined,
              sources: record.sources?.length ? record.sources : undefined,
            },
            totalChars,
            offset,
            shownChars: text.length,
          }),
          text,
        ].join('\n'),
        cacheBreakpoint: true,
      },
    })),
  ].sort((a, b) => a.sequence - b.sequence)
  const first = ordered.findIndex((item) => !item.input)
  const boundary = first < 0 ? ordered.length : first
  return [
    ...ordered.slice(0, boundary).map((item) => item.message),
    { role: 'user', content: base, cacheBreakpoint: true },
    ...ordered.slice(boundary).map((item) => item.message),
  ]
}

/** 当前状态按快照呈现；已完整保留的 Node 任务状态不变时复用最近快照。 */
export function memoryPrompt(
  body: string,
  previous?: string,
  promptLanguage?: 'en' | 'zh'
): string {
  const current = frameDisplay(body, promptLanguage)
  const before = isString(previous) ? frameDisplay(previous, promptLanguage) : undefined
  const { task, workspace, notes, recent, notices, status } = current
  const runtime: Record<string, unknown> = {
    ...current.runtime,
    mandatory: (current.runtime.mandatory as ReadonlyArray<Record<string, unknown>>).map((item) => {
      const old = (
        before?.runtime.mandatory as ReadonlyArray<Record<string, unknown>> | undefined
      )?.find((candidate) => candidate.id === item.id && candidate.executionId === item.executionId)
      if (!item.detail || !old || !same(item.detail, old.detail)) return item
      const { detail: _detail, ...metadata } = item
      return { ...metadata, detailInEarlierFrame: true }
    }),
  }
  if (current.runtime.modelTool)
    runtime.modelTool = maintenanceMaterialDisplay(
      current.runtime.modelTool,
      before?.runtime.modelTool
    )
  const memoryStatus = {
    ...status,
    maintenance: maintenanceDisplay(status.maintenance, before?.status.maintenance),
  }
  const node =
    current.presentation === 'node'
      ? nodeFrameState({ ...current, runtime, status: memoryStatus }, before)
      : null
  // 只合并唯一引用的未变条目。重复引用需逐项保留顺序和对应关系。
  const shownResults = recent.results.map((item) => item.ref)
  const unchanged =
    node && before?.presentation === 'node' && new Set(shownResults).size === shownResults.length
      ? recent.results.filter((item) =>
          same(
            item,
            before.recent.results.find((candidate) => candidate.ref === item.ref)
          )
        )
      : []
  const grouped = unchanged.length > 1
  const taskLines = [
    node
      ? prompt(promptLanguage, 'context.frame.node-task')
      : prompt(promptLanguage, 'context.frame.task'),
    JSON.stringify(task),
  ]
  const unchangedTask = prompt(promptLanguage, 'context.frame.task-reused')
  const reuseTask =
    node &&
    before?.presentation === 'node' &&
    same(task, before.task) &&
    unchangedTask.length * 2 < taskLines.join('\n').length
  return [
    node
      ? prompt(promptLanguage, 'context.frame.node-state')
      : prompt(promptLanguage, 'context.frame.state'),
    ...(reuseTask ? [unchangedTask] : taskLines),
    ...(!node || node.workspaceVisible
      ? [
          node ? 'workspace：' : prompt(promptLanguage, 'context.frame.workspace'),
          JSON.stringify({ ...workspace, shownNotes: noteIdentities(notes) }),
        ]
      : []),
    ...notes.flatMap((note) => {
      const old = before?.notes.find(
        (candidate) =>
          candidate.key === note.key &&
          candidate.revision === note.revision &&
          same(candidate.ref, note.ref)
      )
      if (
        !note.text ||
        !old ||
        old.text !== note.text ||
        !displayHasBody(note) ||
        !displayHasBody(old)
      )
        return noteLines(note)
      const { text: _text, ...metadata } = note
      return [JSON.stringify({ ...metadata, bodyInEarlierFrame: true })]
    }),
    ...(!node || !isEmpty(recent.results)
      ? [
          node
            ? prompt(promptLanguage, 'context.frame.node-recent')
            : prompt(promptLanguage, 'context.frame.recent'),
          JSON.stringify({
            historyState: recent.historyState,
            shownResults,
            unchangedInEarlierFrame: grouped ? unchanged.map((item) => item.ref) : undefined,
          }),
        ]
      : []),
    ...recent.results.flatMap((item) => {
      if (grouped && unchanged.includes(item)) return []
      if (!before || resultBodyChanged(item, before.recent.results))
        return resultLines(item, promptLanguage)
      const old = before.recent.results.find((candidate) => candidate.ref === item.ref)!
      // 只有完整展示对象相同才折叠，租约、范围、正文交付状态变化仍逐项发送；有序引用表保留移除与重复。
      if (node && same(item, old))
        return [JSON.stringify({ ref: item.ref, unchangedInEarlierFrame: true })]
      const { text: _text, source: _source, ...metadata } = item
      return [
        JSON.stringify({
          ...metadata,
          bodyInEarlierFrame: Boolean(item.text) && displayHasBody(item) && displayHasBody(old),
          presentationInEarlierFrame: Boolean(item.text),
          sourceInEarlierFrame: Boolean(item.source),
        }),
      ]
    }),
    node ? 'runtime：' : prompt(promptLanguage, 'context.frame.runtime'),
    JSON.stringify(node ? node.runtime : runtime),
    ...notices.detail,
    ...(!node ? [prompt(promptLanguage, 'context.frame.receipts')] : []),
    ...notices.jobs,
    prompt(promptLanguage, 'context.frame.status'),
    JSON.stringify(node ? node.status : memoryStatus),
  ].join('\n')
}

/** 同一父快照的整理正文复用实际保留的已交付区间；当前页身份、范围和缺口独立列全。 */
function maintenanceMaterialDisplay(current: unknown, previous: unknown): unknown {
  if (
    !isPlainObject(current) ||
    current.kind !== 'context-maintenance' ||
    !isString(current.baseRevision) ||
    !current.baseRevision ||
    !isPlainObject(previous) ||
    current.kind !== previous.kind ||
    current.baseRevision !== previous.baseRevision
  )
    return current
  const result = { ...current }
  for (const key of ['inputs', 'recent']) {
    const pages = current[key]
    const earlier = previous[key]
    if (!isArray(pages) || !isArray(earlier)) continue
    result[key] = pages.map((page) => {
      if (
        !isPlainObject(page) ||
        !isPlainObject(page.ref) ||
        !isString(page.ref.sessionId) ||
        !page.ref.sessionId ||
        !isString(page.ref.id) ||
        !page.ref.id ||
        !isString(page.text) ||
        !page.text ||
        !isNumber(page.offset) ||
        !Number.isSafeInteger(page.offset) ||
        page.offset < 0 ||
        !isNumber(page.totalChars) ||
        !Number.isSafeInteger(page.totalChars) ||
        page.offset + page.text.length > page.totalChars
      )
        return page
      const { offset, text, totalChars, ...metadata } = page
      const found = earlier.some(
        (old) =>
          isPlainObject(old) &&
          same(page.ref, old.ref) &&
          totalChars === old.totalChars &&
          isString(old.text) &&
          isNumber(old.offset) &&
          Number.isSafeInteger(old.offset) &&
          old.offset >= 0 &&
          old.offset + old.text.length <= totalChars &&
          offset >= old.offset &&
          offset + text.length <= old.offset + old.text.length &&
          old.text.slice(offset - old.offset, offset - old.offset + text.length) === text
      )
      if (!found) return page
      const compact = {
        ...metadata,
        offset,
        totalChars,
        shownChars: text.length,
        bodyInEarlierFrame: true,
      }
      return JSON.stringify(compact).length < JSON.stringify(page).length ? compact : page
    })
  }
  return result
}

/** 整理叙事按报告身份复用已保留的帧；当前待办、失败与请求继续完整展示。 */
function maintenanceDisplay(current: unknown, previous: unknown): unknown {
  if (!isPlainObject(current)) return current
  const display = { ...current }
  const identified =
    isPlainObject(current.report) &&
    isString(current.report.sessionId) &&
    Boolean(current.report.sessionId) &&
    isString(current.report.id) &&
    Boolean(current.report.id)
  if (
    identified &&
    isPlainObject(previous) &&
    same(current.report, previous.report) &&
    current.origin === previous.origin &&
    isString(current.summary) &&
    Boolean(current.summary) &&
    current.summary === previous.summary
  ) {
    const { summary: _summary, ...metadata } = display
    const compact = { ...metadata, summaryInEarlierFrame: true }
    if (JSON.stringify(compact).length < JSON.stringify(display).length) {
      delete display.summary
      display.summaryInEarlierFrame = true
    }
  }
  const last = current.lastAttempt
  if (
    identified &&
    isPlainObject(last) &&
    same(current.report, last.report) &&
    isArray(current.unresolved) &&
    same(current.unresolved, last.unresolved)
  ) {
    const { unresolved: _unresolved, ...metadata } = last
    const compact = { ...metadata, unresolvedInCurrentState: true }
    if (JSON.stringify(compact).length < JSON.stringify(last).length) display.lastAttempt = compact
  }
  return display
}

/** 实时环境、宿主分支和观察每帧重新交付。观察超限时仍保留实时运行状态。 */
export function memoryFrameTail(
  body: string,
  promptLanguage?: 'en' | 'zh',
  previous?: string
): { dynamic?: ModelDynamicInput; limited: boolean } {
  const frame = JSON.parse(body)
  // 只比较两次实际展示的完整值，不把上次增量当作完整基线。历史页始终一次性交付。
  if (previous) {
    const next = memoryFrameTail(body, promptLanguage)
    const last = memoryFrameTail(previous, promptLanguage).dynamic
    if (
      !next.dynamic ||
      !last ||
      next.dynamic.exchanges?.length ||
      frame.partitions.observation?.history
    )
      return next
    const current = JSON.parse(next.dynamic.text)
    const before = JSON.parse(last.text)
    if (!current.runtime || !before.runtime) return next
    const replace: Record<string, unknown> = {}
    const update: Record<string, unknown> = {}
    for (const key of [
      'environment',
      'executionTime',
      'inventory',
      'toolRoutes',
      'decisions',
      'recalledMemory',
    ]) {
      const value = current.runtime[key]
      const old = before.runtime[key]
      if (JSON.stringify(value) === JSON.stringify(old)) continue
      if (
        key === 'inventory' ||
        key === 'toolRoutes' ||
        key === 'decisions' ||
        key === 'recalledMemory' ||
        !value ||
        !old ||
        Object.keys(old).some((k) => !Object.hasOwn(value, k))
      ) {
        replace[key] = value ?? null
      } else {
        update[key] = Object.fromEntries(
          Object.entries(value).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(old[k]))
        )
      }
    }
    // 观察正文只允许引用同一授权下同一快照的相同展示文本。失败、清除和缺口均显式覆盖。
    const observation = current.current
    if (observation || before.current) {
      if (
        observation?.snapshotId &&
        observation.snapshotId === before.current?.snapshotId &&
        observation.bodyIncluded &&
        before.current.bodyIncluded &&
        observation.text &&
        observation.text === before.current.text
      ) {
        delete observation.text
        observation.textFromSnapshot = observation.snapshotId
      }
      replace.current = observation ?? null
    }
    const text = JSON.stringify({
      origin: 'runtime-state-delta',
      update: Object.keys(update).length ? update : undefined,
      replace: Object.keys(replace).length ? replace : undefined,
    })
    return { ...next, dynamic: { ...next.dynamic, text } }
  }
  const observation = frame.partitions.observation
  const { environment, executionTime, inventory, toolRoutes, decisions, recalledMemory } =
    frame.partitions.runtime ?? {}
  const liveInventory = inventoryForFrame(inventory, true)
  const runtime =
    environment || executionTime || liveInventory || toolRoutes || decisions || recalledMemory
      ? {
          environment,
          executionTime,
          inventory: liveInventory,
          toolRoutes,
          decisions,
          recalledMemory,
        }
      : undefined
  if (
    !observation?.sourceRef &&
    !observation?.resultRef &&
    !observation?.history &&
    !observation?.availability &&
    !observation?.dynamicExchanges?.length
  )
    return {
      dynamic: runtime && {
        id: frame.frameId,
        text: JSON.stringify({ origin: 'runtime-state', runtime }),
      },
      limited: false,
    }
  const current: Record<string, unknown> = {
    sourceRef: observation.sourceRef,
    lease: observation.lease,
    resultRef: observation.resultRef,
    bodyIncluded: Boolean(observation.bodyIncluded),
    totalChars: observation.totalChars,
    snapshotId: observation.snapshotId,
    observedAt: observation.observedAt,
    freshness: observation.freshness,
    availability: observation.availability,
    collection: observation.collection,
    safety: observation.safety,
    outputChanges: observation.outputChanges,
    missingOutputs: observation.missingOutputs,
    exitedOutputs: observation.exitedOutputs,
    presentationChanges: observation.presentationChanges,
    missingRequired: observation.missingRequired,
    health: observation.health && {
      status: observation.health.status,
      failures: observation.health.failures,
      reason: String(observation.health.reason ?? '').slice(0, 256),
    },
    requiredMissing: Boolean(observation.missingRequired?.length),
    truncated: observation.truncated,
    text: observation.text || undefined,
    failure: observation.failure
      ? (isString(observation.failure)
          ? observation.failure
          : JSON.stringify(observation.failure)
        ).slice(0, 256)
      : undefined,
  }
  let payload: Record<string, unknown> = {
    origin: 'runtime-observation',
    current,
    history: observation.history,
  }
  const budget = observation.history ? ObservationLimits.maxChars : ObservationLimits.defaultChars
  let text = JSON.stringify(payload)
  let limited = false
  if (text.length > budget) {
    limited = true
    delete current.text
    current.bodyIncluded = false
    current.limit = {
      code: 'LIMIT',
      totalChars: observation.totalChars,
      advice: prompt(promptLanguage, 'context.observation.limit'),
    }
    text = JSON.stringify(payload)
  }
  if (text.length > budget) {
    payload.history = {
      selectionRef: observation.history?.selectionRef,
      result: {
        kind: 'unavailable',
        reason: prompt(promptLanguage, 'context.observation.history-limit'),
      },
    }
    text = JSON.stringify(payload)
  }
  if (text.length > ObservationLimits.maxChars) {
    limited = true
    payload = {
      origin: 'runtime-observation',
      current: {
        sourceRef: observation.sourceRef,
        resultRef: observation.resultRef,
        snapshotId: observation.snapshotId,
        status: 'LIMIT',
        bodyIncluded: false,
        requiresReview: true,
        omitted: ['safety', 'changes', 'body'],
        advice: prompt(promptLanguage, 'context.observation.diagnostics-limit'),
      },
    }
  }
  text = JSON.stringify(runtime ? { ...payload, runtime } : payload)
  return {
    dynamic: {
      id: frame.frameId,
      text,
      exchanges: observation.dynamicExchanges,
    },
    limited,
  }
}

/** 消息正文身份忽略缓存标记，仍绑定角色、原样内容与延续状态。 */
export function memoryMessageKey(message: ModelHistoryMessage): string {
  const { cacheBreakpoint: _cacheBreakpoint, ...identity } = message
  return scriptOutputs.hash(identity)
}

/** 与正文渲染共用变化判据；只返回本次确实输出正文的结果引用。 */
export function memoryOutputRefs(
  body: string,
  previous?: string,
  promptLanguage?: 'en' | 'zh'
): readonly string[] {
  const current = frameDisplay(body, promptLanguage)
  const before = isString(previous) ? frameDisplay(previous, promptLanguage) : undefined
  return current.recent.results
    .filter(
      (item) =>
        item.text &&
        displayHasBody(item) &&
        (!before || resultBodyChanged(item, before.recent.results))
    )
    .map((item) => item.ref)
}

/** 同一来源、块和表示的无孔页覆盖；初始摘录及另一种表示不能补齐范围。 */
export function memoryDeliveredOutputs(proofs: readonly SegmentOutputProof[]): Set<string> {
  const delivered = new Set(
    proofs
      .filter((proof) => !proof.range)
      .map((proof) => JSON.stringify([proof.ref, proof.key, proof.contentHash]))
  )
  const ranges = new Map<string, SegmentOutputProof[]>()
  for (const proof of proofs) {
    if (!proof.range) continue
    const key = JSON.stringify([
      proof.ref,
      proof.key,
      proof.contentHash,
      proof.range.pointer,
      proof.range.totalChars,
    ])
    const group = ranges.get(key)
    if (group) group.push(proof)
    else ranges.set(key, [proof])
  }
  for (const group of ranges.values()) {
    let through = 0
    for (const proof of group.sort((left, right) => left.range!.offset - right.range!.offset)) {
      if (proof.range!.offset > through) break
      through = Math.max(through, proof.range!.offset + proof.range!.chars)
    }
    if (through === group[0]!.range!.totalChars) {
      const first = group[0]!
      delivered.add(JSON.stringify([first.ref, first.key, first.contentHash]))
    }
  }
  return delivered
}

/** 同一实际消息内合并相同证明，不同载体或页范围仍分别保留。 */
export function memoryProofCarriers(
  carriers: ReadonlyArray<{ message: string; proofs: readonly SegmentOutputProof[] }>
) {
  const messages = new Map<string, Map<string, SegmentOutputProof>>()
  for (const carrier of carriers) {
    const proofs = messages.get(carrier.message) ?? new Map<string, SegmentOutputProof>()
    messages.set(carrier.message, proofs)
    for (const proof of carrier.proofs)
      proofs.set(
        JSON.stringify([
          proof.ref,
          proof.key,
          proof.contentHash,
          proof.carrierRef,
          proof.range?.pointer,
          proof.range?.offset,
          proof.range?.chars,
          proof.range?.totalChars,
        ]),
        proof
      )
  }
  return [...messages].map(([message, proofs]) => ({ message, proofs: [...proofs.values()] }))
}

/** 只合并已在本次历史中完整交付、同会话的旧输入前缀。保留顺序、引用与长度，当前和分页项原样展示。 */
function compactEarlierGoals(goals: readonly Record<string, unknown>[]) {
  const rows: unknown[][] = []
  let sessionId: string | undefined
  for (const goal of goals) {
    if (
      !isTrue(goal.earlier) ||
      !isTrue(goal.bodyInHistory) ||
      goal.offset !== 0 ||
      goal.shownChars !== goal.totalChars ||
      !isPlainObject(goal.ref) ||
      !isString(goal.ref.sessionId)
    )
      break
    sessionId ??= goal.ref.sessionId
    if (sessionId !== goal.ref.sessionId) break
    rows.push([goal.ref.id, goal.sequence, goal.totalChars])
  }
  if (rows.length < 2) return goals
  return [
    {
      earlier: true,
      bodyInHistory: true,
      sessionId,
      offset: 0,
      columns: ['id', 'sequence', 'totalChars'],
      rows,
    },
    ...goals.slice(rows.length),
  ]
}

/** 一帧按展示口径整理好的当前状态与正文身份。 */
function frameDisplay(body: string, promptLanguage?: 'en' | 'zh'): MemoryFrameDisplay {
  const frame = JSON.parse(body)
  const { task, workspace, observation, recent } = frame.partitions
  const {
    environment: _environment,
    executionTime: _executionTime,
    decisions: _decisions,
    toolRoutes: _toolRoutes,
    recalledMemory: _recalledMemory,
    inventory,
    ...runtime
  } = frame.partitions.runtime
  runtime.inventory = inventoryForFrame(inventory, false)
  if (isPlainObject(frame.memoryStatus.footprint))
    frame.memoryStatus.footprint.runtime = JSON.stringify(runtime).length
  const { source, text, blocks: _blocks, ...observed } = observation
  const { notes, ...workspaceState } = workspace
  const goals = task.goals.map(
    (goal: ContextContent & { bodyInHistory?: boolean; earlier?: boolean }) =>
      goal.bodyInHistory
        ? {
            ref: goal.record.ref,
            sequence: goal.record.sequence,
            earlier: Boolean(goal.earlier),
            bodyInHistory: true,
            offset: goal.offset,
            shownChars: goal.text.length,
            totalChars: goal.totalChars,
          }
        : goal
  )
  const taskDisplay = { ...task, goals: compactEarlierGoals(goals) }
  const mandatory = memoryReadGroups(
    runtime.mandatory.map((item: ContextFeedback & { detailInHistory?: string }) => {
      if (!item.detailInHistory) return item
      const { detail: _detail, ...metadata } = item
      return metadata
    }),
    ['operation', 'outcome', 'effect'],
    'id',
    2
  )
  let runtimeDisplay: Record<string, unknown> = { ...runtime, mandatory }
  if (frame.presentation === 'node' && Object.hasOwn(runtime, 'goal'))
    runtimeDisplay.goal = nodeGoalState(runtime.goal, task.goals)
  if (
    isPlainObject(frame.memoryStatus.decisionState) &&
    isPlainObject(frame.memoryStatus.decisionState.ref)
  ) {
    const state = frame.memoryStatus.decisionState
    const projection = decisionStateProjection(
      runtimeDisplay,
      taskDisplay.active,
      Number(state.budget)
    )
    runtimeDisplay = {
      ...projection.runtime,
      stateDetails: {
        ref: state.ref,
        pointers: projection.details,
        recall: { module: 'velaros:system', export: 'materials', operation: 'read' },
      },
    }
    frame.memoryStatus.decisionState = {
      ...state,
      originalChars: projection.originalChars,
      shownChars: projection.shownChars,
      savedChars: projection.savedChars,
      overBudget: projection.overBudget,
    }
  }
  if (isArray(runtime.jobs))
    runtimeDisplay.jobs = memoryJobGroups(
      runtime.jobs,
      new Set<string>(
        recent.results
          .filter(
            (item: { bodyInHistory?: boolean; bodyIncluded?: boolean }) =>
              isTrue(item.bodyInHistory) && isTrue(item.bodyIncluded)
          )
          .map((item: { ref: string }) => item.ref)
      ),
      promptLanguage
    )
  return {
    presentation: frame.presentation,
    task: taskDisplay,
    workspace: workspaceState as Record<string, unknown>,
    notes: notes as ReadonlyArray<Record<string, unknown> & { text: string }>,
    observed: observed as Record<string, unknown>,
    source: source as string,
    output: (observation.presentation && text
      ? memoryOutput(text, observation.presentation.format)
      : text) as string,
    outputBodyIncluded: displayHasBody(observation),
    recent: {
      historyState: recent.historyState as unknown,
      results: (recent.results as MemoryFrameResult[]).map((item) => ({
        ...item,
        text:
          item.text && item.structuredOutput
            ? memoryOutput(item.text, item.outputFormat as ScriptOutputFormat)
            : item.text,
      })),
    },
    runtime: runtimeDisplay as Record<string, unknown>,
    notices: {
      detail: runtime.mandatory.some((item: { detailInHistory?: string }) => item.detailInHistory)
        ? [prompt(promptLanguage, 'context.frame.diagnostic')]
        : [],
      jobs:
        isArray(runtimeDisplay.jobs) &&
        runtimeDisplay.jobs.some(
          (job) => isPlainObject(job) && job.representation === 'completed-jobs'
        )
          ? [prompt(promptLanguage, 'context.jobs.completed')]
          : [],
    },
    status: frame.memoryStatus as Record<string, unknown>,
  }
}

/** 展示文本可仅含引用元数据；正文以投影声明为准，旧文本帧才按实际文本回退。 */
function displayHasBody(item: Record<string, unknown>): boolean {
  if (Object.hasOwn(item, 'bodyIncluded')) return isTrue(item.bodyIncluded)
  if (isArray(item.blocks))
    return item.blocks.some((block) => isPlainObject(block) && isTrue(block.bodyIncluded))
  return Boolean(item.text)
}

/** 笔记卡：元数据一行，正文另起。 */
function noteLines(note: Record<string, unknown> & { text: string }): string[] {
  const { text, ...metadata } = note
  return [JSON.stringify(metadata), text]
}

/** 帧尾笔记按键、版本与来源引用列身份，退出展示不等于删除已存档的正文。 */
function noteIdentities(notes: MemoryFrameDisplay['notes']) {
  return notes.map(({ key, revision, ref }) => ({ key, revision, ref }))
}

/** 结果：元数据一行，随后是当次源码与展示正文。 */
function resultLines(item: MemoryFrameResult, promptLanguage?: 'en' | 'zh'): string[] {
  const { text, source, ...metadata } = item
  return [
    JSON.stringify(metadata),
    ...(source ? [prompt(promptLanguage, 'context.history.source'), source] : []),
    ...(text ? [prompt(promptLanguage, 'context.history.output'), text] : []),
  ]
}

/** 展示正文去掉随整帧余量变化的 displayChars，只比较模型实际读到的内容。 */
function stableOutput(text: Optional<string>): string {
  if (!text) return ''
  const newline = text.indexOf('\n')
  const head = newline < 0 ? text : text.slice(0, newline)
  if (!head.startsWith('{"omittedBlocks":')) return text
  return head.replace(/,"displayChars":\d+/u, '') + (newline < 0 ? '' : text.slice(newline))
}

/** 同一结果的源码或展示正文改变时才再次输出正文。 */
function resultBodyChanged(
  item: MemoryFrameResult,
  previous: readonly MemoryFrameResult[]
): boolean {
  const old = previous.find((candidate) => candidate.ref === item.ref)
  return (
    !old ||
    item.source !== old.source ||
    stableOutput(item.text) !== stableOutput(old.text) ||
    (displayHasBody(item) && !displayHasBody(old))
  )
}

/** 两个 JSON 值的序列化结果相同。 */
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** 工作材料目录的共同分类；当前代次重新附上的旧材料按输入发现。 */
export function memoryMaterialKind(record: ContextRecord, reattached = false) {
  return record.title.startsWith('workspace:note:')
    ? 'notes'
    : record.kind === 'user' || reattached
      ? 'inputs'
      : record.title === `script:${record.ref.id}` || record.title === 'shared:script'
        ? 'programs'
        : /^script:.*:result$/u.test(record.title)
          ? 'results'
          : record.kind === 'note' || record.title === 'model-tool:delivery'
            ? 'artifacts'
            : record.kind === 'assistant'
              ? 'history'
              : null
}

/** 授权当前代次的原文，以及用户在当前代次明确重新附上的材料。 */
export function memoryReference(state: Nullable<ContextState>, ref: ContextRef) {
  const reset = Math.max(
    state?.task?.startedSequence ?? 0,
    state?.records.findLast((record) => record.title === 'search:history-reset')?.sequence ?? 0
  )
  const record = state?.records.find(
    (item) => item.ref.sessionId === ref.sessionId && item.ref.id === ref.id
  )
  if (!record) return undefined
  if (
    record.sequence > reset &&
    (!record.title.startsWith('context:decision-state:') ||
      record.title === `context:decision-state:${state?.task?.id ?? 'none'}:${reset}`)
  )
    return record
  return state!.records.some(
    (item) =>
      item.sequence > reset &&
      item.kind === 'user' &&
      item.sources.some((source) => source.sessionId === ref.sessionId && source.id === ref.id)
  )
    ? record
    : undefined
}

/** 当前任务原文共用同一授权；当前目标跨任务可读，旧目标仍须当前代次或用户显式重附加。 */
export function memoryMaterialReference(
  state: Nullable<ContextState>,
  sessionId: string,
  ref: ContextRef
): Optional<ContextRecord> {
  const currentGoal = state?.records.findLast((item) => item.title === 'session:goal')
  return (
    memoryReference(state, ref) ??
    (ref.sessionId === sessionId && currentGoal?.kind === 'audit' && currentGoal.ref.id === ref.id
      ? currentGoal
      : undefined)
  )
}
