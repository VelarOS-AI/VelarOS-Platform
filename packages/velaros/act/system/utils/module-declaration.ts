import { isNull, isUndefined } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModuleDescription } from '@velaros-ai/kernel'
import { scriptPackageCompiler } from '@velaros-ai/script'

/** 按真实导出裁剪声明、依赖类型和操作，保留同一份生成合同。 */
export function selectModuleExports(
  description: ModuleDescription,
  names: readonly string[] | undefined
): ModuleDescription {
  if (isUndefined(names)) return description
  const module = description.binding.moduleId
  const slice = scriptPackageCompiler.sliceExports(description.declarations, module, names)
  if (isNull(slice.declarations))
    throw new AppError(
      'MODULE_EXPORT',
      `${module} 没有 ${slice.missing.join('、')}；它导出的有：${slice.exports.join('、')}`
    )
  return {
    ...description,
    declarations: slice.declarations,
    operations: Object.fromEntries(
      [...new Set(names)].flatMap((name) =>
        isUndefined(description.operations[name]) ? [] : [[name, description.operations[name]]]
      )
    ),
  }
}

/** 参数和回执只交付一次 TS 声明，保留调用权限与副作用。 */
export function moduleMetadata({ binding, summary, operations }: ModuleDescription) {
  return {
    binding,
    summary,
    operations: Object.fromEntries(
      Object.entries(operations).map(([name, { effects, allowedModes }]) => [
        name,
        { effects, allowedModes },
      ])
    ),
  }
}
