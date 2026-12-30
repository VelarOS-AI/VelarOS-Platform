import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'
import type { ModelTurnDelta } from '@velaros-ai/kernel'
import type { TaskModelReceipt } from '../types/trace.js'
import { saveMaintenanceReceipt } from '../utils/task-ledger.js'
import { modelAccounting } from '../utils/trace-accounting.js'
import { Log, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { MemoryConsolidationLimits } from '../contract/constants.js'
import type { MemoryConsolidationOptions } from '../contract/requires.js'
import type { MemoryConsolidationResult } from '../types/memory.js'
import { briefText } from '../utils/brief-text.js'
import {
  memoryStatement,
  proposeMemory,
  sameStatement,
  subjectWords,
} from '../utils/memory-consolidation.js'

/** 宿主持有的低优先级本地记忆队列。运行句柄关闭之前只核验来源，完成发布之后才启动。 */
export interface MemoryConsolidationApi {
  /** 从宿主已授予的本地端口选择唯一目标，不对未知意图或云端做推断。 */
  select(text: string, scopes: readonly (MemoryScopeApi | undefined)[]): MemoryScopeApi | undefined
  /** 提交时固定归属代次，同一范围后续候选会使旧授权失效。 */
  begin(sessionId: string, ownerKey: string): symbol
  /** 新输入、取消、删除、撤权均可撤销在途作业。 */
  invalidate(sessionId: string, ownerKey?: string): void
  /** 固定原句。返回的发布操作幂等，未调用则不会派发。 */
  prepare(options: MemoryConsolidationOptions): Promise<Optional<() => void>>
  /** 等待已交接的作业。 */
  drain(): Promise<void>
  /** 退出时撤回授权并排空。 */
  close(): Promise<void>
}

class MemoryConsolidation implements MemoryConsolidationApi {
  private readonly jobs = new Map<string, { ownerKey: string; controller: AbortController }>()
  private readonly admissions = new Map<string, { id: string; token: symbol; issuedAt: number }>()
  private tail = Promise.resolve()
  private pending = 0
  private closed = false

  public select(text: string, scopes: readonly (MemoryScopeApi | undefined)[]) {
    const selected = scopes.filter(
      (memory) => memory?.automation && memoryStatement(text, memory.automation.kind)
    )
    return selected.length === 1 ? selected[0] : undefined
  }

  public begin(sessionId: string, ownerKey: string) {
    this.invalidate(sessionId, ownerKey)
    const token = Symbol()
    this.admissions.set(ownerKey, { id: sessionId, token, issuedAt: Date.now() })
    if (this.admissions.size > MemoryConsolidationLimits.pending) {
      this.admissions.delete(this.admissions.keys().next().value!)
    }
    return token
  }
  public invalidate(sessionId: string, ownerKey?: string) {
    for (const [scope, grant] of this.admissions)
      if (grant.id === sessionId || scope === ownerKey) this.admissions.delete(scope)
    for (const [id, job] of this.jobs)
      if (id === sessionId || job.ownerKey === ownerKey) {
        job.controller.abort()
        this.jobs.delete(id)
      }
  }

  public async prepare(options: MemoryConsolidationOptions) {
    const { session, input, memory } = options
    if (!memory.automation) return
    const { key: ownerKey, kind } = memory.automation
    const grant = this.admissions.get(ownerKey)
    if (!grant || grant.token !== options.admission || grant.id !== session.id) return
    const statement = memoryStatement(input.text, kind)
    if (
      this.closed ||
      !ownerKey ||
      !statement ||
      !input.id ||
      input.id.startsWith('peer-') ||
      this.pending >= MemoryConsolidationLimits.pending ||
      this.jobs.size >= MemoryConsolidationLimits.pending
    )
      return
    const id = session.id
    const controller = new AbortController()
    this.admissions.delete(ownerKey)
    this.jobs.set(id, { ownerKey, controller })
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
        JSON.stringify([ownerKey, id, input.id, statement.id, statement.text])
      )
      const evidence = {
        ...statement,
        issuedAt: grant.issuedAt,
        source,
        taskId: task.taskId,
        ref,
        objectId: page.record.objectId,
      }
      const { authorized, shadow, model, promptLanguage, ledgerDirectory, onReceipt, reflection } =
        options
      const ports = {
        memory,
        authorized,
        shadow,
        model: reflection ? undefined : model,
        promptLanguage,
        ledgerDirectory,
        onReceipt,
      }
      if (reflection && !statement.withdraw) {
        // 只将本地核验的候选交给复盘。模型不能选择写入主体、原文或存储键。
        const words = subjectWords(statement.text)
        const topics = statement.topics ?? ['propose']
        const labels = topics.map((topic) => words.get(topic) ?? topic)
        if (briefText(statement.text) !== statement.text || !options.authorized()) {
          release()
          return
        }
        // 独立复盘由该输入的生命周期管理。落库仍按主题及 issuedAt 拒绝过期写入。
        release()
        if (controller.signal.aborted) return
        const independent = reflection.independent
        if (!independent) this.admissions.set(ownerKey, grant)
        let consumed = false
        const valid = () =>
          !consumed &&
          (independent || this.admissions.get(ownerKey) === grant) &&
          !this.closed &&
          authorized()
        return () => {
          if (!valid()) return
          reflection.memory = {
            candidate: { scope: kind, statement: statement.text, labels },
            apply: async (label, signal) => {
              if (
                signal.aborted ||
                !valid() ||
                !labels.includes(label) ||
                this.pending >= MemoryConsolidationLimits.pending
              )
                return false
              consumed = true
              if (!independent) {
                this.admissions.delete(ownerKey)
                this.jobs.set(id, { ownerKey, controller })
              }
              const cancel = () => controller.abort()
              signal.addEventListener('abort', cancel, { once: true })
              try {
                const publish = this.publisher(
                  ownerKey,
                  evidence,
                  controller,
                  release,
                  ports,
                  topics[labels.indexOf(label)]
                )
                return (await publish()) ?? false
              } finally {
                signal.removeEventListener('abort', cancel)
              }
            },
          }
        }
      }
      if (!options.model && !statement.withdraw) {
        release()
        return
      }
      const publish = this.publisher(ownerKey, evidence, controller, release, ports)
      return () => {
        void publish()
      }
    } catch (error) {
      release()
      Log.tag('MemoryConsolidation').debug('跳过无法核验的长期记忆', error)
    }
  }

  private publisher(
    ownerKey: string,
    evidence: MemoryConsolidationResult,
    controller: AbortController,
    release: () => void,
    ports: Pick<
      MemoryConsolidationOptions,
      | 'memory'
      | 'model'
      | 'authorized'
      | 'promptLanguage'
      | 'shadow'
      | 'ledgerDirectory'
      | 'onReceipt'
    >,
    reviewed?: string
  ) {
    const {
      model,
      memory,
      authorized,
      promptLanguage: language,
      shadow,
      ledgerDirectory: directory,
      onReceipt,
    } = ports
    let published = false
    return () => {
      if (published || controller.signal.aborted || this.closed) return
      published = true
      this.pending++
      let savedReview = false
      let failure: unknown
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(MemoryConsolidationLimits.timeoutMs),
      ])
      this.tail = this.tail
        .then(async () => {
          if (signal.aborted || !authorized()) return
          const { source, text, topics } = evidence
          let id = evidence.id
          if (evidence.withdraw) {
            if (shadow) return
            // 明确点名错误的偏好只能撤回同一归属、该主题的当前自动原句。
            const value = topics
              ? (await memory.readConvention(id, signal))?.content
              : evidence.value
            if (
              value &&
              authorized() &&
              (await memory.withdrawSuggestion(
                ownerKey,
                id,
                source,
                value,
                evidence.issuedAt,
                signal
              ))
            )
              await memory.reclaim(signal)
            return
          }
          const occupied = new Set<string>()
          if (topics && !shadow)
            for (const topic of topics) {
              const prior = await memory.readConvention('auto-rule-' + topic, signal)
              if (prior && sameStatement(prior.content, text)) return
              if (prior && topic.startsWith('subject-')) occupied.add(topic)
            }
          // 明确更正先暂停旧值。普通分类等标签确定后才预留，避免误判停用有效偏好。
          const reserveFirst = !topics || evidence.correction
          if (!authorized()) return
          let reservation =
            !shadow && reserveFirst
              ? await memory.reserveSuggestion(ownerKey, evidence, signal)
              : null
          if (reserveFirst && !shadow && !reservation) return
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
              const decision = reviewed
                ? topics
                  ? { topic: reviewed }
                  : 'propose'
                : driver
                  ? await waitWithSignal(
                      proposeMemory(
                        driver,
                        text,
                        language,
                        signal,
                        authorized,
                        requestId,
                        meter,
                        topics
                      ),
                      signal
                    )
                  : 'skipped'
              signal.throwIfAborted()
              if (!authorized()) {
                outcome = 'cancelled'
                return
              }
              if (typeof decision === 'object') {
                // 普通词相同不能证明新陈述替代旧偏好。
                if (occupied.has(decision.topic)) {
                  outcome = 'skipped'
                  return
                }
                id = 'auto-rule-' + decision.topic
                if (!shadow && !reservation)
                  reservation = await memory.reserveSuggestion(
                    ownerKey,
                    { ...evidence, id },
                    signal
                  )
              } else if (decision !== 'propose') {
                outcome = decision
                return
              }
              if (!reservation) {
                Log.tag('MemoryConsolidation').debug('长期记忆候选', { source, id })
                return
              }
              if (!authorized()) {
                outcome = 'cancelled'
                return
              }
              const saved = await memory.acceptSuggestion(
                {
                  id,
                  type: memory.automation?.kind === 'user' ? 'user' : 'work',
                  title: text,
                  description: text,
                  content: text,
                  tags: [memory.automation!.kind, ...(topics ? [id.slice(10)] : [])],
                },
                reservation,
                signal
              )
              savedReview = adopted = true
              Log.tag('MemoryConsolidation').debug('已保存长期约定', {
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
              if (meter.dispatched && driver) {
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
            if (adopted && authorized()) await memory.reclaim(signal)
            if (!adopted && reservation)
              await memory.settleSuggestion(
                reservation,
                controller.signal.aborted || !authorized() ? 'cancelled' : outcome
              )
          }
        })
        .catch((error: unknown) => {
          if (!signal.aborted) {
            failure = error
            Log.tag('MemoryConsolidation').debug('未写入长期记忆', error)
          }
        })
        .finally(() => {
          this.pending--
          release()
        })
      return this.tail.then(() => {
        if (reviewed && failure && !savedReview) throw failure
        return savedReview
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
