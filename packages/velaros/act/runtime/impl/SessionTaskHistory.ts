import { saveMaintenanceReceipt, settleSkillReceipt } from '../utils/task-ledger.js'
import { Log, waitWithSignal } from '@velaros-ai/core'
import { createKeyedSerialQueue } from '@velaros-ai/core/utils/KeyedSerialQueue'
import type { SessionBriefOptions } from '../contract/requires.js'
import type {
  SessionBriefRunApi,
  BriefOverview,
  BriefRecord,
  BriefSuggestion,
  WorkBrief,
} from '../types/session-brief.js'

import { briefFacts, generateBrief, readBriefs, writeBriefs } from '../utils/session-brief.js'
import { briefText } from '../utils/brief-text.js'
import { routingTurnText, advanceTasks, applyReview } from '../utils/decision-context.js'
import { createHash } from 'node:crypto'
import type { RoutingContext, TaskRelation } from '../types/session-brief.js'
import { createAuxiliaryAgent } from './AuxiliaryAgent.js'
import { BriefLimits } from '../utils/tuning.js'

/** 宿主在执行资源释放之后继续持有后台简报及其独立取消权。 */
export interface SessionTaskHistoryApi {
  /** 关联原任务的技能卡完成审批后更新该次复盘。 */
  settleSkill(
    directory: string,
    sessionId: string,
    taskId: string,
    requestId: string,
    result: 'saved' | 'declined'
  ): Promise<void>
  /** 接纳一次输入，后续仅由该运行交回证据。 */
  begin(options: SessionBriefOptions): SessionBriefRunApi
  /** 读取目录可见的近期任务摘要。 */
  recent(directory: string): Promise<BriefOverview[]>
  /** 读取最近有效工作简报，不包含私有建议。 */
  detail(directory: string): Promise<Nullable<WorkBrief>>
  /** 等待同一输入的收尾建议，按语言隔离。 */
  suggestions(directory: string, inputId: string, language: 'zh' | 'en'): Promise<BriefSuggestion[]>
  /** 撤销指定目录或全部会话的后台更新。 */
  invalidate(directory?: string): Promise<void>
  /** 停止接纳请求并撤销全部写入权。 */
  close(): Promise<void>
}

/** 每个会话合并在途更新，供应商并发和等待次序交给统一调度池。 */
class SessionTaskHistory implements SessionTaskHistoryApi {
  public settleSkill(
    directory: string,
    sessionId: string,
    taskId: string,
    requestId: string,
    result: 'saved' | 'declined'
  ): Promise<void> {
    return this.storage.run(directory, () =>
      settleSkillReceipt(directory, sessionId, taskId, requestId, result)
    )
  }

  private readonly storage = createKeyedSerialQueue()
  private readonly jobs = new Map<
    string,
    {
      inputId: string
      records: Promise<BriefRecord[]>
      done: Promise<void>
      supersede: () => void
      cancel: () => void
    }
  >()
  private readonly detached = new Set<{ directory: string; inputId: string; cancel: () => void }>()
  private closed = false

  /** 输入只作为意图证据，在模型成功归纳前不进入目录摘要。 */
  public begin(options: SessionBriefOptions): SessionBriefRunApi {
    const { directory, taskId, inputId, language } = options
    // 重发同一输入时不允许双份审批。普通追问无需等待上一轮模型或用户处理卡片。
    for (const prior of this.detached)
      if (prior.directory === directory && prior.inputId === inputId) prior.cancel()
    const previousJob = this.jobs.get(directory)
    if (previousJob?.inputId === inputId) previousJob.cancel()
    else previousJob?.supersede()
    const done = Promise.withResolvers<void>()
    const changes = new Map<string, string>()
    const seen = new Map<string, string>()
    const scope =
      options.routingScope && options.model && !options.origin
        ? createHash('sha256')
            .update(JSON.stringify([options.sessionId, options.routingScope]))
            .digest('hex')
        : undefined
    const canRoute = () => {
      if (!scope || !current()) return false
      try {
        return options.authorized()
      } catch {
        return false
      }
    }
    let relation: TaskRelation | undefined
    let updateTask = false
    let accepted: string | undefined
    let unfinished = false
    const delivery = () =>
      !accepted?.trim()
        ? ('missing' as const)
        : unfinished
          ? ('unfinished' as const)
          : ('submitted' as const)
    const directions: string[] = []
    const snapshot: RoutingContext = { turns: [], tasks: [], recent: [] }
    const record: BriefRecord = {
      scope,
      taskId,
      inputId,
      language,
      startedAt: Date.now(),
      status: 'running',
      summary: '',
      stale: true,
      suggestions: [],
    }
    let controller: AbortController | undefined
    let ended = false
    const current = () => !this.closed && this.jobs.get(directory) === job
    let displaced: BriefRecord | undefined
    const records = this.storage.run(directory, async () => {
      const previous = await readBriefs(directory)
      const retained = previous.filter((row) => row.inputId !== inputId)
      if (canRoute() && previous[0]?.scope === scope && retained.length === previous.length) {
        const prior = previous[0]?.routing
        snapshot.turns = prior?.turns ?? []
        snapshot.tasks = prior?.tasks ?? []
        snapshot.recent = retained
          .filter((row) => row.scope === scope && !row.stale)
          .map((row) => row.summary)
      }
      // 一份私有窗口随最新记录原子替换，不复制到每条目录记录。
      for (const row of retained) delete row.routing
      if (canRoute())
        record.routing = structuredClone({ turns: snapshot.turns, tasks: snapshot.tasks })
      const rows = [record, ...retained]
      if (rows.length > BriefLimits.history) displaced = rows.pop()
      if (current()) await writeBriefs(directory, rows, current)
      return rows
    })
    const release = () => {
      this.detached.delete(job)
      controller?.abort()
      if (this.jobs.get(directory) === job) this.jobs.delete(directory)
      done.resolve()
    }
    const supersede = () => {
      if (
        !ended ||
        record.status !== 'completed' ||
        !options.reflection?.independent ||
        options.origin
      )
        return release()
      this.detached.add(job)
      done.resolve()
    }
    const job = { directory, inputId, records, done: done.promise, cancel: release, supersede }
    const live = () => current() || this.detached.has(job)
    if (this.closed) done.resolve()
    else this.jobs.set(directory, job)
    const persist = async () => {
      const rows = await records
      await this.storage.run(directory, async () => {
        if (current()) await writeBriefs(directory, rows, current)
      })
    }
    // 执行期间只累积本地证据，收尾一次生成简报、交付复核与建议。
    const generate = async () => {
      const active = new AbortController()
      controller = active
      const signal = AbortSignal.any([active.signal, AbortSignal.timeout(BriefLimits.timeoutMs)])
      try {
        const rows = await records
        if (!live() || signal.aborted) return
        const suggest =
          record.status === 'completed' &&
          delivery() !== 'missing' &&
          options.suggestions &&
          !options.origin
        const sameTask =
          rows[1]?.taskId === taskId &&
          rows[1].scope === scope &&
          !['new', 'independent', 'resume', 'correction'].includes(relation?.relation ?? '')
        const reviewable =
          !!record.routing &&
          canRoute() &&
          (record.status === 'completed' || record.status === 'waiting') &&
          !!routingTurnText(options.text)
        // 首个目标可能由前置判断直接回答。为它提供本轮原话作为唯一合法候选。
        const user = routingTurnText(options.text)
        const topics: RoutingContext['tasks'] = snapshot.tasks.length
          ? snapshot.tasks
          : [{ goal: briefText(user, 480), updates: [] }]
        const request = briefText(
          options.origin ? options.text.replace(options.origin, '…') : options.text,
          BriefLimits.textChars
        )
        const pending =
          record.status === 'completed' &&
          delivery() === 'submitted' &&
          !options.origin &&
          !directions.length &&
          options.authorized()
            ? options.reflection
            : undefined
        const reflection =
          !pending?.ready || (await waitWithSignal(pending.ready, signal)) ? pending : undefined
        const memory = reflection?.memory?.candidate
        const skill = await (reflection?.skill
          ? waitWithSignal(reflection.skill.evidence(signal), signal)
          : Promise.resolve(undefined)
        ).catch((error: unknown) => {
          Log.tag('WorkBrief').debug('未取得技能证据', error)
          return undefined
        })
        if (!live() || signal.aborted) return
        // 只取原会话同一执行上下文已过滤的对话，避免把本轮输出再次拼入历史。
        const recent = (suggest || memory || skill) && canRoute() ? snapshot.turns : []
        const text = (
          detail: 'full' | 'compact' | 'essential' | 'excerpt',
          available: Map<string, unknown>
        ) => {
          // 未知分词器按 UTF-8 字节估算。先去掉重复目标，保留已脱敏的首尾和最新证据。
          if (detail === 'essential' || detail === 'excerpt') {
            const excerpt = (value: string) =>
              detail === 'essential' || value.length <= BriefLimits.summary * 2
                ? value
                : value.slice(0, BriefLimits.summary) + '…' + value.slice(-BriefLimits.summary)
            const latest = [...changes.values()].at(-1)
            return JSON.stringify({
              recent:
                detail === 'essential' && recent.length
                  ? [{ user: briefText(recent.at(-1)!.user, 80) }]
                  : undefined,
              request: excerpt(request),
              answer: excerpt(answer),
              status: record.status,
              delivery: delivery(),
              suggest,
              directions:
                reviewable && directions.length ? [excerpt(directions.at(-1)!)] : undefined,
              changes: latest && detail === 'essential' ? [JSON.parse(latest)] : [],
            })
          }
          const compact = detail === 'compact'
          // 补读只访问本次冻结、经过过滤的同一会话材料，不开放目录和原始日志。
          const previews = recent.map(({ user, assistant }, i) => {
            const preview = {
              user: briefText(user, compact ? 80 : 160),
              assistant: compact ? undefined : briefText(assistant, 100),
            }
            if (
              user.length > preview.user.length ||
              assistant.length > (preview.assistant?.length ?? 0)
            )
              available.set('turn-' + i, {
                user: briefText(user, BriefLimits.textChars),
                assistant: briefText(assistant, BriefLimits.factChars),
              })
            return preview
          })
          if (compact && skill) {
            if (skill.actions.length > 8)
              available.set('earlier-actions', skill.actions.slice(0, -8))
            if (skill.existing.length > 12) available.set('other-skills', skill.existing.slice(12))
          }
          if (compact && changes.size > 4) {
            const older = [...changes.values()].slice(0, -4).map((value) => {
              const fact = JSON.parse(value)
              delete fact.output
              return fact
            })
            available.set('earlier-results', older)
          }
          return JSON.stringify({
            recent: previews.length ? previews : undefined,
            available: available.size ? [...available.keys()] : undefined,
            memory,
            skill:
              skill &&
              (compact
                ? { actions: skill.actions.slice(-8), existing: skill.existing.slice(0, 12) }
                : skill),
            previous: compact ? record.brief?.summary : record.brief,
            priorTask:
              !record.brief && sameTask && rows[1]
                ? compact
                  ? rows[1].brief?.summary
                  : rows[1].brief
                : undefined,
            request,
            status: record.status,
            topics: reviewable
              ? topics.slice(0, 3).map(({ goal, review }) => ({
                  goal,
                  confirmed: review?.confirmed,
                  revoked: review?.revoked,
                  gaps: review?.gaps,
                }))
              : undefined,
            directions: reviewable && directions.length ? directions : undefined,
            delivery: reviewable ? delivery() : undefined,
            work: compact
              ? {
                  ready: work?.ready,
                  collaboration: work?.collaboration,
                  steps: work?.steps?.slice(-4),
                }
              : work,
            changes: [...changes.values()].slice(compact ? -4 : 0).map((value) => {
              const fact = JSON.parse(value)
              // 技能复用只依赖操作和状态，不把进程输出写进可保存的草稿。
              if (skill) delete fact.output
              return fact
            }),
            answer,
            suggest,
          })
        }
        const config = {
          ...options,
          suggestions: suggest,
          reflection:
            memory || skill
              ? { memory: reflection?.memory, skill: skill ? reflection?.skill : undefined }
              : undefined,
        }
        const settle = await waitWithSignal(
          generateBrief(
            createAuxiliaryAgent,
            config,
            taskId,
            text,
            signal,
            (brief, suggestions, continues, review) => {
              if (!live() || signal.aborted) return false
              if (!record.brief && continues && sameTask && rows[1]?.brief) {
                record.startedAt = rows[1].startedAt
                rows.splice(1, 1)
                if (displaced) rows.push(displaced)
              }
              if (updateTask && record.routing?.tasks[0] && canRoute())
                record.routing.tasks[0].brief = brief
              if (reviewable && review !== undefined && record.routing && canRoute()) {
                if (updateTask)
                  applyReview(record.routing.tasks, review, user, directions, true, brief)
                else if (!relation || relation.relation === 'independent') {
                  // 抢占或非法输出不得恢复未经核对的旧状态；明确插话保持原任务。
                  const candidate = structuredClone(snapshot.tasks)
                  if (
                    review === null ||
                    applyReview(candidate, review, user, directions, false, brief)
                  )
                    record.routing.tasks = candidate
                }
              }
              record.brief = brief
              record.summary = brief.summary
              record.suggestions = suggest ? suggestions : []
              record.stale = false
              changes.clear()
              return true
            }
          ),
          signal
        )
        if (settle && live() && !signal.aborted) {
          // 先交付简报和建议。用户审批不占用模型超时预算，也不阻塞建议读取。
          await persist()
          done.resolve()
          if (live() && options.authorized()) await settle(active.signal)
        }
      } catch {
        if (current() && !active.signal.aborted)
          Log.tag('WorkBrief').debug('简报维护未完成，保留上一版')
      } finally {
        if (controller === active) controller = undefined
        try {
          if (current()) await persist()
        } finally {
          release()
        }
      }
    }
    let work:
        | {
            steps?: { title: string; status: string; after?: unknown }[]
            ready?: number
            collaboration?: unknown
          }
        | undefined,
      answer = ''
    const change = (id: string, value: string) => {
      if (ended || !current() || seen.get(id) === value) return
      seen.set(id, value)
      if (seen.size > BriefLimits.facts * 4) seen.delete(seen.keys().next().value!)
      changes.delete(id)
      changes.set(id, value)
      if (changes.size > BriefLimits.facts) changes.delete(changes.keys().next().value!)
      record.stale = true
    }
    return {
      skipPreflight: async (skippedPreflight) => {
        if (current() && options.ledgerDirectory)
          await saveMaintenanceReceipt(options.ledgerDirectory, options.sessionId, taskId, {
            requestId: 'preflight',
            skippedPreflight,
          })
      },
      recordAuxiliary: async ({ purpose, model, durationMs, finishReason, usage }) => {
        if (!options.ledgerDirectory) return
        const { coverage, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage
        await saveMaintenanceReceipt(options.ledgerDirectory, options.sessionId, taskId, {
          requestId: crypto.randomUUID(),
          role: 'auxiliary',
          purpose,
          model,
          durationMs,
          finishReason,
          usage: { coverage, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
          adopted: null,
        })
      },
      routingContext: async () => {
        await records
        return !ended && canRoute()
          ? structuredClone(snapshot)
          : { turns: [], tasks: [], recent: [] }
      },
      recordRelation: (selection) => {
        if (!ended && !relation && canRoute()) relation = { ...selection }
      },
      response: (event) => {
        if (!ended && current()) accepted = event.type === 'accepted' ? event.text : ''
      },
      delivery: () => ({ status: delivery(), answer: accepted ?? '' }),
      checkpoint: (state) => {
        if (ended || state.taskId !== taskId) return
        unfinished = !!(
          state.plan?.steps.some((step) => step.status !== 'done') ||
          state.collaboration?.running ||
          state.collaboration?.awaitingReply ||
          Object.keys(state.blocked ?? {}).length
        )
        const next = {
          steps: state.plan?.steps.slice(0, BriefLimits.facts).map((step) => ({
            title: briefText(step.title, BriefLimits.summary),
            status: step.status,
            after: step.after,
          })),
          blocked: state.blocked,
          ready: state.ready,
          collaboration: state.collaboration,
        }
        if (JSON.stringify(next) === JSON.stringify(work)) return
        work = next
      },
      trace: (trace) => {
        if (trace.sessionId !== options.sessionId) return
        for (const [id, value] of briefFacts(trace)) change(id, value)
      },
      steer: (text) => {
        const direction = briefText(text)
        if (!ended && canRoute() && direction) {
          directions.push(direction)
          if (directions.length > 6) directions.shift()
        }
        change('steer', JSON.stringify({ direction }))
      },
      finish: async (status, text) => {
        if (ended || !current()) return
        ended = true
        controller?.abort()
        accepted ??= text
        record.status = status
        record.stale = true
        await records
        if (!live()) return
        if (!canRoute()) delete record.routing
        if (record.routing && (status === 'completed' || status === 'waiting')) {
          const user = routingTurnText(options.text)
          if (user) {
            const assistant = routingTurnText(accepted)
            record.routing.turns.push({ user, assistant })
            record.routing.turns = record.routing.turns.slice(-6)
            updateTask = advanceTasks(record.routing.tasks, relation, user, directions)
            if (!relation) for (const task of record.routing.tasks) delete task.review
          }
        }
        answer = briefText(accepted, BriefLimits.textChars)
        await persist()
        if (!live() || !options.model) release()
        else
          void generate().catch((error) =>
            Log.tag('WorkBrief').debug('Failed to persist brief', error)
          )
      },
    }
  }

  /** 活动运行和磁盘目录共享同一份版本。 */
  private async rows(directory: string) {
    return this.jobs.get(directory)?.records ?? readBriefs(directory)
  }
  /** 目录只交付短摘要。 */
  public async recent(directory: string) {
    return (await this.rows(directory)).map(({ summary, startedAt, status, stale }) => ({
      summary,
      startedAt,
      status,
      stale,
    }))
  }
  /** 明细不携带建议、消息身份或执行原文。 */
  public async detail(directory: string) {
    const row = (await this.rows(directory))[0]
    return row?.stale ? null : structuredClone(row?.brief ?? null)
  }
  /** 只等待同一个输入的收尾。切换会话、重发或更改语言均不复用旧建议。 */
  public async suggestions(directory: string, inputId: string, language: 'zh' | 'en') {
    const job = this.jobs.get(directory)
    if (job?.inputId === inputId) await job.done
    const row = (await this.rows(directory))[0]
    return row?.inputId === inputId &&
      row.language === language &&
      !row.stale &&
      row.status === 'completed'
      ? structuredClone(row.suggestions)
      : []
  }
  /** 删除、注销、换代时撤销发布权并等已有文件操作结束。 */
  public async invalidate(directory?: string) {
    for (const prior of this.detached)
      if (!directory || prior.directory === directory) prior.cancel()
    const keys = directory ? [directory] : [...this.jobs.keys()]
    await Promise.all(
      keys.map((key) => {
        this.jobs.get(key)?.cancel()
        return this.storage.run(key, () => undefined)
      })
    )
  }
  /** 关闭后不再接收新任务。 */
  public async close() {
    this.closed = true
    await this.invalidate()
  }
}

/** 为单个宿主创建隔离的简报调度器。 */
export function createSessionTaskHistory(): SessionTaskHistoryApi {
  return new SessionTaskHistory()
}
