import type { ContextContent, ContextRecord, ContextRef, ContextStorage } from '@velaros-ai/context'
import { createContextReference } from '@velaros-ai/context'
import { createContextRuntime } from '@velaros-ai/context'
import { Log, waitWithSignal } from '@velaros-ai/core'
import { isUndefined, toNullable } from '@velaros-ai/core'
import { isArray, isEmpty, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import {
  type ModelHistoryMessage,
  modelRequestEncoder,
  type ModelToolCall,
  type ModelToolResult,
  type ModelTurnDelta,
} from '@velaros-ai/kernel'
import type { ModelDriver } from '@velaros-ai/model'
import { createProviderRequestCompiler } from '@velaros-ai/model'

import { ContextPatchLimits, OrganizeLimits } from '../../system/contract/constants.js'
import type {
  ContextCandidateValidator,
  ContextMaintenanceHost,
} from '../../system/contract/requires.js'
import { VelarContextMaterialsModule } from '../../system/contract/surface.js'
import { ContextMaintenanceState } from '../../system/impl/ContextMaintenanceState.js'
import type {
  ContextMaintenancePage,
  ContextMaintenanceSnapshot,
  ContextMaterialsQuery,
  ContextMaterialsReadInput,
  ContextPatch,
  ContextPatchReceipt,
} from '../../system/types/maintenance.js'
import type { MemoryOrganizeIntent, MemoryOrganizeReceipt } from '../../system/types/memory.js'
import {
  ContextMaintenanceLimits,
  ContextMaintenanceReadLimits,
  VelarosRunLimits,
  WorkflowStages,
} from '../contract/constants.js'
import type { ContextMaintenanceOptions } from '../contract/requires.js'
import type { WorkflowCustomization } from '../types/inventory.js'
import type { ContextMaintenanceProfile } from '../types/model-tools.js'
import {
  contextEvidenceGuidance,
  contextMaterialInput,
  contextMaterialPrompt,
} from '../utils/context-materials.js'
import { memoryReference } from '../utils/context-memory.js'
import { prompt } from '../utils/prompts.generated.js'
import { ActRuntimeTuning } from '../utils/tuning.js'

import { ModelToolActivation } from './ModelToolActivation.js'
import type { ModelToolRuntimeApi } from './ModelToolRuntime.js'
import type { RuntimeSessionModelTool, VelarosSession } from './RuntimeSession.js'

/** 整理工具只借用现有模型、会话工厂和存储。 */
export interface ContextMaintenanceDependencies {
  /** 使用原生数据协议时读取本次工作流。 */
  dataWorkflow?(id: string): Optional<WorkflowCustomization>
  /** 当前会话使用的内置模型提示词语言，缺省为英文。 */
  readonly promptLanguage?: 'en' | 'zh'

  /** 父会话的真实请求预算检查口。 */
  preview(id: string): ContextCandidateValidator

  /** 共用对象存储。 */
  readonly storage: ContextStorage
  /** 共用活动权和祖先预算。 */
  readonly tools: ModelToolRuntimeApi
  /** 独立模型与资源档位。 */
  readonly options?: ContextMaintenanceOptions
  /** 调用者的实际模型。 */
  model(id: string): Optional<ModelDriver>
  /** 创建同一种 ScriptAct 会话。 */
  open(
    id: string,
    model: ModelDriver,
    tool: RuntimeSessionModelTool,
    profile: ContextMaintenanceProfile
  ): Promise<VelarosSession>
  /** 关闭并释放装配范围。 */
  close(id: string): Promise<void>
}

/** 固定快照的模型工具及安全轮边界入口。 */
export interface ContextMaintenanceApi extends ContextMaintenanceHost {
  /** 消费显式请求或按容量预警，运行一次整理；没有业务脚本重放。 */
  maintain(
    id: string,
    input: { reason: 'boundary' | 'pressure' | 'provider'; targetChars: number },
    signal: AbortSignal
  ): Promise<boolean>
  /** 仅显式提交的宿主请求需要安全边界。 */
  scheduled(id: string): boolean
  /** 宿主读取持久请求与结果，不作为模型操作暴露。 */
  status(id: string, signal: AbortSignal): Promise<unknown>
  /** 当前材料工具是否属于一个活动整理会话。 */
  active(id: string): boolean
}

/** 独立模型只提出补丁，原会话元数据由 Runtime 原子校验发布。 */
export class ContextMaintenance implements ContextMaintenanceApi {
  private readonly profile: ContextMaintenanceProfile
  private readonly activities = new Map<
    string,
    {
      state: ContextMaintenanceState
      snapshot: ContextMaintenanceSnapshot
      control: ModelToolActivation
      reads: number
      chars: number
      invalidPatches: number
      patch?: ContextPatch
      failure?: unknown
    }
  >()
  private readonly running = new Set<string>()
  private readonly scheduledParents = new Set<string>()
  public scheduled(id: string): boolean {
    return this.scheduledParents.has(id)
  }

  public constructor(private readonly dependencies: ContextMaintenanceDependencies) {
    this.profile = { ...ContextMaintenanceLimits, ...dependencies.options?.profile }
    if (
      Object.values(this.profile).some((value) => !Number.isSafeInteger(value) || value < 1) ||
      this.profile.modelCalls < 2 ||
      this.profile.modelTokens <= this.profile.finalizationTokens ||
      this.profile.timeoutMs <= this.profile.callTimeoutMs + this.profile.finalizationMs ||
      this.profile.finalizationTokens <= this.profile.outputTokens
    )
      throw new AppError('VALIDATION', '上下文整理资源档位无效')
  }
  public active(id: string): boolean {
    return this.activities.has(id)
  }
  public async request(
    id: string,
    intent: MemoryOrganizeIntent,
    signal: AbortSignal
  ): Promise<MemoryOrganizeReceipt> {
    if (
      !intent ||
      Object.keys(intent).some((key) => !['focus', 'preserve'].includes(key)) ||
      (!isUndefined(intent.focus) &&
        (!isString(intent.focus) ||
          !intent.focus.trim() ||
          intent.focus.length > OrganizeLimits.focusChars)) ||
      (!isUndefined(intent.preserve) &&
        (!isArray(intent.preserve) || intent.preserve.length > OrganizeLimits.preserve))
    )
      throw new AppError('MEMORY_INPUT', '整理意图格式无效')
    for (let attempt = 0; attempt < 16; attempt++) {
      signal.throwIfAborted()
      const state = await this.dependencies.storage.load(id)
      if (!state?.task?.id) throw new AppError('UNAVAILABLE', '整理需要已有任务')
      const reset = state.task.startedSequence ?? 0
      const record = state.records.findLast(
        (item) => item.title === 'context-maintenance:request' && item.sequence > reset
      )
      const previous = record
        ? JSON.parse((await this.dependencies.storage.get(id, record.objectId))!)
        : undefined
      const pending = previous?.status === 'scheduled' ? previous : undefined
      const preserve: ContextRef[] = [
        ...new Map(
          [...(pending?.preserve ?? []), ...(intent.preserve ?? [])].map((ref) => [
            JSON.stringify(ref),
            ref,
          ])
        ).values(),
      ] as ContextRef[]
      if (
        preserve.length > OrganizeLimits.preserve ||
        preserve.some((ref) => !ref || ref.sessionId !== id || !memoryReference(state, ref))
      )
        throw new AppError('SCOPE_MISMATCH', '保留引用不在当前任务授权范围或数量超限')
      const requestId =
        pending?.requestId ?? (await createContextReference(this.dependencies.storage, id)).id
      const request = {
        requestId,
        taskId: state.task.id,
        status: 'scheduled' as const,
        focus: intent.focus ?? pending?.focus ?? '',
        preserve,
      }
      const body = JSON.stringify(request)
      const objectId = await this.dependencies.storage.put(id, body)
      const next: ContextRecord = {
        ref: await createContextReference(this.dependencies.storage, id),
        sequence: state.records.length + 1,
        kind: 'audit',
        title: 'context-maintenance:request',
        objectId,
        chars: body.length,
        sources: preserve,
        createdAt: new Date().toISOString(),
      }
      signal.throwIfAborted()
      if (
        await this.dependencies.storage.compareAndSwap(id, state.version, {
          ...state,
          version: state.version + 1,
          records: [...state.records, next],
        })
      ) {
        this.scheduledParents.add(id)
        return { ...request, boundary: 'next-model-request' as const }
      }
    }
    throw new AppError('CONTEXT_CONFLICT', '整理请求并发冲突，请按下一帧状态重试')
  }
  public async status(id: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const state = await this.dependencies.storage.load(id)
    const records =
      state?.records.filter((record) => record.sequence > (state.task?.startedSequence ?? 0)) ?? []
    const last = records.findLast((record) => record.title === 'context-maintenance:outcome')
    const request = records.findLast((record) => record.title === 'context-maintenance:request')
    const pending = request
      ? JSON.parse((await this.dependencies.storage.get(id, request.objectId))!)
      : null
    return {
      pending: pending?.status === 'scheduled',
      request: pending,
      running: this.running.has(id),
      last: last ? JSON.parse((await this.dependencies.storage.get(id, last.objectId))!) : null,
    }
  }
  private async consume(
    id: string,
    signal: AbortSignal
  ): Promise<Optional<MemoryOrganizeIntent & { requestId: string; taskId: string }>> {
    for (let attempt = 0; attempt < 16; attempt++) {
      signal.throwIfAborted()
      const state = await this.dependencies.storage.load(id)
      const record = state?.records.findLast(
        (item) =>
          item.title === 'context-maintenance:request' &&
          item.sequence > (state.task?.startedSequence ?? 0)
      )
      if (!state || !record) return
      const request = JSON.parse((await this.dependencies.storage.get(id, record.objectId))!)
      if (request.status !== 'scheduled') return
      const body = JSON.stringify({ ...request, status: 'consumed' })
      const objectId = await this.dependencies.storage.put(id, body)
      const consumed: ContextRecord = {
        ref: await createContextReference(this.dependencies.storage, id),
        sequence: state.records.length + 1,
        kind: 'audit',
        title: 'context-maintenance:request',
        objectId,
        chars: body.length,
        sources: request.preserve ?? [],
        createdAt: new Date().toISOString(),
      }
      signal.throwIfAborted()
      if (
        await this.dependencies.storage.compareAndSwap(id, state.version, {
          ...state,
          version: state.version + 1,
          records: [...state.records, consumed],
        })
      )
        return request
    }
    throw new AppError('CONTEXT_CONFLICT', '整理请求认领发生并发冲突')
  }
  public async listMaterials(
    id: string,
    query: ContextMaterialsQuery,
    signal: AbortSignal
  ): Promise<ContextMaintenancePage> {
    return this.explore(id, signal, (state, snapshot) =>
      state.list(
        snapshot,
        query.after ?? 0,
        Math.min(
          query.limit ?? ContextMaintenanceReadLimits.pageItems,
          ContextMaintenanceReadLimits.maxPageItems
        ),
        signal
      )
    )
  }
  public async readMaterial(
    id: string,
    input: ContextMaterialsReadInput,
    signal: AbortSignal
  ): Promise<ContextContent> {
    return this.explore(id, signal, async (state, snapshot, remainingChars) => {
      const offset = input.offset ?? 0
      const limit = Math.min(
        input.limit ?? ContextMaintenanceReadLimits.pageChars,
        ContextMaintenanceReadLimits.maxPageChars,
        remainingChars
      )
      if (input.ref.sessionId === id) {
        // 整理请求本身也可能被窗口截断；当前请求原文经同一读取额度补齐。
        // 本会话的执行结果、审计与其他会话仍不属于这个读取范围。
        const local = await this.dependencies.storage.loadMetadata(id)
        signal.throwIfAborted()
        if (!local?.task?.goals.some((ref) => ref.id === input.ref.id && ref.sessionId === id))
          throw new AppError('SCOPE_MISMATCH', '引用不是本次整理请求或授权的父快照材料')
        return createContextRuntime({
          sessionId: id,
          storage: this.dependencies.storage,
        }).readInput(input.ref, { offset, limit })
      }
      return state.read(snapshot, input.ref, offset, limit, signal)
    })
  }
  public async submitPatch(
    id: string,
    patch: ContextPatch,
    signal: AbortSignal
  ): Promise<ContextPatchReceipt> {
    signal.throwIfAborted()
    const activity = this.activities.get(id)
    if (!activity) throw new AppError('NOT_FOUND', '整理材料会话不存在')
    // 新交来的补丁先顶掉旧的受理：校验没过就是没有可发布的补丁；连续几次都不合格就让这次整理失败
    activity.patch = undefined
    const candidate = structuredClone(patch)
    try {
      await activity.state.validate(activity.snapshot, candidate, signal)
      activity.invalidPatches = 0
      activity.patch = candidate
    } catch (error) {
      activity.invalidPatches++
      if (activity.invalidPatches > ActRuntimeTuning.protocolRepairs) activity.failure = error
      throw error
    }
    return { accepted: true, baseRevision: candidate.baseRevision }
  }
  /** 整理会话的每次材料访问都计入同一份读取额度：先看额度，再读，读完按实际字符记账。 */
  private async explore<T>(
    id: string,
    signal: AbortSignal,
    fetch: (
      state: ContextMaintenanceState,
      snapshot: ContextMaintenanceSnapshot,
      remainingChars: number
    ) => Promise<T>
  ): Promise<T> {
    signal.throwIfAborted()
    const activity = this.activities.get(id)
    if (!activity) throw new AppError('NOT_FOUND', '整理材料会话不存在')
    if (activity.failure) throw activity.failure
    if (!activity.control.canExplore())
      throw new AppError('LIMIT', '已进入收尾，请直接提交现有补丁及未解事项')
    if (activity.reads >= this.profile.reads || activity.chars >= this.profile.readChars) {
      activity.control.finalize('材料访问预算')
      throw new AppError('LIMIT', '材料访问额度已用完，请交付已有结论')
    }
    activity.reads++
    let value
    try {
      value = await fetch(
        activity.state,
        activity.snapshot,
        this.profile.readChars - activity.chars
      )
    } catch (error) {
      if ((error as { code?: string })?.code === 'CONTEXT_CONFLICT') activity.failure = error
      throw error
    }
    const chars = JSON.stringify(value).length
    if (activity.chars + chars > this.profile.readChars) {
      activity.control.finalize('材料访问预算')
      throw new AppError('LIMIT', '本页超过剩余材料预算，请交付已有结论')
    }
    activity.chars += chars
    if (activity.reads >= this.profile.reads || activity.chars >= this.profile.readChars)
      activity.control.finalize('材料访问预算')
    return value
  }

  /** 数据协议只调用已声明的材料操作；不解释源码，也不创建系统进程。 */
  private async exchange(id: string, signal: AbortSignal): Promise<ContextPatch> {
    const activity = this.activities.get(id)!
    const { state, snapshot, control } = activity
    if (!control.nativeTools) throw new AppError('UNAVAILABLE', '上下文数据协议需要原生工具模型')
    const model = this.dependencies.tools.model(id, control)
    const context = createContextRuntime({ sessionId: id, storage: this.dependencies.storage })
    let history: ModelHistoryMessage[] = []
    let pending: ContextContent[] = []
    let finalizationRetried = false
    const stages = this.dependencies.dataWorkflow?.(id)?.stages
    const guidance = WorkflowStages.flatMap((stage) => stages?.[stage] ?? []).join('\n')
    const names = ['list', 'read', 'submit'] as const
    let projectionChars = this.profile.projectionChars
    for (let turn = 1; turn <= this.profile.modelCalls; turn++) {
      signal.throwIfAborted()
      if (activity.failure) throw activity.failure
      const material = state.material(snapshot, projectionChars)
      const text = JSON.stringify({
        snapshot: isEmpty(history) ? snapshot : undefined,
        material,
      })
      const compiled = await waitWithSignal(
        createProviderRequestCompiler().compileModelTurn(
          {
            promptLanguage: this.dependencies.promptLanguage,
            instructions: [
              prompt(
                this.dependencies.promptLanguage,
                'maintenance.worker.native',
                contextEvidenceGuidance(this.dependencies.promptLanguage),
                control.finalizing()
                  ? prompt(this.dependencies.promptLanguage, 'maintenance.worker.native-final')
                  : '',
                VelarContextMaterialsModule.declarations
              ),
              guidance,
            ]
              .filter(Boolean)
              .join('\n'),
            history,
            materials: [{ ref: id, origin: 'context-maintenance', text, totalChars: text.length }],
            compiledPrompt: contextMaterialPrompt(text, this.dependencies.promptLanguage),
            response: {
              type: 'tools',
              tools: names.map((name) => ({
                name,
                description: VelarContextMaterialsModule.operations[name].summary,
                schema: contextMaterialInput(VelarContextMaterialsModule.operations[name].input),
              })),
            },
            mode: 'maintenance',
            outputTokens: Math.min(this.profile.outputTokens, model.limits.outputTokens),
            cacheKey: id,
          },
          model,
          VelarosRunLimits.safetyTokens
        ),
        signal
      )
      if (!compiled.okToSend) {
        // 缩小当轮材料展示，保留已经交付的历史和送达记录；编译不消耗模型轮次。
        if (projectionChars > 1) {
          projectionChars = Math.max(1, Math.floor(projectionChars / 2))
          turn--
          continue
        }
        throw new AppError('CONTEXT_BUDGET', '上下文材料与历史超过本次整理窗口')
      }
      const audit = await context.append(
        {
          kind: 'audit',
          title: 'model-request',
          body: JSON.stringify({
            runId: id,
            turn,
            requestAudit: compiled.requestAudit,
            prompts: {
              language: this.dependencies.promptLanguage ?? 'en',
              active: [
                'maintenance.worker.native',
                ...(control.finalizing() ? ['maintenance.worker.native-final'] : []),
              ],
            },
          }),
        },
        signal
      )
      const calls: ModelToolCall[] = []
      const results: ModelToolResult[] = []
      let responseText = ''
      let finish: Optional<Extract<ModelTurnDelta, { type: 'finish' }>>
      let usage: Optional<Extract<ModelTurnDelta, { type: 'usage' }>>
      let continuation: Optional<Extract<ModelTurnDelta, { type: 'continuation' }>['value']>
      let failure: unknown
      const started = performance.now()
      let dispatched = false
      try {
        for await (const delta of model.stream(compiled.request, signal, async () => {
          dispatched = true
        })) {
          dispatched = true
          if (delta.type !== 'usage') signal.throwIfAborted()
          if (finish) throw new AppError('PROTOCOL', '整理响应结束后仍收到内容')
          if (delta.type === 'text') responseText += delta.text
          else if (delta.type === 'tool-call') calls.push(delta.value)
          else if (delta.type === 'usage') usage = delta
          else if (delta.type === 'continuation') {
            if (continuation) throw new AppError('PROTOCOL', '整理响应重复返回延续状态')
            continuation = modelRequestEncoder.continuation(delta.value)
          } else if (delta.type === 'finish') finish = delta
          else if (delta.type === 'error') throw new AppError('MODEL_PROVIDER', delta.message)
          else if (delta.type === 'output')
            throw new AppError('PROTOCOL', '整理数据协议需要材料工具调用')
          if (
            calls.length > ActRuntimeTuning.maintenanceCalls ||
            responseText.length +
              JSON.stringify(calls).length +
              JSON.stringify(continuation ?? '').length >
              ContextPatchLimits.patchChars
          )
            throw new AppError('LIMIT', '整理响应超过材料调用或字符上限')
        }
        signal.throwIfAborted()
        if (!finish || finish.reason !== 'stop')
          throw new AppError('PROTOCOL', '整理响应没有完整结束')
        if (isEmpty(calls)) throw new AppError('PROTOCOL', '整理响应没有材料操作')
        const ids = new Set<string>()
        // 完整响应先核对操作身份与顺序；任意源码或未知工具都不可能落到执行器。
        for (const [index, call] of calls.entries()) {
          if (
            !names.includes(call.name as (typeof names)[number]) ||
            !isString(call.id) ||
            !call.id ||
            call.id.length > 256 ||
            ids.has(call.id)
          )
            throw new AppError('PROTOCOL', '整理材料操作或调用身份无效')
          ids.add(call.id)
          if (call.name === 'submit' && index !== calls.length - 1)
            throw new AppError('PROTOCOL', '整理补丁必须是响应的最后一个操作')
        }
        state.acknowledge(snapshot, material)
        const delivered = (page: ContextContent) => ({
          ref: page.record.ref,
          offset: page.offset,
          totalChars: page.totalChars,
          text: page.text,
        })
        state.acknowledge(snapshot, {
          baseRevision: snapshot.baseRevision,
          inputs: pending.filter((page) => page.record.kind === 'user').map(delivered),
          recent: pending.filter((page) => page.record.kind !== 'user').map(delivered),
        })
        pending = []
        let inputs: unknown[] = []
        let schemaFailure: unknown
        try {
          inputs = calls.map((call) =>
            modelRequestEncoder.output(
              {
                type: 'json',
                name: call.name,
                description: '',
                schema:
                  VelarContextMaterialsModule.operations[call.name as (typeof names)[number]].input,
              },
              call.input
            )
          )
        } catch (error) {
          Log.tag('ActRuntime').debug('整理数据协议整批参数校验未通过，返回错误回执')
          schemaFailure = error
        }
        // 整份响应先通过生成合同；任一参数无效，本批操作全部不执行。
        for (const [index, call] of calls.entries()) {
          signal.throwIfAborted()
          let output: unknown
          try {
            if (schemaFailure) throw schemaFailure
            const name = call.name as (typeof names)[number]
            const input = inputs[index]
            if (name === 'list')
              output = await this.listMaterials(id, input as ContextMaterialsQuery, signal)
            else if (name === 'read') {
              const page = await this.readMaterial(id, input as ContextMaterialsReadInput, signal)
              pending.push(page)
              output = page
            } else output = await this.submitPatch(id, input as ContextPatch, signal)
          } catch (error) {
            signal.throwIfAborted()
            if (activity.failure || (error as { code?: string }).code === 'CONTEXT_CONFLICT')
              throw error
            output = {
              error: {
                code: (error as { code?: string }).code ?? 'UNKNOWN',
                message: error instanceof Error ? error.message : String(error),
              },
            }
          }
          results.push({ id: call.id, name: call.name, output })
        }
        history = [
          ...modelRequestEncoder.messages(compiled.request),
          {
            role: 'assistant',
            content: responseText,
            continuation,
            toolExchange: { text: responseText, calls, results },
          },
        ]
      } catch (error) {
        failure = error
        if (
          !signal.aborted &&
          (error as { code?: string }).code === 'CONTEXT_BUDGET' &&
          !finish &&
          !usage &&
          isEmpty(calls) &&
          !responseText &&
          control.finalizing() &&
          !control.usage().finalUsed &&
          !finalizationRetried
        ) {
          // 普通轮预检触发软收尾时，重新编译预留的最后一轮；没有派发就没有新证据。
          finalizationRetried = true
          continue
        }
        throw error
      } finally {
        const raw = await context.append({
          kind: 'audit',
          title: 'context-materials:response',
          body: JSON.stringify({ text: responseText, calls, results, continuation }),
          sources: [audit.ref],
        })
        await context.append({
          kind: 'audit',
          title: 'model-response',
          sources: [audit.ref, raw.ref],
          body: JSON.stringify({
            runId: id,
            turnId: audit.ref.id,
            status: failure ? 'rejected' : 'accepted',
            dispatched,
            timing: { modelMs: performance.now() - started, firstTextMs: null },
            finish,
            usage,
            rawRef: raw.ref,
            error: failure
              ? {
                  code: (failure as { code?: string }).code,
                  message: failure instanceof Error ? failure.message : String(failure),
                }
              : undefined,
            decoded: failure ? undefined : { message: responseText, done: Boolean(activity.patch) },
          }),
        })
      }
      if (activity.patch) return activity.patch
    }
    throw new AppError('MODEL_TOOL_LIMIT', '整理工具达到回合上限但未提交有效补丁')
  }

  public async maintain(
    parentId: string,
    input: { reason: 'boundary' | 'pressure' | 'provider'; targetChars: number },
    signal: AbortSignal
  ): Promise<boolean> {
    this.scheduledParents.delete(parentId)
    const status = (await this.status(parentId, signal)) as {
      pending: boolean
      request?: MemoryOrganizeIntent & { requestId: string; taskId: string }
      last?: { revision: string; targetChars: number }
    }
    if ((input.reason === 'boundary' && !status.pending) || this.running.has(parentId)) return false
    const selected = this.dependencies.options?.model ?? this.dependencies.model(parentId)
    const model =
      typeof selected === 'function' ? await waitWithSignal(selected(signal), signal) : selected
    if (!model) return false
    const requested = await this.consume(parentId, signal)
    if (input.reason === 'boundary' && !requested) return false
    const state = new ContextMaintenanceState(
      parentId,
      this.dependencies.storage,
      this.dependencies.preview(parentId),
      'current',
      this.dependencies.promptLanguage
    )
    const targetChars = input.targetChars
    const base = await state.snapshot(targetChars, signal)
    const intent: MemoryOrganizeIntent = {
      focus: requested?.focus || base.capsule.nextObjective || '',
      preserve: requested?.preserve ?? [],
    }
    const snapshot: ContextMaintenanceSnapshot = {
      ...base,
      intent,
      requestId: requested?.requestId,
      protectedRefs: [...base.protectedRefs, ...(intent.preserve ?? [])],
    }
    const previous = status
    if (
      !requested &&
      previous.last?.revision === snapshot.baseRevision &&
      previous.last.targetChars <= targetChars
    )
      return false
    this.running.add(parentId)
    const id = `context:${crypto.randomUUID()}`
    let activity: Optional<Awaited<ReturnType<ModelToolRuntimeApi['begin']>>>
    let control: Optional<ModelToolActivation>
    let opened = false
    let reserved = false
    const finalizationRequestId = crypto.randomUUID()
    let report: Optional<ContextRef>
    let failure: unknown
    let cleanupFailed = false
    const parent = createContextRuntime({ sessionId: parentId, storage: this.dependencies.storage })
    try {
      activity = await this.dependencies.tools.begin(
        id,
        parentId,
        'context',
        this.profile.timeoutMs,
        signal
      )
      await activity.budget.reserveModel(
        'context',
        this.profile.finalizationTokens,
        finalizationRequestId
      )
      reserved = true
      control = new ModelToolActivation({
        model,
        profile: this.profile,
        parent: activity.budget,
        finalizationRequestId,
        deadline: activity.binding.deadline,
      })
      const current = control
      this.activities.set(id, { state, snapshot, control, reads: 0, chars: 0, invalidPatches: 0 })
      const data =
        this.dependencies.options?.execution === 'data' ||
        (this.dependencies.options?.execution !== 'script' && current.nativeTools)
      if (data) {
        const candidate = await this.exchange(id, activity.signal)
        await current.close()
        report = await state.apply(snapshot, candidate, activity.signal)
      } else {
        const tool: RuntimeSessionModelTool = {
          deliveryReady: () => Boolean(this.activities.get(id)?.patch),
          material: (maxChars) => state.material(snapshot, maxChars),
          acknowledge: (material) => state.acknowledge(snapshot, material),
          deadline: () => current.deadline(),
          executionDeadline: () => activity!.binding.deadline,
          pressure: () => current.finalize('上下文容量预警'),
          phase: () => ({
            phase: current.finalizing() ? 'finalizing' : 'work',
            promptIds: [
              'maintenance.worker.script',
              ...(current.finalizing() ? ['maintenance.worker.script-final'] : []),
            ],
            instructions: prompt(
              this.dependencies.promptLanguage,
              'maintenance.worker.script',
              contextEvidenceGuidance(this.dependencies.promptLanguage),
              this.activities.get(id)?.patch
                ? prompt(this.dependencies.promptLanguage, 'maintenance.worker.patch-accepted')
                : prompt(this.dependencies.promptLanguage, 'maintenance.worker.patch-pending'),
              current.finalizing()
                ? prompt(this.dependencies.promptLanguage, 'maintenance.worker.script-final')
                : ''
            ),
          }),
          refresh: async (check) => {
            check.throwIfAborted()
            const failure = this.activities.get(id)?.failure
            if (failure) throw failure
          },
          authorizeReference: async (ref, check) => {
            check.throwIfAborted()
            if (ref.sessionId !== id) throw new AppError('VALIDATION', '脚本引用越界')
          },
        }
        const session = await this.dependencies.open(id, current, tool, this.profile)
        opened = true
        let completed = false
        let explanation = ''
        for await (const event of session.submit(
          JSON.stringify({
            task: prompt(this.dependencies.promptLanguage, 'maintenance.worker.task'),
            reason: input.reason,
            snapshot,
          }),
          activity.signal
        )) {
          if (event.type === 'state' && event.status === 'completed') completed = true
          if (event.type === 'accepted')
            explanation = event.text.slice(0, ContextPatchLimits.summaryChars)
          if (event.type === 'error') failure = new AppError('CONTEXT_MAINTENANCE', event.message)
        }
        activity.signal.throwIfAborted()
        if (this.activities.get(id)?.failure) throw this.activities.get(id)!.failure
        const patch = this.activities.get(id)?.patch
        if (!completed)
          throw failure ?? new AppError('CONTEXT_MAINTENANCE', '整理工具没有完成有效补丁')
        if (!patch)
          throw new AppError(
            'CONTEXT_MAINTENANCE',
            `整理工具已结束但未提交有效补丁${explanation ? `；工具报告：${explanation}` : ''}`
          )
        await this.dependencies.close(id)
        opened = false
        await current.close()
        report = await state.apply(snapshot, patch, activity.signal)
      }
      failure = undefined
    } catch (error) {
      Log.tag('ActRuntime').debug('ContextMaintenance 已进入异常处理或降级分支')
      failure = error
    } finally {
      const cleanup: unknown[] = []
      try {
        if (opened) await this.dependencies.close(id)
      } catch (error) {
        Log.tag('ActRuntime').debug('ContextMaintenance 已进入异常处理或降级分支')
        cleanup.push(error)
      }
      try {
        if (control) await control.close()
        else if (reserved)
          await activity!.budget.releaseModel(
            'context',
            this.profile.finalizationTokens,
            finalizationRequestId
          )
      } catch (error) {
        Log.tag('ActRuntime').debug('ContextMaintenance 已进入异常处理或降级分支')
        cleanup.push(error)
      }
      try {
        await activity?.close()
      } catch (error) {
        Log.tag('ActRuntime').debug('ContextMaintenance 已进入异常处理或降级分支')
        cleanup.push(error)
      }
      this.activities.delete(id)
      this.running.delete(parentId)
      if (!isEmpty(cleanup)) {
        cleanupFailed = true
        failure = AppError.withFields('UNAVAILABLE', '整理工具结算失败', {
          errors: [...(failure ? [failure] : []), ...cleanup],
        })
      }
    }
    const delivery = report
      ? await this.dependencies.tools.deliver(parentId, id, 'context', report, 'completed', [])
      : undefined
    const revision = report
      ? (await state.snapshot(targetChars, signal)).baseRevision
      : snapshot.baseRevision
    const details = report
      ? JSON.parse((await parent.read(report, { limit: ActRuntimeTuning.readChars })).text)
      : undefined
    await parent.append({
      kind: 'audit',
      title: 'context-maintenance:outcome',
      body: JSON.stringify({
        requestId: toNullable(requested?.requestId),
        focus: intent.focus,
        preserved: intent.preserve,
        changes: details?.changes
          ? {
              ...details.changes,
              observation: details.changes.observation
                ? {
                    sourceRef: details.changes.observation.sourceRef,
                    publishedSourceRef: details.changes.observation.publishedSourceRef,
                    outputs: details.changes.observation.outputs?.map(
                      (item: { key: string }) => item.key
                    ),
                    summaries: details.changes.observation.summaries?.map(
                      (item: { key: string }) => item.key
                    ),
                    executed: false,
                  }
                : null,
            }
          : null,
        unresolved: details?.unresolved ?? [
          failure instanceof Error ? failure.message : '整理未发布，原有上下文保持',
        ],
        status: report ? 'applied' : 'failed',
        sessionId: id,
        reason: input.reason,
        targetChars,
        revision,
        report: toNullable(report),
        delivery,
        usage: control?.usage(),
        error: failure instanceof Error ? failure.message : failure ? String(failure) : null,
      }),
    })
    signal.throwIfAborted()
    if (cleanupFailed) throw failure
    if ((failure as { code?: string })?.code === 'CONTEXT_CONFLICT')
      throw new AppError('STALE_VIEW', '整理材料变化，重新编译当前任务')
    return Boolean(report)
  }
}
