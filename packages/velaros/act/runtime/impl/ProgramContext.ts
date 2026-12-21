import type {
  ContextContent,
  ContextRecord,
  ContextRecordSelection,
  ContextRecordSnapshot,
  ContextRef,
  ContextRuntime,
  ContextStorage,
  ModelView,
} from '@velaros-ai/context'
import { createContextReference } from '@velaros-ai/context'
import { ContextLimits } from '@velaros-ai/context'
import {
  isArray,
  isFalse,
  isNull,
  isNumber,
  isPlainObject,
  isString,
  isUndefined,
  Log,
  toNullable,
  toOptional,
} from '@velaros-ai/core'
import { isEmpty } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModelImage, ModuleBinding } from '@velaros-ai/kernel'
import { ModelImageLimits } from '@velaros-ai/kernel'
import {
  type CodeProgramRequest,
  type ScriptOutputCapture,
  type ScriptOutputDisplay,
  type ScriptOutputEdit,
  type ScriptOutputFormat,
  type ScriptOutputProjection,
  scriptOutputs,
  type ScriptOutputSummary,
} from '@velaros-ai/script'

import { ScriptLeaseLimits } from '../../system/contract/constants.js'
import type { ProgramCatalogPort } from '../../system/contract/requires.js'
import type { ResultReleased, ResultRetained } from '../../system/types/memory.js'
import type {
  ProgramDescribeInput,
  ProgramDescriptor,
  ProgramPage,
  ProgramPublishInput,
  ProgramQuery,
} from '../../system/types/programs.js'
import { ObservationLimits } from '../contract/constants.js'
import { observationExpired, retireObservation } from '../utils/snapshot-observation.js'
import type { ProgramCatalogValidator, VelarosContextOptions } from '../contract/requires.js'
import type { ExecutionOutputState } from '../types/execution-output.js'
import type { MemoryReadDelivery } from '../types/memory.js'
import type {
  ObservationContentLocator,
  ObservationHistoryListing,
  ObservationHistoryRequest,
  ObservationSnapshotContent,
  ObservationSnapshotSummary,
  ObservationSnapshotTransition,
} from '../types/observation.js'
import type { PreparedScript, PreparedTaskPlan } from '../types/program.js'
import type { ScriptRetention } from '../types/results.js'
import type { UserImageArchive } from '../types/runtime.js'
import type {
  ObservationCollection,
  ProgramLeaseState,
  ScriptControlIdentity,
  ScriptJob,
  ScriptProgramVersion,
} from '../types/runtime.js'
import type {
  SegmentEntry,
  SegmentOutputCoverage,
  SegmentOutputProof,
  SegmentOutputView,
} from '../types/segment.js'
import type { ScriptSubmissionReceipt } from '../types/session.js'
import { executionMaterial, projectMaterial } from '../utils/materials.js'
import { catalogPublication, catalogQuery } from '../utils/program-catalog.js'
import {
  allocateProgramResultBudgets,
  checkProgramResultRecord,
  programContentChange,
  programContentText,
  programCoveredOutputs,
  programFailure,
  programOutputViews,
} from '../utils/program-context.js'
import { prompt } from '../utils/prompts.generated.js'
import { childAnswerText } from '../utils/tracePresentation.js'
import { ActRuntimeTuning } from '../utils/tuning.js'

/** 与 ContextStorage 共用记录的脚本上下文及可见租约。 */
export interface ProgramContextApi {
  /** 当前会话源码归档上的持久程序目录；发布仍重新检查当前授权。 */
  readonly catalog: ProgramCatalogPort
  /** 绑定待交付内容接受时的任务与授权水位；模型请求必须仍属于当前任务。 */
  observationDeliveryOwner(signal: AbortSignal, requestRef?: ContextRef): Promise<string>
  /** 同值不增加历史；目录只引用已归档的真实采集或结果。 */
  recordObservationSnapshot(
    input: {
      sourceRef: string
      fingerprint: string
      scopeFingerprint: string
      observedAt: string
      chars: number
      locator: ObservationContentLocator
      captureRef?: ContextRef
      resultRef?: ContextRef
    },
    signal: AbortSignal
  ): Promise<string>
  /** 只读取当前会话与授权范围的小型目录。 */
  listObservationSnapshots(
    input: Extract<ObservationHistoryRequest, { kind: 'list' }>,
    scopeFingerprint: string,
    signal: AbortSignal
  ): Promise<ObservationHistoryListing>
  /** 正文仍由原始结果或权威 journal 提供。 */
  readObservationSnapshot(
    snapshotId: string,
    scopeFingerprint: string,
    signal: AbortSignal
  ): Promise<{ summary: ObservationSnapshotSummary; content: ObservationSnapshotContent }>
  /** 排入下一真实请求，失败或取消不消费待交付引用。 */
  stageDynamicExchange(ref: ContextRef, signal: AbortSignal): Promise<void>
  /** 最终发布帧固定本次实际交付的引用，响应接纳后消费。 */
  registerDynamicDelivery(
    id: string,
    selectionRef: Optional<string>,
    exchanges: readonly ContextRef[],
    signal: AbortSignal
  ): Promise<void>
  /** 保存实际采集或复用决定；仅消耗本次准备时看到的刷新身份。 */
  observationCollection(collection: ObservationCollection, refresh?: string): Promise<void>
  /** 更新真实观察健康状态；未知效果立即暂停，源码实质修改才能恢复。 */
  observeHealth(
    sourceRef: string,
    resultRef: string,
    success: boolean,
    uncertain: boolean
  ): Promise<void>
  /** 读取已保存的观察代码引用与租约计数。 */
  state(): Promise<ProgramLeaseState>
  /** 当前源码的不可变谱系，旧版源码可以没有谱系记录。 */
  version(ref: string): Promise<Optional<ScriptProgramVersion>>
  /** 获取已发布的提交回执；同一身份不同输入拒绝。 */
  receipt(control: ScriptControlIdentity): Promise<Optional<ScriptSubmissionReceipt>>
  /** 原子发布源码、观察版本、执行占位及已接纳计划，返回是否由本调用占位。 */
  publish(
    prepared: readonly PreparedScript[],
    control: ScriptControlIdentity,
    receipt: ScriptSubmissionReceipt,
    activate: boolean,
    visible: boolean,
    signal: AbortSignal,
    plan?: PreparedTaskPlan,
    modelObservation?: boolean,
    observationTurns?: number
  ): Promise<{ receipt: ScriptSubmissionReceipt; claimed: boolean }>
  /** 原子发布仅改变展示规则的观察源码版本，不运行采集。 */
  editObservation(
    sourceRef: string,
    edit: ScriptOutputEdit,
    reason: string,
    signal: AbortSignal
  ): Promise<string>
  /** 将已占位的一次执行记录为完成；回执丢失时占位仍禁止自动重跑。 */
  finish(
    control: ScriptControlIdentity,
    receipt: ScriptSubmissionReceipt
  ): Promise<ScriptSubmissionReceipt>
  /** 追加一次执行结果的可见租约。 */
  add(
    ref: ContextRef,
    source: ContextRef,
    executionId: string,
    turns: ScriptRetention
  ): Promise<void>
  /** 保存已受理的任务状态，真实结果仍由同一 journal 和结果记录提供。 */
  job(job: ScriptJob): Promise<void>
  /** 更新过程输出时保持并发到达的终态。 */
  progress(executionId: string, output: ExecutionOutputState): Promise<void>
  /** 原子登记停止请求，不覆盖已经到达的输出或终态。 */
  requestStop(executionId: string): Promise<void>
  /** 按当前会话读取不可变的完整脚本底稿。 */
  readProgram(ref: string, offset?: number, limit?: number): Promise<ContextContent>
  /** 明确读取原始结果，读取本身不延长自动展示。 */
  read(ref: string, offset?: number, limit?: number): Promise<ContextContent>
  /** 有限重设租期。 */
  retain(ref: string, turns: ScriptRetention, signal?: AbortSignal): Promise<ResultRetained>
  /** 装配观察结果、有效租约、最小事实；原始事实仍由现有视图管理。 */
  project(
    view: ModelView,
    observation: Optional<ContextRef>,
    images: readonly ModelImage[],
    signal: AbortSignal,
    maxChars?: number,
    retained?: ReadonlyArray<Pick<SegmentEntry, 'ref' | 'outputViews' | 'fullMaterial'>>,
    candidate?: boolean,
    maxImages?: number
  ): Promise<{
    body: string
    /** 本地候选正式发布时才登记，默认 project 已登记。 */
    registerFrame?: () => Promise<void>
    images: readonly ModelImage[]
    prompt: string
    /** 租约有效、但因本帧容量放不下而没有列出的结果。 */
    squeezed: readonly string[]
    /** 只供宿主按当前实际历史逐块核对覆盖，不进入帧正文。 */
    outputCoverage?: readonly SegmentOutputCoverage[]
    /** 宿主投影预算；旧注入缺省时保持未知，不进入模型正文。 */
    budget?: {
      maxChars: number
      resultBudgetChars: number
      excerptChars: number
      visibleResults: number
    }
  }>
  /** 显式释放材料可见性，原始记录保持。 */
  release(ref: string, signal?: AbortSignal): Promise<ResultReleased>
  /** 释放已随历史封段的 segment 租约，不影响显式轮数和 task 租约。 */
  endSegment(refs: readonly string[], signal: AbortSignal): Promise<void>
  /** 采集前退役已用尽的观察，允许最后一轮提交显式续期。 */
  expireObservation(signal: AbortSignal): Promise<void>
  /** 结束逻辑任务的 segment 和 task 期限。 */
  endTask(): Promise<void>
  /** 历史投影进一步裁剪后，只确认实际携带正文的引用。 */
  delivered(frameId: string, refs: readonly string[], signal: AbortSignal): Promise<void>
  /** 成功业务回合扣减一次，同一帧幂等。 */
  consume(frameId: string, signal: AbortSignal): Promise<void>
}

/** 程序选择与可见租约使用原有会话审计记录，正文始终按引用召回。 */
export class ProgramContext implements ProgramContextApi {
  // 同一帧可能因预算反复投影。只缓存最近一次拼图，不保留解码后的像素。
  private reviewAnswer?: { id: string; text: string; chars: number }
  private overview?: { batchId: string; image: ModelImage | null }
  public readonly catalog: ProgramCatalogPort = {
    publish: (input, signal) => this.catalogPublish(input, signal),
    list: (input, signal) => this.catalogList(input, signal),
    describe: (input, signal) => this.catalogDescribe(input, signal),
  }

  public constructor(
    private readonly sessionId: string,
    private readonly context: ContextRuntime,
    private readonly storage: ContextStorage,
    private readonly catalogValidator?: ProgramCatalogValidator,
    private readonly promptLanguage?: 'en' | 'zh',
    private readonly imageOverview?: VelarosContextOptions['imageOverview']
  ) {}

  /** 自动派发的子任务没有主线脚本接收正文。按不可变结果引用取一次末次回答，只向工作帧交付有界摘录。 */
  private async reviewPreview(ref: ContextRef, maxChars: number) {
    if (ref.sessionId !== this.sessionId || maxChars < 1) return
    if (this.reviewAnswer?.id !== ref.id) {
      const { record } = await this.context.read(ref, { limit: 1 })
      if (record.title !== 'act:child-result') return
      const raw = await this.storage.get(this.sessionId, record.objectId)
      if (!raw) return
      const answer = childAnswerText(JSON.parse(raw))
      this.reviewAnswer = {
        id: ref.id,
        text: answer.slice(0, ActRuntimeTuning.reviewAnswerChars),
        chars: answer.length,
      }
    }
    const text = this.reviewAnswer.text.slice(0, maxChars)
    if (text) return { text, omittedChars: this.reviewAnswer.chars - text.length }
  }

  private async catalogPublish(
    request: ProgramPublishInput,
    signal: AbortSignal
  ): Promise<ProgramDescriptor> {
    const input = catalogPublication(request)
    if (!this.catalogValidator)
      throw AppError.withFields('UNAVAILABLE', '程序检查端口未装配', { effect: 'none' })
    const program: CodeProgramRequest = { source: input.source, modules: input.modules }
    let dependencies: readonly ModuleBinding[]
    try {
      dependencies = await this.catalogValidator.validate(program, signal)
    } catch (error) {
      const failure = AppError.from(error)
      throw AppError.withFields(failure.code, failure.message, { effect: 'none' })
    }
    const sourceRef = (await createContextReference(this.storage, this.sessionId)).id
    const descriptor: ProgramDescriptor = {
      name: input.name,
      revision: (input.baseRevision ?? 0) + 1,
      purpose: input.purpose,
      inputDescription: input.inputDescription,
      sourceRef,
      contentRevision: scriptOutputs.hash(program),
      dependencies,
    }
    const additions = [
      await this.record(`script:${sourceRef}`, JSON.stringify(program), sourceRef),
      await this.record(
        `script:version:${sourceRef}`,
        JSON.stringify({ sourceRef, baseObservation: null, kind: 'execution' }),
        undefined,
        [{ sessionId: this.sessionId, id: sourceRef }]
      ),
      await this.record(`script:catalog:${sourceRef}`, JSON.stringify(descriptor), undefined, [
        { sessionId: this.sessionId, id: sourceRef },
      ]),
    ]
    await this.update(
      (state, reset) => {
        const catalog = state.programCatalogReset === reset ? state.programCatalog : undefined
        const previous = catalog?.[input.name]
        if ((previous?.revision ?? 0) !== (input.baseRevision ?? 0))
          throw AppError.withFields(
            'CONFLICT',
            '程序名称版本已经变化；读取当前 revision 后再发布',
            { effect: 'none' }
          )
        return {
          ...state,
          programCatalogReset: reset,
          programCatalog: { ...catalog, [input.name]: descriptor },
        }
      },
      additions,
      signal
    )
    return descriptor
  }

  private async catalogAvailable(
    descriptor: ProgramDescriptor,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!this.catalogValidator) return false
    const snapshot = await this.snapshot([
      { refId: descriptor.sourceRef },
      { title: 'search:history-reset', latest: true },
    ])
    const source = snapshot?.records.find((item) => item.ref.id === descriptor.sourceRef)
    const reset = Math.max(
      snapshot?.metadata.task?.startedSequence ?? 0,
      snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
    )
    if (!source || source.sequence <= reset) return false
    const material = await this.readProgram(descriptor.sourceRef, 0, 1)
    try {
      if (await this.catalogValidator.unchanged(descriptor.dependencies, signal)) return true
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof AppError) || !['PERMISSION', 'NOT_FOUND'].includes(error.code))
        throw error
      Log.tag('ActRuntime').debug('程序目录项失去当前授权或依赖挂载', { error })
      return false
    }
    const raw = await this.storage.get(this.sessionId, material.record.objectId)
    if (isNull(raw)) return false
    const program = JSON.parse(raw) as CodeProgramRequest
    try {
      await this.catalogValidator.validate(program, signal)
      return true
    } catch (error) {
      signal.throwIfAborted()
      if (
        !(error instanceof AppError) ||
        !['VALIDATION', 'PERMISSION', 'NOT_FOUND'].includes(error.code)
      )
        throw error
      Log.tag('ActRuntime').debug('程序目录项未通过当前源码与 import 检查', { error })
      return false
    }
  }

  private async catalogList(input: ProgramQuery, signal: AbortSignal): Promise<ProgramPage> {
    const { query, offset, limit } = catalogQuery(input)
    const items: ProgramDescriptor[] = []
    for (const descriptor of Object.values((await this.state()).programCatalog ?? {})) {
      signal.throwIfAborted()
      if (
        query &&
        !`${descriptor.name}\n${descriptor.purpose}`.toLowerCase().includes(query.toLowerCase())
      )
        continue
      if (await this.catalogAvailable(descriptor, signal)) items.push(descriptor)
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    return {
      items: items.slice(offset, offset + limit),
      nextOffset: offset + limit < items.length ? offset + limit : null,
    }
  }

  private async catalogDescribe(
    input: ProgramDescribeInput,
    signal: AbortSignal
  ): Promise<ProgramDescriptor> {
    if (
      !isPlainObject(input) ||
      Object.keys(input).length !== 1 ||
      !('name' in input ? isString(input.name) : 'sourceRef' in input && isString(input.sourceRef))
    )
      throw new AppError('VALIDATION', 'describe 需要 name 或 sourceRef')
    let descriptor: Optional<ProgramDescriptor>
    if ('name' in input) descriptor = (await this.state()).programCatalog?.[input.name]
    else {
      const record = (
        await this.snapshot([{ title: `script:catalog:${input.sourceRef}`, latest: true }])
      )?.records.findLast((item) => item.title === `script:catalog:${input.sourceRef}`)
      const raw = record ? await this.storage.get(this.sessionId, record.objectId) : null
      if (!isNull(raw)) descriptor = JSON.parse(raw)
    }
    if (!descriptor || !(await this.catalogAvailable(descriptor, signal)))
      throw new AppError('NOT_FOUND', '当前授权与重置范围内没有该程序')
    return descriptor
  }

  private dynamicOwner(snapshot: Nullable<ContextRecordSnapshot>): string {
    return scriptOutputs.hash({
      sessionId: this.sessionId,
      taskId: snapshot?.metadata.task?.id,
      startedSequence: snapshot?.metadata.task?.startedSequence ?? 0,
      reset:
        snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0,
    })
  }

  public async observationDeliveryOwner(
    signal: AbortSignal,
    requestRef?: ContextRef
  ): Promise<string> {
    let snapshot = await this.snapshot([
      { title: 'search:history-reset', latest: true },
      ...(requestRef ? [{ refId: requestRef.id }] : []),
    ])
    if (requestRef) {
      const origin = snapshot?.records.find((item) => item.ref.id === requestRef.id)
      let record = origin?.title === 'model-request' ? origin : undefined
      let assistant = origin?.kind === 'assistant' ? origin : undefined
      if (origin?.title === 'script:dispatch')
        assistant = (
          await this.snapshot(origin.sources.map((source) => ({ refId: source.id })))
        )?.records.find((item) => item.kind === 'assistant')
      if (assistant)
        record = (
          await this.snapshot(assistant.sources.map((source) => ({ refId: source.id })))
        )?.records.find(
          (item) => item.title === 'model-request' && item.sequence < assistant!.sequence
        )
      const raw = record ? await this.storage.get(this.sessionId, record.objectId) : null
      if (requestRef.sessionId !== this.sessionId || !record || isNull(raw))
        throw new AppError('STALE_VIEW', '动态交付缺少已接受的原始模型请求')
      const request = JSON.parse(raw)
      const frameRef = request.frameRef as Optional<ContextRef>
      if (!frameRef || frameRef.sessionId !== this.sessionId || !isString(frameRef.id))
        throw new AppError('STALE_VIEW', '原始请求缺少已发布帧的归属证据')
      snapshot = await this.snapshot([
        { title: 'search:history-reset', latest: true },
        { refId: frameRef.id },
      ])
      const frameRecord = snapshot?.records.find(
        (item) => item.ref.id === frameRef.id && item.title.startsWith('context:frame:')
      )
      const frameRaw = frameRecord
        ? await this.storage.get(this.sessionId, frameRecord.objectId)
        : null
      if (!frameRecord || isNull(frameRaw))
        throw new AppError('STALE_VIEW', '动态交付的原始发布帧缺失')
      const frame = JSON.parse(frameRaw)
      const reset = Math.max(
        snapshot?.metadata.task?.startedSequence ?? 0,
        snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
      )
      if (
        !isString(frame.taskId) ||
        frame.taskId !== snapshot?.metadata.task?.id ||
        frame.taskStartedSequence !== snapshot?.metadata.task?.startedSequence ||
        frame.authorizationReset !== reset ||
        frameRecord.title !== `context:frame:${frame.frameId}` ||
        frameRecord.sequence >= record.sequence ||
        record.sequence <= reset ||
        (!isUndefined(request.budgetRequest?.taskId) &&
          request.budgetRequest.taskId !== frame.taskId)
      )
        throw new AppError('STALE_VIEW', '原生调用的原始请求不属于当前任务授权范围')
    }
    signal.throwIfAborted()
    return this.dynamicOwner(snapshot)
  }

  public async recordObservationSnapshot(
    input: {
      sourceRef: string
      fingerprint: string
      scopeFingerprint: string
      observedAt: string
      chars: number
      locator: ObservationContentLocator
      captureRef?: ContextRef
      resultRef?: ContextRef
    },
    signal: AbortSignal
  ): Promise<string> {
    const previous = (await this.state()).observationHistoryHead
    if (
      previous?.sourceRef === input.sourceRef &&
      previous.fingerprint === input.fingerprint &&
      previous.scopeFingerprint === input.scopeFingerprint
    )
      return previous.snapshotId
    const contentTitle = `observation:content:${input.scopeFingerprint}:${input.fingerprint}`
    const saved = (await this.snapshot([{ title: contentTitle, latest: true }]))?.records[0]
    const locatorRef =
      input.locator.kind === 'capture' ? input.locator.captureRef : input.locator.resultRef
    const content: ObservationSnapshotContent = {
      fingerprint: input.fingerprint,
      locator: input.locator,
      chars: input.chars,
    }
    const contentRecord =
      saved ?? (await this.record(contentTitle, JSON.stringify(content), undefined, [locatorRef]))
    const revision =
      (previous?.scopeFingerprint === input.scopeFingerprint ? previous.revision : 0) + 1
    const transition: ObservationSnapshotTransition = {
      sourceRef: { sessionId: this.sessionId, id: input.sourceRef },
      contentRef: contentRecord.ref,
      captureRef: toOptional(input.captureRef),
      resultRef: toOptional(input.resultRef),
      revision,
      observedAt: input.observedAt,
      scopeFingerprint: input.scopeFingerprint,
    }
    const record = await this.record(
      'observation:snapshot',
      JSON.stringify(transition),
      undefined,
      [
        transition.sourceRef,
        contentRecord.ref,
        ...(input.captureRef ? [input.captureRef] : []),
        ...(input.resultRef ? [input.resultRef] : []),
      ]
    )
    await this.update(
      (state) => {
        if (
          state.observation !== input.sourceRef ||
          state.observationHistoryHead?.snapshotId !== previous?.snapshotId
        )
          throw new AppError('STALE_VIEW', '观察历史发布期间程序或历史头已经变化')
        return {
          ...state,
          observationHistoryHead: {
            snapshotId: record.ref.id,
            sourceRef: input.sourceRef,
            fingerprint: input.fingerprint,
            scopeFingerprint: input.scopeFingerprint,
            revision,
          },
        }
      },
      [...(saved ? [] : [contentRecord]), record],
      signal
    )
    return record.ref.id
  }

  public async readObservationSnapshot(
    snapshotId: string,
    scopeFingerprint: string,
    signal: AbortSignal
  ): Promise<{ summary: ObservationSnapshotSummary; content: ObservationSnapshotContent }> {
    signal.throwIfAborted()
    const selected = await this.snapshot([{ refId: snapshotId }])
    const record = selected?.records.find(
      (item) => item.ref.id === snapshotId && item.title === 'observation:snapshot'
    )
    if (!record) throw new AppError('NOT_FOUND', '当前会话没有该观察快照')
    const body = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(body)) throw new AppError('NOT_FOUND', '观察快照目录原文缺失')
    const transition = JSON.parse(body) as ObservationSnapshotTransition
    if (
      !isPlainObject(transition) ||
      !isPlainObject(transition.sourceRef) ||
      !isPlainObject(transition.contentRef) ||
      !isString(transition.sourceRef.id) ||
      !isString(transition.contentRef.id) ||
      !Number.isSafeInteger(transition.revision) ||
      transition.revision < 1 ||
      !isString(transition.observedAt)
    )
      throw new AppError('UNAVAILABLE', '观察快照目录损坏')
    if (
      transition.scopeFingerprint !== scopeFingerprint ||
      transition.sourceRef.sessionId !== this.sessionId ||
      transition.contentRef.sessionId !== this.sessionId
    )
      throw new AppError('PERMISSION', '观察快照不在当前会话授权范围')
    const contents = await this.snapshot([{ refId: transition.contentRef.id }])
    const contentRecord = contents?.records.find(
      (item) =>
        item.ref.id === transition.contentRef.id &&
        item.title.startsWith(`observation:content:${scopeFingerprint}:`)
    )
    const raw = contentRecord
      ? await this.storage.get(this.sessionId, contentRecord.objectId)
      : null
    if (isNull(raw)) throw new AppError('NOT_FOUND', '观察快照内容引用缺失')
    const content = JSON.parse(raw) as ObservationSnapshotContent
    if (
      !isPlainObject(content) ||
      !isPlainObject(content.locator) ||
      !['capture', 'result'].includes(content.locator.kind) ||
      (content.locator.kind === 'capture' && !isString(content.locator.invocationId)) ||
      !isString(content.fingerprint) ||
      !Number.isSafeInteger(content.chars) ||
      content.chars < 0
    )
      throw new AppError('UNAVAILABLE', '观察快照内容目录损坏')
    const ref =
      content.locator.kind === 'capture' ? content.locator.captureRef : content.locator.resultRef
    if (
      !isPlainObject(ref) ||
      !isString(ref.id) ||
      ref.sessionId !== this.sessionId ||
      contentRecord!.title !== `observation:content:${scopeFingerprint}:${content.fingerprint}`
    )
      throw new AppError('PERMISSION', '观察快照正文归属无效')
    signal.throwIfAborted()
    return {
      summary: {
        snapshotId,
        sourceRef: transition.sourceRef.id,
        revision: transition.revision,
        observedAt: transition.observedAt,
        fingerprint: content.fingerprint,
        chars: content.chars,
        available: true,
      },
      content,
    }
  }

  public async listObservationSnapshots(
    input: Extract<ObservationHistoryRequest, { kind: 'list' }>,
    scopeFingerprint: string,
    signal: AbortSignal
  ): Promise<ObservationHistoryListing> {
    const limit = input.limit ?? ObservationLimits.defaultList
    let after = 0
    let through: number
    if (input.cursor) {
      let cursor: { after: number; through: number; scope: string; sessionId: string }
      try {
        cursor = JSON.parse(input.cursor)
      } catch {
        throw new AppError('VALIDATION', '观察历史游标无效')
      }
      if (
        !isPlainObject(cursor) ||
        !Number.isSafeInteger(cursor.after) ||
        cursor.after < 0 ||
        !Number.isSafeInteger(cursor.through) ||
        cursor.through < cursor.after ||
        cursor.scope !== scopeFingerprint ||
        cursor.sessionId !== this.sessionId
      )
        throw new AppError('PERMISSION', '观察历史游标不在当前会话授权范围')
      after = cursor.after
      through = cursor.through
    } else {
      through =
        (await this.snapshot([{ title: 'observation:snapshot', latest: true }]))?.records[0]
          ?.sequence ?? 0
    }
    const selected = await this.snapshot([
      { title: 'observation:snapshot', after, through, first: limit + 1 },
    ])
    const entries: ObservationSnapshotSummary[] = []
    let last = after
    const records = selected?.records ?? []
    let more = records.length > limit
    for (const record of records.slice(0, limit)) {
      signal.throwIfAborted()
      try {
        const snapshot = await this.readObservationSnapshot(record.ref.id, scopeFingerprint, signal)
        const cursor = JSON.stringify({
          after: record.sequence,
          through,
          scope: scopeFingerprint,
          sessionId: this.sessionId,
        })
        if (
          JSON.stringify({
            kind: 'list',
            entries: [...entries, snapshot.summary],
            nextCursor: cursor,
          }).length > ObservationLimits.maxReadChars
        ) {
          more = true
          break
        }
        entries.push(snapshot.summary)
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'PERMISSION') throw error
      }
      last = record.sequence
    }
    return {
      kind: 'list',
      entries,
      nextCursor: more
        ? JSON.stringify({
            after: last,
            through,
            scope: scopeFingerprint,
            sessionId: this.sessionId,
          })
        : null,
    }
  }

  public async stageDynamicExchange(ref: ContextRef, signal: AbortSignal): Promise<void> {
    if (ref.sessionId !== this.sessionId) throw new AppError('PERMISSION', '动态往返不属于当前会话')
    const record = await this.context.read(ref, { limit: 1 })
    if (record.record.title !== 'model-tool-exchange')
      throw new AppError('VALIDATION', '动态往返引用类型无效')
    const raw = await this.storage.get(this.sessionId, record.record.objectId)
    if (isNull(raw) || JSON.parse(raw).delivery !== 'dynamic')
      throw new AppError('VALIDATION', '往返记录没有声明动态交付')
    const snapshot = await this.snapshot([
      { title: 'search:history-reset', latest: true },
      ...record.record.sources.map((source) => ({ refId: source.id })),
    ])
    const reset = Math.max(
      snapshot?.metadata.task?.startedSequence ?? 0,
      snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
    )
    if (
      record.record.sequence <= reset ||
      !snapshot?.records.some(
        (source) =>
          source.kind === 'assistant' &&
          source.sequence > reset &&
          record.record.sources.some(
            (item) => item.sessionId === this.sessionId && item.id === source.ref.id
          )
      )
    )
      throw new AppError('PERMISSION', '动态往返不在当前任务授权范围')
    const assistant = snapshot?.records.find(
      (source) =>
        source.kind === 'assistant' &&
        record.record.sources.some(
          (item) => item.sessionId === this.sessionId && item.id === source.ref.id
        )
    )
    if (!assistant) throw new AppError('PERMISSION', '动态往返缺少已接受的原始助手响应')
    const requests = await this.snapshot(assistant.sources.map((source) => ({ refId: source.id })))
    const request = requests?.records.find((source) => source.title === 'model-request')
    if (!request) throw new AppError('PERMISSION', '动态往返缺少已接受的原始模型请求')
    const owner = await this.observationDeliveryOwner(signal, request.ref)
    await this.update(
      (state, _reset, currentOwner) => {
        if (currentOwner !== owner) throw new AppError('STALE_VIEW', '动态往返受理期间任务已经变化')
        return {
          ...state,
          pendingDynamicOwner: owner,
          pendingDynamicExchanges: state.pendingDynamicExchanges?.some((item) => item.id === ref.id)
            ? state.pendingDynamicExchanges
            : [...(state.pendingDynamicExchanges ?? []), ref],
        }
      },
      [],
      signal
    )
  }

  public async registerDynamicDelivery(
    id: string,
    selectionRef: Optional<string>,
    exchanges: readonly ContextRef[],
    signal: AbortSignal
  ): Promise<void> {
    await this.update(
      (state) => {
        if (
          state.pendingFrame !== id ||
          (selectionRef && state.pendingObservationHistory?.selectionRef !== selectionRef) ||
          exchanges.some(
            (ref) =>
              ref.sessionId !== this.sessionId ||
              !state.pendingDynamicExchanges?.some((item) => item.id === ref.id)
          )
        )
          throw new AppError('STALE_VIEW', '动态交付的待办引用已变化')
        return { ...state, pendingDynamicDelivery: { id, selectionRef, exchanges } }
      },
      [],
      signal
    )
  }

  public async observationCollection(
    collection: ObservationCollection,
    refresh?: string
  ): Promise<void> {
    await this.update((state) =>
      state.observation === collection.sourceRef
        ? {
            ...state,
            observationCollection: collection,
            observationRefresh:
              refresh && state.observationRefresh === refresh
                ? undefined
                : state.observationRefresh,
          }
        : state
    )
  }

  public async observeHealth(
    sourceRef: string,
    resultRef: string,
    success: boolean,
    uncertain: boolean
  ): Promise<void> {
    await this.update((state) => {
      if (state.observation !== sourceRef) return state
      const previous = state.health?.sourceRef === sourceRef ? state.health : undefined
      const failures = success ? 0 : (previous?.failures ?? 0) + 1
      return {
        ...state,
        health: {
          sourceRef,
          lastResult: resultRef,
          lastSuccess: success ? resultRef : previous?.lastSuccess,
          failures,
          status:
            uncertain || failures >= ActRuntimeTuning.observationFailures
              ? 'paused'
              : success
                ? 'healthy'
                : 'degraded',
          reason: !success ? (uncertain ? 'effect-unknown' : 'collection-failed') : undefined,
        },
      }
    })
  }

  public async state(): Promise<ProgramLeaseState> {
    return this.readState(
      await this.snapshot([
        { title: 'script:lease-state', kind: 'audit', latest: true },
        { title: 'search:history-reset', latest: true },
      ])
    )
  }
  private async snapshot(
    selections: readonly ContextRecordSelection[]
  ): Promise<Nullable<ContextRecordSnapshot>> {
    return this.storage.selectSnapshot(this.sessionId, selections)
  }

  /** 只接受宿主登记的原样页对象；读取回执自身不是已交付证明。 */
  private async readDelivery(
    value: unknown,
    carrierRef: string,
    signal: AbortSignal,
    beforeSequence?: number,
    depth = 0
  ): Promise<readonly SegmentOutputProof[]> {
    // 每一步还必须回到更早的不可变源记录；有界遍历对异常宿主链保守停止。
    if (!isPlainObject(value) || depth >= 32) return []
    const page = value
    const delivery = page.delivery as { receipt?: ContextRef } | undefined
    const receipt = delivery?.receipt
    if (!receipt || receipt.sessionId !== this.sessionId || !isString(receipt.id)) return []
    const snapshot = await this.snapshot([
      { refId: receipt.id },
      { title: 'search:history-reset', latest: true },
    ])
    signal.throwIfAborted()
    const record = snapshot?.records.find((item) => item.ref.id === receipt.id)
    const reset = Math.max(
      snapshot?.metadata.task?.startedSequence ?? 0,
      snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
    )
    if (
      !record ||
      record.kind !== 'audit' ||
      record.title !== 'memory:read-delivery' ||
      record.sequence <= reset ||
      (!isUndefined(beforeSequence) && record.sequence >= beforeSequence)
    )
      return []
    const raw = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(raw)) return []
    const bound = JSON.parse(raw) as MemoryReadDelivery
    const { delivery: _delivery, ...content } = page
    if (
      bound.authorizationSequence !== reset ||
      bound.source.sessionId !== this.sessionId ||
      scriptOutputs.hash(content) !== bound.pageHash ||
      !isString(content.text) ||
      content.text.length !== bound.chars ||
      content.offset !== bound.offset ||
      content.totalChars !== bound.totalChars ||
      content.pointer !== bound.pointer ||
      !Number.isSafeInteger(bound.offset) ||
      !Number.isSafeInteger(bound.chars) ||
      !Number.isSafeInteger(bound.totalChars) ||
      bound.offset < 0 ||
      bound.chars < 0 ||
      bound.offset + bound.chars > bound.totalChars ||
      !record.sources.some(
        (source) => source.sessionId === bound.source.sessionId && source.id === bound.source.id
      )
    )
      return []
    // 回执绑定不可变原块；只把整块 value 或整份归档的同表示范围交给当前历史聚合。
    const proofs: SegmentOutputProof[] = bound.blocks.map((block) => {
      const pointer: { pointer?: string } = {}
      if (bound.pointer) pointer.pointer = bound.pointer
      return {
        ref: bound.source.id,
        key: block.key,
        contentHash: block.contentHash,
        carrierRef,
        range: {
          ...pointer,
          offset: bound.offset,
          chars: bound.chars,
          totalChars: bound.totalChars,
        },
      }
    })
    // 只从整块 value 的原样归档取出下一页，不解析模型生成的 JSON 或裸正文。
    const match = bound.pointer?.match(/^\/output\/blocks\/(0|[1-9]\d*)\/value$/u)
    if (!match || bound.offset !== 0 || bound.chars !== bound.totalChars) return proofs
    const sourceSnapshot = await this.snapshot([
      { refId: bound.source.id },
      { title: 'search:history-reset', latest: true },
    ])
    signal.throwIfAborted()
    const sourceRecord = sourceSnapshot?.records.find(
      (item) => item.ref.id === bound.source.id && item.ref.sessionId === this.sessionId
    )
    const sourceReset = Math.max(
      sourceSnapshot?.metadata.task?.startedSequence ?? 0,
      sourceSnapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ??
        0
    )
    if (
      !sourceRecord ||
      sourceRecord.kind !== 'audit' ||
      !/^script:[^:]+:result$/u.test(sourceRecord.title) ||
      sourceRecord.sequence >= record.sequence ||
      sourceReset !== reset
    )
      return proofs
    const source = await this.storage.get(this.sessionId, sourceRecord.objectId)
    signal.throwIfAborted()
    if (isNull(source)) return proofs
    const archived = JSON.parse(source)
    const block =
      isPlainObject(archived.output) && isArray(archived.output.blocks)
        ? archived.output.blocks[Number(match[1])]
        : undefined
    if (
      !isPlainObject(block) ||
      !isPlainObject(block.value) ||
      !bound.blocks.some(
        (item) => item.key === block.key && item.contentHash === scriptOutputs.hash(block.value)
      ) ||
      content.text !== JSON.stringify(block.value)
    )
      return proofs
    proofs.push(
      ...(await this.readDelivery(
        block.value,
        carrierRef,
        signal,
        sourceRecord.sequence,
        depth + 1
      ))
    )
    return proofs
  }

  private async readState(snapshot: Nullable<ContextRecordSnapshot>): Promise<ProgramLeaseState> {
    const record = snapshot?.records.findLast(
      (item) => item.kind === 'audit' && item.title === 'script:lease-state'
    )
    if (!record || record.sequence <= (snapshot?.metadata.task?.startedSequence ?? 0))
      return { completedTurns: 0, leases: [] }
    const body = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(body)) throw new AppError('NOT_FOUND', '程序租约记录缺失')
    const state = JSON.parse(body) as ProgramLeaseState
    const reset = Math.max(
      snapshot?.metadata.task?.startedSequence ?? 0,
      snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
    )
    const dynamic =
      record.sequence <= reset || state.pendingDynamicOwner !== this.dynamicOwner(snapshot)
        ? {
            pendingObservationHistory: undefined,
            pendingDynamicExchanges: undefined,
            pendingDynamicDelivery: undefined,
            pendingDynamicOwner: undefined,
          }
        : {}
    if (record.sequence <= reset) Object.assign(dynamic, { observationHistoryHead: undefined })
    const current = { ...state, ...dynamic }
    return (state.observationSnapshot && state.observationSnapshotReset !== reset) ||
      (state.observationLease && state.observationLease.owner !== this.dynamicOwner(snapshot))
      ? retireObservation(current)
      : current
  }

  public async expireObservation(signal: AbortSignal): Promise<void> {
    const state = await this.state()
    const lease = state.observationLease
    // 暂停采集后交付一次暂停状态，确认收到再退役。宿主登记由宿主管理。
    if (!lease || !observationExpired(state)) return
    await this.update(
      (current) =>
        current.observationLease?.id === lease.id && observationExpired(current)
          ? retireObservation(current)
          : current,
      [],
      signal
    )
  }

  private async update(
    change: (state: ProgramLeaseState, reset: number, owner: string) => ProgramLeaseState,
    additions: readonly ContextRecord[] = [],
    signal?: AbortSignal,
    plan?: PreparedTaskPlan
  ): Promise<void> {
    for (let attempt = 0; attempt < 64; attempt++) {
      signal?.throwIfAborted()
      const refs = [
        ...new Set(
          additions.flatMap((item) => [item.ref.id, ...item.sources.map((ref) => ref.id)])
        ),
      ]
      const snapshot = (await this.snapshot([
        { title: 'script:lease-state', kind: 'audit', latest: true },
        { title: 'search:history-reset', latest: true },
        ...(plan ? [{ title: 'session:goal', latest: true }] : []),
        ...refs.map((refId) => ({ refId })),
      ])) ?? {
        metadata: {
          version: 0,
          objectReferencesVersion: 1,
          workingSet: { revision: 0, cursor: 0, items: [] },
        },
        records: [],
      }
      if (additions.some((item) => snapshot.records.some((old) => old.ref.id === item.ref.id)))
        throw new AppError('SCRIPT_REPLAY', '控制调用已经提交')
      const available = new Set([...snapshot.records, ...additions].map((item) => item.ref.id))
      if (
        additions.some((item) =>
          item.sources.some((ref) => ref.sessionId !== this.sessionId || !available.has(ref.id))
        )
      )
        throw new AppError('SCRIPT_REF', '提交包含未知或跨会话来源')
      const previous = await this.readState(snapshot)
      const changed = change(
        previous,
        Math.max(
          snapshot.metadata.task?.startedSequence ?? 0,
          snapshot.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
        ),
        this.dynamicOwner(snapshot)
      )
      const identities = new Set(previous.leases.map((item) => item.ref))
      const planSteps = plan?.plan.steps ?? snapshot.metadata.task?.plan?.steps
      const references = new Set(planSteps?.flatMap((step) => step.waitFor ?? []))
      const receipts = new Map(previous.receipts?.map((item) => [item.executionId, item]))
      for (const job of changed.jobs ?? [])
        if (job.resultRef)
          receipts.set(job.executionId, {
            executionId: job.executionId,
            status: job.status,
            resultRef: job.resultRef,
          })
      const all = [...receipts.values()]
      const retained = all.filter(
        (item, index) =>
          references.has(item.executionId) ||
          index >= all.length - ActRuntimeTuning.recentJobReceipts
      )
      const state = {
        ...changed,
        receipts: retained.length ? retained : undefined,
        resultsRevision:
          (previous.resultsRevision ?? 0) +
          (changed.leases.some((item) => !identities.has(item.ref)) ? 1 : 0),
      }
      const record = await this.record('script:lease-state', JSON.stringify(state))
      const metadata = { ...snapshot.metadata, version: snapshot.metadata.version + 1 }
      if (plan) {
        // 与计划写入共用同一次 CAS，旧响应不能在更换目标后重新挂回原计划。
        const goalRecord = snapshot.records.findLast((item) => item.title === 'session:goal')
        const body = goalRecord && (await this.storage.get(this.sessionId, goalRecord.objectId))
        if (goalRecord && !body) throw new AppError('NOT_FOUND', '目标原文缺失')
        const goal = body ? JSON.parse(body) : undefined
        if ((goal?.status === 'removed' ? undefined : goal?.revision) !== plan.goalRevision)
          throw new AppError('STALE_VIEW', '目标已变化，请根据最新工作树重新安排计划')
        const task = snapshot.metadata.task
        if (
          !task ||
          task.id !== plan.plan.taskId ||
          task.lease?.id !== plan.leaseId ||
          ['completed', 'cancelled', 'failed'].includes(task.status)
        )
          throw new AppError('STALE_VIEW', '提交计划的任务或执行租约已变化')
        metadata.task = {
          ...task,
          revision: task.revision + 1,
          plan: isEmpty(plan.plan.steps) ? undefined : plan.plan,
        }
      }
      signal?.throwIfAborted()
      {
        if (
          await this.storage.compareAndSwapMetadata(
            this.sessionId,
            snapshot.metadata.version,
            metadata,
            [...additions, record]
          )
        )
          return
      }
    }
    throw new AppError('SCRIPT_BUSY', '上下文持续发生并发变化，请重新读取当前版本')
  }

  private async record(
    title: string,
    body: string,
    id: Optional<string> = undefined,
    sources: readonly ContextRef[] = []
  ): Promise<ContextRecord> {
    if (body.length > ContextLimits.objectChars)
      throw new AppError('TOO_LARGE', '程序记录超过上下文对象限制')
    const objectId = await this.storage.put(this.sessionId, body)
    return {
      ref: {
        sessionId: this.sessionId,
        id: id ?? (await createContextReference(this.storage, this.sessionId)).id,
      },
      sequence: 0,
      kind: 'audit',
      title,
      objectId,
      chars: body.length,
      sources,
      createdAt: new Date().toISOString(),
    }
  }

  public async version(ref: string): Promise<Optional<ScriptProgramVersion>> {
    const record = (
      await this.snapshot([{ title: `script:version:${ref}`, kind: 'audit', latest: true }])
    )?.records.findLast((item) => item.kind === 'audit' && item.title === `script:version:${ref}`)
    if (!record) return undefined
    const body = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(body)) throw new AppError('NOT_FOUND', '程序版本记录缺失')
    return JSON.parse(body) as ScriptProgramVersion
  }

  public async receipt(control: ScriptControlIdentity): Promise<Optional<ScriptSubmissionReceipt>> {
    const record = (
      await this.snapshot([{ title: `script:control:${control.id}`, kind: 'audit', latest: true }])
    )?.records.findLast(
      (item) => item.kind === 'audit' && item.title === `script:control:${control.id}`
    )
    if (!record) return undefined
    const body = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(body)) throw new AppError('NOT_FOUND', '控制提交回执缺失')
    const saved = JSON.parse(body) as {
      fingerprint: string
      receipt: ScriptSubmissionReceipt
      imagesByReference?: boolean
    }
    if (saved.fingerprint !== control.fingerprint)
      throw new AppError('SCRIPT_CALL_CONFLICT', '同一调用身份不能用于另一份输入')
    if (!saved.imagesByReference) return saved.receipt
    const restore = async (
      entry: NonNullable<ScriptSubmissionReceipt['execute']>
    ): Promise<NonNullable<ScriptSubmissionReceipt['execute']>> => {
      if (!('checked' in entry) || !entry.checked) return entry
      const result = await this.context.read(
        { sessionId: this.sessionId, id: entry.resultRef },
        { limit: 1 }
      )
      const raw = await this.storage.get(this.sessionId, result.record.objectId)
      if (isNull(raw)) throw new AppError('NOT_FOUND', '执行结果原文缺失')
      const refs = (JSON.parse(raw) as { attachments?: ContextRef[] }).attachments ?? []
      if (isEmpty(refs)) return entry
      const attachments: ModelImage[] = []
      for (const ref of refs) {
        if (ref.sessionId !== this.sessionId)
          throw new AppError('SCOPE_MISMATCH', '控制回执图像不在当前会话')
        const record = await this.context.read(ref, { limit: 1 })
        const image = await this.storage.get(this.sessionId, record.record.objectId)
        if (isNull(image)) throw new AppError('NOT_FOUND', '控制回执图像缺失')
        attachments.push(JSON.parse(image) as ModelImage)
      }
      return { ...entry, attachments }
    }
    const restored = { ...saved.receipt }
    if (saved.receipt.execute) restored.execute = await restore(saved.receipt.execute)
    if (saved.receipt.executions)
      restored.executions = await Promise.all(saved.receipt.executions.map(restore))
    return restored
  }

  public async publish(
    prepared: readonly PreparedScript[],
    control: ScriptControlIdentity,
    input: ScriptSubmissionReceipt,
    activate: boolean,
    visible: boolean,
    signal: AbortSignal,
    plan?: PreparedTaskPlan,
    modelObservation?: boolean,
    observationTurns?: number
  ): Promise<{ receipt: ScriptSubmissionReceipt; claimed: boolean }> {
    const receipt = JSON.parse(JSON.stringify(input)) as ScriptSubmissionReceipt
    const history =
      receipt.status !== 'rejected' && receipt.observe?.status === 'selected'
        ? prepared.find((item) => item.history)
        : undefined
    const activating = activate && !history
    const prior = await this.receipt(control)
    if (prior) return { receipt: prior, claimed: false }
    const additions: ContextRecord[] = []
    if (history?.history && history.receipt.selectionRef)
      additions.push(
        await this.record(
          'observation:selection',
          JSON.stringify(history.history),
          history.receipt.selectionRef
        )
      )
    for (const { program, version } of prepared.flatMap((item) =>
      item.original ? [item.original, item] : [item]
    ))
      if (program && version) {
        additions.push(
          await this.record(
            `script:${version.sourceRef}`,
            JSON.stringify(program),
            version.sourceRef
          )
        )
        additions.push(
          await this.record(
            `script:version:${version.sourceRef}`,
            JSON.stringify(version),
            undefined,
            [{ sessionId: this.sessionId, id: version.sourceRef }]
          )
        )
      }
    const refs = [
      ...new Set(
        [receipt.observe, receipt.execute, ...(receipt.executions ?? [])].flatMap((item) =>
          item
            ? [
                ('draftRef' in item ? item.draftRef : undefined) ??
                  item.sourceRef ??
                  item.parentRef,
              ].filter((ref): ref is string => Boolean(ref))
            : []
        )
      ),
    ].map((id) => ({ sessionId: this.sessionId, id }))
    const output = visible
      ? await this.record(`script:${control.id}:result`, JSON.stringify(receipt), undefined, refs)
      : undefined
    if (output) additions.push(output)
    additions.push(
      await this.record(
        `script:control:${control.id}`,
        JSON.stringify({ fingerprint: control.fingerprint, receipt }),
        control.id,
        refs
      )
    )
    try {
      await this.update(
        (state, reset, owner) => {
          if (history && history.historyOwner !== owner)
            throw new AppError('STALE_VIEW', '观察历史选择的接受任务已经失效')
          if (activating && toNullable(state.observation) !== control.expectedObservation)
            throw AppError.withFields(
              'SCRIPT_CONFLICT',
              '观察版本已经变化，请基于 currentRef 继续编辑',
              { currentRef: toNullable(state.observation) }
            )
          const jobs = (receipt.status === 'prepared' ? (receipt.executions ?? []) : [])
            .filter((item) => item.executionId && item.sourceRef)
            .map((item) => ({
              executionId: item.executionId!,
              sourceRef: item.sourceRef!,
              batchId: control.id,
              status: 'queued' as const,
            }))
          // 刷新同一来源延续原采集周期，不把单次观察意外升级为连续采集。
          const duration =
            observationTurns ??
            (receipt.observe?.refresh && receipt.observe.sourceRef === state.observation
              ? state.observationLease?.turns
              : undefined) ??
            ObservationLimits.leaseTurns
          return {
            ...state,
            ...(history?.history && history.receipt.selectionRef
              ? {
                  pendingDynamicOwner: owner,
                  pendingObservationHistory: {
                    selectionRef: history.receipt.selectionRef,
                    request: history.history,
                  },
                }
              : {}),
            jobs: !isEmpty(jobs) ? [...(state.jobs ?? []), ...jobs] : state.jobs,
            ...(activating
              ? {
                  observation: receipt.observe!.sourceRef,
                  observationLease: !receipt.observe!.sourceRef
                    ? undefined
                    : modelObservation
                      ? {
                          id: control.id,
                          owner,
                          turns: duration,
                          expiresAfter: state.completedTurns + duration,
                        }
                      : prepared.some((item) => item.version?.presentationOnly)
                        ? state.observationLease
                        : undefined,
                  observationSnapshot: prepared.find(
                    (item) => item.version?.sourceRef === receipt.observe!.sourceRef
                  )?.version?.snapshot
                    ? true
                    : receipt.observe!.sourceRef === state.observation
                      ? state.observationSnapshot
                      : undefined,
                  observationSnapshotReset: prepared.find(
                    (item) => item.version?.sourceRef === receipt.observe!.sourceRef
                  )?.version?.snapshot
                    ? reset
                    : receipt.observe!.sourceRef === state.observation
                      ? state.observationSnapshotReset
                      : undefined,
                  observationRefresh: receipt.observe!.refresh
                    ? control.id
                    : receipt.observe!.sourceRef === state.observation
                      ? state.observationRefresh
                      : undefined,
                  observationCollection:
                    receipt.observe!.sourceRef === state.observation
                      ? state.observationCollection
                      : undefined,
                  health:
                    receipt.observe!.sourceRef === state.observation
                      ? state.health
                      : prepared.some(
                            (item) =>
                              item.version?.sourceRef === receipt.observe!.sourceRef &&
                              item.version?.presentationOnly
                          ) && state.health
                        ? { ...state.health, sourceRef: receipt.observe!.sourceRef! }
                        : undefined,
                }
              : {}),
            leases:
              output && refs[0]
                ? [
                    ...state.leases,
                    {
                      ref: output.ref.id,
                      sourceRef: refs[0].id,
                      executionId: control.id,
                      expiresAfter: state.completedTurns + ScriptLeaseLimits.defaultTurns,
                      leaseId: crypto.randomUUID(),
                    },
                  ]
                : state.leases,
          }
        },
        additions,
        signal,
        receipt.status === 'rejected' ? undefined : plan
      )
    } catch (error) {
      if ((error as { code?: string }).code === 'SCRIPT_REPLAY')
        return { receipt: (await this.receipt(control))!, claimed: false }
      throw error
    }
    return { receipt, claimed: true }
  }

  public async editObservation(
    sourceRef: string,
    edit: ScriptOutputEdit,
    reason: string,
    signal: AbortSignal
  ): Promise<string> {
    const record = await this.readProgram(sourceRef, 0, 1)
    const original = JSON.parse(
      (await this.storage.get(this.sessionId, record.record.objectId))!
    ) as CodeProgramRequest
    const program = scriptOutputs.edit(original, edit)
    if (program.source === original.source) return sourceRef
    const next = (await createContextReference(this.storage, this.sessionId)).id
    const id = crypto.randomUUID()
    const version: ScriptProgramVersion = {
      sourceRef: next,
      parentRef: sourceRef,
      baseObservation: sourceRef,
      kind: 'observation',
      presentationOnly: true,
      reason,
    }
    const receipt: ScriptSubmissionReceipt = {
      status: 'completed',
      executed: false,
      observe: { status: 'updated', sourceRef: next, parentRef: sourceRef, executed: false },
    }
    await this.publish(
      [{ program, version, receipt: receipt.observe! }],
      { id, fingerprint: id, expectedObservation: sourceRef },
      receipt,
      true,
      false,
      signal
    )
    return next
  }

  public async finish(
    control: ScriptControlIdentity,
    input: ScriptSubmissionReceipt
  ): Promise<ScriptSubmissionReceipt> {
    const receipt = JSON.parse(JSON.stringify(input)) as ScriptSubmissionReceipt
    const prior = await this.receipt(control)
    if (!prior) throw new AppError('INVARIANT', '脚本提交尚未占位')
    if (prior.status !== 'prepared') return prior
    const imagesByReference = [receipt.execute, ...(receipt.executions ?? [])].some(
      (entry) => entry && 'checked' in entry && entry.checked && entry.attachments?.length
    )
    const archive = (entry: NonNullable<ScriptSubmissionReceipt['execute']>) => {
      if (!('checked' in entry) || !entry.checked || !entry.attachments?.length) return entry
      const { attachments: _attachments, ...rest } = entry
      return rest
    }
    const archived = { ...receipt }
    if (receipt.execute) archived.execute = archive(receipt.execute)
    if (receipt.executions) archived.executions = receipt.executions.map(archive)
    const record = await this.record(
      `script:control:${control.id}`,
      // 图片已经按 resultRef 单独归档；控制回执不再重复塞入像素，重放时按原引用还原。
      JSON.stringify({ fingerprint: control.fingerprint, receipt: archived, imagesByReference }),
      `${control.id}:completed`
    )
    try {
      await this.update((state) => state, [record])
    } catch (error) {
      if ((error as { code?: string }).code === 'SCRIPT_REPLAY')
        return (await this.receipt(control))!
      throw error
    }
    return receipt
  }

  public async add(
    ref: ContextRef,
    source: ContextRef,
    executionId: string,
    turns: ScriptRetention
  ): Promise<void> {
    if (
      turns !== 'task' &&
      turns !== 'segment' &&
      (!Number.isSafeInteger(turns) || turns < 1 || turns > ScriptLeaseLimits.maxTurns)
    )
      throw new AppError('VALIDATION', '结果租约超出范围')
    await this.update((state) => ({
      ...state,
      leases: [
        ...state.leases.filter(
          (item) =>
            (item.task || item.segment || item.expiresAfter > state.completedTurns) &&
            item.ref !== ref.id
        ),
        {
          ref: ref.id,
          sourceRef: source.id,
          executionId,
          expiresAfter: isNumber(turns) ? state.completedTurns + turns : state.completedTurns,
          task: turns === 'task' ? true : undefined,
          segment: turns === 'segment' ? true : undefined,
          leaseId: crypto.randomUUID(),
        },
      ],
    }))
  }

  public async job(job: ScriptJob): Promise<void> {
    await this.update((state) => ({
      ...state,
      jobs: [
        ...(state.jobs ?? []).filter((item) => item.executionId !== job.executionId),
        { ...(state.jobs ?? []).find((item) => item.executionId === job.executionId), ...job },
      ],
    }))
  }

  public async requestStop(executionId: string): Promise<void> {
    await this.update((state) => ({
      ...state,
      jobs: (state.jobs ?? []).map((job) =>
        job.executionId === executionId ? { ...job, stopRequested: true } : job
      ),
    }))
  }

  public async progress(executionId: string, output: ExecutionOutputState): Promise<void> {
    await this.update((state) => ({
      ...state,
      jobs: (state.jobs ?? []).map((job) =>
        job.executionId === executionId ? { ...job, output } : job
      ),
    }))
  }

  public async readProgram(
    ref: string,
    offset = 0,
    limit: number = ScriptLeaseLimits.resultChars
  ): Promise<ContextContent> {
    const result = await this.context.read(
      { sessionId: this.sessionId, id: ref },
      { offset, limit }
    )
    if (result.record.kind !== 'audit' || result.record.title !== `script:${ref}`)
      throw new AppError('SCRIPT_REF', '引用不是当前会话保存的脚本版本')
    return result
  }

  public async read(
    ref: string,
    offset = 0,
    limit: number = ScriptLeaseLimits.resultChars
  ): Promise<ContextContent> {
    const result = await this.context.read(
      { sessionId: this.sessionId, id: ref },
      { offset, limit }
    )
    checkProgramResultRecord(result.record)
    return result
  }

  /** 投影需要完整归档，一次读取同时取得来源记录和正文。 */
  private async archivedResult(ref: string): Promise<{ record: ContextRecord; full: string }> {
    const { items } = await this.storage.records(this.sessionId, { refId: ref, limit: 1 })
    const record = items.find(
      (item) => item.ref.id === ref && item.ref.sessionId === this.sessionId
    )
    if (!record) throw new AppError('REF_NOT_FOUND', '上下文引用不存在。')
    const full = await this.storage.get(this.sessionId, record.objectId)
    if (isNull(full)) throw new AppError('OBJECT_MISSING', '记录的原始正文不可用。')
    checkProgramResultRecord(record)
    return { record, full }
  }

  public async retain(
    ref: string,
    turns: ScriptRetention,
    signal?: AbortSignal
  ): Promise<ResultRetained> {
    signal?.throwIfAborted()
    const content = await this.read(ref)
    const source = content.record.sources[0]
    if (!source) throw new AppError('INVARIANT', '执行结果缺少源码引用')
    await this.add(content.record.ref, source, content.record.title.slice(7, -7), turns)
    return { ref, remainingTurns: turns, executed: false as const }
  }

  public async release(ref: string, signal?: AbortSignal): Promise<ResultReleased> {
    await this.read(ref)
    await this.update(
      (state) => ({
        ...state,
        leases: state.leases.filter((item) => item.ref !== ref),
        released: [...new Set([...(state.released ?? []), ref])],
      }),
      [],
      signal
    )
    return { ref, released: true as const, executed: false as const }
  }

  public async endSegment(refs: readonly string[], signal: AbortSignal): Promise<void> {
    const retired = new Set(refs)
    if (!retired.size && !(await this.state()).observationLease) return
    await this.update(
      (state) => ({
        ...(state.observationLease ? retireObservation(state) : state),
        leases: state.leases.filter((item) => !item.segment || !retired.has(item.ref)),
      }),
      [],
      signal
    )
  }

  public async endTask(): Promise<void> {
    await this.update((state) => ({
      ...(state.observationSnapshot || state.observationLease ? retireObservation(state) : state),
      leases: state.leases.filter((item) => !item.task && !item.segment),
      released: undefined,
    }))
  }

  public async project(
    view: ModelView,
    observation: Optional<ContextRef>,
    observationImages: readonly ModelImage[],
    signal: AbortSignal,
    maxChars: number = ActRuntimeTuning.frameChars,
    retained: ReadonlyArray<Pick<SegmentEntry, 'ref' | 'outputViews' | 'fullMaterial'>> = [],
    candidate = false,
    maxImages: number = ModelImageLimits.count
  ): Promise<{
    body: string
    images: readonly ModelImage[]
    prompt: string
    squeezed: readonly string[]
    registerFrame?: () => Promise<void>
    outputCoverage: readonly SegmentOutputCoverage[]
    budget: {
      maxChars: number
      resultBudgetChars: number
      excerptChars: number
      visibleResults: number
    }
  }> {
    const selected = await this.snapshot([
      { title: 'script:lease-state', kind: 'audit', latest: true },
      { title: 'search:history-reset', latest: true },
      { title: 'script:output-summaries', latest: true },
      ...(!isEmpty(view.goals)
        ? [
            {
              title: 'user:image-batch',
              after: Math.max(0, Math.min(...view.goals.map((goal) => goal.record.sequence)) - 1),
            },
          ]
        : []),
      { titlePrefix: 'act:child:', latestPerTitle: true },
      { title: 'routing:assignment', latest: true },
    ])
    const state = await this.readState(selected)
    const snapshot = selected ? { ...selected.metadata, records: selected.records } : null
    const frameId = (await createContextReference(this.storage, this.sessionId)).id
    const allVisible = state.leases.filter(
      (item) => item.task || item.segment || item.expiresAfter > state.completedTurns
    )
    const visible = allVisible.slice(-Math.max(1, Math.min(64, Math.floor(maxChars / 768))))
    const resultBudgetChars = Math.max(1, Math.floor(maxChars / Math.max(1, visible.length) / 2))
    const excerptChars = Math.min(ScriptLeaseLimits.resultChars, resultBudgetChars)
    const images: ModelImage[] = []
    let imageBytes = 0
    const attachImage = (image: ModelImage): boolean => {
      if (
        images.length >= maxImages ||
        image.data.length > ModelImageLimits.imageBytes ||
        imageBytes + image.data.length > ModelImageLimits.totalBytes
      )
        return false
      images.push(image)
      imageBytes += image.data.length
      return true
    }
    const reset = Math.max(
      snapshot?.records.findLast((record) => record.title === 'search:history-reset')?.sequence ??
        0,
      snapshot?.task?.startedSequence ?? 0
    )
    const taskRevision = scriptOutputs.hash([snapshot?.task?.goals ?? [], reset])
    const summaryRecord = snapshot?.records.findLast(
      (record) => record.title === 'script:output-summaries' && record.sequence > reset
    )
    const summaries: ScriptOutputSummary[] = summaryRecord
      ? JSON.parse((await this.storage.get(this.sessionId, summaryRecord.objectId))!)
      : []
    const imageReferences: Array<{
      ref: ContextRef
      attached: boolean
      deferred?: boolean
      label?: string
      resultRef?: string
      read: { module: string; export: string; operation: string; input: { ref: ContextRef } }
    }> = []
    const batch = (snapshot?.records ?? []).findLast(
      (record) =>
        record.title === 'user:image-batch' &&
        record.sources.some((ref) =>
          view.goals.some(
            (goal) => goal.record.ref.id === ref.id && goal.record.ref.sessionId === ref.sessionId
          )
        )
    )
    const batchBody = batch ? await this.storage.get(this.sessionId, batch.objectId) : null
    if (batch && isNull(batchBody)) throw new AppError('NOT_FOUND', '用户图片批次目录缺失')
    const uploads: ReadonlyArray<{ ref: ContextRef; label: string }> = batchBody
      ? JSON.parse(batchBody)
      : []
    const previousPreview =
      state.userImagePreview?.batchId === batch?.ref.id ? state.userImagePreview : undefined
    let shown = 0
    let overviewAttached = false
    if (maxImages > 0 && uploads.length && (uploads.length === 1 || !previousPreview)) {
      const records = await this.snapshot(uploads.map(({ ref }) => ({ refId: ref.id })))
      const byId = new Map(records?.records.map((record) => [record.ref.id, record.objectId]))
      const readPreview = async (index: number): Promise<ModelImage> => {
        signal.throwIfAborted()
        const objectId = byId.get(uploads[index]!.ref.id)
        const body = objectId && (await this.storage.get(this.sessionId, objectId))
        if (!body) throw new AppError('NOT_FOUND', '用户图片记录缺失')
        return (JSON.parse(body) as UserImageArchive).image
      }
      if (batch && uploads.length > 1 && this.imageOverview) {
        const batchId = batch.ref.id
        if (this.overview?.batchId !== batchId) {
          let data: string | null = null
          try {
            data = await this.imageOverview.render(
              uploads.length,
              async (index) => (await readPreview(index)).data,
              signal
            )
          } catch (error) {
            signal.throwIfAborted()
            Log.tag('ActRuntime').caught('上传图片总览不可用，改用逐张预览', error)
          }
          signal.throwIfAborted()
          this.overview = {
            batchId,
            image: data
              ? {
                  type: 'image-data',
                  origin: 'user',
                  mediaType: 'image/jpeg',
                  data,
                  label: `#1–#${uploads.length} (${batchId})`,
                }
              : null,
          }
        }
        if (this.overview.image && attachImage(this.overview.image)) {
          overviewAttached = true
          shown = uploads.length
        }
      }
      if (!overviewAttached) {
        for (let index = 0; index < Math.min(maxImages, uploads.length); index++) {
          if (!attachImage(await readPreview(index))) break
          shown++
        }
      }
    }
    const leaseMissing: Array<{
      key: string
      ref: string
      reason: string
      contentHash: string
      read: { ref: string; pointer: string }
    }> = []
    for (const lease of allVisible.filter(
      (item) => !visible.some((current) => current.ref === item.ref)
    )) {
      const { full } = await this.archivedResult(lease.ref)
      const archived = JSON.parse(full)
      for (const [index, block] of (archived.output?.blocks ?? []).entries())
        if (block.options.required)
          leaseMissing.push({
            key: block.key,
            ref: lease.ref,
            reason: 'required-lease-not-delivered',
            contentHash: scriptOutputs.hash(block.value),
            read: { ref: lease.ref, pointer: `/output/blocks/${index}/value` },
          })
    }
    const prepared = await Promise.all(
      visible.map(async (lease) => {
        signal.throwIfAborted()
        const [{ record, full }, source] = await Promise.all([
          this.archivedResult(lease.ref),
          this.context.read(
            { sessionId: this.sessionId, id: lease.sourceRef },
            { limit: ActRuntimeTuning.readChars }
          ),
        ])
        const sourceText = programContentText(source, true)
        const archived = JSON.parse(full)
        const output = archived.output as Optional<ScriptOutputCapture>
        const managed = Boolean(
          output &&
            (Object.keys(output.config).length ||
              output.blocks.some((block) => Object.keys(block.options).length))
        )
        const recalled = new Map<string, readonly SegmentOutputProof[]>()
        const displays: ScriptOutputDisplay[] = []
        for (const block of output?.blocks ?? []) {
          const proofs = await this.readDelivery(block.value, lease.ref, signal)
          if (isEmpty(proofs)) continue
          recalled.set(block.key, proofs)
          const { text, ...metadata } = block.value as Record<string, unknown> & { text: string }
          displays.push({
            key: block.key,
            contentHash: scriptOutputs.hash(block.value),
            text: `${JSON.stringify({ encoding: 'memory-page', page: metadata, textChars: text.length })}\n${text}`,
          })
        }
        const requested = output ? scriptOutputs.requestBudget(output) : undefined
        const preferred = managed
          ? scriptOutputs.project(
              output!,
              lease.ref,
              requested!.explicit ? ActRuntimeTuning.frameChars : excerptChars,
              undefined,
              summaries,
              taskRevision,
              'text',
              displays
            )
          : undefined
        // 保留历史来自本次真实候选；重置后的记录、观察结果或不同表示均不覆盖当前输出。
        const previous =
          record.sequence > reset && archived.mode !== 'observe'
            ? (retained.find((entry) => entry.ref === lease.ref)?.outputViews ?? [])
            : []
        const covered = preferred
          ? programCoveredOutputs(this.sessionId, lease.ref, lease.sourceRef, preferred, previous)
          : []
        const reduced = preferred ? scriptOutputs.withoutBodies(preferred, covered) : undefined
        const rawMaterial = managed ? undefined : executionMaterial(archived)
        const materialIdentity = rawMaterial
          ? scriptOutputs.hash([this.sessionId, lease.ref, lease.sourceRef, rawMaterial])
          : undefined
        const rawInHistory = Boolean(
          materialIdentity &&
            record.sequence > reset &&
            archived.mode !== 'observe' &&
            !archived.attachments?.length &&
            retained.some(
              (entry) => entry.ref === lease.ref && entry.fullMaterial === materialIdentity
            )
        )
        return {
          lease,
          record,
          source,
          sourceText,
          full,
          archived,
          output,
          recalled,
          displays,
          preferred,
          reduced,
          previous,
          rawMaterial,
          materialIdentity,
          rawInHistory,
          demand: rawInHistory
            ? 0
            : (reduced?.prompt.length ??
              Math.min(ScriptLeaseLimits.resultChars, rawMaterial!.length)),
        }
      })
    )
    const resultBudgets = allocateProgramResultBudgets(
      prepared.map((item) => item.demand),
      resultBudgetChars
    )
    const outputCoverage: SegmentOutputCoverage[] = []
    const results: Array<
      ReturnType<typeof projectMaterial> & {
        ref: string
        sourceRef: string
        source: string
        sourceTruncated: boolean
        structuredOutput?: boolean
        outputFormat?: ScriptOutputFormat
        outputProofs?: readonly SegmentOutputProof[]
        outputViews?: readonly SegmentOutputView[]
        bodyInHistory?: boolean
        materialCoverage?: { identity: string; complete: boolean }
        remainingTurns: ScriptRetention
        observedAt: string
        totalChars: number
        truncated: boolean
        location: { executionId: string; pointer: string }
        read: { module: string; export: string; operation: string; ref: string }
      }
    > = []
    let feedback: Optional<{
      ref: string
      sourceRef: string
      failure?: NonNullable<ReturnType<typeof programFailure>>
      recovery?: { index: { ref: string; pointer: string }; selector: 'invocation' }
    }>
    for (const [index, item] of prepared.entries()) {
      signal.throwIfAborted()
      const {
        lease,
        record,
        source,
        sourceText,
        full,
        archived,
        output,
        recalled,
        displays,
        preferred,
        reduced,
        previous,
        rawMaterial,
        materialIdentity,
        rawInHistory,
      } = item
      const failure = programFailure(archived)
      feedback =
        failure || archived.recovery?.calls?.length
          ? {
              ref: lease.ref,
              sourceRef: lease.sourceRef,
            }
          : undefined
      if (feedback) {
        if (failure) feedback.failure = failure
        if (archived.recovery?.calls?.length)
          feedback.recovery = {
            index: { ref: lease.ref, pointer: '/recovery/calls' },
            selector: 'invocation',
          }
      }
      // 短回执的余量交给需要正文的结果；同帧总池与默认单结果上限保持有界。
      const assigned = resultBudgets[index]!
      // 短结果按实际编码归账，但保留原展示上限；预算头仍描述本帧真实份额，不把用量当配置。
      const allowance = Math.max(resultBudgetChars, assigned)
      const rendered = preferred
        ? allowance >= reduced!.prompt.length
          ? preferred
          : scriptOutputs.project(
              output!,
              lease.ref,
              allowance + Math.max(0, preferred.prompt.length - reduced!.prompt.length),
              undefined,
              summaries,
              taskRevision,
              'text',
              displays
            )
        : undefined
      // 需求试投影的覆盖不能借给不同的最终片段；重新核对本帧真实表示的逐块身份。
      const finalCovered = rendered
        ? programCoveredOutputs(this.sessionId, lease.ref, lease.sourceRef, rendered, previous)
        : []
      const display: Optional<ScriptOutputProjection> = rendered
        ? scriptOutputs.withoutBodies(rendered, finalCovered, allowance)
        : undefined
      const rawProjection = display
        ? undefined
        : projectMaterial(
            rawMaterial!,
            record.ref,
            rawInHistory ? 0 : Math.min(ScriptLeaseLimits.resultChars, allowance)
          )
      const saved = archived as {
        attachments?: ContextRef[]
        outputAttachments?: ReadonlyArray<{ key: string; index: number }>
      }
      const attachedIndexes = new Set<number>()
      for (const [index, ref] of (saved.attachments ?? []).entries()) {
        const binding = saved.outputAttachments?.find((item) => item.index === index)
        const eligible =
          maxChars > 6000 &&
          (binding
            ? Boolean(
                display?.blocks.some(
                  (block) =>
                    block.key === binding.key && block.reason === 'native-attachment-required'
                )
              )
            : display
              ? display.blocks.some(
                  (block) =>
                    block.bodyIncluded ||
                    (block.reason === 'native-attachment-required' &&
                      saved.outputAttachments?.some((entry) => entry.key === block.key))
                )
              : Boolean(rawProjection?.bodyIncluded))
        let attached = false
        let label: Optional<string>
        if (eligible) {
          const record = await this.context.read(ref, { limit: 1 })
          const data = await this.storage.get(this.sessionId, record.record.objectId)
          if (isNull(data)) throw new AppError('NOT_FOUND', '结果图像缺失')
          const image = JSON.parse(data) as ModelImage
          label = image.label
          attached = attachImage(image)
          if (attached) attachedIndexes.add(index)
        }
        imageReferences.push({
          ref,
          attached,
          deferred: eligible && !attached,
          label,
          resultRef: lease.ref,
          read: {
            module: 'velaros:system',
            export: 'materials',
            operation: 'read',
            input: { ref },
          },
        })
      }
      const hasNative =
        display?.blocks.some(
          (block) =>
            block.type === 'image' &&
            block.reason === 'native-attachment-required' &&
            saved.outputAttachments?.some(
              (entry) => entry.key === block.key && attachedIndexes.has(entry.index)
            )
        ) && maxChars > 6000
      const projected = display
        ? {
            text: display.prompt,
            representation:
              display.blocks.every((block) => block.representation === 'full') &&
              !display.omittedBlocks
                ? ('full' as const)
                : ('excerpt' as const),
            bodyIncluded: Boolean(hasNative) || display.blocks.some((block) => block.bodyIncluded),
            size: {
              storedBytes: new TextEncoder().encode(full).length,
              chars: full.length,
              unit: 'utf16',
            },
            omitted: display.blocks
              .filter((block) => !block.bodyIncluded)
              .map((block) => block.pointer),
          }
        : rawProjection!
      for (const [index, block] of (output?.blocks ?? []).entries())
        if (block.options.required) {
          const rendered = display?.blocks.find((item) => item.key === block.key)
          const native =
            rendered?.type === 'image' &&
            rendered.reason === 'native-attachment-required' &&
            maxChars > 6000 &&
            saved.outputAttachments?.some(
              (entry) => entry.key === block.key && attachedIndexes.has(entry.index)
            )
          if (rendered?.representation !== 'full' && !native)
            leaseMissing.push({
              key: block.key,
              ref: lease.ref,
              reason: 'required-body-unavailable',
              contentHash: scriptOutputs.hash(block.value),
              read: { ref: lease.ref, pointer: `/output/blocks/${index}/value` },
            })
        }
      const outputProofs: SegmentOutputProof[] = []
      for (const block of display?.blocks ?? []) {
        if (block.representation !== 'full' || !block.bodyIncluded) continue
        const original = output?.blocks.find((entry) => entry.key === block.key)
        if (!original) continue
        if (original.options.required)
          outputProofs.push({ ref: lease.ref, key: block.key, contentHash: block.contentHash })
        outputProofs.push(...(recalled.get(block.key) ?? []))
      }
      if (display)
        outputCoverage.push({
          ref: lease.ref,
          projection: display,
          keys: (output?.blocks ?? [])
            .filter((block) => {
              const view = block.options.view ?? {}
              return (
                view.mode !== 'summary' &&
                view.mode !== 'reference' &&
                !view.paths &&
                !view.lines &&
                isUndefined(view.maxItems) &&
                isUndefined(view.edge)
              )
            })
            .map((block) => block.key),
        })
      results.push({
        ref: lease.ref,
        sourceRef: lease.sourceRef,
        source: sourceText.slice(0, excerptChars),
        sourceTruncated: sourceText.length > excerptChars || source.text.length < source.totalChars,
        remainingTurns: lease.task
          ? 'task'
          : lease.segment
            ? 'segment'
            : lease.expiresAfter - state.completedTurns,
        observedAt: record.createdAt,
        structuredOutput: display ? true : undefined,
        outputFormat: display?.format,
        outputProofs,
        outputViews: display
          ? programOutputViews(this.sessionId, lease.ref, lease.sourceRef, display)
          : undefined,
        bodyInHistory:
          rawInHistory ||
          (display &&
            !rendered?.omittedBlocks &&
            finalCovered.length > 0 &&
            !display.omittedBlocks &&
            display.blocks.every((block) =>
              finalCovered.some(
                (entry) => entry.key === block.key && entry.contentHash === block.contentHash
              )
            ))
            ? true
            : undefined,
        materialCoverage: rawMaterial
          ? {
              identity: materialIdentity!,
              complete: projected.representation === 'full',
            }
          : undefined,
        ...projected,
        totalChars: full.length,
        truncated: projected.representation !== 'full',
        location: { executionId: lease.executionId, pointer: '/' },
        read: {
          module: 'velaros:system',
          export: 'materials',
          operation: 'read',
          ref: lease.ref,
        },
      })
    }
    const source = state.observation
      ? await this.context.read(
          { sessionId: this.sessionId, id: state.observation },
          { limit: ActRuntimeTuning.readChars }
        )
      : undefined
    const current = observation
      ? await this.context.read(observation, { limit: ActRuntimeTuning.readChars })
      : undefined
    const previous = state.previousObservation
      ? await this.context.read(
          { sessionId: this.sessionId, id: state.previousObservation },
          { limit: ActRuntimeTuning.readChars }
        )
      : undefined
    const oldSourceRef = state.previousObservationSource
      ? { sessionId: this.sessionId, id: state.previousObservationSource }
      : previous?.record.sources[0]
    const oldSource = oldSourceRef
      ? await this.context.read(oldSourceRef, { limit: ActRuntimeTuning.readChars })
      : undefined
    const original = current
      ? JSON.parse((await this.storage.get(this.sessionId, current.record.objectId))!)
      : undefined
    const capture = original?.output as Optional<ScriptOutputCapture>
    const savedProgram = source
      ? (JSON.parse(
          (await this.storage.get(this.sessionId, source.record.objectId))!
        ) as CodeProgramRequest)
      : undefined
    const sourceText = savedProgram?.source ?? programContentText(source, true)
    const manifest = savedProgram ? scriptOutputs.describe(savedProgram) : undefined
    const managed =
      capture &&
      (Object.keys(capture.config).length ||
        capture.blocks.some((block) => Object.keys(block.options).length) ||
        (manifest && Object.keys(manifest.config).length))
    const presentation = managed
      ? scriptOutputs.project(
          capture,
          current!.record.ref.id,
          Math.max(excerptChars, Math.floor(maxChars / 2)),
          manifest,
          summaries,
          taskRevision,
          'text'
        )
      : undefined
    const resultText = presentation ? presentation.prompt : programContentText(current)
    const observedVersion = state.observation ? await this.version(state.observation) : undefined
    const previousOriginal = previous
      ? JSON.parse((await this.storage.get(this.sessionId, previous.record.objectId))!)
      : undefined
    const previousBlocks = (previousOriginal?.output?.blocks ?? []) as ScriptOutputCapture['blocks']
    const outputChanges = capture
      ? capture.blocks.map((block) => {
          const old = previousBlocks.find((item) => item.key === block.key)
          return {
            key: block.key,
            contentHash: scriptOutputs.hash(block.value),
            change: !old
              ? 'added'
              : scriptOutputs.hash(old.value) === scriptOutputs.hash(block.value)
                ? 'unchanged'
                : 'updated',
          }
        })
      : []
    const sourceKeys = manifest?.outputs.map((item) => item.key) ?? []
    const missingOutputs = sourceKeys
      .filter((key) => !capture?.blocks.some((block) => block.key === key))
      .map((key) => ({ key, status: 'not-produced' }))
    const exitedOutputs = previousBlocks
      .filter((old) => !capture?.blocks.some((block) => block.key === old.key))
      .map((old) => ({
        key: old.key,
        status: sourceKeys.includes(old.key) ? 'not-produced' : 'absent',
      }))
    const outputPresentation =
      presentation?.blocks.map((block) => ({
        key: block.key,
        representation: block.representation,
        contentHash: block.contentHash,
        policyHash: scriptOutputs.hash({
          config: manifest?.config ?? capture?.config,
          view:
            manifest?.outputs.find((item) => item.key === block.key)?.view ??
            capture?.blocks.find((item) => item.key === block.key)?.options.view ??
            {},
        }),
      })) ?? []
    const presentationChanges = outputPresentation
      .filter((block) =>
        state.previousOutputPresentation?.some(
          (old) =>
            old.key === block.key &&
            (old.representation !== block.representation || old.policyHash !== block.policyHash)
        )
      )
      .map((block) => ({
        key: block.key,
        from: state.previousOutputPresentation!.find((old) => old.key === block.key)!
          .representation,
        to: block.representation,
        reason: 'presentation-policy-or-budget',
      }))
    const safety = current ? (original.observationFeedback ?? []) : []
    if (current) {
      // 观察只交付图片引用，原生图片来自本次执行或用户输入。
      for (const [index, ref] of (original.attachments ?? []).entries())
        imageReferences.push({
          ref,
          attached: false,
          deferred: false,
          label: observationImages[index]?.label,
          resultRef: observation?.id,
          read: {
            module: 'velaros:system',
            export: 'materials',
            operation: 'read',
            input: { ref },
          },
        })
    }
    const required = new Map(
      [
        ...(capture?.blocks.map((block) => ({ ...block.options, key: block.key })) ?? []),
        ...(manifest?.outputs ?? []),
      ]
        .filter((item) => item.required)
        .map((item) => [item.key!, item])
    )
    const missingRequired = [...required.keys()]
      .filter(
        (key) => presentation?.blocks.find((block) => block.key === key)?.representation !== 'full'
      )
      .map((key) => ({
        key,
        ref: toNullable(observation?.id),
        reason: !capture?.blocks.some((block) => block.key === key)
          ? 'not-produced'
          : 'required-body-unavailable',
      }))
    const previousRefs = state.previousVisible ?? []
    const currentRefs = results.map((item) => item.ref)
    const childRecords = (snapshot?.records ?? []).filter(
      (r) => r.title?.startsWith('act:child:') && r.sequence > reset
    )
    const division = snapshot?.records.find(
      (r) => r.title === 'routing:assignment' && r.sequence > reset
    )
    const assignment = division
      ? JSON.parse((await this.storage.get(this.sessionId, division.objectId))!).assignment
      : undefined
    const body = JSON.stringify({
      assignment,
      decision: {
        frameId,
        missing: [...leaseMissing, ...missingRequired],
      },
      id: view.id,
      scope: view.scope,
      goals: view.goals,
      capsule: view.capsule,
      children: await Promise.all(
        [...new Map(childRecords.map((r) => [r.title, r])).values()].map(async (r) => {
          const child = JSON.parse((await this.storage.get(this.sessionId, r.objectId))!)
          if (
            assignment &&
            child.id === assignment.jobId &&
            child.status === 'completed' &&
            child.result
          )
            child.answerPreview = await this.reviewPreview(child.result, Math.floor(maxChars / 16))
          return child
        })
      ),
      mandatory: view.mandatory.filter(
        (item) =>
          item.effect === 'unknown' ||
          item.outcome === 'unknown' ||
          visible.some((lease) => lease.executionId === item.executionId)
      ),
      evidence: view.evidence,
      gaps: view.gaps,
      readSet: view.readSet,
      progress: {
        step: view.progress.step,
        repeatedSteps: view.progress.repeatedSteps,
        stalled: view.progress.stalled,
        script: programContentChange(oldSource, source, true),
        observation: programContentChange(previous, current),
        evidence: view.progress.evidence,
        feedback,
      },
      programFrame: {
        id: frameId,
        childrenRevision: childRecords.at(-1)?.sequence,
        completedTurns: state.completedTurns,
        resultsRevision: state.resultsRevision ?? 0,
      },
      jobs: (state.jobs ?? [])
        .filter(
          (item) =>
            ['queued', 'running', 'unknown'].includes(item.status) ||
            visible.some((lease) => lease.executionId === item.executionId)
        )
        .map(({ output, ...job }) => {
          if (output) return { ...job, outputChars: output.totalChars }
          return job
        }),
      observation: {
        lease: state.observationLease
          ? {
              remainingTurns: state.observationLease.expiresAfter - state.completedTurns,
              renew: 'observe refresh:true',
            }
          : undefined,
        snapshotId:
          state.observationHistoryHead?.sourceRef === state.observation
            ? state.observationHistoryHead?.snapshotId
            : undefined,
        health: state.health,
        freshness: state.observationCollection,
        sourceRef: toNullable(state.observation),
        missingRequired,
        source: sourceText.slice(0, excerptChars),
        sourceTotalChars: sourceText.length,
        sourceTruncated:
          sourceText.length > excerptChars ||
          Boolean(source && source.text.length < source.totalChars),
        resultRef: toNullable(observation?.id),
        bodyIncluded: presentation
          ? presentation.blocks.some((block) => block.bodyIncluded)
          : Boolean(resultText),
        resultSourceRef: toNullable(current?.record.sources[0]?.id),
        observedAt: current?.record.createdAt,
        text: presentation ? resultText : resultText.slice(0, excerptChars),
        totalChars: capture
          ? capture.blocks.reduce((sum, block) => sum + block.chars, 0)
          : resultText.length,
        truncated: presentation
          ? presentation.omittedBlocks > 0 ||
            presentation.blocks.some((block) => block.representation !== 'full')
          : resultText.length > excerptChars ||
            Boolean(current && current.text.length < current.totalChars),
        safety,
        ...(original
          ? {
              collection:
                original.error ||
                isFalse(original.checked) ||
                original.result?.failed ||
                capture?.issues.length
                  ? capture?.blocks.length
                    ? 'partial'
                    : 'failed'
                  : 'complete',
              collectionMetrics: original.metrics,
              collectionIssues: capture?.issues ?? [],
              failure:
                original.result?.failed ??
                original.error ??
                (isFalse(original.checked) ? (original.check ?? original.needsModules) : undefined),
              outputChanges,
              presentationChanges,
              missingOutputs,
              exitedOutputs,
            }
          : {}),
        ...(presentation
          ? {
              nativeImages: (original?.outputAttachments ?? []).map(
                (entry: { key: string; index: number }) => ({
                  key: entry.key,
                  attached: false,
                  ref: original.attachments?.[entry.index],
                })
              ),
              presentation: {
                format: presentation.format,
                requestedChars: presentation.requestedChars,
                allocatedChars: presentation.allocatedChars,
                actualChars: presentation.prompt.length,
                omittedBlocks: presentation.omittedBlocks,
              },
              blocks: presentation.blocks.map(({ text: _text, ...metadata }) => ({
                ...metadata,
                attached: metadata.type === 'image' ? false : undefined,
              })),
              outputRules: manifest,
            }
          : {}),
        adjustment:
          observedVersion?.presentationOnly && state.previousObservationSource !== state.observation
            ? {
                origin: 'context-maintenance',
                reason: observedVersion.reason,
                parentRef: observedVersion.parentRef,
                sourceRef: observedVersion.sourceRef,
                executed: false,
              }
            : undefined,
        read: {
          module: 'velaros:system',
          export: 'materials',
          operation: 'read',
          input: { ref: observation?.id },
        },
        collectedSourceRef: toNullable(current?.record.sources[0]?.id),
        presentationSourceRef: toNullable(state.observation),
      },
      results,
      materialStatus: {
        unit: 'utf16',
        footprint: {
          userInputs: view.goals.reduce((sum, item) => sum + item.text.length, 0),
          observeSource: sourceText.length,
          observeOutput: resultText.length,
          leasedResults: results.reduce(
            (sum, item) => sum + item.text.length + item.source.length,
            0
          ),
          leasedResultSources: results.reduce((sum, item) => sum + item.size.chars, 0),
        },
        largest: results
          .toSorted((a, b) => b.size.chars - a.size.chars)
          .slice(0, 8)
          .map((item) => ({
            ref: item.ref,
            size: item.size,
            representation: item.representation,
            bodyIncluded: item.bodyIncluded,
            remainingTurns: item.remainingTurns,
          })),
        changes: {
          added: currentRefs.filter((ref) => !previousRefs.includes(ref)),
          exited: previousRefs.filter((ref) => !currentRefs.includes(ref)),
          referenceOnly: results.filter((item) => !item.bodyIncluded).map((item) => item.ref),
        },
        omittedLeaseCount: allVisible.length - visible.length,
        imagesOmitted: shown < uploads.length || imageReferences.some((item) => !item.attached),
        userImages: batch && {
          total: uploads.length,
          attachmentId: uploads.length === 1 ? uploads[0]!.ref.id : undefined,
          previewsInRequest: shown,
          overview:
            uploads.length > 1
              ? { attached: overviewAttached, attachmentPrefix: batch.ref.id + '#' }
              : undefined,
          previewed: previousPreview?.count ?? shown,
          read: {
            module: 'velaros:system',
            export: 'materials',
            operation: 'read',
            input: { ref: batch.ref },
          },
          advice: prompt(
            this.promptLanguage,
            uploads.length > 1 ? 'context.program.image-overview' : 'context.program.user-images'
          ),
        },
        imageDelivery: {
          attached: images.length,
          base64Bytes: imageBytes,
          limits: ModelImageLimits,
          deferred: imageReferences.filter((item) => item.deferred).length,
          advice: imageReferences.some((item) => item.deferred)
            ? prompt(this.promptLanguage, 'context.program.deferred-images')
            : undefined,
        },
        imageReferences: imageReferences.slice(0, 32),
        omittedImageReferences: Math.max(0, imageReferences.length - 32),
        observationAction: {
          sourceRef: toNullable(state.observation),
          adjust:
            '修改持续观察代码，控制字段、范围、数量及聚合；采集状态与原采集时间见 observation.freshness 和 observedAt，需要当前状态时用 refresh:true',
        },
      },
    })
    const registerFrame = async () =>
      this.update(
        (current) => ({
          ...current,
          pendingFrame: frameId,
          pendingUserImagePreview:
            batch && !previousPreview ? { batchId: batch.ref.id, count: shown } : undefined,
          pendingObservationSource: state.observation,
          pendingOutputPresentation: outputPresentation,
          pendingObservation: observation?.id,
          pendingVisible: currentRefs,
          pendingDelivered: visible
            .filter((item) =>
              results.some(
                (result) => result.ref === item.ref && (result.bodyIncluded || result.bodyInHistory)
              )
            )
            .map((item) => ({ ref: item.ref, leaseId: item.leaseId ?? item.ref })),
        }),
        [],
        signal
      )
    if (!candidate) await registerFrame()
    return {
      body,
      registerFrame: candidate ? registerFrame : undefined,
      outputCoverage,
      budget: { maxChars, resultBudgetChars, excerptChars, visibleResults: visible.length },
      images,
      prompt: '',
      squeezed: allVisible
        .filter((item) => !visible.some((current) => current.ref === item.ref))
        .map((item) => item.ref),
    }
  }

  public async delivered(
    frameId: string,
    refs: readonly string[],
    signal: AbortSignal
  ): Promise<void> {
    await this.update(
      (state) => {
        if (state.pendingFrame !== frameId) throw new AppError('CONFLICT', '材料确认帧已失效')
        return {
          ...state,
          pendingDelivered: state.pendingDelivered?.filter((item) => refs.includes(item.ref)),
        }
      },
      [],
      signal
    )
  }

  public async consume(frameId: string, signal: AbortSignal): Promise<void> {
    await this.update(
      (state) => {
        if (!state.pendingFrame) return state
        if (state.pendingFrame !== frameId) throw new AppError('CONFLICT', '租约回合身份已经失效')
        const completedTurns = state.completedTurns + 1
        const leases = state.leases
          .map((item) => ({
            ...item,
            expiresAfter:
              item.expiresAfter +
              (state.pendingDelivered?.some(
                (sent) => sent.ref === item.ref && sent.leaseId === (item.leaseId ?? item.ref)
              )
                ? 0
                : 1),
          }))
          .filter((item) => item.task || item.segment || item.expiresAfter > completedTurns)
        // 只有实际接纳新帧才退役过期作业，任务完成后宿主仍能读取末次执行和原始游标。
        const visibleJobs = new Set(leases.map((lease) => lease.executionId))
        const jobs = state.jobs?.filter(
          (job) =>
            ['queued', 'running', 'unknown'].includes(job.status) ||
            visibleJobs.has(job.executionId)
        )
        return {
          ...state,
          jobs,
          pendingObservationHistory:
            state.pendingDynamicDelivery?.id === frameId &&
            state.pendingDynamicDelivery.selectionRef ===
              state.pendingObservationHistory?.selectionRef
              ? undefined
              : state.pendingObservationHistory,
          pendingDynamicExchanges:
            state.pendingDynamicDelivery?.id === frameId
              ? state.pendingDynamicExchanges?.filter(
                  (ref) =>
                    !state.pendingDynamicDelivery!.exchanges.some((item) => item.id === ref.id)
                )
              : state.pendingDynamicExchanges,
          pendingDynamicDelivery:
            state.pendingDynamicDelivery?.id === frameId ? undefined : state.pendingDynamicDelivery,
          previousObservationSource: state.pendingObservationSource,
          pendingObservationSource: undefined,
          previousOutputPresentation: state.pendingOutputPresentation,
          pendingOutputPresentation: undefined,
          previousVisible: state.pendingVisible,
          pendingVisible: undefined,
          pendingFrame: undefined,
          userImagePreview: state.pendingUserImagePreview ?? state.userImagePreview,
          pendingUserImagePreview: undefined,
          previousObservation: state.pendingObservation,
          pendingObservation: undefined,
          completedTurns,
          pendingDelivered: undefined,
          leases,
        }
      },
      [],
      signal
    )
    this.overview = undefined
  }
}
