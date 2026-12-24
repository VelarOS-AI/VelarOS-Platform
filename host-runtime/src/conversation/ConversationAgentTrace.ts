import type { ActAgentSummary, ActTurnTrace } from '@velaros-ai/velaros/contracts'
import { isNull } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

import type { ActTracePage, ActTraceQuery } from '@velaros-ai/velaros'
import {
  type Nullable,
  type ConversationAgentStatus,
  ConversationAgentTextMaxChars,
} from '../contracts/ConversationContracts.js'

const StatusBySummary = {
  running: 'running',
  waiting: 'awaiting_input',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'aborted',
  interrupted: 'aborted',
} as const satisfies Record<ActAgentSummary['status'], ConversationAgentStatus>

export function* agentCards(
  trace: ActTurnTrace,
  anchorOf: (executionId: string) => Nullable<string>
): Generator<{
  agent: ActTurnTrace['agents'][number]
  content: {
    id: string
    agentId: string
    anchorId: Nullable<string>
    title?: string
    task: string
    profile: ActAgentSummary['profile']
    status: ConversationAgentStatus
    answer: string
    error: ActAgentSummary['error']
  }
}> {
  const seen = new Map<string, number>()
  for (const agent of trace.agents) {
    const key = `${agent.executionId}:${agent.id}`
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)
    yield {
      agent,
      content: {
        id: `conversation:agent:${key}:${count}`,
        agentId: agent.id,
        anchorId: anchorOf(agent.executionId),
        title: agent.title?.trim().slice(0, ConversationAgentTextMaxChars) || undefined,
        task: agent.task.slice(0, ConversationAgentTextMaxChars),
        profile: agent.profile,
        status: StatusBySummary[agent.status],
        answer: agent.answer.slice(0, ConversationAgentTextMaxChars),
        error: agent.error,
      },
    }
  }
}

export function isActive(status: ConversationAgentStatus): boolean {
  return status === 'running' || status === 'awaiting_input'
}

interface AgentCursor {
  turnId: string
  content: { status: ConversationAgentStatus }
  sessionId: string
  after: number
  settled: boolean
}

export function pendingAgentTurns(threads: Iterable<AgentCursor>): string[] {
  const turns = new Set<string>()
  for (const { content, turnId } of threads) if (isActive(content.status)) turns.add(turnId)
  return [...turns]
}

type ReadTrace = (query?: ActTraceQuery) => Promise<ActTracePage>

/** 保留最后一轮及最早的未完成执行，下一次从这里重读。 */
async function readPages(
  read: ReadTrace,
  sessionId: string,
  after: number,
  fullContent: boolean,
  project: (turns: readonly ActTurnTrace[], last: boolean) => void
): Promise<number> {
  let latest = after
  let pending = Number.MAX_SAFE_INTEGER
  for (;;) {
    const page = await read({ sessionId, after, limit: 32, fullContent, activityLimit: 1 })
    project(page.turns, isNull(page.nextAfter))
    for (const trace of page.turns) {
      const cursor = trace.request.sequence - 1
      latest = Math.max(latest, cursor)
      if (
        fullContent &&
        trace.executions.some(
          (execution) => execution.status === 'queued' || execution.status === 'running'
        )
      )
        pending = Math.min(pending, cursor)
    }
    if (isNull(page.nextAfter)) return Math.min(latest, pending)
    if (page.nextAfter <= after)
      throw new AppError('PROTOCOL', 'Child transcript pagination did not advance')
    after = page.nextAfter
  }
}

/** 失败后仍交付已读的内容。只有读取和发布都成功才推进游标。 */
export async function refreshAgentThreads<T extends AgentCursor>(
  threads: Iterable<T>,
  read: ReadTrace,
  project: (thread: T, turns: readonly ActTurnTrace[], terminal: boolean) => void,
  publish: (thread: T) => void,
  usage?: { descendants: Map<string, number>; record(trace: ActTurnTrace): void }
): Promise<void> {
  const failures: unknown[] = []
  for (const thread of threads) {
    try {
      if (thread.settled) continue
      let cursor: number
      try {
        cursor = await readPages(read, thread.sessionId, thread.after, true, (turns, last) => {
          if (usage) for (const turn of turns) usage.record(turn)
          project(thread, turns, last && !isActive(thread.content.status))
        })
      } finally {
        publish(thread)
      }
      thread.settled = !isActive(thread.content.status)
      thread.after = cursor
    } catch (error) {
      failures.push(error)
    }
  }
  if (usage)
    for (const [sessionId, cursor] of usage.descendants) {
      try {
        const latest = await readPages(read, sessionId, cursor, false, (turns) => {
          for (const turn of turns) usage.record(turn)
        })
        usage.descendants.set(sessionId, latest)
      } catch (error) {
        failures.push(error)
      }
    }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Child transcript refresh failed')
}
