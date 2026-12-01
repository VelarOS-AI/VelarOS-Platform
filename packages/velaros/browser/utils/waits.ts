/** 宿主这一侧的轮询等待：等挂起事件出现、等页面判定式成立、等 CDP 事件到来。等不到一律抛 `TIMEOUT`，message 说等了什么、最后看到什么。 */

import { waitWithSignal } from '@velaros-ai/core'
import { AppError, createTimeoutError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import { BrowserErrorCodes } from '../contract/constants.js'
import type { BrowserPendingEventSummary, BrowserProtocolEvent } from '../types/browser.js'
import type {
  BrowserPageConditionPollOptions,
  BrowserPendingEventWaitOptions,
  BrowserProtocolEventWaitOptions,
} from '../types/operations.js'

import { scriptOutcomeValue } from './script-outcome.js'
import { BrowserTuning } from './tuning.js'

/** 轮询挂起事件表，等指定类别的事件出现，交回它；到期没等到抛 `TIMEOUT`，message 列出此刻挂着的事件。 */
export async function waitForPendingEvent(
  options: BrowserPendingEventWaitOptions
): Promise<BrowserPendingEventSummary> {
  let pending: BrowserPendingEventSummary[] | undefined
  return pollBrowserEvent(
    {
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
      intervalMs: BrowserTuning.session.pendingEventPollIntervalMs,
      label: 'browser.waitForPendingEvent',
    },
    async () => {
      pending = (await options.listPendingEvents()).pending
      return pending.find((candidate) => candidate.kind === options.kind)
    },
    () => {
      const waiting = pending ? pending.map((event) => event.kind).join('、') || '没有' : '尚未取得'
      return `等了 ${options.timeoutMs} 毫秒，没有等到 ${options.kind} 事件；最后读取的挂起事件：${waiting}。`
    }
  )
}

/**
 * 宿主每隔 intervalMs 在当前页面上跑一次判定式，结果为真就交回它。页面跳转途中的那一拍（求值没有回话、上下文没了）算还没到，
 * 新页面上接着判；页面里抛错直接抛 `BROWSER_SCRIPT_FAILED`，指定的框架没了抛 `BROWSER_FRAME_NOT_FOUND`；到期没成立抛 `TIMEOUT`。
 */
export async function pollPageCondition(
  options: BrowserPageConditionPollOptions
): Promise<unknown> {
  const deadline = Date.now() + options.timeoutMs
  let lastSeen = '还没判过一次'
  while (Date.now() < deadline) {
    options.abortSignal.throwIfAborted()
    const outcome = await options
      .evaluate(Math.min(deadline - Date.now(), BrowserTuning.wait.conditionTickTimeoutMs))
      .catch((error: unknown) => {
        // 跳转途中这一拍没有结果，下一拍在新页面上接着判；框架没了、用户中止这类判不下去的原样抛出去。
        const failure = AppError.from(error)
        if (failure.code === BrowserErrorCodes.frameNotFound || options.abortSignal.aborted)
          throw error
        lastSeen = `页面这一拍没有回话（${failure.message}）`
        return null
      })
    if (outcome) {
      const value = scriptOutcomeValue(outcome)
      if (value) return value
      lastSeen = `判定式的值是 ${JSON.stringify(value) ?? 'undefined'}，页面 ${outcome.url}`
    }
    const pause = Math.min(options.intervalMs, deadline - Date.now())
    if (pause > 0)
      await TimerScope.sleep(pause, {
        label: 'browser.pollPageCondition',
        signal: options.abortSignal,
      })
  }
  throw new AppError('TIMEOUT', `等了 ${options.timeoutMs} 毫秒，条件一直没成立：${lastSeen}。`)
}

/** 轮询模型那条 CDP 会话的事件缓冲，等 after 之后第一条匹配 method 的事件；到期没等到抛 `TIMEOUT`。 */
export async function waitForProtocolEvent(
  options: BrowserProtocolEventWaitOptions
): Promise<BrowserProtocolEvent> {
  let start = options.after
  let cursor = start
  return pollBrowserEvent(
    {
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
      intervalMs: BrowserTuning.protocol.eventPollIntervalMs,
      label: 'browser.waitForProtocolEvent',
    },
    async (signal) => {
      if (cursor === undefined) {
        start = (await options.readEvents({ method: options.method })).last
        signal.throwIfAborted()
        cursor = start
      }
      const read = await options.readEvents({ method: options.method, after: cursor })
      cursor = Math.max(cursor, read.last)
      return read.events.at(0)
    },
    () => {
      const source = start === undefined ? '还没取得起始序号' : `从序号 ${start} 之后算起`
      return `等了 ${options.timeoutMs} 毫秒，没有等到 ${options.method} 事件（${source}）。`
    }
  )
}

/** 等待读取和轮询间隔共用同一个期限；结束后不再安排下一轮。 */
async function pollBrowserEvent<T>(
  options: { timeoutMs: number; intervalMs: number; abortSignal: AbortSignal; label: string },
  read: (signal: AbortSignal) => Promise<T | undefined>,
  timeoutMessage: () => string
): Promise<T> {
  const timers = new TimerScope({ name: options.label })
  const deadline = new AbortController()
  const signal = AbortSignal.any([options.abortSignal, deadline.signal])
  timers.after(options.timeoutMs, () => {
    deadline.abort(AppError.from(createTimeoutError(timeoutMessage())))
  })
  try {
    for (;;) {
      signal.throwIfAborted()
      const event = await waitWithSignal(read(signal), signal)
      if (event !== undefined) return event
      await timers.sleep(options.intervalMs, { signal })
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    timers.dispose()
  }
}
