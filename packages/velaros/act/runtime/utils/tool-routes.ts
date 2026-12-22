import type { ContextContent, TaskPlan } from '@velaros-ai/context'
import { resourceScorer } from '@velaros-ai/core'
import type { ModuleDescription } from '@velaros-ai/kernel'

import { AgentsModuleId } from '../../agents/contract/constants.js'
import { SystemPackageSpecifier } from '../../system/contract/constants.js'
import { moduleInputGuide } from '../../system/utils/module-declaration.js'
import type { RuntimeInventory } from '../types/inventory.js'
import type { ToolAdvisorRun } from '../types/tool-advisor.js'
import type { ToolOperationUsage } from '../types/tool-usage.js'
import { ActRuntimeTuning } from './tuning.js'
import type { projectWork } from './work-tree.js'

/** 热路径仅记录本次运行已经交付的选路和已处理的操作。 */
export function rememberToolRoutes(
  seen: Map<string, number>,
  routes: readonly Pick<ToolOperationUsage, 'module' | 'operation'>[],
  consumed = false
) {
  for (const row of routes) {
    const key = JSON.stringify([row.module, row.operation])
    const count = seen.get(key) ?? 0
    seen.delete(key)
    seen.set(key, consumed ? ActRuntimeTuning.routeDeliveries : count + 1)
    if (seen.size > ActRuntimeTuning.routeSignals) seen.delete(seen.keys().next().value!)
  }
}

/** 指南与完整声明已返回给程序，或操作已经执行时不再推送。 */
export function rememberToolUsage(seen: Map<string, number>, usage: readonly ToolOperationUsage[]) {
  rememberToolRoutes(
    seen,
    usage.filter(
      (row) =>
        row.module !== SystemPackageSpecifier && (row.guides || row.descriptions || row.calls)
    ),
    true
  )
}

/** 有计划时只看可执行步骤。否则只读取本次用户输入，忽略历史、工具输出和辅助建议。 */
export function activeText(
  plan: Optional<TaskPlan>,
  work: ReturnType<typeof projectWork>,
  goals: readonly (ContextContent & { earlier?: boolean })[]
) {
  if (work?.focus && work.focus.action !== 'waiting') return
  if (plan?.steps.length) {
    const candidates = plan.steps
      .map((step, i) => ({ ...step, step: i + 1 }))
      .filter(
        ({ status, step }) =>
          (status === 'pending' || status === 'in_progress') &&
          (!work?.ready || work.ready.includes(step))
      )
    const current = candidates.find((s) => s.status === 'in_progress') ?? candidates[0]
    return current && { text: current.title, step: current.step }
  }
  if (work?.focus) return
  const text = goals.findLast((g) => !g.earlier)?.text
  return text
    ? { text: text.slice(0, ActRuntimeTuning.routeInputChars), step: undefined }
    : undefined
}

/** 资源与分支点名优先于模型选路，即使完整指南无法放入本帧。 */
export function namedToolBranches(inventory: RuntimeInventory, text: string) {
  // 宿主分支或资源必须完整点名。只使用本帧已授权的挂载，不从资源说明提取指令。
  const ids = new Set(text.match(/[a-zA-Z0-9_@.$:/-]+/gu))
  return inventory.branches?.filter(
    (b) =>
      b.use &&
      !b.use.member &&
      (ids.has(b.id) ||
        b.resources?.some(
          (resource) =>
            ids.has(resource.id) ||
            (b.use?.module === 'velaros:features' && ids.has('$' + resource.id))
        ))
  )
}

/** 只为精确匹配或已校验的操作提供短期参考，绝不调用操作。完整的授权目录、固定选路和模型工具定义保持不变。 */
export function toolRoutes(
  inventory: RuntimeInventory,
  plan: Optional<TaskPlan>,
  work: ReturnType<typeof projectWork>,
  goals: readonly (ContextContent & { earlier?: boolean })[],
  seen: ReadonlyMap<string, number>,
  describe: (id: string) => ModuleDescription,
  budget: number,
  advice?: readonly { module: string; operation: string }[],
  allowDelegation = false,
  peer?: ToolAdvisorRun['peer']
) {
  const active = activeText(plan, work, goals)
  if (
    !active ||
    !inventory.capabilities.some(
      (c) =>
        c.module === SystemPackageSpecifier &&
        c.member === 'modules' &&
        Object.hasOwn(c.operations, 'search')
    )
  )
    return
  const { text, step } = active
  const words = new Set(text.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/gu))
  const modules = new Set(text.match(/(?:velaros|feature|skill):[a-zA-Z0-9_-]+/gu))
  const named = namedToolBranches(inventory, text)
  const candidates = []
  for (const card of inventory.capabilities) {
    if (
      card.member ||
      (!card.module.startsWith('velaros:') && !modules.has(card.module)) ||
      (modules.size && !modules.has(card.module))
    )
      continue
    for (const operation of Object.keys(card.operations)) {
      const selected = named?.find(
        (b) => b.use?.module === card.module && b.use.operation === operation
      )
      if (
        (!selected && !words.has(operation)) ||
        (seen.get(JSON.stringify([card.module, operation])) ?? 0) >=
          ActRuntimeTuning.routeDeliveries
      )
        continue
      const branch =
        selected ??
        inventory.branches?.find(
          (b) => b.use?.module === card.module && b.use.operation === operation
        )
      // 普通英文单词不能触发说明注入，除非明确点名包、方法语法或目录查询。
      if (
        !selected &&
        !modules.size &&
        !/[a-z][A-Z]|[a-z]_[a-z]/u.test(operation) &&
        !text.includes(operation + '(') &&
        !text.includes('`' + operation + '`') &&
        !/目录|同名|\bAPI\b|\bcatalog\b/iu.test(text)
      )
        continue
      if (
        !modules.size &&
        !branch &&
        Object.keys(card.operations).length <= ActRuntimeTuning.inventoryInlineOperations
      )
        continue
      candidates.push({
        named: !!selected,
        module: card.module,
        operation,
        stage: branch?.stage ?? card.stage,
        branch: branch?.id,
        step,
      })
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.named) - Number(a.named) ||
      Number(!!b.branch) - Number(!!a.branch) ||
      text.indexOf(a.operation) - text.indexOf(b.operation) ||
      a.module.localeCompare(b.module)
  )
  // 派发入口只由工作树的就绪事实触发，不根据用户用词猜测分工。
  if (
    allowDelegation &&
    !candidates.length &&
    !modules.size &&
    !work?.focus &&
    !seen.has(JSON.stringify([AgentsModuleId, 'start']))
  ) {
    const branch = inventory.branches?.find(
      (b) =>
        b.id === 'platform/delegate-subtask' &&
        b.use?.module === AgentsModuleId &&
        b.use.operation === 'start'
    )
    const other =
      plan &&
      work?.ready &&
      work.ready.length >= 2 &&
      plan.steps.some((s) => s.after?.length || s.waitFor?.length)
        ? work.ready.find(
            (n) =>
              n !== step &&
              plan.steps[n - 1]?.status === 'pending' &&
              !plan.steps[n - 1]?.waitFor?.length
          )
        : undefined
    if (
      other &&
      branch &&
      inventory.capabilities.some(
        (c) => c.module === AgentsModuleId && !c.member && Object.hasOwn(c.operations, 'start')
      )
    )
      candidates.push({
        named: false,
        module: AgentsModuleId,
        operation: 'start',
        stage: branch.stage,
        branch: branch.id,
        step: other,
      })
  }
  // 精确匹配始终优先。辅助选择只提供身份，权限、阶段与声明从本帧重新取得。
  if (!candidates.length && advice) {
    for (const { module, operation } of advice) {
      const card = inventory.capabilities.find(
        (c) => !c.member && c.module === module && Object.hasOwn(c.operations, operation)
      )
      if (
        !card ||
        (seen.get(JSON.stringify([module, operation])) ?? 0) >= ActRuntimeTuning.routeDeliveries
      )
        continue
      const branch = inventory.branches?.find(
        (b) => b.use?.module === module && !b.use.member && b.use.operation === operation
      )
      candidates.push({
        named: false,
        module,
        operation,
        stage: branch?.stage ?? card.stage,
        branch: branch?.id,
        step,
      })
    }
  }
  const selected = []
  const encoder = new TextEncoder()
  const limit = Math.min(budget, ActRuntimeTuning.routeBytes)
  const first = candidates[0]
  if (!first || limit <= 0) return
  const same = candidates.filter((c) => c.operation === first.operation && c.named === first.named)
  if (same.length > 1) {
    // 同名时只提供一次跨包查询，避免替模型选择错误的执行对象。
    const routes = [
      {
        operation: first.operation,
        step,
        stage: 'investigate',
        modules: same.slice(0, ActRuntimeTuning.routeOperations).map((c) => c.module),
        lookup: `import {modules} from "velaros:system"; export default (await modules.search({query:${JSON.stringify(first.operation)}})).items`,
      },
    ]
    return encoder.encode(JSON.stringify(routes)).byteLength <= limit ? routes : undefined
  }
  for (const { named: explicit, ...candidate } of candidates.slice(
    0,
    ActRuntimeTuning.routeOperations
  )) {
    if (!explicit && first.named && candidate.operation === first.operation) continue
    const description = describe(candidate.module)
    const inputGuide = moduleInputGuide(description, candidate.operation, 'parameters')
    if (!inputGuide) continue
    const { effects, allowedModes } = description.operations[candidate.operation]!
    let suggestedInput: Readonly<Record<string, string>> | undefined
    if (candidate.module === 'velaros:features' && candidate.operation === 'load') {
      const branch = inventory.branches?.find((item) => item.id === candidate.branch)
      const score = resourceScorer(text)
      const best = branch?.resources
        ?.map((resource) => ({ resource, score: score(resource.id, resource.summary) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)[0]
      if (best) suggestedInput = { id: best.resource.id }
    }
    const route = {
      ...candidate,
      ...(suggestedInput ? { suggestedInput } : {}),
      effects,
      allowedModes,
      inputGuide,
      ...(peer && candidate.module === 'velaros:sessions' && candidate.operation === 'ask'
        ? {
            suggestedPeer: {
              to: peer.to,
              title: peer.title,
              recentTask: { summary: peer.summary, status: peer.status },
              requiresUserApproval: true,
            },
          }
        : {}),
    }
    if (encoder.encode(JSON.stringify([...selected, route])).byteLength <= limit)
      selected.push(route)
  }
  return selected.length ? selected : undefined
}
