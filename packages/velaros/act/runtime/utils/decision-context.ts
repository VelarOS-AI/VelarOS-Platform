import { isArray, isPlainObject } from '@velaros-ai/core'
import type {
  BriefRecord,
  RoutingTask,
  TaskReview,
  TaskRelation,
  WorkBrief,
} from '../types/session-brief.js'
import { briefText } from './brief-text.js'

/** 可见对话的短窗口，不复制代码块、内部协议、工具输出或附件。过滤先于截断。 */
export function routingTurnText(value: unknown) {
  if (typeof value !== 'string') return ''
  const plain = value
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/gu, '…')
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/giu, '…')
    .replace(/^.*@@s\w+.*$/gmu, '')
  const safe = briefText(plain, Number.MAX_SAFE_INTEGER)
  return safe.length <= 1600 ? safe : safe.slice(0, 960) + ' … ' + safe.slice(-600)
}

/** 旧状态仅在同一执行上下文复用，落盘数据按字段重新校验。 */
export function readRoutingState(
  value: unknown,
  parse: (input: unknown) => WorkBrief | undefined
): BriefRecord['routing'] {
  if (!isPlainObject(value) || !isArray(value.turns) || !isArray(value.tasks)) return
  const turns = value.turns.slice(-6).flatMap((t) => {
    if (!isPlainObject(t)) return []
    const user = routingTurnText(t.user),
      assistant = routingTurnText(t.assistant)
    return user ? [{ user, assistant }] : []
  })
  const tasks: RoutingTask[] = []
  for (const t of value.tasks.slice(0, 6)) {
    if (!isPlainObject(t) || !isArray(t.updates)) return
    const goal = briefText(t.goal, 480)
    if (!goal) return
    tasks.push({
      goal,
      updates: t.updates
        .slice(-6)
        .map((u) => briefText(u))
        .filter(Boolean),
      brief: parse(t.brief),
      review: readReview(t.review),
    })
  }
  return { turns, tasks }
}

/** 只有用户原话可以成为任务目标和修订。独立问答不改变焦点，切换时保留旧任务以供恢复。 */
export function advanceTasks(
  tasks: RoutingTask[],
  choice: TaskRelation | undefined,
  user: string,
  directions: readonly string[]
) {
  if (!user || !choice || choice.relation === 'independent') return false
  const { relation, topic, replace } = choice
  if (relation === 'resume') {
    if (topic === undefined || !Number.isInteger(topic) || !tasks[topic]) return false
    tasks.unshift(...tasks.splice(topic, 1))
  } else if (relation === 'new' || !tasks.length) {
    tasks.unshift({ goal: briefText(user, 480), updates: [] })
    tasks.splice(6)
  }
  const task = tasks[0]!
  delete task.review
  if (
    relation === 'correction' &&
    replace !== undefined &&
    Number.isInteger(replace) &&
    task.updates[replace]
  ) {
    task.updates.splice(replace, 1)
  }
  if (relation === 'correction' || relation === 'supplement') {
    task.updates.push(briefText(user))
    if (relation === 'correction') delete task.brief
  }
  task.updates = [...new Set([...task.updates, ...directions].filter(Boolean))].slice(-6)
  return true
}

/** 私有核对项按整组验证，字段损坏时不把缺失项当成已验收。 */
export function readReview(value: unknown): TaskReview | undefined {
  if (!isPlainObject(value)) return
  const result: TaskReview = { confirmed: [], revoked: [], criteria: [], gaps: [] }
  for (const key of ['confirmed', 'revoked', 'criteria', 'gaps'] as const) {
    const list = value[key]
    if (!isArray(list) || list.length > 8) return
    for (const item of list) {
      const text = routingTurnText(item)
      if (!text || text.length > 120) return
      if (!result[key].includes(text)) result[key].push(text)
    }
  }
  if (!result.criteria.length) return
  result.confirmed = result.confirmed.filter((item) => !result.revoked.includes(item))
  return result
}

/** 仅允许更新展示过的目标，模型不得自造用户原话或引用未提供的任务。 */
export function applyReview(
  tasks: RoutingTask[],
  value: unknown,
  user: string,
  directions: string[],
  selected: boolean,
  brief: WorkBrief
) {
  const review = readReview(value)
  if (!review || !isPlainObject(value) || !user) return false
  if (!selected) {
    const topic =
      typeof value.topic === 'string' && /^[012]$/u.test(value.topic)
        ? Number(value.topic)
        : value.topic
    if (topic === 'new' || (topic === 0 && !tasks.length))
      advanceTasks(tasks, { relation: 'new' }, user, directions)
    else if (
      typeof topic === 'number' &&
      Number.isInteger(topic) &&
      topic >= 0 &&
      topic < 3 &&
      tasks[topic]
    )
      advanceTasks(tasks, { relation: 'resume', topic }, user, directions)
    else return false
  }
  const task = tasks[0]
  if (!task) return false
  task.brief = brief
  task.review = review
  return true
}
