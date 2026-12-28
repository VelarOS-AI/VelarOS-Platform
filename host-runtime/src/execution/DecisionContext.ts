import type { RoutingContext } from '@velaros-ai/velaros'
import type { TaskContext } from './TaskScheduler.js'

export const redact = (s: string) =>
  s.replace(
    /(?:\b(?:bearer|api[_ -]?key|password|token|secret|密钥|密码)\s*[:=]?\s*\S+|\b(?:sk|ark|ghp)[_-][\w-]{10,})/giu,
    '[redacted]'
  )

const clip = (text: string, n: number) =>
  n === 0
    ? ''
    : text.length <= n
      ? text
      : text.slice(0, Math.floor(n * 0.6)) + ' … ' + text.slice(-Math.ceil(n * 0.4))
/** 在动态帧预算内按字段缩短选中引用，保留合法 JSON 与首尾信息。 */
export function selectedData(value: unknown) {
  for (const limit of [360, 160, 72, 32]) {
    const encoded = JSON.stringify(value, (_, v) => (typeof v === 'string' ? clip(v, limit) : v))
    if (JSON.stringify(encoded).length <= 820) return encoded
  }
  return JSON.stringify({ omitted: true })
}

/** 本地优先分配字数，再用实际驱动估算完整请求。优先保留最新轮次，按时间正序发送以复用前缀。 */
export function projectDecisionContext(
  state: RoutingContext,
  skills: TaskContext['skills'],
  budget: number
) {
  const prefix = <T>(entries: T[], fraction: number) => {
    let left = Math.floor(budget * fraction)
    const result: T[] = []
    for (const entry of entries) {
      // ASCII 通常多字符组成一个 token，中文和其他字符按一个预留。
      const encoded = JSON.stringify(entry)
      const cost = Math.ceil(encoded.replace(/[^\x00-\x7f]/gu, 'xxx').length / 3)
      if (cost > left) break
      result.push(entry)
      left -= cost
    }
    return result
  }
  const turnChars = Math.floor(budget * 0.21)
  const turns = prefix(
    state.turns
      .slice()
      .reverse()
      .map(({ user, assistant }) => ({
        user: clip(user, turnChars),
        assistant: clip(assistant, turnChars),
      })),
    0.5
  )
    .reverse()
    .map((entry, turn) => ({ turn, ...entry }))
  const taskChars = Math.floor(budget * 0.055)
  const topics = prefix(
    state.tasks.map(({ goal, updates, brief }, i) => ({
      topic: i,
      goal: clip(goal, taskChars),
      updates: updates.map((s) => clip(s, Math.floor(budget * 0.015))),
      ...(brief && { summary: clip(brief.summary, taskChars) }),
      ...(i === 0 &&
        brief && {
          completed: clip(brief.completed.join(' / '), taskChars),
          pending: clip([...brief.remaining, ...brief.blockers].join(' / '), taskChars),
        }),
    })),
    0.28
  )
  return {
    skills: prefix(
      (skills ?? []).map((s) => redact(s.description).slice(0, 320)),
      0.15
    ),
    turns,
    topics,
    recent: prefix(state.recent.map(redact), 0.07),
  }
}

/** 仅传回经核对的条件和缺口，保留整组，避免预算截断后丢失撤销项。 */
export function priorChecks(context: RoutingContext | undefined) {
  const records = []
  for (const { review } of context?.tasks.slice(0, 3) ?? []) {
    if (!review) continue
    // 原始请求可能包含已被替换的条件。完成的旧交付格式也不应约束下一次回答。
    const { confirmed, revoked, criteria, gaps } = review
    if (!confirmed.length && !revoked.length && !gaps.length) continue
    const item = { confirmed, revoked, ...(gaps.length ? { priorCriteria: criteria, gaps } : {}) }
    if (JSON.stringify(JSON.stringify([...records, item])).length > 1400) break
    records.push(item)
  }
  return records.length ? JSON.stringify(records) : ''
}
