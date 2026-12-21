import { TimerScope } from '@velaros-ai/core/utils/TimerScope'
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

import {
  briefFacts,
  briefText,
  generateBrief,
  readBriefs,
  writeBriefs,
} from '../utils/session-brief.js'
import { BriefLimits } from '../utils/tuning.js'

/** 宿主在执行资源释放之后继续持有后台简报及其独立取消权。 */
export interface SessionTaskHistoryApi {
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

/** 每个会话一个在途请求，串行发布。高优先级收尾覆盖进度更新。 */
class SessionTaskHistory implements SessionTaskHistoryApi {
  private readonly storage = createKeyedSerialQueue()
  private readonly jobs = new Map<
    string,
    {
      inputId: string
      records: Promise<BriefRecord[]>
      done: Promise<void>
      cancel: () => void
    }
  >()
  private readonly queue = new Map<symbol, { final: boolean; start: () => Promise<void> }>()
  private active = 0
  private closed = false

  /** 全局并发受限，不让大量会话的进度更新排在收尾之前。 */
  private drain() {
    if (this.closed || this.active >= BriefLimits.concurrency) return
    const entries = [...this.queue]
    const item = entries.find(([, job]) => job.final) ?? entries[0]
    if (!item) return
    this.queue.delete(item[0])
    this.active++
    void item[1].start().finally(() => {
      this.active--
      this.drain()
    })
  }

  /** 输入只作为意图证据，在模型成功归纳前不进入目录摘要。 */
  public begin(options: SessionBriefOptions): SessionBriefRunApi {
    const { directory, taskId, inputId, language } = options
    this.jobs.get(directory)?.cancel()
    const token = Symbol()
    const done = Promise.withResolvers<void>()
    const changes = new Map<string, string>()
    const seen = new Map<string, string>()
    const record: BriefRecord = {
      taskId,
      inputId,
      language,
      startedAt: Date.now(),
      status: 'running',
      summary: '',
      stale: true,
      suggestions: [],
    }
    const timers = new TimerScope({ name: 'SessionTaskHistory' })
    let version = 0,
      timer: ReturnType<typeof timers.after> | undefined,
      controller: AbortController | undefined
    let earliest = Date.now() + BriefLimits.intervalMs
    let ended = false
    const current = () => !this.closed && this.jobs.get(directory) === job
    let displaced: BriefRecord | undefined
    const records = this.storage.run(directory, async () => {
      const previous = await readBriefs(directory)
      const rows = [record, ...previous.filter((row) => row.inputId !== inputId)]
      if (rows.length > BriefLimits.history) displaced = rows.pop()
      if (current()) await writeBriefs(directory, rows, current)
      return rows
    })
    const release = () => {
      timers.dispose()
      this.queue.delete(token)
      controller?.abort()
      if (this.jobs.get(directory) === job) this.jobs.delete(directory)
      done.resolve()
    }
    const job = { inputId, records, done: done.promise, cancel: release }
    if (this.closed) done.resolve()
    else this.jobs.set(directory, job)
    const persist = async () => {
      const rows = await records
      await this.storage.run(directory, async () => {
        if (current()) await writeBriefs(directory, rows, current)
      })
    }
    const schedule = (final: boolean) => {
      if (
        !current() ||
        !options.model ||
        (!final && (controller || timer || this.queue.has(token)))
      )
        return
      const enqueue = () => {
        timer = undefined
        if (!current()) return
        if (this.queue.size >= BriefLimits.pending) {
          if (final) release()
          return
        }
        this.queue.set(token, {
          final,
          start: async () => {
            const revision = version
            const active = new AbortController()
            controller = active
            const signal = AbortSignal.any([
              active.signal,
              AbortSignal.timeout(BriefLimits.timeoutMs),
            ])
            try {
              const rows = await records
              if (!current() || signal.aborted) return
              const suggest =
                final && record.status === 'completed' && options.suggestions && !options.origin
              const text = (compact: boolean) =>
                JSON.stringify({
                  previous: compact ? record.brief?.summary : record.brief,
                  priorTask:
                    !record.brief && rows[1]?.taskId === taskId
                      ? compact
                        ? rows[1].brief?.summary
                        : rows[1].brief
                      : undefined,
                  request: briefText(
                    options.origin ? options.text.replace(options.origin, '…') : options.text,
                    BriefLimits.textChars
                  ),
                  status: record.status,
                  work: compact
                    ? {
                        ready: work?.ready,
                        collaboration: work?.collaboration,
                        steps: work?.steps?.slice(-4),
                      }
                    : work,
                  changes: [...changes.values()]
                    .slice(compact ? -4 : 0)
                    .map((value) => JSON.parse(value)),
                  answer,
                  suggest,
                })
              await waitWithSignal(
                generateBrief(options, taskId, text, signal, (brief, suggestions, continues) => {
                  if (!current() || revision !== version || signal.aborted) return false
                  if (!record.brief && continues && rows[1]?.taskId === taskId && rows[1].brief) {
                    record.startedAt = rows[1].startedAt
                    rows.splice(1, 1)
                    if (displaced) rows.push(displaced)
                  }
                  record.brief = brief
                  record.summary = brief.summary
                  record.suggestions = suggest ? suggestions : []
                  record.stale = false
                  changes.clear()
                  return true
                }),
                signal
              )
            } catch {
              if (current() && !active.signal.aborted)
                Log.tag('WorkBrief').debug('简报维护未完成，保留上一版')
            } finally {
              if (controller === active) controller = undefined
              if (current() && revision === version) await persist()
              if (final) release()
              else if (current() && !ended && revision !== version) schedule(false)
            }
          },
        })
        this.drain()
      }
      if (final) enqueue()
      else {
        timer = timers.after(
          Math.max(0, earliest - Date.now()),
          () => {
            earliest = Date.now() + BriefLimits.intervalMs
            enqueue()
          },
          { unref: true }
        )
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
      version++
      schedule(false)
    }
    return {
      checkpoint: (state) => {
        if (ended || state.taskId !== taskId) return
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
        if (state.plan || state.collaboration) {
          record.stale = true
          version++
          schedule(false)
        }
      },
      trace: (trace) => {
        if (trace.sessionId !== options.sessionId) return
        for (const [id, value] of briefFacts(trace)) change(id, value)
      },
      steer: (text) => change('steer', JSON.stringify({ direction: briefText(text) })),
      finish: async (status, text) => {
        if (ended || !current()) return
        ended = true
        version++
        timers.dispose()
        this.queue.delete(token)
        controller?.abort()
        record.status = status
        record.stale = true
        answer = briefText(text, BriefLimits.textChars)
        await persist()
        if (!current() || !options.model) release()
        else schedule(true)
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
