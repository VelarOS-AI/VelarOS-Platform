import type {
  ContextRecord,
  ContextRef,
  ContextRuntime,
  ContextState,
  ContextStorage,
} from '@velaros-ai/context'
import { createContextReference } from '@velaros-ai/context'
import { Log, optionalWhen, toNullable, toOptional } from '@velaros-ai/core'
import { isFalse, isNull, isUndefined } from '@velaros-ai/core'
import { isArray, isEmpty, isPlainObject, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModelContinuation, ModelHistoryMessage, ModelToolExchange } from '@velaros-ai/kernel'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { scriptOutputs } from '@velaros-ai/script'

import { ContextPatchLimits } from '../../system/contract/constants.js'
import type {
  HistoryListRequest,
  HistoryPage,
  VolumeNarrative,
} from '../../system/types/history.js'
import type {
  ContextHistoryIndex,
  ContextSegment,
  ContextVolume,
  SegmentEntry,
  SegmentHandoff,
  SegmentHistory,
  SegmentLeasedResult,
  SegmentLedgers,
  StoredActiveContext,
  VolumeNarrativeRecord,
  VolumeView,
} from '../types/segment.js'
import { memoryFeedbackHistory, memoryOutput } from '../utils/context-memory.js'
import { programFailure } from '../utils/program-context.js'
import { prompt } from '../utils/prompts.generated.js'
import {
  archivedJson,
  boundedExcerpt,
  boundedSkeleton,
  extendLedger,
  frozenRepresentation,
  historyReference,
  responseProseText,
  skeletonLine,
} from '../utils/segment.js'
import { ActRuntimeTuning } from '../utils/tuning.js'
import type { AutomaticContextApi } from './AutomaticContext.js'

/** 段内历史、封卷与卷目录；只投影已落盘的响应和回执，不重放脚本。 */
export interface RecentContextApi {
  /** 在当前授权代次内按序号分页，返回可召回的原文引用。 */
  list(input: HistoryListRequest, signal: AbortSignal): Promise<HistoryPage>
  /** 当前授权代次的段；还没有段时返回 null。 */
  segment(signal: AbortSignal): Promise<Nullable<ContextSegment>>
  /** 目录里的卷（已被合并的不再单列）及各自最新的叙事，按区间排序。 */
  volumes(signal: AbortSignal): Promise<readonly VolumeView[]>
  /** 同一授权代次内不可变卷的事实终点；叙事迟写不改变这个边界。 */
  volumeThrough(ref: ContextRef, signal: AbortSignal): Promise<number>
  /** 当前段起点的有界机械交接，不调用模型、不写业务状态。 */
  handoff(signal: AbortSignal): Promise<SegmentHandoff>
  /** 当前授权代次的全部卷叙事，含已并进上一级的卷，按写入顺序。 */
  narratives(signal: AbortSignal): Promise<readonly VolumeNarrativeRecord[]>
  /** 读取已增量归并的有界长期单，不扫描全部叙事。 */
  ledgers(signal: AbortSignal): Promise<SegmentLedgers>
  /** 段内历史：已冻结的逐字复用到封段，新记录按 entryChars 渲染一次，未冻结且租约失效的结果给引用卡。 */
  project(
    segment: ContextSegment,
    results: readonly SegmentLeasedResult[],
    entryChars: number,
    signal: AbortSignal
  ): Promise<SegmentHistory>
  /** 把 (from, through] 封成一卷，同级卷过多时合并最老的一批；返回新卷引用。 */
  seal(from: number, through: number, signal: AbortSignal): Promise<ContextRef>
  /** 给一卷记下叙事；卷本身不变。 */
  narrate(volume: ContextRef, narrative: VolumeNarrative, signal: AbortSignal): Promise<ContextRef>
  /** 写入新的段状态。 */
  commit(segment: ContextSegment, signal: AbortSignal): Promise<void>
  /** 根据最近接纳帧计算可以继续保留的段内原文比例。 */
  retention(segment: ContextSegment): number
  /** 封段切点：最近 keep 条记录（至少最近两个响应及其结果）留给新段，返回切点序号；能封的不足一个响应时返回 undefined。 */
  cut(
    segment: ContextSegment,
    keep: number,
    signal: AbortSignal,
    share?: number
  ): Promise<Optional<number>>
  /** 当前任务与授权代次的段起点；只读取当前元数据。 */
  currentBoundary(signal: AbortSignal): Promise<number>
}

/** 近期分区只投影已落盘响应和回执，整理不会重放脚本。 */
export class RecentContext implements RecentContextApi {
  private readonly resultModes = new Map<string, boolean>()
  private cacheReset = 0
  public constructor(
    private readonly id: string,
    private readonly context: ContextRuntime,
    private readonly storage: ContextStorage,
    private readonly promptLanguage?: 'en' | 'zh',
    private readonly automatic?: AutomaticContextApi
  ) {}

  private async snapshot(
    selections: Parameters<NonNullable<ContextStorage['selectSnapshot']>>[1]
  ): Promise<Nullable<ContextState>> {
    const selected = await this.storage.selectSnapshot(this.id, [
      { title: 'search:history-reset', latest: true },
      ...selections,
    ])
    const state = selected ? { ...selected.metadata, records: selected.records } : null
    if (state && state.objectReferencesVersion !== 1)
      throw new AppError(
        'CONTEXT_REFERENCES_UNVERIFIED',
        '持久正文引用格式未确认，不能读取段历史或回收对象。'
      )
    return state
  }

  private reset(state: Nullable<ContextState>): number {
    const reset = Math.max(
      state?.records.findLast((record) => record.title === 'search:history-reset')?.sequence ?? 0,
      state?.task?.startedSequence ?? 0
    )
    if (reset !== this.cacheReset) {
      this.resultModes.clear()
      this.cacheReset = reset
    }
    return reset
  }

  private async observation(objectId: string): Promise<boolean> {
    const known = this.resultModes.get(objectId)
    if (!isUndefined(known)) return known
    const raw = await this.storage.get(this.id, objectId)
    // 正文缺失不缓存，后续恢复仍有机会读取；缓存只记不可变正文的分类。
    if (isNull(raw)) return false
    let observation = false
    if (raw)
      try {
        observation = JSON.parse(raw).mode === 'observe'
      } catch {
        Log.tag('ActRuntime').debug('RecentContext 已进入异常处理或降级分支')
      }
    // 保留最早的已分类历史，容量用尽后新条目直接读取，避免顺序扫描造成逐轮缓存抖动。
    if (this.resultModes.size < ActRuntimeTuning.historyClassificationEntries)
      this.resultModes.set(objectId, observation)
    return observation
  }

  private async exchanges(
    records: readonly ContextRecord[],
    after: number,
    signal: AbortSignal
  ): Promise<{
    readonly dynamic: ReadonlySet<string>
    readonly regular: ReadonlyMap<string, unknown>
  }> {
    const responses = new Map(
      records
        .filter((record) => record.kind === 'assistant' && record.sequence > after)
        .map((record) => [record.ref.id, record])
    )
    const dynamic = new Set<string>()
    const regular = new Map<string, unknown>()
    for (const record of records) {
      signal.throwIfAborted()
      if (
        record.kind !== 'audit' ||
        record.title !== 'model-tool-exchange' ||
        record.sequence <= after
      )
        continue
      const source = record.sources.find((ref) => {
        const response = ref.sessionId === this.id ? responses.get(ref.id) : undefined
        return response && response.sequence < record.sequence
      })
      if (!source) continue
      const raw = await this.storage.get(this.id, record.objectId)
      if (isNull(raw)) throw new AppError('NOT_FOUND', '原生工具往返记录缺失')
      const exchange: unknown = JSON.parse(raw)
      if (isPlainObject(exchange)) {
        const { delivery, ...value } = exchange
        if (delivery === 'dynamic') dynamic.add(source.id)
        else regular.set(source.id, value)
      } else regular.set(source.id, exchange)
    }
    return { dynamic, regular }
  }

  public async list(input: HistoryListRequest, signal: AbortSignal): Promise<HistoryPage> {
    signal.throwIfAborted()
    const { after = 0, limit = 32 } = input
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 64 ||
      (!isUndefined(input.through) && (!Number.isSafeInteger(input.through) || input.through < 0))
    )
      throw new AppError('VALIDATION', '历史目录范围无效')
    const boundary = this.reset(await this.snapshot([]))
    const lower = Math.max(after, boundary)
    const state = await this.snapshot([
      { kind: 'assistant', after: lower, through: input.through, first: limit + 1 },
      {
        titlePrefix: 'script:',
        titleSuffix: ':result',
        after: lower,
        through: input.through,
        first: limit + 1,
      },
      { latest: true },
    ])
    signal.throwIfAborted()
    const resetAfter = this.reset(state)
    const through = Math.min(input.through ?? Infinity, state?.records.at(-1)?.sequence ?? 0)
    const records = (state?.records ?? []).filter(
      (record) =>
        record.sequence > Math.max(after, resetAfter) &&
        record.sequence <= through &&
        (record.kind === 'assistant' ||
          /^script:(?:[a-f0-9]{8}|[0-9a-f-]{36}):result$/u.test(record.title))
    )
    const page = records.slice(0, limit)
    return {
      items: page.map((record) => ({
        ref: record.ref,
        sequence: record.sequence,
        kind: record.kind === 'assistant' ? 'assistant' : 'result',
        totalChars: record.chars,
      })),
      resetAfter,
      through,
      nextAfter: records.length > limit ? page.at(-1)!.sequence : null,
    }
  }

  public async segment(signal: AbortSignal): Promise<Nullable<ContextSegment>> {
    signal.throwIfAborted()
    const state = await this.snapshot([{ title: 'context:segment', latest: true }])
    const reset = this.reset(state)
    const record = state?.records.findLast(
      (item) => item.title === 'context:segment' && item.sequence > reset
    )
    if (!record) return null
    return JSON.parse((await this.storage.get(this.id, record.objectId))!) as ContextSegment
  }

  public async volumes(signal: AbortSignal): Promise<readonly VolumeView[]> {
    return (await this.historyIndex(signal)).volumes
  }

  public async volumeThrough(ref: ContextRef, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted()
    if (ref.sessionId !== this.id) throw new AppError('PERMISSION', '历史卷不属于当前会话')
    const state = await this.snapshot([{ refId: ref.id }])
    const reset = this.reset(state)
    const record = state?.records.find(
      (item) => item.ref.id === ref.id && item.title === 'context:volume' && item.sequence > reset
    )
    if (!record) throw new AppError('NOT_FOUND', '历史卷不在当前授权代次')
    const body = await this.storage.get(this.id, record.objectId)
    signal.throwIfAborted()
    if (isNull(body)) throw new AppError('NOT_FOUND', '历史卷正文缺失')
    const volume = JSON.parse(body) as ContextVolume
    if (!Number.isSafeInteger(volume.through) || volume.through <= volume.from)
      throw new AppError('INVARIANT', '历史卷事实区间无效')
    return volume.through
  }

  public async ledgers(signal: AbortSignal): Promise<SegmentLedgers> {
    return (await this.historyIndex(signal)).ledgers
  }

  /** 活动卷目录在同一版本下增量发布，旧历史只在首次建立索引时读取。 */
  private async historyIndex(signal: AbortSignal): Promise<ContextHistoryIndex> {
    for (let attempt = 0; attempt < 32; attempt++) {
      signal.throwIfAborted()
      const head = await this.snapshot([{ title: 'context:history-index', latest: true }])
      const reset = this.reset(head)
      const saved = head?.records.findLast(
        (item) => item.title === 'context:history-index' && item.sequence > reset
      )
      const previous: ContextHistoryIndex = saved
        ? JSON.parse((await this.storage.get(this.id, saved.objectId))!)
        : {
            through: reset,
            reset,
            volumes: [],
            ledgers: {
              negativeAttempts: { items: [], omitted: 0, sources: [] },
              unresolved: { items: [], omitted: 0, sources: [] },
              constraints: { items: [], omitted: 0, sources: [] },
            },
          }
      const state = await this.snapshot([
        { title: 'context:volume', after: previous.through },
        { title: 'context:volume-narrative', after: previous.through },
        { latest: true },
      ])
      if (!state) return previous
      if (state.version !== head?.version) continue
      const records = state.records.filter(
        (record) =>
          record.sequence > Math.max(reset, previous.through) &&
          ['context:volume', 'context:volume-narrative'].includes(record.title)
      )
      if (isEmpty(records) && saved) return previous
      const volumes = new Map(previous.volumes.map((item) => [item.ref.id, item]))
      let ledgers = previous.ledgers
      for (const record of records) {
        const body = JSON.parse((await this.storage.get(this.id, record.objectId))!)
        if (record.title === 'context:volume') {
          for (const ref of body.parts ?? []) volumes.delete(ref.id)
          volumes.set(record.ref.id, { ref: record.ref, volume: body as ContextVolume })
        } else {
          const { volume, ...narrative } = body as VolumeNarrative & { volume: ContextRef }
          const entry = volumes.get(volume.id)
          if (entry) volumes.set(volume.id, { ...entry, narrative })
          ledgers = {
            ...ledgers,
            negativeAttempts: extendLedger(ledgers.negativeAttempts, [
              { ref: record.ref, items: narrative.negativeAttempts },
            ]),
            unresolved: extendLedger(ledgers.unresolved, [
              { ref: record.ref, items: narrative.unresolved },
            ]),
          }
        }
      }
      const index: ContextHistoryIndex = {
        reset,
        through: state.records.at(-1)?.sequence ?? reset,
        volumes: [...volumes.values()].sort((a, b) => a.volume.from - b.volume.from),
        ledgers,
      }
      const body = JSON.stringify(index)
      const entry = {
        ref: await createContextReference(this.storage, this.id),
        kind: 'audit' as const,
        title: 'context:history-index',
        objectId: await this.storage.put(this.id, body),
        chars: body.length,
        sources: index.volumes.map((item) => item.ref),
        createdAt: new Date().toISOString(),
      }
      const { records: _records, ...metadata } = state
      {
        if (
          await this.storage.compareAndSwapMetadata(
            this.id,
            state.version,
            { ...metadata, version: state.version + 1 },
            [entry]
          )
        )
          return index
      }
    }
    throw new AppError('CONFLICT', '活动历史索引持续冲突')
  }

  public async narratives(signal: AbortSignal): Promise<readonly VolumeNarrativeRecord[]> {
    signal.throwIfAborted()
    const state = await this.snapshot([{ title: 'context:volume-narrative' }])
    const reset = this.reset(state)
    const narratives: VolumeNarrativeRecord[] = []
    for (const record of state?.records ?? [])
      if (record.title === 'context:volume-narrative' && record.sequence > reset) {
        const { volume, ...narrative } = JSON.parse(
          (await this.storage.get(this.id, record.objectId))!
        ) as VolumeNarrative & { volume: ContextRef }
        narratives.push({ ref: record.ref, volume, narrative })
      }
    return narratives
  }

  public async project(
    segment: ContextSegment,
    results: readonly SegmentLeasedResult[],
    entryChars: number,
    signal: AbortSignal
  ): Promise<SegmentHistory> {
    signal.throwIfAborted()
    const state = await this.snapshot([
      { kind: 'assistant', after: segment.from },
      { titlePrefix: 'script:', titleSuffix: ':result', after: segment.from },
      ...segment.carried.map((refId) => ({ refId })),
      { kind: 'audit', title: 'model-continuation', after: segment.from },
      { kind: 'audit', title: 'model-tool-exchange', after: segment.from },
      ...segment.entries.flatMap((entry) =>
        entry.continuation ? [{ refId: entry.continuation.id }] : []
      ),
    ])
    const reset = this.reset(state)
    const exchanges = await this.exchanges(state?.records ?? [], reset, signal)
    const carried = new Set(segment.carried)
    const candidates = (state?.records ?? []).filter(
      (record) =>
        record.sequence > reset &&
        !exchanges.dynamic.has(record.ref.id) &&
        (record.sequence > segment.from || carried.has(record.ref.id)) &&
        (record.kind === 'assistant' ||
          /^script:(?:[a-f0-9]{8}|[0-9a-f-]{36}):result$/u.test(record.title))
    )
    const frozen = new Map(segment.entries.map((entry) => [entry.ref, entry]))
    const leased = new Map(results.map((result) => [result.ref, result]))
    const cap = Math.max(1024, entryChars)
    const messages: ModelHistoryMessage[] = []
    const items: Array<SegmentHistory['items'][number]> = []
    const fresh: SegmentEntry[] = []
    const sourceRefs = [
      ...new Set(
        candidates
          .filter((record) => record.kind === 'assistant')
          .flatMap((record) =>
            record.sources.filter((ref) => ref.sessionId === this.id).map((ref) => ref.id)
          )
      ),
    ]
    const sourceState = !isEmpty(sourceRefs)
      ? await this.snapshot(sourceRefs.map((refId) => ({ refId })))
      : null
    const continuations = new Map(
      [...(state?.records ?? []), ...(sourceState?.records ?? [])]
        .filter(
          (record) =>
            record.kind === 'audit' &&
            record.title === 'model-continuation' &&
            record.sequence > reset
        )
        .map((record) => [record.ref.id, record])
    )
    let response = ''
    let responsePrograms: readonly string[] = []
    const nativeResponses = new Map<string, { exchange: ModelToolExchange; body: string }>()
    for (const [source, value] of exchanges.regular) {
      if (!candidates.some((item) => item.ref.id === source && item.kind === 'assistant')) continue
      const exchange = modelRequestEncoder.toolExchange(value)
      nativeResponses.set(source, {
        exchange,
        body: JSON.stringify({ text: exchange.text, calls: exchange.calls }),
      })
    }
    const programs = (ref: string, content: string): readonly string[] => {
      const native = nativeResponses.get(ref)
      return native?.body === content
        ? native.exchange.calls.flatMap((call) =>
            isPlainObject(call.input) && isString(call.input.code) ? [call.input.code] : []
          )
        : []
    }
    for (const record of candidates) {
      signal.throwIfAborted()
      if (record.kind !== 'assistant' && (await this.observation(record.objectId))) continue
      const role = record.kind === 'assistant' ? ('assistant' as const) : ('user' as const)
      const entry = frozen.get(record.ref.id)
      const continuationRecord =
        role === 'assistant'
          ? record.sources
              .filter((ref) => ref.sessionId === this.id)
              .map((ref) => continuations.get(ref.id))
              .find((item) => item && item.sequence < record.sequence)
          : undefined
      let continuation: Optional<ModelContinuation>
      if (continuationRecord && (!entry || entry.continuation?.id === continuationRecord.ref.id)) {
        const raw = await this.storage.get(this.id, continuationRecord.objectId)
        if (isNull(raw)) throw new AppError('NOT_FOUND', '模型延续状态缺失')
        continuation = modelRequestEncoder.continuation(JSON.parse(raw))
      }
      const current = leased.get(record.ref.id)
      // 已冻结的条目逐字复用到封段，租约到期或释放只停止帧尾展示：改写已发送的历史会让
      // 只认完整延续的供应商缓存整段失效。从未冻结的结果只在租约有效时第一次渲染，否则给引用卡。
      const item = { ref: record.ref.id, sequence: record.sequence, role }
      if (role === 'user' && !current && !entry) {
        messages.push({ role, content: historyReference(record) })
        items.push({ ...item, bodyIncluded: false, representation: 'reference' })
        continue
      }
      if (entry) {
        const content = await this.storage.get(this.id, entry.objectId)
        if (isNull(content)) throw new AppError('NOT_FOUND', '段内冻结的历史正文缺失')
        messages.push(
          role === 'assistant' && continuation ? { role, content, continuation } : { role, content }
        )
        const frozenItem: SegmentHistory['items'][number] = {
          ...item,
          bodyIncluded: true,
          representation:
            entry.representation ??
            (entry.continuation || nativeResponses.get(record.ref.id)?.body === content
              ? 'full'
              : frozenRepresentation(content)),
        }
        if (entry.feedback) Object.assign(frozenItem, { feedback: entry.feedback })
        if (entry.outputProofs) Object.assign(frozenItem, { outputProofs: entry.outputProofs })
        if (entry.outputFingerprint)
          Object.assign(frozenItem, { outputFingerprint: entry.outputFingerprint })
        if (entry.outputViews) Object.assign(frozenItem, { outputViews: entry.outputViews })
        if (entry.fullMaterial) Object.assign(frozenItem, { fullMaterial: entry.fullMaterial })
        items.push(frozenItem)
        if (role === 'assistant') {
          response = content
          responsePrograms = programs(record.ref.id, content)
        }
        continue
      }
      // 当次源码只在模型看不到它时附上：延续结果的那条响应已封进卷，edits/sourceRef 产生的源码不在响应里
      const rendered = await this.render(
        record,
        role,
        current,
        cap,
        carried.has(record.ref.id) ||
          (!response.includes(current?.source ?? '') &&
            !responsePrograms.includes(current?.source ?? ''))
      )
      if (!rendered) {
        messages.push({ role, content: historyReference(record) })
        items.push({ ...item, bodyIncluded: false, representation: 'reference' })
        continue
      }
      // 诊断由宿主独立附加，不受脚本 output 筛选；整条放不下时留给当前帧完整展示。
      const { content, feedback } = memoryFeedbackHistory(
        rendered.content,
        current?.feedback ?? [],
        cap,
        this.promptLanguage
      )
      const outputProofs =
        role === 'user' && current?.structuredOutput
          ? current.outputProofs?.filter(
              (proof) => (proof.carrierRef ?? proof.ref) === record.ref.id
            )
          : undefined
      const delivered = {
        feedback: optionalWhen(feedback.length, feedback),
        outputProofs: optionalWhen(outputProofs?.length, outputProofs),
        outputViews: optionalWhen(
          role === 'user' && current?.structuredOutput && current.outputViews?.length,
          current?.outputViews
        ),
        outputFingerprint: toOptional(rendered.outputFingerprint),
        fullMaterial: toOptional(rendered.fullMaterial),
      }
      const frozenBody = await this.context.append(
        {
          kind: 'audit',
          title: 'context:history-body',
          body: content,
          sources: [record.ref],
        },
        signal
      )
      const objectId = frozenBody.objectId
      const completeContinuation = continuation && rendered.representation === 'full'
      const freshEntry: SegmentEntry = {
        representation: rendered.representation,
        ref: record.ref.id,
        sequence: record.sequence,
        role,
        objectId,
        chars: content.length,
        outputChars: rendered.outputChars,
        ...delivered,
      }
      if (completeContinuation) Object.assign(freshEntry, { continuation: continuationRecord!.ref })
      fresh.push(freshEntry)
      messages.push(
        role === 'assistant' && completeContinuation
          ? { role, content, continuation }
          : { role, content }
      )
      items.push({
        ...item,
        bodyIncluded: true,
        representation: rendered.representation,
        ...delivered,
      })
      if (role === 'assistant') {
        response = content
        responsePrograms = programs(record.ref.id, content)
      }
    }
    // 只有完整原文仍在本段中才恢复原生往返；压缩后的历史按普通资料发送。
    for (const [ref, native] of nativeResponses) {
      const index = items.findIndex((item) => item.ref === ref)
      const message = messages[index]
      if (message?.role !== 'assistant' || items[index]?.representation !== 'full') continue
      if (message.content !== native.body) continue
      messages[index] = { ...message, toolExchange: native.exchange }
      const nextAssistant = items.findIndex(
        (item, next) => next > index && item.role === 'assistant'
      )
      for (const result of native.exchange.results) {
        if (!isPlainObject(result.output) || !isString(result.output.resultRef)) continue
        const resultRef = result.output.resultRef
        const outputIndex = items.findIndex(
          (item, next) =>
            next > index &&
            (nextAssistant < 0 || next < nextAssistant) &&
            item.ref === resultRef &&
            item.role === 'user' &&
            item.bodyIncluded
        )
        const output = messages[outputIndex]
        if (output?.role !== 'user' || !isString(output.content)) continue
        messages[outputIndex] = {
          ...output,
          toolResult: { callId: result.id, toolName: result.name },
        }
      }
    }
    // 需要显式断点的供应商：在第一个仍有租约的结果之前的 user 结果结尾另留一处断点，
    // 后续帧仍能通过隐式的早期消息边界查到旧缓存点。
    const firstLeased = items.findIndex((item) => item.role === 'user' && leased.has(item.ref))
    const stableBoundary = items
      .slice(0, firstLeased < 0 ? items.length : firstLeased)
      .findLastIndex((item) => item.role === 'user')
    if (stableBoundary >= 0)
      messages[stableBoundary] = { ...messages[stableBoundary], cacheBreakpoint: true }
    // 历史末尾另留断点，覆盖没有租约变更的连续请求。
    if (!isEmpty(messages))
      messages[messages.length - 1] = { ...messages.at(-1)!, cacheBreakpoint: true }
    return { messages, items, fresh }
  }

  /** 第一次交付时的正文；放不下的结构化输出不截半，交给引用卡。 */
  private async render(
    record: ContextRecord,
    role: 'user' | 'assistant',
    current: Optional<SegmentLeasedResult>,
    cap: number,
    withSource: boolean
  ): Promise<
    Optional<{
      content: string
      representation: 'full' | 'excerpt'
      outputChars?: number
      outputFingerprint?: string
      fullMaterial?: string
    }>
  > {
    if (role === 'assistant') {
      const content = await this.context.read(record.ref, { limit: cap })
      const representation = content.totalChars > content.text.length ? 'excerpt' : 'full'
      // assistant 历史必须保持模型原话；宿主元数据混进该角色会被当作回复格式继续仿写。
      // 原文引用、顺序及全文标志仍由 history.items 和冻结账持有。
      if (representation === 'full') return { content: content.text, representation }
      return {
        content: `${JSON.stringify({
          origin: 'assistant-script',
          sequence: record.sequence,
          ref: record.ref,
          representation,
          bodyIncluded: true,
          totalChars: content.totalChars,
        })}\n${content.text}`,
        representation,
      }
    }
    const text = current?.text ?? ''
    if (!text || isFalse(current?.bodyIncluded) || text.length > cap) return undefined
    const output = text
    const encoded = current?.structuredOutput ? memoryOutput(output, current.outputFormat) : output
    const representation = output.length === record.chars ? 'full' : 'excerpt'
    return {
      content: [
        JSON.stringify({
          origin: 'runtime-execution',
          sequence: record.sequence,
          ref: record.ref,
          sourceRef: current?.sourceRef,
          representation,
          bodyIncluded: true,
          totalChars: record.chars,
        }),
        ...(withSource && current?.source
          ? [prompt(this.promptLanguage, 'context.history.source'), current.source]
          : []),
        prompt(this.promptLanguage, 'context.history.output'),
        encoded,
      ].join('\n'),
      representation,
      outputChars: encoded.length,
      outputFingerprint: scriptOutputs.hash([
        this.id,
        record.ref.id,
        toNullable(current?.sourceRef),
        encoded,
      ]),
      fullMaterial:
        !current?.structuredOutput && current?.materialCoverage?.complete && output === text
          ? current.materialCoverage.identity
          : undefined,
    }
  }

  /** 最近用户请求之前的 assistant 说明节选；只读已归档正文，不跨重置、不重放程序。 */
  private async conclusionBefore(
    before: number,
    reset: number,
    signal: AbortSignal
  ): Promise<Optional<{ readonly record: ContextRecord; readonly text: string }>> {
    if (before <= reset + 1) return undefined
    const state = await this.snapshot([
      { kind: 'assistant', after: reset, through: before - 1, last: ActRuntimeTuning.handoffItems },
    ])
    const boundary = Math.max(reset, this.reset(state))
    const responses = (state?.records ?? []).filter(
      (record) =>
        record.kind === 'assistant' && record.sequence > boundary && record.sequence < before
    )
    for (const record of [...responses].reverse()) {
      signal.throwIfAborted()
      const raw = await this.storage.get(this.id, record.objectId)
      if (isNull(raw)) continue
      const text = responseProseText(raw)
      if (text) return { record, text }
    }
    return undefined
  }

  public async handoff(signal: AbortSignal): Promise<SegmentHandoff> {
    signal.throwIfAborted()
    const limit = ActRuntimeTuning.handoffItems
    const state = await this.snapshot([
      { title: 'context:active-state', latest: true },
      { title: 'context:active-transition', last: limit },
      { titlePrefix: 'script:', titleSuffix: ':result', last: limit },
      { kind: 'user', last: 1 },
    ])
    const reset = this.reset(state)
    const records = state?.records.filter((record) => record.sequence > reset) ?? []
    const activeRecord = records.findLast((record) => record.title === 'context:active-state')
    const active: StoredActiveContext | undefined = activeRecord
      ? JSON.parse((await this.storage.get(this.id, activeRecord.objectId))!)
      : undefined
    const entries: Array<SegmentHandoff['entries'][number]> = []
    const latestUser = records.findLast((record) => record.kind === 'user')
    const conclusion = latestUser
      ? await this.conclusionBefore(latestUser.sequence, reset, signal)
      : undefined
    if (conclusion) {
      const text = boundedExcerpt(conclusion.text, ActRuntimeTuning.handoffConclusionChars)
      entries.push({
        kind: 'conclusion',
        ref: conclusion.record.ref,
        text,
        ...(text.length < conclusion.text.length
          ? { truncated: true, totalChars: conclusion.text.length }
          : {}),
        status: 'model-interpretation',
      })
    }
    const goal = records.findLast(
      (record) =>
        record.kind === 'user' && state?.task?.goals.some((ref) => ref.id === record.ref.id)
    )
    if (goal) {
      const input = await this.context.readInput(goal.ref, {
        limit: ActRuntimeTuning.volumeLineChars,
      })
      entries.push({
        kind: 'goal',
        ref: goal.ref,
        text: skeletonLine(input.text.split('\n')[0] ?? ''),
      })
    }
    // 任务摘要和计划属于模型解释；授权重置后不携带旧任务元数据。
    const task =
      goal && state?.task && (state.task.startedSequence ?? 0) >= reset ? state.task : undefined
    if (task?.capsule?.nextObjective)
      entries.push({
        kind: 'plan',
        text: skeletonLine(task.capsule.nextObjective),
        sources: [goal!.ref],
        status: 'model-interpretation',
      })
    const steps = task?.plan?.steps ?? []
    const priority = (status: string) =>
      status === 'in_progress' ? 0 : status === 'blocked' ? 1 : status === 'pending' ? 2 : 3
    const orderedSteps = steps.toSorted((a, b) => priority(a.status) - priority(b.status))
    for (const step of orderedSteps.slice(0, limit)) {
      if (!isPlainObject(step) || !isString(step.title) || !step.title.trim()) continue
      entries.push({
        kind: 'plan',
        text: skeletonLine(step.title.trim()),
        status: `model-interpretation:${isString(step.status) ? step.status : 'unknown'}`,
      })
    }
    // 分类别轮流选取，避免决策挤掉全部假设和未解问题。
    const facts = [
      ['decision', task?.capsule?.decisions],
      ['hypothesis', task?.capsule?.hypotheses],
      ['openQuestion', task?.capsule?.openQuestions],
    ] as const
    const groups = facts.map(([category, values]) => ({
      category,
      items: (isArray(values) ? values : [])
        .filter(isString)
        .map((text) => text.trim())
        .filter(Boolean)
        .reverse(),
    }))
    const ordered = Array.from({ length: limit }, (_, index) =>
      groups.flatMap(({ category, items }) =>
        items[index] ? [{ category, text: items[index] }] : []
      )
    )
      .flat()
      .slice(0, limit)
    for (const fact of ordered)
      entries.push({
        kind: 'fact',
        category: fact.category,
        text: boundedExcerpt(fact.text, ActRuntimeTuning.handoffFactChars),
        status: 'model-interpretation',
      })
    const questions =
      active?.reset === reset ? active.items.filter((item) => item.kind === 'question') : []
    for (const item of questions.slice(0, limit))
      entries.push({
        kind: 'question',
        id: item.id,
        ref: activeRecord!.ref,
        text: skeletonLine(item.text),
        sources: item.sources.slice(0, limit),
        status: 'model-interpretation',
      })
    let omitted =
      Math.max(0, steps.length - limit) +
      Math.max(0, questions.length - limit) +
      groups.reduce((n, g) => n + g.items.length, 0) -
      ordered.length
    for (const record of records
      .filter((item) => item.title === 'context:active-transition')
      .reverse()) {
      const value = archivedJson(await this.storage.get(this.id, record.objectId))
      const changes = isArray(value.transitions) ? value.transitions : []
      omitted += Math.max(0, changes.length - limit)
      for (const change of changes.slice(0, limit)) {
        if (!isPlainObject(change) || !isPlainObject(change.prior) || !isString(change.prior.text))
          continue
        entries.push({
          kind: 'transition',
          ref: record.ref,
          text: skeletonLine(change.prior.text),
          status: `historical-model-interpretation:${String(change.status)}`,
        })
      }
    }
    for (const record of records
      .filter((item) => item.title.startsWith('script:') && item.title.endsWith(':result'))
      .reverse()) {
      const result = archivedJson(await this.storage.get(this.id, record.objectId))
      if (result.mode === 'observe') continue
      const failure = programFailure(result)
      if (failure)
        entries.push({
          kind: 'result',
          ref: record.ref,
          text: skeletonLine(failure.message),
          status: `execution-failed:${failure.code ?? 'unknown'}`,
        })
      const executionId = record.title.slice(7, -7)
      for (const effect of (task?.mandatory ?? [])
        .filter((item) => item.executionId === executionId && item.effect !== 'none')
        .slice(0, limit))
        entries.push({
          kind: 'effect',
          ref: record.ref,
          text: skeletonLine(effect.operation),
          status: prompt(
            this.promptLanguage,
            'context.history.effect',
            effect.effect,
            effect.outcome
          ),
        })
    }
    const handoff: SegmentHandoff = {
      origin: 'runtime-handoff',
      through: Math.max(reset, ...records.map((record) => record.sequence)),
      active:
        active && active.reset === reset && activeRecord
          ? { revision: active.revision, ref: activeRecord.ref }
          : undefined,
      entries,
      omitted,
      recall: prompt(this.promptLanguage, 'context.history.handoff'),
    }
    while (JSON.stringify(handoff).length > ActRuntimeTuning.handoffChars && !isEmpty(entries)) {
      entries.pop()
      omitted++
      Object.assign(handoff, { omitted })
    }
    signal.throwIfAborted()
    return handoff
  }

  public async seal(from: number, through: number, signal: AbortSignal): Promise<ContextRef> {
    signal.throwIfAborted()
    // 同步生成后再读候选与任务快照，核验仍以实际封卷时的授权和来源为准。
    await this.automatic?.beforeSeal(through, signal)
    // 只取骨架用得到的记录；任务元数据（写效果回执）随同一读快照返回
    const state = await this.snapshot([
      ...(this.automatic?.apply
        ? [
            { title: 'context-maintenance:prepared', latest: true },
            { title: 'context:segment', latest: true },
          ]
        : []),
      { kind: 'user', after: from, through },
      { kind: 'assistant', after: from, through },
      { kind: 'audit', title: 'model-tool-exchange', after: from },
      { titlePrefix: 'script:', titleSuffix: ':result', after: from, through },
      { titlePrefix: 'workspace:note:', after: from, through },
    ])
    if (!state) throw new AppError('UNAVAILABLE', '近期记录尚未建立')
    // 授权重置之前的记录不属于本代次，骨架也不收
    const start = Math.max(from, this.reset(state))
    if (!Number.isSafeInteger(through) || through <= start)
      throw new AppError('VALIDATION', '封卷区间为空')
    // 增量候选仅在封段时合并到不可变历史。冲突时不把旧建议嫁接到新版本。
    this.automatic?.cancel('seal')
    let historyRejection: ContextVolume['historyRejection']
    const prepared = await this.automatic?.candidate(
      state,
      start,
      through,
      this.reset(state),
      (entry) => {
        historyRejection = entry
      }
    )
    const covered = new Set(prepared?.narrative.evidence.map((ref) => ref.id))
    const available =
      ActRuntimeTuning.volumeSkeletonChars - (prepared ? JSON.stringify(prepared).length : 0)
    const { volume, concise } = await this.skeleton(
      state,
      start,
      through,
      signal,
      covered,
      available
    )
    if (prepared && concise.length <= available) {
      const body = JSON.stringify({ ...volume, skeleton: concise, prepared })
      const ref = await createContextReference(this.storage, this.id)
      const objectId = await this.storage.put(this.id, body)
      const { records: _records, ...metadata } = state
      signal.throwIfAborted()
      if (
        await this.storage.compareAndSwapMetadata(
          this.id,
          state.version,
          { ...metadata, version: state.version + 1 },
          [
            {
              ref,
              kind: 'checkpoint',
              title: 'context:volume',
              objectId,
              chars: body.length,
              sources: prepared.narrative.evidence,
              createdAt: new Date().toISOString(),
            },
          ]
        )
      ) {
        await this.merge(signal)
        return ref
      }
      if ((await this.currentBoundary(signal)) !== this.reset(state))
        throw new AppError('STALE_VIEW', '历史授权已变化')
    }
    const activityId = prepared?.activities?.at(-1)
    if (activityId)
      historyRejection = {
        activityId,
        reason: concise.length > available ? 'no-space' : 'conflict',
      }
    const sealed = await this.context.append(
      {
        kind: 'checkpoint',
        title: 'context:volume',
        body: JSON.stringify({ ...volume, historyRejection }),
        sources: [],
      },
      signal
    )
    await this.merge(signal)
    return sealed.ref
  }

  /** 同级卷超过上限时把最老的一批合并成上一级，逐级进行，目录条数因此有界。 */
  private async merge(signal: AbortSignal): Promise<void> {
    for (let level = 1; level < 16; level++) {
      const views = (await this.volumes(signal)).filter((item) => item.volume.level === level)
      if (views.length <= ActRuntimeTuning.volumeIndex) return
      const parts = views.slice(0, ActRuntimeTuning.volumeMerge)
      const merged: ContextVolume = {
        level: level + 1,
        from: parts[0]!.volume.from,
        through: parts.at(-1)!.volume.through,
        turns: parts.reduce((sum, item) => sum + item.volume.turns, 0),
        results: parts.reduce((sum, item) => sum + item.volume.results, 0),
        failures: parts.reduce((sum, item) => sum + item.volume.failures, 0),
        effects: parts.reduce((sum, item) => sum + item.volume.effects, 0),
        notes: [...new Set(parts.flatMap((item) => item.volume.notes))].slice(
          -ActRuntimeTuning.volumeNotes
        ),
        inputs: parts.reduce((sum, item) => sum + item.volume.inputs, 0),
        skeleton: '',
        parts: parts.map((item) => item.ref),
      }
      await this.context.append(
        {
          kind: 'checkpoint',
          title: 'context:volume',
          body: JSON.stringify(merged),
          sources: [],
        },
        signal
      )
    }
  }

  /** 逐轮一行的规则骨架：模型说明首行、结果状态、写效果、改过的笔记、用户输入；不调用模型。 */
  private async skeleton(
    state: ContextState,
    from: number,
    through: number,
    signal: AbortSignal,
    covered: ReadonlySet<string>,
    available: number
  ): Promise<{ volume: ContextVolume; concise: string }> {
    const exchanges = await this.exchanges(state.records, from, signal)
    const records = state.records.filter(
      (record) =>
        record.sequence > from &&
        record.sequence <= through &&
        !exchanges.dynamic.has(record.ref.id)
    )
    const lines: string[] = []
    const redundant = new Set<number>()
    const notes = new Map<string, string>()
    const executions = new Set<string>()
    let turns = 0
    let results = 0
    let failures = 0
    let inputs = 0
    for (const record of records) {
      signal.throwIfAborted()
      if (record.kind === 'user') {
        inputs++
        const input = await this.context.readInput(record.ref, {
          limit: ActRuntimeTuning.volumeLineChars,
        })
        lines.push(
          prompt(
            this.promptLanguage,
            'context.history.user',
            record.sequence,
            skeletonLine(input.text.split('\n')[0] ?? '')
          )
        )
      } else if (record.kind === 'assistant') {
        turns++
        if (covered.has(record.ref.id)) redundant.add(lines.length)
        const prose = responseProseText(
          (await this.storage.get(this.id, record.objectId)) ?? ''
        )?.split('\n')[0]
        lines.push(
          prompt(
            this.promptLanguage,
            'context.history.assistant',
            record.sequence,
            skeletonLine(prose ?? prompt(this.promptLanguage, 'context.history.program-only'))
          )
        )
      } else if (/^script:(?:[a-f0-9]{8}|[0-9a-f-]{36}):result$/u.test(record.title)) {
        const body = archivedJson(await this.storage.get(this.id, record.objectId)) as {
          mode?: unknown
          output?: { blocks?: unknown }
        }
        if (body.mode === 'observe') continue
        results++
        executions.add(record.title.slice(7, -7))
        const failure = programFailure(body)
        if (failure) failures++
        else if (covered.has(record.ref.id)) redundant.add(lines.length)
        const keys = isArray(body.output?.blocks)
          ? body.output.blocks
              .map((block) => (block as { key?: unknown }).key)
              .filter((key): key is string => isString(key))
          : []
        lines.push(
          prompt(
            this.promptLanguage,
            'context.history.result',
            record.sequence,
            failure
              ? prompt(
                  this.promptLanguage,
                  'context.history.failure',
                  failure.code ?? '',
                  skeletonLine(failure.message)
                ).trim()
              : prompt(this.promptLanguage, 'context.history.success'),
            keys.length
              ? prompt(this.promptLanguage, 'context.history.keys', keys.slice(0, 8).join(', '))
              : '',
            record.chars
          )
        )
      } else if (record.title.startsWith('workspace:note:')) {
        const note = archivedJson(await this.storage.get(this.id, record.objectId))
        if (isString(note.key)) notes.set(note.key, `${note.key}@${String(note.revision)}`)
      }
    }
    const effects = (state.task?.mandatory ?? []).filter(
      (item) => executions.has(item.executionId) && item.effect !== 'none'
    )
    for (const effect of effects.slice(0, 16))
      lines.push(
        prompt(
          this.promptLanguage,
          'context.history.write',
          effect.operation,
          effect.effect,
          effect.outcome
        )
      )
    if (notes.size)
      lines.push(
        prompt(this.promptLanguage, 'context.history.notes', [...notes.values()].join(', '))
      )
    return {
      concise: covered.size
        ? boundedSkeleton(
            lines.filter((_, i) => !redundant.has(i)),
            this.promptLanguage,
            available
          )
        : '',
      volume: {
        level: 1,
        from,
        through,
        turns,
        results,
        failures,
        effects: effects.length,
        notes: [...notes.values()].slice(-ActRuntimeTuning.volumeNotes),
        inputs,
        skeleton: boundedSkeleton(lines, this.promptLanguage),
      },
    }
  }

  public async narrate(
    volume: ContextRef,
    narrative: VolumeNarrative,
    signal: AbortSignal
  ): Promise<ContextRef> {
    signal.throwIfAborted()
    if (
      !isString(narrative.summary) ||
      !narrative.summary.trim() ||
      narrative.summary.length > ContextPatchLimits.summaryChars ||
      !isArray(narrative.unresolved) ||
      !isArray(narrative.negativeAttempts) ||
      !isArray(narrative.evidence) ||
      narrative.unresolved.length > ContextPatchLimits.unresolved ||
      narrative.negativeAttempts.length > ContextPatchLimits.unresolved ||
      [...narrative.unresolved, ...narrative.negativeAttempts].some(
        (item) => !isString(item) || item.length > ContextPatchLimits.unresolvedChars
      ) ||
      narrative.evidence.length > ContextPatchLimits.items
    )
      throw new AppError('VALIDATION', '卷叙事格式或大小无效')
    const state = await this.snapshot([
      { title: 'context:volume' },
      ...narrative.evidence.map((ref) => ({ refId: ref.id })),
    ])
    const reset = this.reset(state)
    const records = (state?.records ?? []).filter((record) => record.sequence > reset)
    const sealed = records.find(
      (record) => record.title === 'context:volume' && record.ref.id === volume.id
    )
    if (volume.sessionId !== this.id || !sealed)
      throw new AppError('NOT_FOUND', '要写叙事的卷不在当前授权代次')
    const through = (
      JSON.parse((await this.storage.get(this.id, sealed.objectId))!) as ContextVolume
    ).through
    const available = new Map(records.map((record) => [record.ref.id, record]))
    const invalid = narrative.evidence.filter(
      (ref) => ref.sessionId !== this.id || !available.has(ref.id)
    )
    if (!isEmpty(invalid))
      throw new AppError(
        'PERMISSION',
        `卷叙事 evidence 中这些引用不在当前授权范围：${JSON.stringify(invalid)}；请使用当前快照提供的引用`
      )
    for (const ref of narrative.evidence) {
      const evidence = available.get(ref.id)!
      if (evidence.sequence > through)
        throw new AppError(
          'CONTEXT_NARRATIVE_RANGE',
          `卷叙事 evidence 的引用 ${JSON.stringify(ref)} 超过卷末序号 ${through}；后续工作保留在当前记录中`
        )
    }
    const record = await this.context.append(
      {
        kind: 'checkpoint',
        title: 'context:volume-narrative',
        body: JSON.stringify({ volume, ...narrative }),
        sources: [volume, ...narrative.evidence],
      },
      signal
    )
    return record.ref
  }

  public async commit(segment: ContextSegment, signal: AbortSignal): Promise<void> {
    await this.context.append(
      { kind: 'audit', title: 'context:segment', body: JSON.stringify(segment), sources: [] },
      signal
    )
  }

  public retention(segment: ContextSegment): number {
    const last = this.automatic?.retention
    return last?.segment === segment.id && last.revision === segment.revision ? last.share : 0
  }

  public async cut(
    segment: ContextSegment,
    keep: number,
    signal: AbortSignal,
    share = 0
  ): Promise<Optional<number>> {
    signal.throwIfAborted()
    const state = await this.snapshot([
      { kind: 'assistant', after: segment.from },
      { kind: 'audit', title: 'model-tool-exchange', after: segment.from },
      { titlePrefix: 'script:', titleSuffix: ':result', after: segment.from },
    ])
    const reset = this.reset(state)
    const exchanges = await this.exchanges(state?.records ?? [], reset, signal)
    const records = []
    for (const record of state?.records ?? []) {
      if (
        record.sequence <= Math.max(reset, segment.from) ||
        exchanges.dynamic.has(record.ref.id) ||
        !(
          record.kind === 'assistant' ||
          /^script:(?:[a-f0-9]{8}|[0-9a-f-]{36}):result$/u.test(record.title)
        ) ||
        (record.kind !== 'assistant' && (await this.observation(record.objectId)))
      )
        continue
      records.push(record)
    }
    const responses = records.filter((record) => record.kind === 'assistant')
    if (responses.length < 3) return undefined
    const first = Math.min(
      responses.at(-2)!.sequence,
      records.at(-Math.max(1, Math.min(keep, records.length)))!.sequence
    )
    let through = first - 1
    if (share > 0) {
      // 以完整响应及其回执为单位从后往前选。刚完成的执行可能尚未冻结，仍有原有最小保留量兜底。
      const sizes = new Map(segment.entries.map((entry) => [entry.ref, entry.chars]))
      let remaining =
        records.reduce((sum, record) => sum + (sizes.get(record.ref.id) ?? 0), 0) * share
      const minimum = responses.findLast((response) => response.sequence <= first)
      if (!minimum || minimum === responses[0]) return
      through = minimum.sequence - 1
      for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i]!
        remaining -= sizes.get(record.ref.id) ?? 0
        if (remaining < 0 || record === responses[0]) break
        if (record.kind === 'assistant') through = Math.min(through, record.sequence - 1)
      }
    }
    return responses.some((record) => record.sequence <= through) ? through : undefined
  }

  public async currentBoundary(signal: AbortSignal): Promise<number> {
    signal.throwIfAborted()
    const state = await this.snapshot([])
    signal.throwIfAborted()
    return this.reset(state)
  }
}
