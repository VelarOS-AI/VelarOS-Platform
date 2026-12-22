import { createContextInvocationJournal } from '@velaros-ai/context'
import type { ContextRecord, ContextStorage } from '@velaros-ai/context'
import { isArray, isPlainObject, isString } from '@velaros-ai/core'
import type { InvocationRecord } from '@velaros-ai/kernel'

import { ModulesModuleId, SystemPackageSpecifier } from '../../system/contract/constants.js'
import { systemMembers } from '../../system/utils/members.js'
import type { TaskToolUsage, ToolOperationCounts as Counts } from '../types/tool-usage.js'

/** 将已实际交付的目录命中拆成公开名，不采信模型传入的搜索词或猜测的导出名。 */
function directoryResults(
  record: InvocationRecord,
  entry: (module: string, operation: string) => Counts
) {
  const result = record.receipt?.value
  if (record.receipt?.outcome !== 'succeeded' || !isPlainObject(result)) return
  if (record.prepared.operation === 'search' && isArray(result.items)) {
    for (const hit of result.items) {
      if (!isPlainObject(hit) || !isString(hit.module) || !isString(hit.operation)) continue
      const row = entry(hit.module, hit.operation)
      row.matches++
      if (isString(hit.inputGuide) && hit.inputGuide) row.guides++
    }
  }
  if (record.prepared.operation !== 'describe' || !isString(result.specifier)) return
  if (result.specifier === SystemPackageSpecifier && isPlainObject(result.exports)) {
    for (const [member, description] of Object.entries(result.exports)) {
      if (!isPlainObject(description) || !isPlainObject(description.operations)) continue
      for (const name of Object.keys(description.operations))
        entry(SystemPackageSpecifier, member + '.' + name).descriptions++
    }
  } else if (isPlainObject(result.operations)) {
    for (const name of Object.keys(result.operations)) entry(result.specifier, name).descriptions++
  }
}

/** 宿主按需复算，热路径仅传本次已读取的调用记录。 */
function collectUsage() {
  const exchanges: Record<string, number> = Object.create(null)
  const operations = new Map<string, Counts>()
  const entry = (module: string, operation: string) => {
    const key = JSON.stringify([module, operation])
    let row = operations.get(key)
    if (!row) {
      row = {
        module,
        operation,
        routed: 0,
        usedAfterRoute: false,
        matches: 0,
        guides: 0,
        descriptions: 0,
        calls: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        pending: 0,
      }
      operations.set(key, row)
    }
    return row
  }
  const skills = { discovery: 0, loads: 0, providerCalls: 0 }
  const directory = { list: 0, search: 0, describe: 0, repeated: 0 }
  const queries = new Set<string>()
  const seen = new Set<string>()
  function add(records: Iterable<InvocationRecord>) {
    for (const record of records) {
      const { id, binding, operation, inputFingerprint } = record.prepared
      if (seen.has(id)) continue
      seen.add(id)
      const module = binding.moduleId
      if (module === 'velaros:features') {
        if (operation === 'list' || operation === 'search') skills.discovery++
        if (operation === 'load') skills.loads++
      } else if (/^(?:feature|skill):/u.test(module)) skills.providerCalls++
      const member = systemMembers((candidate) => candidate === module)[0]?.[0]
      const row = member
        ? entry(SystemPackageSpecifier, member + '.' + operation)
        : entry(module, operation)
      const outcome = record.reconciliation?.outcome ?? record.receipt?.outcome ?? 'pending'
      row.calls++
      if (row.routed) row.usedAfterRoute = true
      row[outcome]++
      row.first ??= outcome
      if (
        module !== ModulesModuleId ||
        !(operation === 'list' || operation === 'search' || operation === 'describe')
      )
        continue
      directory[operation]++
      const key = JSON.stringify([operation, inputFingerprint])
      if (queries.has(key)) directory.repeated++
      queries.add(key)
      directoryResults(record, entry)
    }
  }
  return {
    add,
    entry,
    exchanges,
    report: (): TaskToolUsage => ({
      calls: seen.size,
      exchanges: { ...exchanges },
      directory,
      skills,
      operations: [...operations.values()],
    }),
  }
}

/** 复用执行收束时已经读取的调用，避免每帧重扫任务历史。 */
export function executionUsage(records: Iterable<InvocationRecord>) {
  const usage = collectUsage()
  usage.add(records)
  return usage.report().operations
}

/** 账本已按任务起点裁剪记录。调用记录与选路交付需再次核对任务身份。 */
export async function readToolUsage(
  sessionId: string,
  taskId: string,
  records: readonly ContextRecord[],
  storage: ContextStorage,
  signal?: AbortSignal
): Promise<TaskToolUsage> {
  const journal = createContextInvocationJournal(storage)
  const usage = collectUsage()
  const frames = new Set<string>()
  for (const item of records) {
    signal?.throwIfAborted()
    if (item.title === 'model-tool-exchange') {
      const raw = await storage.get(sessionId, item.objectId)
      if (raw)
        for (const call of JSON.parse(raw).calls ?? []) {
          if (isString(call.name))
            usage.exchanges[call.name] = (usage.exchanges[call.name] ?? 0) + 1
        }
      continue
    }
    if (item.title === 'context:delivered') {
      const body = await storage.get(sessionId, item.objectId)
      if (!body) continue
      const frame = JSON.parse(body)
      if (frame.taskId !== taskId || !frame.toolRoutes?.length || frames.has(frame.frameId))
        continue
      frames.add(frame.frameId)
      for (const route of frame.toolRoutes) usage.entry(route.module, route.operation).routed++
      continue
    }
    if (!item.title.startsWith('script:execution:')) continue
    const raw = await storage.get(sessionId, item.objectId)
    if (!raw) continue
    const execution: unknown = JSON.parse(raw)
    if (
      !isPlainObject(execution) ||
      execution.taskId !== taskId ||
      !isString(execution.executionId) ||
      item.title !== 'script:execution:' + execution.executionId
    )
      continue
    usage.add(await journal.list(sessionId, execution.executionId))
  }
  return usage.report()
}
