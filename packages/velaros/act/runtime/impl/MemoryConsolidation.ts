import type { ModelTurnDelta } from '@velaros-ai/kernel'
import type { TaskModelReceipt } from '../types/trace.js'
import { saveMaintenanceReceipt } from '../utils/task-ledger.js'
import { modelAccounting } from '../utils/trace-accounting.js'
import { Log, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { MemoryConsolidationLimits } from '../contract/constants.js'
import type { MemoryConsolidationOptions } from '../contract/requires.js'
import type { MemoryConsolidationResult } from '../types/memory.js'
import {
  projectStatement,
  projectWithdrawal,
  proposeMemory,
} from '../utils/memory-consolidation.js'

/** 宿主持有的低优先级项目记忆队列。运行句柄关闭之前只核验来源，完成发布之后才启动。 */
export interface MemoryConsolidationApi {
  /** 提交时固定项目代次。同项目其他会话后续提交会使旧授权失效。 */
  begin(sessionId: string, project: string): symbol
  /** 新输入、取消、删除、撤权均可撤销在途作业。 */
  invalidate(sessionId: string, project?: string): void
  /** 固定原句。返回的发布操作幂等，未调用则不会派发。 */
  prepare(options: MemoryConsolidationOptions): Promise<Optional<() => void>>
  /** 等待已交接的作业。 */
  drain(): Promise<void>
  /** 退出时撤回授权并排空。 */
  close(): Promise<void>
}

class MemoryConsolidation implements MemoryConsolidationApi {
  private readonly jobs = new Map<string, { project: string; controller: AbortController }>()
  private readonly admissions = new Map<string, { id: string; token: symbol; issuedAt: number }>()
  private tail = Promise.resolve()
  private pending = 0
  private closed = false

  public begin(sessionId: string, project: string) {
    this.invalidate(sessionId, project)
    const token = Symbol()
    this.admissions.set(project, { id: sessionId, token, issuedAt: Date.now() })
    if (this.admissions.size > MemoryConsolidationLimits.pending) {
      this.admissions.delete(this.admissions.keys().next().value!)
    }
    return token
  }
  public invalidate(sessionId: string, project?: string) {
    for (const [scope, grant] of this.admissions)
      if (grant.id === sessionId || scope === project) this.admissions.delete(scope)
    for (const [id, job] of this.jobs)
      if (id === sessionId || job.project === project) {
        job.controller.abort()
        this.jobs.delete(id)
      }
  }

  public async prepare(options: MemoryConsolidationOptions) {
    const { session, input, project } = options
    const grant = this.admissions.get(project)
    if (!grant || grant.token !== options.admission || grant.id !== session.id) return
    const statement = projectStatement(input.text) ?? projectWithdrawal(input.text)
    if (
      this.closed ||
      !project ||
      !statement ||
      !input.id ||
      input.id.startsWith('peer-') ||
      this.pending >= MemoryConsolidationLimits.pending ||
      this.jobs.size >= MemoryConsolidationLimits.pending
    )
      return
    const id = session.id
    const controller = new AbortController()
    this.admissions.delete(project)
    this.jobs.set(id, { project, controller })
    const release = () => {
      if (this.jobs.get(id)?.controller === controller) this.jobs.delete(id)
    }
    try {
      const task = await session.completedTask()
      const ref = task?.inputs.at(-1)
      if (
        !task ||
        task.explicitMemory ||
        task.sessionId !== id ||
        ref?.id !== options.submittedRef ||
        ref?.sessionId !== id ||
        !options.authorized()
      ) {
        release()
        return
      }
      const page = await session.readTaskMaterial(task, ref, 0, MemoryConsolidationLimits.readChars)
      if (
        page.record.kind !== 'user' ||
        page.record.ref.id !== ref.id ||
        page.record.ref.sessionId !== id ||
        page.offset !== 0 ||
        page.totalChars !== input.text.length ||
        page.text !== input.text
      ) {
        release()
        return
      }
      const source = await sha256Hex(
        JSON.stringify([project, id, input.id, statement.id, statement.text])
      )
      const evidence = {
        ...statement,
        issuedAt: grant.issuedAt,
        source,
        taskId: task.taskId,
        ref,
        objectId: page.record.objectId,
      }
      return this.publisher(
        project,
        evidence,
        controller,
        release,
        options.model,
        options.memory,
        options.authorized,
        options.promptLanguage,
        options.shadow,
        options.ledgerDirectory,
        options.onReceipt
      )
    } catch (error) {
      release()
      Log.tag('MemoryConsolidation').debug('跳过无法核验的项目记忆', error)
    }
  }

  private publisher(
    project: string,
    evidence: MemoryConsolidationResult,
    controller: AbortController,
    release: () => void,
    model: MemoryConsolidationOptions['model'],
    memory: MemoryConsolidationOptions['memory'],
    authorized: () => boolean,
    language: MemoryConsolidationOptions['promptLanguage'],
    shadow = false,
    directory?: string,
    onReceipt?: MemoryConsolidationOptions['onReceipt']
  ) {
    let published = false
    return () => {
      if (published || controller.signal.aborted || this.closed) return
      published = true
      this.pending++
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(MemoryConsolidationLimits.timeoutMs),
      ])
      this.tail = this.tail
        .then(async () => {
          if (signal.aborted || !authorized()) return
          const { id, source, text } = evidence
          if (evidence.withdraw) {
            if (!shadow && authorized())
              await memory.withdrawSuggestion(
                project,
                id,
                source,
                evidence.value,
                evidence.issuedAt,
                signal
              )
            return
          }
          const reservation = shadow
            ? null
            : await memory.reserveSuggestion(project, evidence, signal)
          if (!shadow && !reservation) return
          let outcome: 'skipped' | 'failed' | 'cancelled' = 'failed'
          let adopted = false
          try {
            signal.throwIfAborted()
            if (!authorized()) {
              outcome = 'cancelled'
              return
            }
            const driver =
              typeof model === 'function' ? await waitWithSignal(model(signal), signal) : model
            signal.throwIfAborted()
            const requestId = crypto.randomUUID()
            const meter: {
              dispatched: boolean
              usage?: Extract<ModelTurnDelta, { type: 'usage' }>
            } = { dispatched: false }
            const start = performance.now()
            try {
              const decision = await waitWithSignal(
                proposeMemory(driver, text, language, signal, authorized, requestId, meter),
                signal
              )
              signal.throwIfAborted()
              if (!authorized()) {
                outcome = 'cancelled'
                return
              }
              if (decision !== 'propose') {
                outcome = decision
                return
              }
              if (!reservation) {
                Log.tag('MemoryConsolidation').debug('项目记忆候选', { source, id })
                return
              }
              const saved = await memory.acceptSuggestion(
                {
                  id,
                  type: 'work',
                  title: text,
                  description: text,
                  content: text,
                  tags: ['project'],
                },
                reservation,
                signal
              )
              adopted = true
              Log.tag('MemoryConsolidation').debug('已保存项目约定', {
                source,
                id,
                revision: saved.revision,
                taskId: evidence.taskId,
                ref: evidence.ref,
                start: evidence.start,
                end: evidence.end,
                objectId: evidence.objectId,
              })
            } finally {
              if (meter.dispatched) {
                const receipt: TaskModelReceipt = {
                  role: 'memory',
                  requestId,
                  model: driver.id,
                  adopted,
                  usage: modelAccounting(meter, false).usage,
                  durationMs: performance.now() - start,
                }
                if (directory)
                  await saveMaintenanceReceipt(
                    directory,
                    evidence.ref.sessionId,
                    evidence.taskId,
                    receipt
                  )
                onReceipt?.(receipt)
              }
            }
          } finally {
            if (!adopted && reservation)
              await memory.settleSuggestion(
                reservation,
                controller.signal.aborted || !authorized() ? 'cancelled' : outcome
              )
          }
        })
        .catch((error: unknown) => {
          if (!signal.aborted) Log.tag('MemoryConsolidation').debug('未写入项目记忆', error)
        })
        .finally(() => {
          this.pending--
          release()
        })
    }
  }

  public drain() {
    return this.tail
  }
  public close() {
    this.closed = true
    for (const job of this.jobs.values()) job.controller.abort()
    this.jobs.clear()
    this.admissions.clear()
    return this.drain()
  }
}

/** 创建一次宿主生命周期共用的后台队列。 */
export function createMemoryConsolidation(): MemoryConsolidationApi {
  return new MemoryConsolidation()
}
