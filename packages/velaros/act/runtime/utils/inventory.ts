import { isEmpty, resourceScorer } from '@velaros-ai/core'
import type { ModuleDescription } from '@velaros-ai/kernel'
import type { ScriptPackageDefinition } from '@velaros-ai/script'

import { AgentsModuleId } from '../../agents/contract/constants.js'
import { SearchModuleId } from '../../search/contract/constants.js'
import { SystemPackageSpecifier } from '../../system/contract/constants.js'
import { isSystemMember, systemMembers } from '../../system/utils/members.js'
import { WorkflowStages } from '../contract/constants.js'
import type { VelarosRuntimeOptions } from '../contract/requires.js'
import type {
  RuntimeCapabilityHint,
  RuntimeInventory,
  WorkflowBranch,
  WorkflowOperation,
  WorkflowStage,
} from '../types/inventory.js'

import { prompt } from './prompts.generated.js'
import { ActRuntimeTuning } from './tuning.js'

/** 操作说明与选路共用能力节点；没有模块操作的执行入口保留为独立分支。 */
export function presentInventory(input: RuntimeInventory) {
  const { capabilities, branches, ...environment } = input
  const operationKey = ({ module, member, operation }: WorkflowOperation) =>
    JSON.stringify([module, member, operation])
  const routes = new Map<string, Array<NonNullable<typeof branches>[number]>>()
  for (const branch of branches ?? []) {
    if (!branch.use) continue
    const key = operationKey(branch.use)
    const existing = routes.get(key)
    if (existing) existing.push(branch)
    else routes.set(key, [branch])
  }
  return {
    ...environment,
    workflow: Object.fromEntries(
      WorkflowStages.map(
        (stage) =>
          [
            stage,
            {
              capabilities: capabilities
                .filter((capability) => capability.stage === stage)
                .map(({ stage: _stage, operations, ...capability }) => ({
                  ...capability,
                  operations: Object.fromEntries(
                    Object.entries(operations)
                      .filter(
                        ([operation]) =>
                          !capability.operationCount ||
                          routes.has(operationKey({ ...capability, operation }))
                      )
                      .map(
                        ([operation, summary]) =>
                          [
                            operation,
                            {
                              summary: summary || undefined,
                              routes: routes
                                .get(operationKey({ ...capability, operation }))
                                ?.map(({ use: _use, stage: routeStage, ...route }) => ({
                                  ...route,
                                  stage: routeStage === stage ? undefined : routeStage,
                                })),
                            },
                          ] as const
                      )
                  ),
                })),
              branches: branches
                ?.filter((branch) => !branch.use && branch.stage === stage)
                .map(({ stage: _stage, ...branch }) => branch),
            },
          ] as const
      )
    ),
  }
}

/** 同一棵工作树按交付位置投影，宿主当帧分支不进入保留历史。 */
export function inventoryForFrame(
  input: Optional<ReturnType<typeof presentInventory>>,
  live: boolean
) {
  if (!input?.totals?.liveBranches) return live ? undefined : input
  const { liveBranches, ...totals } = input.totals
  const routesForFrame = <T extends { readonly live?: true }>(routes?: readonly T[]) =>
    routes
      ?.filter((route) => Boolean(route.live) === live)
      .map(({ live: _live, ...route }) => route)
  const workflow = Object.fromEntries(
    WorkflowStages.flatMap((stage) => {
      const { capabilities, branches } = input.workflow[stage]!
      const selected = routesForFrame(branches)
      const nodes = capabilities.flatMap(({ summary, operations, ...capability }) => {
        if (!live && input.onDemand?.includes(capability.member ?? capability.module)) return []
        const entries = Object.entries(operations).flatMap(([operation, node]) => {
          const routes = routesForFrame(node.routes)
          if ((live || capability.operationCount) && !routes?.length) return []
          return [
            [
              operation,
              {
                summary: live ? undefined : node.summary,
                routes: routes?.length ? routes : undefined,
              },
            ] as const,
          ]
        })
        if (live && !entries.length) return []
        return [
          {
            ...capability,
            summary: live ? undefined : summary,
            operations: Object.fromEntries(entries),
          },
        ]
      })
      if (live && !selected?.length && !nodes.length) return []
      return [
        [
          stage,
          {
            capabilities: nodes.length || !live ? nodes : undefined,
            branches: selected?.length || !live ? selected : undefined,
          },
        ] as const,
      ]
    })
  )
  return live
    ? { totals: { branches: liveBranches }, workflow }
    : { ...input, totals: { ...totals, branches: (totals.branches ?? 0) - liveBranches }, workflow }
}

/** 按公共入口归类。新领域能力默认落在执行，宿主可以附加更具体的使用分支。 */
function capabilityStage(module: string, member?: string): WorkflowStage {
  if (module === SystemPackageSpecifier) {
    if (member === 'memory' || member === 'goal') return 'orient'
    if (member === 'modules') return 'investigate'
    if (member === 'executions' || member === 'materials') return 'verify'
  }
  if (
    [
      'velaros:web',
      'velaros:search',
      'velaros:evidence',
      'velaros:features',
      'velaros:skills',
      'velaros:context-materials',
      'velaros:code',
    ].includes(module)
  )
    return 'investigate'
  if (['velaros:devtools', 'velaros:cdp'].includes(module)) return 'verify'
  return 'execute'
}

/** 用同一次授权取样生成系统组合包的公共导入入口。 */
export function systemPackage(modules: readonly string[]): ScriptPackageDefinition {
  const allowed = new Set(modules)
  return {
    specifier: SystemPackageSpecifier,
    exports: Object.fromEntries(systemMembers((module) => allowed.has(module))),
  }
}

/** 分支引用公共入口；隐藏未挂载的操作及其全部宿主数据。 */
export function visibleWorkflow<Branch extends WorkflowBranch>(
  branches: readonly Branch[],
  capabilities: readonly RuntimeCapabilityHint[]
): Branch[] {
  return branches.filter(
    ({ use }) =>
      !use ||
      capabilities.some(
        ({ module, member, operations }) =>
          module === use.module && member === use.member && Object.hasOwn(operations, use.operation)
      )
  )
}

/** 模块在程序里的局部名：取导入名最后一段，非标识符字符换成下划线。 */
function capabilityBinding(module: string): string {
  const raw = module.slice(module.lastIndexOf(':') + 1).replace(/[^A-Za-z0-9_$]/gu, '_')
  if (!raw) return 'capability'
  return /^\d/u.test(raw) ? `_${raw}` : raw
}

/**
 * 照真实导入方式生成一行语句：系统组合包导出具名成员，其余模块导出命名空间。
 * 模型不必再猜模块名和导出名，也就不会因为导入写错而自己去写底层实现。
 */
export function capabilityImport(module: string, member?: string): string {
  return member
    ? `import {${member}} from '${module}'`
    : `import * as ${capabilityBinding(module)} from '${module}'`
}

/** 指引末尾附上这次真正要写的那行导入：模块名与导出名都在同一处，模型不必猜。 */
function workflowGuidance(guidance: string, use?: WorkflowOperation): string {
  if (!use) return guidance
  return `${guidance} import {${use.member ?? use.operation}} from '${use.module}'`
}

/** 平台工具按实际可导入依赖和协议组装；模块操作随后按当前授权过滤。 */
export function platformWorkflow(
  language: 'en' | 'zh',
  packages: RuntimeInventory['packages'],
  {
    execute,
    observe,
    node,
    projectsBound = node,
    bash = false,
  }: { execute: boolean; observe: boolean; node: boolean; projectsBound?: boolean; bash?: boolean },
  depth?: VelarosRuntimeOptions['executionDepth']
): WorkflowBranch[] {
  const branch = (
    tool:
      | 'blobs'
      | 'recall'
      | 'store'
      | 'sessions'
      | 'dev-setup'
      | 'dev-run'
      | 'dev'
      | 'dev-edit'
      | 'project'
      | 'execa'
      | 'remember'
      | 'forget'
      | 'advanced-search'
      | 'package-environment'
      | 'delegate-subtask',
    stage: WorkflowStage,
    use?: WorkflowOperation,
    ...dependencies: string[]
  ): WorkflowBranch => ({
    id: `platform/${tool}`,
    stage,
    use,
    when: prompt(language, `runtime.workflow.tools.${tool}.when`),
    guidance: workflowGuidance(
      prompt(language, `runtime.workflow.tools.${tool}.guidance`, ...dependencies),
      use
    ),
  })
  const branches = execute
    ? [
        ...(depth === 'low'
          ? []
          : [
              branch('recall', 'orient', {
                module: SystemPackageSpecifier,
                member: 'memory',
                operation: 'recall',
              }),
            ]),
        branch('remember', 'execute', {
          module: SystemPackageSpecifier,
          member: 'memory',
          operation: 'save',
        }),
        branch('forget', 'execute', {
          module: SystemPackageSpecifier,
          member: 'memory',
          operation: 'remove',
        }),
        branch('store', 'execute', {
          module: SystemPackageSpecifier,
          member: 'store',
          operation: 'get',
        }),
        branch('sessions', 'execute', { module: 'velaros:sessions', operation: 'ask' }),
        {
          ...branch(node && projectsBound ? 'dev-edit' : 'project', 'execute', {
            module: 'velaros:project',
            operation: 'commit',
          }),
          id: 'platform/project',
        },
        branch('advanced-search', 'investigate', { module: SearchModuleId, operation: 'search' }),
        branch('package-environment', 'execute', {
          module: SystemPackageSpecifier,
          member: 'environment',
          operation: 'apply',
        }),
      ]
    : []
  if (execute || observe) branches.push(branch('blobs', 'execute'))
  if (execute)
    branches.push(
      branch('delegate-subtask', 'execute', {
        module: AgentsModuleId,
        operation: 'start',
      })
    )

  // 只推荐当前可导入的包。项目绑定决定工作树入口，命令执行还需 execute 权限。
  if (node && (execute || observe)) {
    const available = (name: string) => packages.find((pkg) => pkg.name === name && !pkg.error)
    const files = (['globby', 'diff'] as const)
      .filter(available)
      .map((name) => prompt(language, `runtime.workflow.tools.dev.${name}`))
    if (projectsBound && execute) branches.push(branch('dev-setup', 'orient'))
    if (projectsBound || files.length) {
      const hints = files.length && language === 'en' ? ' ' + files.join(' ') : files.join('')
      branches.push(branch('dev', 'investigate', undefined, hints))
    }
    // Bash 可用时不再推荐用 Node 包装命令。包目录和导入权限不变。
    const commands = bash ? undefined : available('execa')
    if (execute && commands)
      branches.push(
        branch(
          projectsBound ? 'dev-run' : 'execa',
          'execute',
          undefined,
          commands.runtimeImport ?? commands.name
        )
      )
  }
  return branches
}

/** 能力按实际公共导入入口列出；系统成员仍从组合包导入。 */
export function capabilityHints(
  modules: readonly ModuleDescription[],
  packages: readonly ScriptPackageDefinition[],
  modes: ReadonlyArray<'execute' | 'observe'>
): RuntimeCapabilityHint[] {
  return modules.flatMap((description) => {
    const operations = Object.fromEntries(
      Object.entries(description.operations)
        .filter(([, operation]) =>
          modes.some(
            (mode) =>
              (mode === 'execute' || operation.effects === 'none') &&
              (operation.allowedModes?.includes(mode) ?? true)
          )
        )
        .map(([name, operation]) => [name, operation.summary?.trim() || name])
    )
    if (isEmpty(Object.keys(operations))) return []
    const entries = packages.flatMap((pkg) =>
      Object.entries(pkg.exports)
        .filter(([, module]) => module === description.binding.moduleId)
        .map(([member]) => ({
          module: pkg.specifier,
          member,
          stage: capabilityStage(pkg.specifier, member),
          summary: description.summary?.trim() || description.binding.moduleId,
          operations,
          import: capabilityImport(pkg.specifier, member),
        }))
    )
    return !isEmpty(entries)
      ? entries
      : isSystemMember(description.binding.moduleId)
        ? []
        : [
            {
              module: description.binding.moduleId,
              stage: capabilityStage(description.binding.moduleId),
              summary: description.summary?.trim() || description.binding.moduleId,
              operations,
              import: capabilityImport(description.binding.moduleId),
            },
          ]
  })
}

/** 按稳定清单和帧尾各自的预算收拢，宿主资源的变化不折叠稳定能力。 */
export function boundedInventory(
  input: RuntimeInventory,
  maxChars: number,
  query = ''
): RuntimeInventory {
  // 能力发现仍能访问完整授权目录。执行控制与系统管理只按需显示，业务固定入口不折叠，宿主实时分支另在帧尾展示。
  const branches = input.branches ?? []
  const discover = input.capabilities.some(
    (item) =>
      item.module === SystemPackageSpecifier &&
      item.member === 'modules' &&
      Object.hasOwn(item.operations, 'describe') &&
      Object.hasOwn(item.operations, 'list')
  )
  const deferred = discover
    ? input.capabilities.filter(
        ({ module, member }) =>
          ((module === SystemPackageSpecifier &&
            member &&
            ['store', 'programs', 'environment', 'goal', 'executions'].includes(member)) ||
            (!member && ['velaros:devtools', 'velaros:cdp'].includes(module))) &&
          ((module === SystemPackageSpecifier &&
            ['environment', 'programs', 'store', 'executions'].includes(member ?? '')) ||
            !branches.some(
              (branch) =>
                !branch.live && branch.use?.module === module && branch.use.member === member
            ))
      )
    : []
  const searchable =
    discover &&
    input.capabilities.some(
      (item) =>
        item.module === SystemPackageSpecifier &&
        item.member === 'modules' &&
        Object.hasOwn(item.operations, 'search')
    )
  // 有搜索能力时，大包只常驻用途和选路，小包按说明长度保留方法名。固定选路保留操作说明，实时选路不能改变稳定前缀。
  const pinned = input.capabilities
    .filter((item) => !deferred.includes(item))
    .map((item) => {
      // 发现 API 的具体用法已由稳定指令交付，避免每帧再复制三条操作文档。
      if (searchable && item.module === SystemPackageSpecifier && item.member === 'modules')
        return {
          ...item,
          operations: Object.fromEntries(Object.keys(item.operations).map((name) => [name, ''])),
        }
      if (!searchable || item.member || !item.summary || item.summary === item.module) return item
      const entries = Object.entries(item.operations)
      const compact = entries.length > ActRuntimeTuning.inventoryInlineOperations
      if (
        !compact &&
        entries.reduce(
          (chars, [, summary]) =>
            chars + Math.min(summary.length, ActRuntimeTuning.inventorySummaryChars),
          0
        ) <= ActRuntimeTuning.inventoryOperationChars
      )
        return item
      const routed = new Set(
        branches
          .filter(({ live, use }) => !live && use?.module === item.module && !use.member)
          .map(({ use }) => use?.operation)
      )
      return {
        ...item,
        ...(compact ? { operationCount: entries.length } : {}),
        operations: Object.fromEntries(
          entries.map(([name, summary]) => [name, routed.has(name) ? summary : ''])
        ),
      }
    })
  // 已由宿主 load 分支交付的技能只在实时目录出现，完整环境仍可由 Node 索引读取。
  const managed = new Set(
    branches.flatMap((branch) =>
      branch.live && branch.use?.module === 'velaros:features' && branch.use.operation === 'load'
        ? (branch.resources?.map((resource) => resource.id) ?? [])
        : []
    )
  )
  const fixed = {
    ...input,
    skills: input.skills.filter((skill) => !managed.has(skill.name)),
    capabilities: pinned,
    ...(deferred.length ? { onDemand: deferred.map((item) => item.member ?? item.module) } : {}),
    branches:
      input.branches &&
      visibleWorkflow(
        branches.filter((branch) => !branch.live),
        pinned
      ),
  }
  if (!input.totals.liveBranches) return fitInventory(fixed, maxChars)
  const { liveBranches, ...totals } = input.totals
  const stable = fitInventory(
    {
      ...fixed,
      totals: { ...totals, branches: (totals.branches ?? 0) - liveBranches },
    },
    maxChars
  )
  // 按需成员只补回宿主当前指向的操作，不把动态资源或它的调用说明带入稳定前缀。
  const score = resourceScorer(query.slice(0, ActRuntimeTuning.routeInputChars))
  // 先保留本轮定向指引，再按命中和默认偏好分配技能与协作者的展示空间。
  const priorities = new Map<string, number>()
  const liveBranchesOnly = branches
    .filter((branch) => branch.live)
    .map((branch) => {
      if (taskGuidance(branch)) priorities.set(branch.id, Infinity)
      const resources = branch.resources
      if (
        !resources?.length ||
        !['velaros:features', 'velaros:agents'].includes(branch.use?.module ?? '')
      )
        return branch
      const ranked = resources
        .map((resource) => ({ resource, score: score(resource.id, resource.summary) }))
        .sort(
          (a, b) => b.score - a.score || Number(!!b.resource.default) - Number(!!a.resource.default)
        )
      const best = ranked[0]!
      priorities.set(branch.id, best.score || (best.resource.default ? 0.5 : 0))
      return { ...branch, resources: ranked.map((item) => item.resource) }
    })
    .sort((a, b) => (priorities.get(b.id) ?? 0) - (priorities.get(a.id) ?? 0))
  const capabilities = [...stable.capabilities]
  for (const item of deferred) {
    const operations = Object.fromEntries(
      Object.entries(item.operations).filter(([operation]) =>
        liveBranchesOnly.some(
          ({ use }) =>
            use?.module === item.module && use.member === item.member && use.operation === operation
        )
      )
    )
    if (Object.keys(operations).length) capabilities.push({ ...item, operations })
  }
  const live = fitInventory(
    {
      capabilities: [],
      packages: [],
      skills: [],
      totals: input.totals,
      branches: visibleWorkflow(liveBranchesOnly, capabilities),
    },
    Math.floor(maxChars / 4),
    (candidate) =>
      JSON.stringify(
        inventoryForFrame(
          presentInventory({
            ...stable,
            capabilities,
            totals: input.totals,
            branches: candidate.branches,
          }),
          true
        )
      ).length
  )
  return {
    ...stable,
    capabilities,
    totals: input.totals,
    branches: [...(stable.branches ?? []), ...(live.branches ?? [])],
  }
}

/** 当前任务的上下文只出现在动态帧。插件描述过多时先收起可选分支，保留完整指引。 */
function taskGuidance(branch: WorkflowBranch & { readonly live?: true }) {
  return branch.live && branch.stage === 'orient' && !branch.use && !!branch.guidance
}

/** 每个投影优先保留能力与操作身份，再按预算收拢说明和可选资源。 */
function fitInventory(
  input: RuntimeInventory,
  maxChars: number,
  size = (inventory: RuntimeInventory) => JSON.stringify(presentInventory(inventory)).length
): RuntimeInventory {
  const capabilityEntries = input.capabilities.map((item) => ({
    item,
    operations: Object.entries(item.operations),
  }))
  // 导入语句是便利，声明仍可从 index.json 读；预算不够时整列收起，操作身份照旧保留。
  let imports = input.capabilities.some((item) => item.import)
  const describe = (chars: number, count = capabilityEntries.length) =>
    capabilityEntries.slice(0, count).map(({ item, operations }) => {
      const { import: line, ...rest } = item
      return {
        ...rest,
        ...(imports && line ? { import: line } : {}),
        summary: item.summary.slice(0, chars),
        operations: Object.fromEntries(
          operations.map(([name, summary]) => [name, summary.slice(0, chars)])
        ),
      }
    })
  const packages = input.packages.map((item) => ({
    ...item,
    error: item.error?.slice(0, ActRuntimeTuning.inventorySummaryChars),
  }))
  const skills = input.skills.map((item) => ({
    ...item,
    description: item.description.slice(0, ActRuntimeTuning.inventorySummaryChars),
  }))
  const branches = input.branches?.map((branch) => ({
    ...branch,
    resourcesTotal: branch.resources?.length,
    when: branch.when.slice(0, ActRuntimeTuning.inventorySummaryChars),
    resources: branch.resources?.map((resource) => ({
      ...resource,
      summary: resource.summary.slice(0, ActRuntimeTuning.inventorySummaryChars),
    })),
  }))
  const result = {
    ...input,
    capabilities: describe(ActRuntimeTuning.inventorySummaryChars),
    packages,
    skills,
    branches,
    npm: input.npm && {
      ...input.npm,
      error: input.npm.error?.slice(0, ActRuntimeTuning.inventorySummaryChars),
    },
  }
  const fits = () => size(result) <= maxChars
  if (fits()) return result

  // 在同一预算中保留最大的前缀或摘要长度，避免逐条删除后重建全目录。
  const fit = (maximum: number, resize: (length: number) => void) => {
    let lower = 0
    let upper = maximum
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2)
      resize(middle)
      if (fits()) lower = middle
      else upper = middle - 1
    }
    resize(lower)
  }

  // 先保留全量模块和方法身份。环境依赖与补充资源可从各自的定向入口恢复。
  result.capabilities = describe(0)
  if (branches) {
    // 指引可能含可执行示例。只在预算不足时折叠长指引，保留分支和资源身份。
    for (const branch of branches.toReversed()) {
      if (
        taskGuidance(branch) ||
        (branch.guidance?.length ?? 0) <= ActRuntimeTuning.inventorySummaryChars
      )
        continue
      if (fits()) break
      branch.guidance = undefined
    }
  }
  if (!fits() && imports) {
    imports = false
    result.capabilities = describe(0)
  }
  if (!fits()) fit(packages.length, (count) => (result.packages = packages.slice(0, count)))
  if (branches) {
    for (const branch of branches.toReversed()) {
      if (fits()) break
      const resources = branch.resources ?? []
      if (
        resources.length &&
        ['velaros:features', 'velaros:agents'].includes(branch.use?.module ?? '')
      ) {
        // 排序后的前缀包含任务直接命中项。先给其他分支保留位置。
        fit(resources.length - 1, (count) => (branch.resources = resources.slice(0, count + 1)))
        continue
      }
      const optional = resources.filter((resource) => !resource.default).length
      const minimum = optional === resources.length && optional > 0 ? 1 : 0
      if (optional <= minimum && !resources.some((resource) => resource.default)) continue
      fit(optional - minimum, (count) => {
        let remaining = count + minimum
        branch.resources = resources.filter((resource) => {
          if (resource.default) return true
          remaining -= 1
          return remaining >= 0
        })
      })
      // 大量偏好本身超出预算时，保留排序靠前的候选，避免整个分支被裁掉。
      if (!fits() && branch.resources?.length) {
        const prioritized = branch.resources
        fit(prioritized.length, (count) => (branch.resources = prioritized.slice(0, count)))
      }
    }
  }
  if (!fits()) fit(skills.length, (count) => (result.skills = skills.slice(0, count)))
  if (branches && !fits()) {
    fit(branches.length, (count) => (result.branches = branches.slice(0, count)))
    // 指引本身超出整帧预算时丢弃整段，避免截断引用或程序，并恢复其他可容纳的入口。
    if (!result.branches?.length && branches.some(taskGuidance)) {
      for (const branch of branches) if (taskGuidance(branch)) branch.guidance = undefined
      fit(branches.length, (count) => (result.branches = branches.slice(0, count)))
    }
  }
  if (!fits()) fit(capabilityEntries.length, (count) => (result.capabilities = describe(0, count)))

  const visibleCount = result.capabilities.length
  fit(ActRuntimeTuning.inventorySummaryChars, (chars) => {
    result.capabilities = describe(chars, visibleCount)
  })
  return result
}
