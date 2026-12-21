import { AppError } from '@velaros-ai/core/error'

import { VelarosStandardDeclarations } from '../contract/surface.js'
import type {
  GrantedModule,
  ScriptModuleExportsSlice,
  ScriptModuleIndex,
  ScriptPackageDefinition,
  ScriptPackageSurface,
} from '../types/script.js'
import { createModuleExportSlicer, declaredModules, sliceModuleExports } from '../utils/compiler.js'
import { outputContentHash } from '../utils/output-render.js'

/** 虚拟包的唯一声明与可执行投影编译入口。 */
export interface ScriptPackageCompilerApi {
  /** 校验宿主映射，仅投影当前已授权模块；保留真实操作身份。 */
  compile(
    packages: readonly ScriptPackageDefinition[],
    modules: readonly GrantedModule[]
  ): ScriptPackageSurface
  /** 合并多个导出与传递依赖，每个声明及模块共同规则只交付一次。 */
  sliceExports(
    declarations: string,
    specifier: string,
    names: readonly string[]
  ): ScriptModuleExportsSlice
  /** 供操作检索阅读的签名与参数说明，省略专属回执类型。parameters 仅交付签名和输入类型，完整模块规则从目录读取。 */
  inputGuide(
    declarations: string,
    specifier: string,
    operation: string,
    maxChars: number,
    form?: 'module' | 'parameters'
  ): Nullable<string>
  /** 真实值导出与实际声明、模板的内容版本；不授予能力，也不表示模型已读。 */
  index(declarations: string, specifier: string, template?: string): ScriptModuleIndex
}

class ScriptPackageCompiler implements ScriptPackageCompilerApi {
  public compile(
    packages: readonly ScriptPackageDefinition[],
    modules: readonly GrantedModule[]
  ): ScriptPackageSurface {
    const ids = new Set(modules.map((item) => item.namespace))
    const names = new Set<string>()
    const granted: GrantedModule[] = [...modules]
    const projected: ScriptPackageDefinition[] = []
    for (const pkg of packages) {
      if (
        (pkg.specifier !== 'velaros' && !/^velaros:[a-z][a-z0-9-]*$/u.test(pkg.specifier)) ||
        pkg.specifier === 'velaros:program' ||
        ids.has(pkg.specifier) ||
        names.has(pkg.specifier)
      )
        throw new AppError('CONFLICT', `脚本包名冲突或无效：${pkg.specifier}`)
      names.add(pkg.specifier)
      const exports: Record<string, string> = Object.create(null)
      for (const [name, target] of Object.entries(pkg.exports)) {
        if (
          !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/u.test(name) ||
          ['__proto__', 'prototype', 'constructor', 'default', 'output'].includes(name) ||
          !/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/u.test(target)
        )
          throw new AppError('VALIDATION', `脚本包成员无效：${pkg.specifier}.${name}`)
        if (ids.has(target)) exports[name] = target
      }
      const members = Object.entries(exports)
        .map(([name, target]) => `export * as ${name} from '${target}';`)
        .join('\n')
      const primitive =
        pkg.specifier === 'velaros'
          ? VelarosStandardDeclarations.slice(
              VelarosStandardDeclarations.indexOf('{') + 1,
              VelarosStandardDeclarations.lastIndexOf('}')
            )
          : ''
      granted.push({
        namespace: pkg.specifier,
        declarations: `declare module '${pkg.specifier}' { ${members}\n${primitive} }`,
      })
      projected.push(Object.freeze({ specifier: pkg.specifier, exports: Object.freeze(exports) }))
    }
    if (!names.has('velaros'))
      granted.push({ namespace: 'velaros', declarations: VelarosStandardDeclarations })
    return { packages: Object.freeze(projected), granted: Object.freeze(granted) }
  }

  public sliceExports(
    declarations: string,
    specifier: string,
    names: readonly string[]
  ): ScriptModuleExportsSlice {
    return sliceModuleExports(declarations, specifier, names)
  }

  public inputGuide(
    declarations: string,
    specifier: string,
    operation: string,
    maxChars: number,
    form?: 'module' | 'parameters'
  ): Nullable<string> {
    return createModuleExportSlicer(
      declarations,
      specifier,
      maxChars,
      form === 'parameters'
    )([operation]).declarations
  }

  public index(declarations: string, specifier: string, template = ''): ScriptModuleIndex {
    return Object.freeze({
      exports: Object.freeze(declaredModules(declarations).get(specifier)?.listed ?? []),
      contentRevision: outputContentHash([specifier, declarations, template]),
    })
  }
}

/** 检查、执行与发现共享同一个纯包编译器。 */
export const scriptPackageCompiler: ScriptPackageCompilerApi = new ScriptPackageCompiler()
