import { isEmpty, isNull } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModuleDescription } from '@velaros-ai/kernel'
import { scriptPackageCompiler } from '@velaros-ai/script'

import { ScriptLeaseLimits, SystemMembers } from '../../system/contract/constants.js'
import type { SessionMemoryAccess } from '../../system/contract/requires.js'
import type { VelarosRuntimeOptions } from '../contract/requires.js'
import type { WorkflowBranch } from '../types/inventory.js'
import { nativeObservationExamples, nativeToolName } from './native-protocol.js'
import type { protocolConfig } from './script-protocol.js'
import { prompt } from './prompts.generated.js'

/** 只介绍已挂载的记忆范围。范围由宿主给定，不从输入内容推断。 */
export function memoryInstructions(access: SessionMemoryAccess | undefined, language: 'en' | 'zh') {
  const scopes = (['user', 'project', 'person'] as const)
    .filter((scope) => access?.scopes[scope])
    .map((scope) => prompt(language, `runtime.workflow.memory-${scope}`))
  if (!scopes.length) return []
  return [
    prompt(language, 'runtime.workflow.memory', scopes.join(' / ')),
    ...(scopes.length > 1 ? [prompt(language, 'runtime.workflow.memory-multiple')] : []),
  ]
}

/** 实际有可操作对象时，通过工作树的动态分支交付细节，稳定前缀保留首次调用所需的语法。 */
export function activeProtocolGuidance(
  config: ReturnType<typeof protocolConfig>,
  language: 'en' | 'zh',
  state: { native: boolean; plan: boolean; jobs: boolean; observation: boolean; history: boolean }
): WorkflowBranch[] {
  const branches: WorkflowBranch[] = []
  const add = (kind: 'plan' | 'jobs' | 'observation' | 'history', guidance: string) => {
    branches.push({
      id: `platform/protocol-${kind}`,
      stage: 'execute',
      when: prompt(language, `protocol.active.${kind}`),
      guidance,
    })
  }
  if (config.allowed.includes('execute')) {
    if (state.plan) add('plan', prompt(language, 'protocol.active.steps'))
    if (state.jobs) add('jobs', prompt(language, 'protocol.active.wait'))
  }
  if (config.allowed.includes('observe')) {
    if (state.observation && config.observationPrograms !== false) {
      const name = config.names.observe
      add(
        'observation',
        state.native
          ? nativeObservationExamples(nativeToolName('observe', config), language)
          : [
              prompt(language, 'protocol.active.edit', name),
              prompt(language, 'protocol.text.refresh', name),
            ].join('\n')
      )
    }
    if (state.history) add('history', prompt(language, 'protocol.active.page'))
  }
  return branches
}

/** 从当前授权模块的正式声明选取常驻合同；完整模块覆盖其导出，重复项只交付一次。 */
export function residentContracts(
  available: readonly string[],
  configured: VelarosRuntimeOptions['residentModules'],
  describe: (module: string) => ModuleDescription
): ReadonlyArray<{
  module: string
  exports?: readonly string[]
  declarations: string
  template?: string
}> {
  const selected = new Map<string, Nullable<Set<string>>>()
  const templates = new Set<string>()
  for (const entry of configured ?? []) {
    if (!available.includes(entry.module)) continue
    if (entry.template) templates.add(entry.module)
    if (entry.exports) {
      const slice = scriptPackageCompiler.sliceExports(
        describe(entry.module).declarations,
        entry.module,
        entry.exports
      )
      if (isNull(slice.declarations))
        throw new AppError(
          'VALIDATION',
          `常驻导出 ${entry.module}.${slice.missing.join('、')} 不存在`
        )
    }
    if (!entry.exports || isNull(selected.get(entry.module))) selected.set(entry.module, null)
    else
      selected.set(entry.module, new Set([...(selected.get(entry.module) ?? []), ...entry.exports]))
  }
  return [...selected].map(([module, names]) => {
    const description = describe(module)
    const template = templates.has(module) ? description.template : undefined
    if (isNull(names)) return { module, declarations: description.declarations, template }
    const exports = [...names]
    const slice = scriptPackageCompiler.sliceExports(description.declarations, module, exports)
    if (isNull(slice.declarations)) throw new AppError('INVARIANT', '常驻导出的已验证声明缺失')
    return { module, exports, declarations: slice.declarations, template }
  })
}

/**
 * 模块的一句话简介：声明开头那段模块说明的第一句（到第一个「。」为止，没有句号就是第一行）。
 * 生成声明在 `declare module` 前的 JSDoc 放模块说明；没有说明时交回 undefined。模块目录的 summary 与运行说明里的模块索引都用它。
 */
export function moduleLead(declarations: string): Optional<string> {
  const doc =
    /^\s*\/\*\*((?:[^*]|\*(?!\/))*)\*\/(?:\s*\/\*\*(?:[^*]|\*(?!\/))*\*\/)*\s*declare module (['"])[^'"]+\2/u.exec(
      declarations
    )?.[1]
  if (!doc) return undefined
  const paragraph: string[] = []
  for (const line of doc.split('\n')) {
    const text = line.replace(/^\s*\*\s?/u, '').trim()
    if (text) paragraph.push(text)
    else if (!isEmpty(paragraph)) break
  }
  const joined = paragraph.join('')
  const end = joined.indexOf('。')
  return end === -1 ? paragraph[0] : joined.slice(0, end + 1)
}

/** 根据实际能力生成工作说明，详细参数由模块的真实声明和模板提供。 */
export function runtimeInstructions(options: {
  modules: readonly string[]
  /** 常驻完整模块或选定导出的正式声明。 */
  resident?: ReadonlyArray<{
    module: string
    exports?: readonly string[]
    declarations: string
    template?: string
  }>
  store: boolean
  readonly promptLanguage?: 'en' | 'zh'
  managed?: boolean
  observe: boolean
}): string {
  const has = (module: string) => options.modules.includes(module)
  const memory = SystemMembers.memory.some(has)
  const resident = options.resident ?? []
  return [
    prompt(options.promptLanguage, 'runtime.script.workflow'),
    prompt(options.promptLanguage, 'runtime.script.context-guide'),
    prompt(options.promptLanguage, 'runtime.script.output', ScriptLeaseLimits.resultChars),
    memory ? prompt(options.promptLanguage, 'runtime.script.read-truncated') : '',
    options.observe
      ? prompt(
          options.promptLanguage,
          options.managed ? 'runtime.script.required-managed' : 'runtime.script.required'
        )
      : '',
    options.store ? prompt(options.promptLanguage, 'runtime.script.store') : '',
    prompt(
      options.promptLanguage,
      'runtime.script.standard-library',
      scriptPackageCompiler
        .compile([], [])
        .granted.find((module) => module.namespace === 'velaros')!.declarations
    ),
    ...resident.map((item) =>
      prompt(
        options.promptLanguage,
        'runtime.script.resident',
        item.exports
          ? prompt(
              options.promptLanguage,
              'runtime.script.resident-exports',
              item.module,
              item.exports.join(', ')
            )
          : prompt(options.promptLanguage, 'runtime.script.resident-module', item.module),
        item.declarations,
        item.template
          ? prompt(options.promptLanguage, 'runtime.script.resident-example', item.template)
          : ''
      )
    ),
  ]
    .filter(Boolean)
    .join('\n\n')
}
