import { readdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { readToolUsage } from './tool-usage.js'
import { ActRuntimeTuning } from './tuning.js'
import { join } from 'node:path'
import { sha256Hex } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { ContextStorage } from '@velaros-ai/context'
import type { TaskLedgerOptions } from '../contract/requires.js'
import type {
  TaskLedger,
  HistoryJob,
  HistorySchedule,
  TaskModelReceipt,
  TaskModelRole,
  ActTracePage,
  ActTraceQuery,
  ActTurnTrace,
} from '../types/trace.js'

/** 文件名只取会话及任务散列，不能凭任务字符串改变路径。 */
async function receiptPrefix(session: string, task: string) {
  return 'memory-usage-' + (await sha256Hex(JSON.stringify([session, task]))) + '-'
}

/** 任务交付后可独立结算；不再新建已删除的会话目录。 */
export async function saveMaintenanceReceipt(
  directory: string,
  session: string,
  task: string,
  receipt:
    | TaskModelReceipt
    | { requestId: 'preflight'; skippedPreflight: NonNullable<TaskLedger['skippedPreflight']> }
) {
  const file = join(directory, (await receiptPrefix(session, task)) + receipt.requestId + '.json')
  const tmp = file + '.' + crypto.randomUUID() + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true })
  }
}

/** 只结算对应简报的待审批项，保留原用量和记忆回执。 */
export async function settleSkillReceipt(
  directory: string,
  session: string,
  task: string,
  requestId: string,
  result: 'saved' | 'declined'
) {
  if (!/^[a-f0-9-]{36}$/u.test(requestId)) throw new AppError('VALIDATION', 'Invalid skill receipt')
  const file = join(directory, (await receiptPrefix(session, task)) + requestId + '.json')
  const receipt: TaskModelReceipt = JSON.parse(await readFile(file, 'utf8'))
  if (
    receipt.role !== 'brief' ||
    receipt.requestId !== requestId ||
    receipt.skillResult !== 'pending'
  )
    return
  await saveMaintenanceReceipt(directory, session, task, { ...receipt, skillResult: result })
}

/** 未知用量或未知折扣不能按免费结算。 */
function estimate(receipt: TaskModelReceipt, options: TaskLedgerOptions) {
  const p = options.price?.(receipt)
  const { inputTokens: i, outputTokens: o, cacheReadTokens: r, cacheWriteTokens: w } = receipt.usage
  if (
    !p ||
    ![p.input, p.output, p.cacheRead, p.cacheWrite].every((v) => Number.isFinite(v) && v >= 0) ||
    i === null ||
    o === null
  )
    return null
  if ((r === null && p.input !== p.cacheRead) || (w === null && p.input !== p.cacheWrite))
    return null
  return (
    (i * p.input +
      o * p.output +
      (r ?? 0) * (p.cacheRead - p.input) +
      (w ?? 0) * (p.cacheWrite - p.input)) /
    1_000_000
  )
}

/** 按需从现有 task、trace 和实际封卷重算，不在工作轮中扫描历史。 */
export async function readTaskLedger(
  session: string,
  storage: ContextStorage,
  read: (query: ActTraceQuery) => Promise<ActTracePage>,
  directory: Optional<string>,
  options: TaskLedgerOptions
): Promise<Nullable<TaskLedger>> {
  options.signal?.throwIfAborted()
  const state = await storage.load(session)
  const task = state?.task
  if (!state || !task?.id) return null
  const start = task.startedSequence ?? 0
  const records = state.records.filter((r) => r.sequence > start)
  const historyJobs: HistoryJob[] = []
  const activities = new Map<
    string,
    {
      schedule: HistorySchedule
      startedAt: Nullable<string>
      requestIds: string[]
      last: ActTurnTrace
    }
  >()
  const candidates = new Map<string, { time: string; sequence: number; shadow: boolean }>()
  const latest = new Map<string, string>()
  const rejections = new Map<string, HistoryJob['outcome']>()
  const seals = new Map<number, { time: string; sequence: number }>()
  const used = new Set<string>()
  const requests = new Map<string, TaskModelReceipt>()
  const pendingRoutes = new Set<string>()
  const routing: TaskLedger['routing'][number][] = []
  let gaps = 0
  for (const record of records) {
    if (record.kind === 'audit' && record.title.startsWith('routing:evaluation:')) {
      const raw = await storage.get(session, record.objectId)
      if (!raw) {
        gaps++
        continue
      }
      const entry = JSON.parse(raw)
      if (entry.taskId === task.id) routing.push(entry.evaluation)
      continue
    }
    if (record.kind === 'audit' && record.title === 'routing:receipt') {
      const raw = await storage.get(session, record.objectId)
      if (!raw) {
        gaps++
        continue
      }
      const { taskId, receipt } = JSON.parse(raw)
      if (taskId === task.id && receipt.role === 'routing') {
        requests.set(receipt.requestId, receipt)
        if (receipt.routing === 'selected') pendingRoutes.add(receipt.requestId)
      }
      continue
    }
    if (
      (record.title === 'context:delivered' || record.title === 'routing:assignment') &&
      pendingRoutes.size
    ) {
      const raw = await storage.get(session, record.objectId)
      if (!raw) {
        gaps++
        continue
      }
      const delivery = JSON.parse(raw)
      const routingRequestId =
        record.title === 'routing:assignment' ? delivery.requestId : delivery.routingRequestId
      const call = requests.get(routingRequestId)
      if (call && pendingRoutes.delete(routingRequestId))
        requests.set(routingRequestId, { ...call, adopted: true })
      continue
    }
    if (
      ![
        'context:volume',
        'context-maintenance:prepared',
        'context-maintenance:shadow',
        'context-maintenance:budget',
        'context-maintenance:capacity',
        'context-maintenance:deferred',
      ].includes(record.title)
    )
      continue
    const raw = await storage.get(session, record.objectId)
    if (!raw) {
      gaps++
      continue
    }
    if (record.title !== 'context:volume') {
      const entry = JSON.parse(raw)
      if (entry.task !== task.id) continue
      if (entry.schedule) {
        historyJobs.push({
          schedule: entry.schedule,
          activityId: null,
          requestIds: [],
          startedAt: record.createdAt,
          readyAt: null,
          sealedAt: null,
          outcome:
            record.title === 'context-maintenance:deferred'
              ? 'deferred'
              : record.title === 'context-maintenance:budget'
                ? 'budget'
                : 'capacity',
        })
      } else {
        const id = entry.digest.activities?.at(-1)
        if (id) {
          candidates.set(id, {
            time: record.createdAt,
            sequence: record.sequence,
            shadow: record.title === 'context-maintenance:shadow',
          })
          latest.set(entry.segment, id)
        }
      }
      continue
    }
    const volume = JSON.parse(raw)
    if (volume.historyRejection)
      rejections.set(volume.historyRejection.activityId, volume.historyRejection.reason)
    if (volume.level === 1 && !seals.has(volume.from))
      seals.set(volume.from, { time: record.createdAt, sequence: record.sequence })
    for (const id of volume.prepared?.activities ?? []) used.add(id)
  }
  const invocations = new Map<string, ActTurnTrace['invocations'][number]['summary']>()
  const branches = new Map<string, TaskModelRole>([[session, 'work']])
  for (const [id, role] of branches) {
    let after = role === 'work' ? start : 0
    let activityAfter = after
    let done = false,
      activityDone = false
    while (!done || !activityDone) {
      options.signal?.throwIfAborted()
      const page = await read({
        sessionId: id,
        after: done ? Number.MAX_SAFE_INTEGER : after,
        activityAfter: activityDone ? Number.MAX_SAFE_INTEGER : activityAfter,
        limit: ActRuntimeTuning.ledgerPage,
        activityLimit: ActRuntimeTuning.ledgerPage,
      })
      if (id === session)
        for (const branch of page.branches)
          if (branch.rootTaskId === task.id)
            branches.set(branch.sessionId, branch.kind === 'context' ? 'recovery' : branch.kind)
      for (const turn of page.turns) {
        gaps += turn.gaps.length
        for (const call of turn.invocations)
          invocations.set(JSON.stringify([id, call.id]), call.summary)
        const requestId = JSON.stringify([id, turn.turnId])
        if (turn.historySchedule) {
          const job = activities.get(id) ?? {
            schedule: turn.historySchedule,
            startedAt: turn.request.createdAt ?? null,
            requestIds: [] as string[],
            last: turn,
          }
          if (turn.dispatched !== false) job.requestIds.push(requestId)
          job.last = turn
          activities.set(id, job)
        }
        if (turn.dispatched === false) continue
        requests.set(requestId, {
          requestId,
          role: turn.automatic ? 'history' : role,
          model: turn.requestSummary?.modelTruncated ? null : (turn.requestSummary?.model ?? null),
          durationMs: turn.timing.modelMs,
          usage: turn.modelAccounting.usage,
          adopted: turn.automatic ? used.has(id) : null,
          history: turn.history,
          outcome: turn.modelAccounting.outcome,
          finishReason: turn.modelAccounting.finishReason,
        })
      }
      for (const entry of page.sessionActivity.entries) {
        if (id === session && entry.taskId !== task.id) continue
        gaps += entry.gaps.length
        for (const call of entry.invocations)
          invocations.set(JSON.stringify([id, call.id]), call.summary)
      }
      if (page.nextAfter === null) done = true
      else if (page.nextAfter <= after) throw new AppError('PROTOCOL', '任务账本回合游标未推进')
      else after = page.nextAfter
      const next = page.sessionActivity.nextAfter
      if (next === null) activityDone = true
      else if (next <= activityAfter) throw new AppError('PROTOCOL', '任务账本执行游标未推进')
      else activityAfter = next
    }
  }
  let skippedPreflight: TaskLedger['skippedPreflight']
  if (directory) {
    const prefix = await receiptPrefix(session, task.id)
    for (const name of await readdir(directory)) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
      if (name === prefix + 'preflight.json') {
        const { skippedPreflight: reason } = JSON.parse(
          await readFile(join(directory, name), { encoding: 'utf8', signal: options.signal })
        )
        if (
          reason === 'continuation' ||
          reason === 'inherited' ||
          reason === 'disabled' ||
          reason === 'unavailable'
        )
          skippedPreflight = reason
        continue
      }
      const receipt: TaskModelReceipt = JSON.parse(
        await readFile(join(directory, name), { encoding: 'utf8', signal: options.signal })
      )
      if (
        (receipt.role !== 'memory' && receipt.role !== 'brief' && receipt.role !== 'auxiliary') ||
        name !== prefix + receipt.requestId + '.json'
      )
        throw new AppError('VALIDATION', '记忆用量身份不一致')
      requests.set(receipt.requestId, receipt)
    }
  }
  if ((await storage.loadMetadata(session))?.version !== state.version)
    throw new AppError('CONFLICT', '任务在读取账本时发生变化')
  const totals = {} as TaskLedger['totals']
  for (const role of [
    'work',
    'agent',
    'search',
    'history',
    'recovery',
    'memory',
    'brief',
    'routing',
    'auxiliary',
  ] as const)
    totals[role] = {
      calls: 0,
      unknown: 0,
      knownInput: 0,
      knownOutput: 0,
      knownCacheRead: 0,
      knownCacheWrite: 0,
      unknownCache: 0,
      unusedCalls: 0,
      unusedKnownTokens: 0,
      knownModelMs: 0,
    }
  let estimatedCost: Nullable<number> = gaps ? null : 0
  for (const request of requests.values()) {
    const total = totals[request.role],
      u = request.usage
    total.calls++
    total.knownModelMs += request.durationMs ?? 0
    if (u.coverage !== 'known') total.unknown++
    if (u.cacheReadTokens === null || u.cacheWriteTokens === null) total.unknownCache++
    total.knownInput += u.inputTokens ?? 0
    total.knownOutput += u.outputTokens ?? 0
    total.knownCacheRead += u.cacheReadTokens ?? 0
    total.knownCacheWrite += u.cacheWriteTokens ?? 0
    if (request.adopted === false) {
      total.unusedCalls++
      total.unusedKnownTokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0)
    }
    const cost = estimate(request, options)
    estimatedCost = estimatedCost === null || cost === null ? null : estimatedCost + cost
  }
  const tools = {
    ...(options.toolUsage
      ? { session: await readToolUsage(session, task.id, records, storage, options.signal) }
      : {}),
    calls: invocations.size,
    failed: 0,
    unresolved: 0,
    discovery: 0,
    reads: 0,
    repeatedReads: 0,
    truncatedReads: 0,
    byOperation: Object.create(null) as Record<string, number>,
  }
  const seen = new Set<string>()
  for (const call of invocations.values()) {
    const operation = call.moduleId + '.' + call.operation
    tools.byOperation[operation] = (tools.byOperation[operation] ?? 0) + 1
    if (call.status === 'failed' || call.status === 'cancelled') tools.failed++
    if (call.status === 'pending' || call.effect === 'unknown') tools.unresolved++
    if (/modules[.:/](list|describe|search)$/.test(operation)) tools.discovery++
    if (/(^|[.:/])(read|recall|readFile)$/.test(operation)) {
      tools.reads++
      if (call.inputTruncated || !call.input) {
        tools.truncatedReads++
        continue
      }
      const key = JSON.stringify([operation, call.input])
      if (seen.has(key)) tools.repeatedReads++
      seen.add(key)
    }
  }
  for (const [i, job] of historyJobs.entries()) {
    const seal = seals.get(job.schedule.from)
    if (seal) historyJobs[i] = { ...job, sealedAt: seal.time }
  }
  for (const [activityId, job] of activities) {
    const { schedule, startedAt, requestIds, last } = job
    const candidate = candidates.get(activityId)
    const seal = seals.get(schedule.from)
    const ended = ['completed', 'cancelled', 'failed'].includes(task.status)
    const outcome = (): HistoryJob['outcome'] => {
      if (used.has(activityId)) return 'adopted'
      if (candidate?.shadow) return 'shadow'
      const rejected = rejections.get(activityId)
      if (rejected) return rejected
      if (last.dispatched === false) return 'not-dispatched'
      if (last.history?.outcome === 'cancelled') return 'cancelled'
      if (last.modelAccounting.outcome === 'rejected') return 'rejected'
      if (candidate && latest.get(schedule.segment) !== activityId) return 'superseded'
      if (seal)
        return candidate && candidate.sequence < seal.sequence ? 'sealed-without-use' : 'not-ready'
      if (!ended) return 'pending'
      return candidate ? 'ended-unsealed' : 'unknown'
    }
    historyJobs.push({
      activityId,
      schedule,
      requestIds,
      startedAt,
      readyAt: candidate?.time ?? null,
      sealedAt: seal?.time ?? null,
      outcome: outcome(),
    })
  }
  historyJobs.sort(
    (a, b) =>
      (a.startedAt ?? '').localeCompare(b.startedAt ?? '') || a.schedule.turn - b.schedule.turn
  )
  const elapsedMs = records.length
    ? Date.parse(records.at(-1)!.createdAt) - Date.parse(records[0]!.createdAt)
    : null
  return {
    taskId: task.id,
    skippedPreflight,
    status: task.status,
    elapsedMs,
    historyJobs,
    totals,
    requests: [...requests.values()],
    routing,
    tools,
    gaps,
    estimatedCost,
  }
}
