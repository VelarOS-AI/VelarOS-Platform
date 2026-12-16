import { isNull, isPresent } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { ActTracePage, ActTraceQuery } from '../types/trace.js'

/** 两个游标各自推进：回合序列与活动序列，谁先读完谁停。 */
export interface TraceInvocationCursor {
  after?: number
  activityAfter?: number
}

export type TraceInvocationRecord = {
  sessionId: string
  invocation: ActTracePage['turns'][number]['invocations'][number]
}

export interface TraceInvocationReadInput {
  /** 只读追踪；调用方必须持有当前根会话的读写句柄。 */
  read: (query: ActTraceQuery) => Promise<ActTracePage>
  rootSessionId: string
  /** 每个会话的增量位置；给 baseline 时会被改写为这次的末尾。 */
  cursors?: Map<string, TraceInvocationCursor>
  /** 只把游标挪到本次读到的最末一条之前，用于「从下一轮开始算」的基线。 */
  baseline?: boolean
  signal?: AbortSignal
  /** 只取根会话的这些回合；子会话不限。给了值就跟随子 Agent 会话。 */
  turnIds?: readonly string[]
}

export interface TraceInvocationReadResult {
  records: TraceInvocationRecord[]
  cursors: Map<string, TraceInvocationCursor>
}

const PageLimit = 32

/**
 * 按运行身份分页读取回执：根会话、子 Agent 会话与同根分支各有一份游标，同一调用只留一份。
 *
 * 两个宿主的改动卡都从同一份事实建卡，差异只在游标来源和是否跟随子会话；这两处由入参表达，
 * 解析与去重只有一份实现，避免一边修好另一边漏掉。
 */
export async function readTraceInvocations(
  input: TraceInvocationReadInput
): Promise<TraceInvocationReadResult> {
  const { read, rootSessionId, signal, turnIds } = input
  const followAgents = turnIds !== undefined
  const cursors = new Map(input.cursors ?? [])
  const records = new Map<string, TraceInvocationRecord>()
  const sessions = new Set([rootSessionId])
  const childSessions = new Set<string>()
  const executionIds = new Set<string>()
  for (const sessionId of sessions) {
    const cursor = cursors.get(sessionId)
    let after = cursor?.after
    let activityAfter = cursor?.activityAfter
    let lastTurn = 0
    let lastActivity = 0
    let pendingActivity = Number.POSITIVE_INFINITY
    let turnsDone = false
    let activityDone = false
    do {
      signal?.throwIfAborted()
      const page = await read({
        sessionId,
        after: turnsDone ? Number.MAX_SAFE_INTEGER : after,
        activityAfter: activityDone ? Number.MAX_SAFE_INTEGER : activityAfter,
        limit: PageLimit,
        activityLimit: PageLimit,
        fullContent: true,
      })
      if (page.rootSessionId !== rootSessionId || page.sessionId !== sessionId)
        throw new AppError('PERMISSION', 'Trace session ownership does not match')
      for (const turn of page.turns) lastTurn = Math.max(lastTurn, turn.request.sequence)
      for (const entry of page.sessionActivity.entries) {
        lastActivity = Math.max(lastActivity, entry.startedSequence)
        if (!entry.resultRef) pendingActivity = Math.min(pendingActivity, entry.startedSequence)
      }
      const selectedTurns =
        turnIds && sessionId === rootSessionId
          ? page.turns.filter((turn) => turnIds.includes(turn.turnId))
          : page.turns
      for (const turn of selectedTurns) {
        for (const execution of turn.executions ?? []) executionIds.add(execution.executionId)
        for (const agent of turn.agents ?? []) {
          childSessions.add(agent.sessionId)
          if (followAgents) sessions.add(agent.sessionId)
        }
      }
      for (const branch of page.branches)
        if (
          branch.rootSessionId === rootSessionId &&
          (!followAgents || childSessions.has(branch.sessionId))
        )
          sessions.add(branch.sessionId)
      const invocations = [
        ...(!turnsDone ? selectedTurns.flatMap((turn) => turn.invocations) : []),
        ...(!activityDone
          ? page.sessionActivity.entries
              .filter(
                (entry) =>
                  !turnIds || sessionId !== rootSessionId || executionIds.has(entry.executionId)
              )
              .flatMap((entry) => entry.invocations)
          : []),
      ]
      for (const invocation of invocations)
        records.set(`${sessionId}:${invocation.id}`, { sessionId, invocation })
      if (!turnsDone) {
        const next = page.nextAfter
        if (isNull(next)) turnsDone = true
        else if (isPresent(after) && next <= after)
          throw new AppError('PROTOCOL', 'Trace turn cursor did not advance')
        else after = next
      }
      if (!activityDone) {
        const next = page.sessionActivity.nextAfter
        if (isNull(next)) activityDone = true
        else if (isPresent(activityAfter) && next <= activityAfter)
          throw new AppError('PROTOCOL', 'Trace activity cursor did not advance')
        else activityAfter = next
      }
    } while (!turnsDone || !activityDone)
    if (input.baseline)
      cursors.set(sessionId, {
        after: lastTurn ? lastTurn - 1 : undefined,
        activityAfter: lastActivity ? Math.min(lastActivity, pendingActivity) - 1 : undefined,
      })
  }
  return { records: [...records.values()], cursors }
}
