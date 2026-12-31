import type { MemoryScopeApi } from '@velaros-ai/velaros/memory'
import type { ModelTurnDelta } from '@velaros-ai/kernel'
import type { TaskModelReceipt } from '../types/trace.js'
import { saveMaintenanceReceipt } from '../utils/task-ledger.js'
import { modelAccounting } from '../utils/trace-accounting.js'
import { isPlainObject, isString, Log, sha256Hex, waitWithSignal } from '@velaros-ai/core'
import { MemoryConsolidationLimits } from '../contract/constants.js'
import type { MemoryConsolidationOptions } from '../contract/requires.js'
import type { MemoryConsolidationResult } from '../types/memory.js'
import { briefText } from '../utils/brief-text.js'
import {
  memoryStatement,
  proposeMemory,
  sameStatement,
  reviewedStatement,
} from '../utils/memory-consolidation.js'

/** 宿主持有的低优先级本地记忆队列。运行句柄关闭之前只核验来源，完成发布之后才启动。 */
export interface MemoryConsolidationApi {
  /** 独立分类驱动的旧入口。共享复盘直接传入授权端口，不进行文本预选。 */
  select(text: string, scopes: readonly (MemoryScopeApi | undefined)[]): MemoryScopeApi | undefined
  /** 独立复盘按提交隔离，不抢占其他会话的同一归属。 */
  begin(sessionId: string, ownerKey: string, independent?: boolean): symbol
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
  private readonly admissions = new Map<
    symbol,
    { id: string; ownerKey: string; issuedAt: number }
  >()
  private tail = Promise.resolve()
  private pending = 0
  private closed = false

  public select(text: string, scopes: readonly (MemoryScopeApi | undefined)[]) {
    const selected = scopes.filter(
      (memory) => memory?.automation && memoryStatement(text, memory.automation.kind)
    )
    return selected.length === 1 ? selected[0] : undefined
  }

  public begin(sessionId: string, ownerKey: string, independent = false) {
    this.invalidate(sessionId, independent ? undefined : ownerKey)
    const token = Symbol()
    this.admissions.set(token, { id: sessionId, ownerKey, issuedAt: Date.now() })
    if (this.admissions.size > MemoryConsolidationLimits.pending) {
      this.admissions.delete(this.admissions.keys().next().value!)
    }
    return token
  }
  public invalidate(sessionId: string, ownerKey?: string) {
    for (const [scope, grant] of this.admissions)
      if (grant.id === sessionId || grant.ownerKey === ownerKey) this.admissions.delete(scope)
    for (const [id, job] of this.jobs)
      if (id === sessionId || job.ownerKey === ownerKey) {
        job.controller.abort()
        this.jobs.delete(id)
      }
  }

  public async prepare(options: MemoryConsolidationOptions) {
    const { session, input, memory, reflection, projectMemory } = options
    if (!memory.automation) return
    const { key: ownerKey, kind } = memory.automation
    const grant = this.admissions.get(options.admission)
    if (!grant || grant.ownerKey !== ownerKey || grant.id !== session.id) return
    const targets = [memory]
    if (reflection && kind === 'user' && projectMemory?.automation?.kind === 'project')
      targets.push(projectMemory)
    const statement = reflection ? undefined : memoryStatement(input.text, kind)
    if (
      this.closed ||
      !ownerKey ||
      (!reflection && !statement) ||
      !input.id ||
      input.id.startsWith('peer-') ||
      this.pending >= MemoryConsolidationLimits.pending ||
      this.jobs.size >= MemoryConsolidationLimits.pending
    )
      return
    const id = session.id
    const controller = new AbortController()
    this.admissions.delete(options.admission)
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
        page.text !==
          (reflection ? input.text.slice(0, MemoryConsolidationLimits.readChars) : input.text)
      ) {
        release()
        return
      }
      const evidenceFor = async (
        key: string,
        span: Pick<
          MemoryConsolidationResult,
          'id' | 'value' | 'text' | 'start' | 'end' | 'topics' | 'withdraw' | 'correction'
        >
      ) => ({
        ...span,
        issuedAt: grant.issuedAt,
        source: await sha256Hex(JSON.stringify([key, id, input.id, span.id, span.text])),
        taskId: task.taskId,
        ref,
        objectId: page.record.objectId,
      })
      if (reflection) {
        release()
        if (controller.signal.aborted || !options.authorized()) return
        // 已明确点名的撤回仍立即生效，不要求模型重新决定是否值得记忆。
        if (/不再|记错了|有误|是错的|no longer/i.test(input.text)) {
          for (const target of targets) {
            const owner = target.automation!
            const revoked = memoryStatement(input.text, owner.kind)
            if (!revoked?.withdraw) continue
            const publish = this.publisher(
              owner.key,
              await evidenceFor(owner.key, revoked),
              controller,
              release,
              {
                memory: target,
                authorized: () => options.authorized(owner.kind),
                shadow: options.shadow,
              }
            )
            return () => {
              void publish()
            }
          }
        }
        if (!briefText(input.text)) return
        const independent = reflection.independent
        if (!independent) this.admissions.set(options.admission, grant)
        let consumed = false
        const valid = () =>
          !consumed &&
          (independent || this.admissions.get(options.admission) === grant) &&
          !this.closed &&
          options.authorized()
        return () => {
          if (!valid()) return
          reflection.memory = {
            candidate: { scopes: targets.map((target) => target.automation!.kind) },
            apply: async (value, signal) => {
              if (
                signal.aborted ||
                !valid() ||
                this.pending >= MemoryConsolidationLimits.pending ||
                !isPlainObject(value) ||
                !isString(value.statement) ||
                !isString(value.topic)
              )
                return false
              const target = targets.find((item) => item.automation?.kind === value.scope)
              const owner = target?.automation
              if (!target || !owner || !options.authorized(owner.kind)) return false
              const span = reviewedStatement(page.text, owner.kind, value.statement, value.topic)
              if (!span) return false
              consumed = true
              if (!independent) {
                this.admissions.delete(options.admission)
                this.jobs.set(id, { ownerKey, controller })
              }
              const cancel = () => controller.abort()
              signal.addEventListener('abort', cancel, { once: true })
              try {
                const evidence = await evidenceFor(owner.key, span)
                const publish = this.publisher(
                  owner.key,
                  evidence,
                  controller,
                  release,
                  {
                    memory: target,
                    authorized: () => !this.closed && options.authorized(owner.kind),
                    shadow: options.shadow,
                  },
                  evidence.topics?.[0] ?? 'propose'
                )
                return (await publish()) ?? false
              } finally {
                signal.removeEventListener('abort', cancel)
              }
            },
          }
        }
      }
      if (!statement) {
        release()
        return
      }
      const evidence = await evidenceFor(ownerKey, statement)
      const ports = options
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
