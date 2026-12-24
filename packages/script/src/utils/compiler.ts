/**
 * 编译器那一侧的活：模型交的程序查语法、import 与标准输出的确定类型矛盾，手滑写成 TypeScript 时剥类型；
 * 我们自己写的代码模版另外照声明做完整类型检查（模型交的程序不走那一条）。
 * 全是纯函数，所以不放在类里；`CodeProgramChecker` 只负责按什么顺序用它们。
 */
import nodeModule from 'node:module'
import ts from 'typescript'

import { isEmpty, isNotNull, isNull, isString, isUndefined } from '@velaros-ai/core'

import {
  CodeSurfaceDiagnosticCodes,
  CodeSurfaceLimits,
  NodeRuntimePackagePrefix,
} from '../contract/constants.js'
import type {
  CodeProgramCheckResult,
  CodeProgramDiagnostic,
  ScriptModuleExportsSlice,
} from '../types/script.js'

import { rejectWithDiagnostics } from './budget.js'
import { renderDiagnosticFrame } from './diagnostics.js'
import { readModuleReferences } from './module-form.js'
import { missingNestedArgumentFields, nestedArgumentHint } from './nested-arguments.js'
import { normalizeNodeCapabilityImport, readCapabilityNamespace } from './program.js'
import { isRelativeSpecifier, resolveLibraryImport } from './refs.js'
import { CodeSurfaceTuning } from './tuning.js'

/** 生成出来的能力声明在内存文件系统里的名字。 */
export const DeclarationFileName = '/velaros.d.ts'

/** 检查时脚本库的根目录：库里的 `lib/x.js` 就是 `/scripts/lib/x.js`。 */
export const LibraryRoot = '/scripts'

/** 直接跑的代码在库根上用的文件名：以点开头，库里的脚本不许这样起名，所以撞不上。 */
export const AnonymousProgramFile = '.program.js'

/** 手滑写成 TypeScript 时剥类型用的那份文件名；换个后缀编译器才会按 TS 解析。 */
export const TypeScriptProgramFileName = '/program.ts'

/** 程序按哪一版 JavaScript 解析。 */
const ProgramTarget = ts.ScriptTarget.ES2022

/**
 * 把恒常可用的程序数据模块与这一轮授权的几个命名空间拼成一份声明。
 *
 * **只拼授权的**——不授权的模块不在这份声明里，`import` 它就落不到；
 * 也正因为如此，检查器绝不能图省事加载全量。
 */
export function joinGrantedDeclarations(
  program: string,
  granted: ReadonlyArray<{ declarations: string }>
): string {
  return [program, ...granted.map((module) => module.declarations)].join('\n\n')
}

/** 检查时交上来的这份程序叫什么：库里的脚本在库里它自己的位置，直接跑的代码在库根上；按 TypeScript 解析时换成 .ts。 */
export function checkedProgramFile(path: Optional<string>, typescript: boolean): string {
  const file = `${LibraryRoot}/${path ?? AnonymousProgramFile}`
  return typescript ? file.replace(/\.js$/u, '.ts') : file
}

/**
 * 声明里提供了哪些模块、各自导出哪些名字（`declare module 'velaros:project' { export function read… }`）。
 * names 含声明类型，values 核对原生 JS 真能导入的值，listed 给模型展示具名值导出。
 * 含 `export * from` 的模块说不全自己有什么，open 为真、不核对名字。
 */
export function declaredModules(declarations: string): Map<
  string,
  {
    names: Set<string>
    values: Set<string>
    listed: string[]
    namespaces: Map<string, string>
    open: boolean
    source: ts.SourceFile
    body: readonly ts.Statement[]
  }
> {
  const file = ts.createSourceFile(
    DeclarationFileName,
    declarations,
    ProgramTarget,
    false,
    ts.ScriptKind.TS
  )
  const modules: ReturnType<typeof declaredModules> = new Map()
  for (const statement of file.statements) {
    if (!ts.isModuleDeclaration(statement) || !ts.isStringLiteral(statement.name)) continue
    const body = statement.body && ts.isModuleBlock(statement.body) ? statement.body.statements : []
    const module = {
      names: new Set<string>(),
      values: new Set<string>(),
      listed: [] as string[],
      namespaces: new Map<string, string>(),
      open: false,
      source: file,
      body,
    }
    const add = (name: string, value: boolean): void => {
      module.names.add(name)
      if (value && !module.values.has(name)) {
        module.values.add(name)
        if (name !== 'default') module.listed.push(name)
      }
    }
    for (const member of body) {
      if (ts.isExportDeclaration(member)) {
        const clause = member.exportClause
        if (!clause) module.open ||= !member.isTypeOnly
        else if (ts.isNamespaceExport(clause)) {
          add(clause.name.text, !member.isTypeOnly)
          if (
            !member.isTypeOnly &&
            member.moduleSpecifier &&
            ts.isStringLiteral(member.moduleSpecifier)
          )
            module.namespaces.set(clause.name.text, member.moduleSpecifier.text)
        } else
          for (const element of clause.elements)
            add(element.name.text, !member.isTypeOnly && !element.isTypeOnly)
        continue
      }
      if (ts.isExportAssignment(member)) {
        add('default', true)
        continue
      }
      const modifiers = ts.canHaveModifiers(member) ? (ts.getModifiers(member) ?? []) : []
      const isDefault = modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)
      const value = !ts.isInterfaceDeclaration(member) && !ts.isTypeAliasDeclaration(member)
      for (const name of declaredNamesOf(member)) add(isDefault ? 'default' : name, value)
    }
    modules.set(statement.name.text, module)
  }
  return modules
}

/** 多导出共享类型闭包与模块共同规则。 */
export function sliceModuleExports(
  declarations: string,
  specifier: string,
  names: readonly string[]
): ScriptModuleExportsSlice {
  return createModuleExportSlicer(declarations, specifier)(names)
}

/** 同一批操作文档共用语法树与导出索引；只保留本次生成的局部状态，不缓存授权。 */
export function createModuleExportSlicer(
  declarations: string,
  specifier: string,
  inputChars?: number,
  parametersOnly = false
): (names: readonly string[]) => ScriptModuleExportsSlice {
  const file = ts.createSourceFile(
    DeclarationFileName,
    declarations,
    ProgramTarget,
    true,
    ts.ScriptKind.TS
  )
  const module = file.statements.find(
    (statement): statement is ts.ModuleDeclaration =>
      ts.isModuleDeclaration(statement) &&
      ts.isStringLiteral(statement.name) &&
      statement.name.text === specifier
  )
  const body = module?.body && ts.isModuleBlock(module.body) ? module.body.statements : []
  const exports = declaredModules(declarations).get(specifier)?.listed ?? []
  const byName = new Map<string, ts.Statement[]>()
  for (const statement of body)
    for (const declared of declaredNamesOf(statement))
      byName.set(declared, [...(byName.get(declared) ?? []), statement])
  return (names) => {
    const requested = [...new Set(names)]
    const missing = requested.filter((name) => !byName.has(name))
    if (!module || isEmpty(requested) || !isEmpty(missing))
      return { declarations: null, exports, missing }

    const moduleDocs = file.text.slice(module.getFullStart(), module.getStart(file)).trim()

    const picked = new Set<ts.Statement>()
    const direct = new Set(requested)
    const pending = [...requested]
    for (let next = pending.pop(); !isUndefined(next); next = pending.pop())
      for (const statement of byName.get(next) ?? []) {
        if (picked.has(statement)) continue
        picked.add(statement)
        // 参数指南保留原始签名，但不递归展开回执。入参与回执共用的类型仍由参数引用带入。
        if (
          !isUndefined(inputChars) &&
          ts.isFunctionDeclaration(statement) &&
          requested.includes(next)
        ) {
          for (const parameter of [...statement.parameters, ...(statement.typeParameters ?? [])])
            for (const name of referencedTypeNames(parameter)) {
              direct.add(name)
              pending.push(name)
            }
        } else pending.push(...referencedTypeNames(statement))
      }
    const render = (keep: Set<ts.Statement>, note = '') => {
      const text = body
        .filter((statement) => keep.has(statement))
        .map((statement) =>
          parametersOnly && ts.isFunctionDeclaration(statement)
            ? statement.getText(file)
            : statement.getFullText(file).replace(/^\n+/u, '')
        )
        .join('\n')
      if (parametersOnly) return text + note
      const prefix = moduleDocs ? `${moduleDocs}\n` : ''
      return `${prefix}declare module '${specifier}' {\n${text}${note}\n}`
    }
    const full = render(picked)
    if (isUndefined(inputChars) || full.length <= inputChars)
      return { declarations: full, exports, missing }
    // 只折叠嵌套声明，保留全部重载、共同规则与直接参数的约束，绝不截断字段。
    const roots = new Set([...direct].flatMap((name) => byName.get(name) ?? []))
    const omitted = new Set<string>()
    for (const statement of roots)
      for (const name of referencedTypeNames(statement))
        if (byName.get(name)?.some((node) => picked.has(node) && !roots.has(node)))
          omitted.add(name)
    const brief = render(roots, `\n  // modules.describe exports: ${[...omitted].join(', ')}`)
    return { declarations: brief.length <= inputChars ? brief : null, exports, missing }
  }
}

/** 一段声明里引用到的类型名：类型引用、extends / implements 的基类型、typeof 的对象（限定名取最左边那段）。 */
function referencedTypeNames(node: ts.Node): string[] {
  const names: string[] = []
  const leftmost = (entity: ts.EntityName | ts.Expression): Optional<string> =>
    ts.isIdentifier(entity)
      ? entity.text
      : ts.isQualifiedName(entity)
        ? leftmost(entity.left)
        : ts.isPropertyAccessExpression(entity)
          ? leftmost(entity.expression)
          : undefined
  const visit = (child: ts.Node): void => {
    const entity = ts.isTypeReferenceNode(child)
      ? child.typeName
      : ts.isExpressionWithTypeArguments(child)
        ? child.expression
        : ts.isTypeQueryNode(child)
          ? child.exprName
          : undefined
    const referenced = entity ? leftmost(entity) : undefined
    if (referenced) names.push(referenced)
    ts.forEachChild(child, visit)
  }
  ts.forEachChild(node, visit)
  return names
}

/**
 * 核对语法和模块引用，原生 Node 程序另检查静态可确定的未定义局部变量。
 * 能力调用另按授权声明检查，运行时仍根据 schema 校验。
 * 行号就是模型写的那一行；出在库里别的脚本上的带着那个脚本的路径。
 */
export function diagnoseSyntax(
  input: {
    source: string
    declarations: string
    path?: string
    modules?: Readonly<Record<string, string>>
    /** 普通 Node 外部依赖留给原生链接；能力声明仍在这里核对。 */
    nativeImports?: boolean
  },
  typescript: boolean
): CodeProgramDiagnostic[] {
  const { mainFile, files, problems, systemDirectory } = readProgramFiles(input, typescript)
  const byName = new Map(files.map((file) => [file.fileName, file]))
  const host: ts.CompilerHost = {
    getSourceFile: (name) => byName.get(name),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => byName.has(name),
    readFile: (name) => byName.get(name)?.text,
  }
  // 本地检查不读项目和标准库。语法错误优先，避免连带的名字诊断影响语法修复。
  const program = ts.createProgram(
    [...byName.keys()],
    {
      allowJs: true,
      checkJs: input.nativeImports,
      noLib: true,
      noResolve: true,
      noEmit: true,
      target: ProgramTarget,
    },
    host
  )
  const syntax = [
    ...files.flatMap((file) =>
      program.getSyntacticDiagnostics(file).map((diagnostic) => toDiagnostic(diagnostic, mainFile))
    ),
    ...problems.map(({ file, node, code, message, repair }, index) => {
      const detail =
        repair && index < CodeSurfaceLimits.diagnostics
          ? importCallUsage(repair, file, program.getTypeChecker(), message.length, systemDirectory)
          : ''
      return located(file, node.getStart(file), code, message + detail, mainFile)
    }),
  ]
  if (syntax.length || !input.nativeImports || typescript) return syntax
  return files.flatMap((file) => {
    // 这里只检查裸标识符。忽略 typeof 探测、宿主全局及运行时才可见的模块成员。
    const probes = new Set<number>()
    const visit = (node: ts.Node): void => {
      if (ts.isTypeOfExpression(node)) {
        let value: ts.Expression = node.expression
        while (ts.isParenthesizedExpression(value)) value = value.expression
        if (ts.isIdentifier(value)) probes.add(value.getStart(file))
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    return program.getSemanticDiagnostics(file).flatMap((d) => {
      if (
        !isUndefined(d.start) &&
        [2304, 2552, 18004].includes(d.code) &&
        d.length &&
        !probes.has(d.start)
      ) {
        const name = file.text.slice(d.start, d.start + d.length)
        if (
          !Object.hasOwn(globalThis, name) &&
          ![
            'undefined',
            'NaN',
            'Infinity',
            'global',
            'process',
            'Buffer',
            'setImmediate',
            'clearImmediate',
          ].includes(name)
        )
          return [
            located(
              file,
              d.start,
              d.code,
              `未定义变量 ${name}。核对拼写和作用域，先在本段声明或导入，exec 之间不共享局部变量。`,
              mainFile
            ),
          ]
      }
      return []
    })
  })
}

/** 程序（连同它 import 到的库里的脚本）import 了哪些这一轮没有的能力模块：只回命名空间，按出现的顺序、不重复。 */
export function missingCapabilityModules(input: {
  source: string
  declarations: string
  path?: string
  modules?: Readonly<Record<string, string>>
}): string[] {
  return readProgramFiles(input, false).missing
}

/** TS8xxx 是「这个语法只能在 TypeScript 文件里用」那一族；只有整份诊断都落在这一族里才算手滑。 */
export function isTypeScriptOnlySyntax(code: number): boolean {
  return code >= 8000 && code < 8100
}

/** 对入口原文和擦除结果按同一套 JavaScript 语法检查。 */
export function diagnoseNodeEntry(source: string): CodeProgramDiagnostic[] {
  const file = ts.createSourceFile(
    'program.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  )
  const program = ts.createProgram(
    ['program.js'],
    {
      allowJs: true,
      noLib: true,
      noResolve: true,
      noEmit: true,
      target: ts.ScriptTarget.Latest,
      module: ts.ModuleKind.ESNext,
    },
    {
      getSourceFile: (name) => (name === 'program.js' ? file : undefined),
      getDefaultLibFileName: () => '',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (name) => name === 'program.js',
      readFile: (name) => (name === 'program.js' ? source : undefined),
    }
  )
  return program.getSyntacticDiagnostics(file).map((d) => toDiagnostic(d, file.fileName))
}

/** 原生 Node 两道检查共用同一份擦除规则。只处理入口，不改库文件、用户数据和正常 JS。 */
export function checkNodeSource(
  source: string,
  diagnose: (source: string) => CodeProgramDiagnostic[]
): CodeProgramCheckResult {
  const diagnostics = diagnose(source)
  if (!diagnostics.length) return { ok: true }
  if (!diagnostics.every((d) => !d.file && isTypeScriptOnlySyntax(d.code)))
    return rejectWithDiagnostics(diagnostics)
  let transpiled: string
  if (typeof nodeModule.stripTypeScriptTypes === 'function') {
    try {
      // strip 模式保留行列和普通导入，拒绝需要生成运行时代码的枚举、参数属性等。
      transpiled = nodeModule.stripTypeScriptTypes(source, { mode: 'strip' })
    } catch (error) {
      if (
        !['ERR_INVALID_TYPESCRIPT_SYNTAX', 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'].includes(
          (error as { code: string }).code
        )
      )
        throw error
      return rejectWithDiagnostics(diagnostics)
    }
  } else {
    // Bun 等宿主未提供 Node 擦除器。仅允许类型标注、断言等，不做运行时语法降级。
    if (!diagnostics.every((d) => [8010, 8013, 8016, 8037].includes(d.code)))
      return rejectWithDiagnostics(diagnostics)
    const output = ts.transpileModule(source, {
      fileName: TypeScriptProgramFileName,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
      },
    })
    if (output.diagnostics?.length) return rejectWithDiagnostics(diagnostics)
    transpiled = output.outputText
  }
  const remaining = diagnose(transpiled)
  return remaining.length
    ? rejectWithDiagnostics(remaining)
    : { ok: true, transpiled, wroteTypeScript: true }
}

/**
 * 剥掉类型，交出能直接跑的 JavaScript。只走手滑这一条路。
 *
 * 常规路径不转译，所以行号天然对齐；这条路上编译器会重排版，行号对不上，
 * 因此运行期抛错时干脆不报位置——报一个错的位置比不报更坏。
 */
export function stripTypes(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ProgramTarget,
      module: ts.ModuleKind.ESNext,
      removeComments: false,
    },
    fileName: TypeScriptProgramFileName,
  }).outputText
}

/**
 * 代码模版的检查选项：模版是我们写的、会原样教给模型，所以照声明做完整类型检查。
 * 严格度与产品代码同档；`catch (e)` 在 JS 里没法写 `as Error`，自己的小函数不带类型也是常态，这两条放开。
 * 不让模版看见 @types/*：它只该用我们给的声明。
 */
const TemplateCheckOptions: ts.CompilerOptions = Object.freeze({
  target: ProgramTarget,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  allowJs: true,
  checkJs: true,
  useUnknownInCatchVariables: false,
  noImplicitAny: false,
  types: [],
})

/** 照声明给一份代码模版做完整类型检查；模型交的程序不走这里。 */
export function typecheckTemplate(input: {
  source: string
  declarations: string
}): CodeProgramDiagnostic[] {
  const fileName = checkedProgramFile(undefined, false)
  const files = new Map([
    [DeclarationFileName, input.declarations],
    [fileName, input.source],
  ])
  const defaultHost = ts.createCompilerHost(TemplateCheckOptions, true)
  const program = ts.createProgram([DeclarationFileName, fileName], TemplateCheckOptions, {
    ...defaultHost,
    fileExists: (name) => files.has(name) || defaultHost.fileExists(name),
    readFile: (name) => files.get(name) ?? defaultHost.readFile(name),
    getSourceFile: (name, languageVersion, onError) => {
      const text = files.get(name)
      if (isUndefined(text)) return defaultHost.getSourceFile(name, languageVersion, onError)
      return ts.createSourceFile(name, text, languageVersion, true)
    },
    writeFile: () => {},
  })
  // 只留模版自己的诊断——声明是我们生成的，它有问题该在生成那一侧炸
  return [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
    .filter((diagnostic) => diagnostic.file?.fileName === fileName)
    .map((diagnostic) => toDiagnostic(diagnostic, fileName))
}

/** 只拒绝标准 output 已能证明的值/展示类型矛盾；未知值和普通能力参数仍由运行时校验。 */
export function diagnoseOutputTypes(
  input: {
    source: string
    declarations: string
    path?: string
    modules?: Readonly<Record<string, string>>
  },
  typescript: boolean
): CodeProgramDiagnostic[] {
  const parsed = readProgramFiles(input, typescript)
  // 没有标准模块导入时无需创建类型分析程序；自定义同名函数不属于此合同。
  if (
    !parsed.files.some((file) =>
      readModuleReferences(file).some(({ specifier }) => specifier.text === 'velaros')
    )
  )
    return []
  const files = new Map([
    [DeclarationFileName, input.declarations],
    ...parsed.files.map((file) => [file.fileName, file.text] as const),
  ])
  const options = { ...TemplateCheckOptions, noLib: true }
  // 模型源码的 reference 也只能落到本次虚拟文件；不继承默认宿主的磁盘读取与路径查询。
  const host: ts.CompilerHost = {
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
    directoryExists: (name) =>
      [...files.keys()].some((file) => file.startsWith(name.endsWith('/') ? name : `${name}/`)),
    getSourceFile: (name, version) => {
      const text = files.get(name)
      return isUndefined(text)
        ? undefined
        : ts.createSourceFile(name, text, version, true, typescript ? ts.ScriptKind.TS : undefined)
    },
    getDefaultLibFileName: () => '/lib.d.ts',
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    writeFile: () => {},
  }
  const program = ts.createProgram([...files.keys()], options, host)
  const checker = program.getTypeChecker()
  const diagnostics: CodeProgramDiagnostic[] = []
  for (const name of files.keys()) {
    if (name === DeclarationFileName) continue
    const file = program.getSourceFile(name)!
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 2 &&
        standardOutputBinding(node.expression, checker)
      ) {
        const options = node.arguments[1]!
        const kinds = outputDisplayKinds(options, checker)
        const requiresString =
          !isEmpty(kinds) && kinds.every((kind) => kind === 'text' || kind === 'code')
        const requiresList = !isEmpty(kinds) && kinds.every((kind) => kind === 'list')
        const value = node.arguments[0]!
        const values = outputExpressionLeaves(value, checker)
        const impossible =
          values &&
          values.every((leaf) =>
            requiresString
              ? !ts.isStringLiteralLike(leaf) && !ts.isTemplateExpression(leaf)
              : !ts.isArrayLiteralExpression(leaf)
          )
        if ((requiresString || requiresList) && impossible) {
          diagnostics.push(
            toDiagnostic(
              {
                category: ts.DiagnosticCategory.Error,
                code: 2345,
                file,
                start: value.getStart(file),
                length: value.getWidth(file),
                messageText: `输出值与声明类型不匹配：${requiresString ? 'text/code 要求字符串' : 'list 要求数组'}；对象或混合结果省略 type，或使用 type="json"。`,
              },
              parsed.mainFile
            )
          )
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return diagnostics
}

/** 能力调用里静态就能确定的参数错误：个数不对、多了不认识的字段。 */
const CapabilityArgumentCodes: ReadonlySet<number> = new Set([2554, 2555, 2556, 2353, 2561])

/** 缺必填字段：不受字面量拓宽或推断影响，报出来一定是真错。 */
const MissingPropertyCodes: ReadonlySet<number> = new Set([2741, 2739, 2740])

/** 签名附在诊断后面时最多给多长；完整声明模型可以另读。 */

/** 标准库声明文件跨次检查共用：只读、不随程序变化，反复解析只是浪费。 */
const LibraryFiles = new Map<string, ts.SourceFile>()

/**
 * 能力调用的参数在执行前对着声明核一遍：参数个数不对、多了不认识的字段、缺了必填字段，当场拒绝并附上正确写法。
 * 只看从授权能力模块导入的函数；普通 JS 的类型推断（空数组、字面量拓宽）不在这里挑，那一类仍交给运行时 schema。
 * 无参操作与运行时同一条宽松规则：`list()`、`list({})`、`list(null)`、`list(undefined)` 都放行。
 */
export function diagnoseCapabilityCalls(
  input: {
    source: string
    declarations: string
    /** 这一轮授权的能力模块声明；只检查落到这些模块上的调用。 */
    capabilities: string
    path?: string
    modules?: Readonly<Record<string, string>>
    nativeImports?: boolean
  },
  typescript: boolean
): CodeProgramDiagnostic[] {
  const catalog = declaredModules(input.capabilities)
  const capabilityModules = new Set(catalog.keys())
  if (capabilityModules.size === 0) return []
  const parsed = readProgramFiles(input, typescript)
  if (
    !parsed.files.some((file) =>
      readModuleReferences(file).some(({ specifier }) =>
        capabilityModules.has(parsed.aliases.get(specifier.text) ?? specifier.text)
      )
    )
  )
    return []
  // 别名交给原导出的类型符号核对，源码及诊断行列保持原状。
  const aliases = [...parsed.aliases].map(
    ([alias, target]) =>
      `declare module ${JSON.stringify(alias)} { export * from ${JSON.stringify(target)} }`
  )
  const files = new Map([
    [DeclarationFileName, [input.declarations, ...aliases].join('\n')],
    ...parsed.files.map((file) => [file.fileName, file.text] as const),
  ])
  // 不开 strict：null/undefined 随处可给，参数检查只盯形状，不替模型挑空值。
  const options: ts.CompilerOptions = {
    ...TemplateCheckOptions,
    strict: false,
    noImplicitAny: false,
  }
  const library = ts.getDefaultLibFilePath(options)
  const libraryRoot = library.slice(0, library.lastIndexOf('/') + 1)
  const fallback = ts.createCompilerHost(options, true)
  const host: ts.CompilerHost = {
    ...fallback,
    fileExists: (name) =>
      files.has(name) || (name.startsWith(libraryRoot) && fallback.fileExists(name)),
    readFile: (name) =>
      files.get(name) ?? (name.startsWith(libraryRoot) ? fallback.readFile(name) : undefined),
    directoryExists: (name) =>
      [...files.keys()].some((file) => file.startsWith(name.endsWith('/') ? name : `${name}/`)),
    getSourceFile: (name, version) => {
      const text = files.get(name)
      if (!isUndefined(text))
        return ts.createSourceFile(
          name,
          text,
          version,
          true,
          typescript ? ts.ScriptKind.TS : undefined
        )
      if (!name.startsWith(libraryRoot)) return undefined
      const cached = LibraryFiles.get(name)
      if (cached) return cached
      const loaded = fallback.getSourceFile(name, version)
      if (loaded) LibraryFiles.set(name, loaded)
      return loaded
    },
    getCurrentDirectory: () => '/',
    writeFile: () => {},
  }
  const program = ts.createProgram([...files.keys()], options, host)
  const checker = program.getTypeChecker()
  const diagnostics: CodeProgramDiagnostic[] = []
  try {
    for (const parsedFile of parsed.files) {
      const file = program.getSourceFile(parsedFile.fileName)
      if (!file) continue
      const calls: Array<{
        node: ts.CallExpression
        declaration: ts.SignatureDeclaration
      }> = []
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const declaration = capabilityDeclaration(node, checker, capabilityModules)
          if (declaration) calls.push({ node, declaration })
          else {
            const problem = missingOperation(
              node,
              checker,
              catalog,
              parsed.mainFile,
              parsed.aliases
            )
            if (problem) diagnostics.push(problem)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(file)
      if (isEmpty(calls)) continue
      const reported = new Set<ts.CallExpression>()
      for (const diagnostic of program.getSemanticDiagnostics(file)) {
        if (isUndefined(diagnostic.start)) continue
        const start = diagnostic.start
        // 嵌套调用落到最里面那一个上。
        const owner = calls
          .filter(({ node }) => node.getStart(file) <= start && start < node.getEnd())
          .sort((a, b) => a.node.getWidth(file) - b.node.getWidth(file))[0]
        if (!owner || reported.has(owner.node)) continue
        if (!isArgumentProblem(diagnostic) && !literalMismatch(owner.node, diagnostic.code, start))
          continue
        const parameterless = isEmpty(owner.declaration.parameters)
        if (
          parameterless &&
          owner.node.arguments.length === 1 &&
          isEmptyInput(owner.node.arguments[0]!)
        )
          continue
        reported.add(owner.node)
        const message = ts
          .flattenDiagnosticMessageText(diagnostic.messageText, ' ')
          .replace(/[.。]\s*$/u, '')
        let scope: ts.Node | undefined = owner.declaration.parent
        while (scope && !ts.isModuleBlock(scope)) scope = scope.parent
        const overloads = checker.getTypeAtLocation(owner.node.expression).getCallSignatures()
        const declared = overloads.flatMap(({ declaration }) =>
          declaration &&
          !ts.isJSDocSignature(declaration) &&
          declaration.getSourceFile() === owner.declaration.getSourceFile()
            ? [declaration]
            : []
        )
        const detail =
          scope && declared.length === overloads.length
            ? nestedArgumentHint(
                missingNestedArgumentFields(owner.node, declared, scope.statements),
                CodeSurfaceTuning.nestedArgumentChars
              )
            : ''
        diagnostics.push(
          located(
            file,
            start,
            diagnostic.code,
            `能力调用的参数不对：${detail}${message}。${capabilityUsage(owner.declaration, checker)}`,
            parsed.mainFile
          )
        )
      }
      for (const { node, declaration } of calls) {
        if (
          reported.has(node) ||
          declaration.parameters.length !== 1 ||
          node.arguments.length !== 1
        )
          continue
        const arg = node.arguments[0]!
        if (!ts.isIdentifier(arg)) continue
        const binding = checker.getSymbolAtLocation(arg)?.valueDeclaration
        if (
          !binding ||
          !ts.isVariableDeclaration(binding) ||
          !(binding.parent.flags & ts.NodeFlags.Const) ||
          !binding.initializer ||
          !ts.isObjectLiteralExpression(binding.initializer) ||
          binding.initializer.properties.some((p) => !p.name || ts.isComputedPropertyName(p.name))
        )
          continue
        const type = checker.getTypeAtLocation(declaration.parameters[0]!)
        if (
          !(type.flags & ts.TypeFlags.Object) ||
          checker.getIndexInfosOfType(type).length ||
          !type.getProperties().length
        )
          continue
        const extra = binding.initializer.properties.find(
          (property) =>
            property.name &&
            (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
            !type.getProperty(property.name.text)
        )
        if (extra?.name)
          diagnostics.push(
            located(
              file,
              arg.getStart(file),
              2353,
              `能力调用的参数不对：未知字段 ${extra.name.getText()}。${capabilityUsage(declaration, checker)}`,
              parsed.mainFile
            )
          )
      }
    }
  } catch (error) {
    // 超长值链会让类型推断栈溢出：到了分析边界就不在执行前拦，参数仍由运行时 schema 校验。
    if (error instanceof RangeError) return []
    throw error
  }
  return diagnostics
}

/** 只拦参数本身和直接字段上的字面量，避免把变量的类型拓宽误判为错误。 */
function literalMismatch(call: ts.CallExpression, code: number, start: number) {
  if (code !== 2322 && code !== 2345) return false
  const literal = (node: ts.Expression) =>
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword
  return call.arguments.some((arg) =>
    literal(arg)
      ? arg.getStart() === start
      : ts.isObjectLiteralExpression(arg) &&
        arg.properties.every((p) => p.name && !ts.isComputedPropertyName(p.name)) &&
        arg.properties.some(
          (p) =>
            ts.isPropertyAssignment(p) &&
            literal(p.initializer) &&
            (start === p.name.getStart() || start === p.initializer.getStart())
        )
  )
}

/** 从类型符号追溯到本轮授权声明，别名和局部同名对象不会混淆。动态键仍交给运行时。 */
function missingOperation(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  catalog: ReturnType<typeof declaredModules>,
  mainFile: string,
  aliases: ReadonlyMap<string, string>
) {
  const member = call.expression
  if (
    call.questionDotToken ||
    !(ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member))
  )
    return
  const key = ts.isPropertyAccessExpression(member) ? member.name : member.argumentExpression
  const name = ts.isPropertyAccessExpression(member)
    ? member.name.text
    : ts.isStringLiteralLike(key)
      ? key.text
      : undefined
  if (!name) return
  const owner = checker
    .getTypeAtLocation(member.expression)
    .getSymbol()
    ?.declarations?.find(ts.isModuleDeclaration)
  const specifier =
    owner &&
    owner.getSourceFile().fileName === DeclarationFileName &&
    ts.isStringLiteral(owner.name)
      ? owner.name.text
      : importedNamespace(member.expression, checker)
  if (!specifier) return
  const target = aliases.get(specifier) ?? specifier
  const info = catalog.get(target)
  if (!info || info.open || info.values.has(name)) return
  const file = call.getSourceFile()
  return located(
    file,
    key.getStart(file),
    CodeSurfaceDiagnosticCodes.missingExport,
    missingExportMessage(target, name, info.listed),
    mainFile
  )
}

/** 不依赖 Promise 库类型。只跟踪不可重赋值、直接绑定到动态导入的命名空间。 */
function importedNamespace(expression: ts.Expression, checker: ts.TypeChecker) {
  if (ts.isIdentifier(expression)) {
    const binding = checker.getSymbolAtLocation(expression)?.valueDeclaration
    if (
      !binding ||
      !ts.isVariableDeclaration(binding) ||
      !(binding.parent.flags & ts.NodeFlags.Const) ||
      !binding.initializer
    )
      return
    expression = binding.initializer
  }
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression
  if (!ts.isAwaitExpression(expression)) return
  const call = expression.expression
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) return
  const target = call.arguments[0]
  return target && ts.isStringLiteralLike(target) ? target.text : undefined
}

/** 调用落到授权能力模块里声明的函数上时交回那份声明；本地函数、未授权模块与 Node 包都交回 undefined。 */
function capabilityDeclaration(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  modules: ReadonlySet<string>
): Optional<ts.SignatureDeclaration> {
  const declaration = checker.getResolvedSignature(call)?.declaration
  if (!declaration || ts.isJSDocSignature(declaration)) return undefined
  if (declaration.getSourceFile().fileName !== DeclarationFileName) return undefined
  for (let node: ts.Node | undefined = declaration.parent; node; node = node.parent)
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name))
      return modules.has(node.name.text) ? declaration : undefined
  return undefined
}

/** 只认形状类错误：个数、多余字段、缺必填字段；类型推断上的差异（字面量拓宽等）不算。 */
function isArgumentProblem(diagnostic: ts.Diagnostic): boolean {
  if (CapabilityArgumentCodes.has(diagnostic.code)) return true
  if (diagnostic.code !== 2345 || isString(diagnostic.messageText)) return false
  const chain = diagnostic.messageText.next ?? []
  return chain.some((next) => MissingPropertyCodes.has(next.code))
}

/** 无参操作的宽松写法：`{}`、`null`、`undefined`、`void 0`。 */
function isEmptyInput(argument: ts.Expression): boolean {
  if (ts.isObjectLiteralExpression(argument)) return isEmpty(argument.properties)
  if (argument.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(argument)) return true
  return ts.isIdentifier(argument) && argument.text === 'undefined'
}

/** 附在诊断后的正确写法：无参写成 `list() 不需要参数：await list()`，其余把入参类型展开成字段。 */
function capabilityUsage(declaration: ts.SignatureDeclaration, checker: ts.TypeChecker): string {
  const name = declaration.name?.getText() ?? 'call'
  if (isEmpty(declaration.parameters)) return `${name}() 不需要参数：await ${name}()`
  const parameters = declaration.parameters.map((parameter) => {
    const type = checker.getTypeAtLocation(parameter)
    const fields = type.getProperties().map((property) => {
      const optional = property.flags & ts.SymbolFlags.Optional ? '?' : ''
      const field = checker.typeToString(checker.getTypeOfSymbolAtLocation(property, parameter))
      return `${property.name}${optional}: ${field}`
    })
    const shape =
      type.isClassOrInterface() || (type.flags & ts.TypeFlags.Object && !isEmpty(fields))
        ? `{ ${fields.join('; ')} }`
        : checker.typeToString(type)
    return `${parameter.name.getText()}${parameter.questionToken ? '?' : ''}: ${shape}`
  })
  const usage = `${name}(${parameters.join(', ')})`
  return `正确写法：${usage.length > CodeSurfaceTuning.usageChars ? `${usage.slice(0, CodeSurfaceTuning.usageChars)}…` : usage}`
}

/** 追踪真实导入及不可重赋值的别名，避免把局部同名函数当成标准 output。 */
function standardOutputBinding(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  seen = new Set<ts.Symbol>()
): boolean {
  if (ts.isParenthesizedExpression(expression))
    return standardOutputBinding(expression.expression, checker, seen)
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'output') {
    const member = standardModuleOutput(expression.expression, checker)
    return !!member && standardOutputSymbol(member, checker, seen)
  }
  if (ts.isElementAccessExpression(expression)) {
    const key = expression.argumentExpression
    const member =
      ts.isStringLiteralLike(key) && key.text === 'output'
        ? standardModuleOutput(expression.expression, checker)
        : undefined
    return !!member && standardOutputSymbol(member, checker, seen)
  }
  const symbol = checker.getSymbolAtLocation(expression)
  return !!symbol && standardOutputSymbol(symbol, checker, seen)
}

/** 只认真实模块命名空间，避免把可变对象的同名属性误认成标准导出。 */
function standardModuleOutput(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  seen = new Set<ts.Symbol>()
): Optional<ts.Symbol> {
  if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression))
    return standardModuleOutput(expression.expression, checker, seen)
  if (
    ts.isCallExpression(expression) &&
    expression.expression.kind === ts.SyntaxKind.ImportKeyword
  ) {
    const specifier = expression.arguments[0]
    const module =
      specifier && ts.isStringLiteralLike(specifier) && specifier.text === 'velaros'
        ? checker.getSymbolAtLocation(specifier)
        : undefined
    return module
      ? checker.getExportsOfModule(module).find((symbol) => symbol.name === 'output')
      : undefined
  }
  if (!ts.isIdentifier(expression)) return undefined
  const symbol = checker.getSymbolAtLocation(expression)
  if (!symbol || seen.has(symbol) || seen.size >= CodeSurfaceTuning.outputProofNodes)
    return undefined
  seen.add(symbol)
  for (const declaration of symbol.declarations ?? []) {
    if (ts.isNamespaceImport(declaration)) {
      const module = checker.getAliasedSymbol(symbol)
      return checker.getExportsOfModule(module).find((member) => member.name === 'output')
    }
    if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    )
      return standardModuleOutput(declaration.initializer, checker, seen)
  }
  return undefined
}

/** 符号必须落到标准模块的 output 声明；const 解构只接受已证实的标准模块命名空间。 */
function standardOutputSymbol(
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  seen: Set<ts.Symbol>
): boolean {
  if (seen.has(symbol) || seen.size >= CodeSurfaceTuning.outputProofNodes) return false
  seen.add(symbol)
  if (symbol.flags & ts.SymbolFlags.Alias)
    return standardOutputSymbol(checker.getAliasedSymbol(symbol), checker, seen)
  for (const declaration of symbol.declarations ?? []) {
    if (declaration.getSourceFile().fileName === DeclarationFileName && symbol.name === 'output') {
      for (let parent: ts.Node | undefined = declaration.parent; parent; parent = parent.parent)
        if (
          ts.isModuleDeclaration(parent) &&
          ts.isStringLiteral(parent.name) &&
          parent.name.text === 'velaros'
        )
          return true
    }
    if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const
    )
      if (standardOutputBinding(declaration.initializer, checker, seen)) return true
    if (
      ts.isBindingElement(declaration) &&
      !declaration.dotDotDotToken &&
      !declaration.initializer &&
      ts.isObjectBindingPattern(declaration.parent)
    ) {
      const property = declaration.propertyName ?? declaration.name
      const variable = declaration.parent.parent
      if (
        (ts.isIdentifier(property) || ts.isStringLiteral(property)) &&
        property.text === 'output' &&
        ts.isVariableDeclaration(variable) &&
        variable.initializer &&
        ts.isVariableDeclarationList(variable.parent) &&
        variable.parent.flags & ts.NodeFlags.Const
      ) {
        const member = standardModuleOutput(variable.initializer, checker)
        if (member && standardOutputSymbol(member, checker, seen)) return true
      }
    }
  }
  return false
}

/** 只读调用现场的普通属性；可变 options、getter、spread 与动态键仍由运行时核对。 */
function outputDisplayKinds(expression: ts.Expression, checker: ts.TypeChecker): string[] {
  if (ts.isParenthesizedExpression(expression))
    return outputDisplayKinds(expression.expression, checker)
  if (!ts.isObjectLiteralExpression(expression)) return []
  let value: Optional<ts.Expression>
  for (const property of expression.properties) {
    if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return []
    if (
      property.name.getText() !== 'type' &&
      (!ts.isStringLiteral(property.name) || property.name.text !== 'type')
    )
      continue
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return []
    value = ts.isPropertyAssignment(property) ? property.initializer : property.name
  }
  if (!value) return []
  const leaves = outputExpressionLeaves(value, checker)
  return leaves?.every(ts.isStringLiteralLike) ? leaves.map((leaf) => leaf.text) : []
}

/** 仅凭表达式构造证明值的形状；const 可固定值身份，却不能固定其属性、数组元素或函数返回。 */
function outputExpressionLeaves(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  cache = new Map<ts.Expression, Optional<ts.Expression[]>>()
): Optional<ts.Expression[]> {
  // 共享 const 分支只分析一次；预置未知值同时阻断循环引用，不按路径指数复制叶子。
  if (cache.has(expression)) return cache.get(expression)
  if (cache.size >= CodeSurfaceTuning.outputProofNodes) return undefined
  cache.set(expression, undefined)
  const read = (): Optional<ts.Expression[]> => {
    if (ts.isParenthesizedExpression(expression))
      return outputExpressionLeaves(expression.expression, checker, cache)
    if (ts.isConditionalExpression(expression)) {
      const yes = outputExpressionLeaves(expression.whenTrue, checker, cache)
      const no = outputExpressionLeaves(expression.whenFalse, checker, cache)
      return yes && no ? [...new Set([...yes, ...no])] : undefined
    }
    if (ts.isIdentifier(expression)) {
      const symbol = checker.getSymbolAtLocation(expression)
      if (!symbol) return undefined
      const declaration = symbol.valueDeclaration
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        !declaration.type &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer &&
        ts.isVariableDeclarationList(declaration.parent) &&
        declaration.parent.flags & ts.NodeFlags.Const
      )
        return outputExpressionLeaves(declaration.initializer, checker, cache)
      return undefined
    }
    if (
      ts.isObjectLiteralExpression(expression) ||
      ts.isArrayLiteralExpression(expression) ||
      ts.isStringLiteralLike(expression) ||
      ts.isTemplateExpression(expression) ||
      ts.isNumericLiteral(expression) ||
      ts.isBigIntLiteral(expression) ||
      ts.isRegularExpressionLiteral(expression) ||
      ts.isArrowFunction(expression) ||
      ts.isFunctionExpression(expression) ||
      ts.isClassExpression(expression) ||
      [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(
        expression.kind
      )
    )
      return [expression]
    return undefined
  }
  const leaves = read()
  cache.set(expression, leaves)
  return leaves
}

/**
 * 程序连同它 import 到的库里的脚本，各解析一遍；顺手核对每个 import，和 ES 模块链接时一样在执行之前报：
 * 能力模块要在这一轮的声明里、要的名字它得有；相对路径按隔离里的同一套规矩落到库里一份存在的脚本上。
 * 预检静态 import、re-export 与字面量 import()；Node 保留动态求值时机。missing 是落不到的能力模块的命名空间。
 */
function readProgramFiles(
  input: {
    source: string
    declarations: string
    path?: string
    modules?: Readonly<Record<string, string>>
    nativeImports?: boolean
  },
  typescript: boolean
): {
  mainFile: string
  files: ts.SourceFile[]
  problems: Array<{
    file: ts.SourceFile
    node: ts.Node
    code: number
    message: string
    repair?: Parameters<typeof importCallUsage>[0]
  }>
  missing: string[]
  aliases: Map<string, string>
  systemDirectory: boolean
} {
  const declared = declaredModules(input.declarations)
  const systemDirectory = declared.get('velaros:system')?.values.has('modules') ?? false
  const modules = input.modules ?? {}
  const mainFile = checkedProgramFile(input.path, typescript)
  const files: ts.SourceFile[] = []
  const problems: ReturnType<typeof readProgramFiles>['problems'] = []
  const missing: string[] = []
  const aliases = new Map<string, string>()
  const unresolved = (
    file: ts.SourceFile,
    node: ts.Node,
    message: string,
    repair?: Parameters<typeof importCallUsage>[0]
  ): void => {
    problems.push({
      file,
      node,
      code: CodeSurfaceDiagnosticCodes.unresolvedModule,
      message,
      repair,
    })
  }
  const seen = new Set(isUndefined(input.path) ? [] : [input.path])
  const pending = [{ path: input.path, file: parseScript(mainFile, input.source) }]
  for (let next = pending.shift(); next; next = pending.shift()) {
    const { path, file } = next
    files.push(file)
    for (const { node: statement, specifier } of readModuleReferences(file)) {
      if (
        (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(statement) && statement.isTypeOnly)
      )
        continue
      if (!isRelativeSpecifier(specifier.text)) {
        const names = ts.isCallExpression(statement) ? [] : importedNames(statement)
        const target = input.nativeImports
          ? normalizeNodeCapabilityImport(specifier.text)
          : specifier.text
        const namespace = readCapabilityNamespace(target)
        const candidates = [specifier.text, target]
        if (input.nativeImports && !isNull(namespace) && !namespace.includes(':'))
          candidates.push(namespace)
        const resolved = candidates.find((candidate) => declared.has(candidate)) ?? target
        const module = declared.get(resolved)
        if (module) {
          if (resolved !== specifier.text) aliases.set(specifier.text, resolved)
          for (const [node, name] of names) {
            if (module.open || (input.nativeImports ? module.values : module.names).has(name))
              continue
            const typeOnly = module.names.has(name) && !module.values.has(name)
            let repair: Optional<Parameters<typeof importCallUsage>[0]>
            if (input.nativeImports && !typeOnly) {
              if (ts.isImportSpecifier(node))
                repair = nativeImportCorrection(declared, target, name, node.name)
              else if (name === 'default' && ts.isIdentifier(node))
                repair = { binding: node, module: target, surface: module }
            }
            problems.push({
              file,
              node,
              code: CodeSurfaceDiagnosticCodes.missingExport,
              repair,
              message: typeOnly
                ? `'${specifier.text}' 中的 ${name} 只用于类型。可用的具名值导出：${module.listed.join('、')}。`
                : missingExportMessage(
                    target,
                    name,
                    module.listed,
                    ts.isIdentifier(node) ? node.text : undefined,
                    repair?.advice
                  ),
            })
          }
          continue
        }
        if (
          input.nativeImports &&
          (!specifier.text.includes(':') ||
            /^(?:node|file|data):/u.test(specifier.text) ||
            specifier.text.startsWith(NodeRuntimePackagePrefix))
        )
          continue
        let message = unresolvedMessage(specifier.text, null)
        let repair: Optional<Parameters<typeof importCallUsage>[0]>
        if (input.nativeImports) {
          const name = names.find(([, name]) => name !== 'default')?.[1]
          const [node] = names.length === 1 ? names[0]! : []
          repair =
            name && node && ts.isImportSpecifier(node)
              ? nativeImportCorrection(declared, target, name, node.name)
              : undefined
          const lookup = name
            ? `modules.search({query: ${JSON.stringify(name)}})`
            : 'modules.list()'
          const direction = systemDirectory
            ? `从 'velaros:system' 导入 modules，用 ${lookup} 核对真实模块名。`
            : '核对 VELAROS_HOST_DIR/index.json 中的已授权模块。'
          message = `找不到模块 '${specifier.text}'。${repair?.advice ?? direction}`
        }
        unresolved(file, specifier, message, repair)
        if (isNotNull(namespace) && !missing.includes(namespace)) missing.push(namespace)
        continue
      }
      const target = resolveLibraryImport(path, specifier.text)
      if (isNull(target) || (target !== input.path && !Object.hasOwn(modules, target))) {
        if (input.nativeImports) continue
        unresolved(file, specifier, unresolvedMessage(specifier.text, target))
        continue
      }
      if (seen.has(target)) continue
      seen.add(target)
      pending.push({
        path: target,
        file: parseScript(`${LibraryRoot}/${target}`, modules[target] ?? ''),
      })
    }
  }
  return { mainFile, files, problems, missing, aliases, systemDirectory }
}

/** 从本轮声明选择唯一的公开导入写法，保留调用方绑定及真实系统成员。 */
function nativeImportCorrection(
  modules: ReturnType<typeof declaredModules>,
  from: string,
  name: string,
  binding: ts.Identifier
): Optional<Parameters<typeof importCallUsage>[0]> {
  if (name === 'default' || !/^[a-zA-Z_$][\w$]*$/u.test(name)) return undefined
  const backing = new Set([...modules.values()].flatMap((info) => [...info.namespaces.values()]))
  const scoped: Array<Parameters<typeof importCallUsage>[0]> = []
  const candidates: typeof scoped = []
  const memberName = readCapabilityNamespace(from)
  const local = binding.text
  const alias = local === name ? name : `${name} as ${local}`
  for (const [specifier, info] of modules) {
    if (backing.has(specifier)) continue
    if (specifier !== from && info.values.has(name)) {
      const namespace = info.namespaces.get(name)
      candidates.push({
        binding,
        module: specifier,
        surface: namespace ? modules.get(namespace) : info,
        member: namespace ? name : undefined,
        operation: namespace ? undefined : name,
        advice: `用 import { ${alias} } from ${JSON.stringify(specifier)}。`,
      })
    }
    if (readCapabilityNamespace(specifier) === name && !info.values.has(name))
      candidates.push({
        binding,
        module: specifier,
        surface: info,
        advice: `用 import * as ${local} from ${JSON.stringify(specifier)}。`,
      })
    if (memberName) {
      const target = modules.get(info.namespaces.get(memberName) ?? '')
      if (target?.values.has(name))
        scoped.push({
          binding,
          module: specifier,
          surface: target,
          member: memberName,
          operation: name,
          advice: `用 import { ${memberName} } from ${JSON.stringify(specifier)}，再调用 ${memberName}.${name}。`,
        })
    }
  }
  const options = isEmpty(scoped) ? candidates : scoped
  return options.length === 1 ? options[0] : undefined
}

/** 用静态绑定找到调用，只从纠错指向的声明提取参数形状。 */
function importCallUsage(
  repair: {
    binding: ts.Identifier
    module: string
    surface?: { source: ts.SourceFile; body: readonly ts.Statement[] }
    member?: string
    operation?: string
    advice?: string
  },
  file: ts.SourceFile,
  checker: ts.TypeChecker,
  messageChars: number,
  systemDirectory: boolean
): string {
  const budget = Math.min(
    CodeSurfaceTuning.usageChars,
    CodeSurfaceTuning.diagnosticMessageChars - messageChars
  )
  const { binding, operation, member, surface } = repair
  if (!surface || budget <= 0) return ''
  const symbol = checker.getSymbolAtLocation(binding)
  if (!symbol) return ''
  const unwrap = (expression: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression
    return expression
  }
  const called = new Map<string, ts.CallExpression>()
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      if (operation) {
        if (ts.isIdentifier(callee) && checker.getSymbolAtLocation(callee) === symbol)
          called.set(operation, called.get(operation) ?? node)
      } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const receiver = unwrap(callee.expression)
        if (ts.isIdentifier(receiver) && checker.getSymbolAtLocation(receiver) === symbol) {
          const name = ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : ts.isStringLiteralLike(callee.argumentExpression)
              ? callee.argumentExpression.text
              : undefined
          if (name !== undefined && !called.has(name)) called.set(name, node)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (!called.size) return ''
  const exports = new Set<string>()
  const signatures: Array<{
    operation: string
    name: string
    declaration: ts.SignatureDeclaration
  }> = []
  const add = (name: string, declaration: ts.SignatureDeclaration): void => {
    if (!called.has(name)) return
    exports.add(member ? `${member}.${name}` : name)
    signatures.push({
      operation: name,
      name: operation ? (member ? `${member}.${name}` : binding.text) : `${binding.text}.${name}`,
      declaration,
    })
  }
  for (const statement of surface.body) {
    if (ts.isFunctionDeclaration(statement) && statement.name) add(statement.name.text, statement)
    if (ts.isVariableStatement(statement))
      for (const { name, type } of statement.declarationList.declarations)
        if (ts.isIdentifier(name) && type && ts.isFunctionTypeNode(type)) add(name.text, type)
  }
  if (isEmpty(signatures)) return ''
  const detail = nestedArgumentHint(
    [...called].flatMap(([name, call]) =>
      missingNestedArgumentFields(
        call,
        signatures
          .filter((signature) => signature.operation === name)
          .map((signature) => signature.declaration),
        surface.body
      )
    ),
    budget
  )
  const remaining = budget - detail.length
  const render = (expand: boolean): string => {
    const formatted = signatures.map(({ name, declaration }) => {
      const generics = declaration.typeParameters?.map((type) => type.getText(surface.source))
      const head = isUndefined(generics) ? name : `${name}<${generics.join(', ')}>`
      const args = declaration.parameters.map((parameter) =>
        importParameterText(parameter, surface, expand)
      )
      return `${head}(${args.join(', ')})`
    })
    return ` 调用签名：${formatted.join('；')}。`
  }
  const expanded = render(true)
  if (expanded.length <= remaining) return detail + expanded
  const lookup = systemDirectory
    ? ` 按需读取 modules.describe(${JSON.stringify({ module: repair.module, exports: [...exports] })})。`
    : ' 按需核对 VELAROS_HOST_DIR/index.json 中的已授权合同。'
  const compact = render(false)
  if (compact.length + lookup.length <= remaining) return detail + compact + lookup
  if (compact.length <= remaining) return detail + compact
  return lookup.length <= remaining ? detail + lookup : detail
}

/** 展开同一份声明里简单的一层对象入参；复杂、继承或合并类型保留原有名称。 */
function importParameterText(
  parameter: ts.ParameterDeclaration,
  { source, body }: { source: ts.SourceFile; body: readonly ts.Statement[] },
  expand: boolean
): string {
  const type = parameter.type
  if (!expand || !type || !ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName))
    return parameter.getText(source)
  const name = type.typeName.text
  const definitions = body.filter(
    (entry): entry is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
      (ts.isInterfaceDeclaration(entry) || ts.isTypeAliasDeclaration(entry)) &&
      entry.name.text === name
  )
  const definition = definitions.length === 1 ? definitions[0] : undefined
  let members
  if (definition && !definition.typeParameters && !type.typeArguments) {
    if (ts.isInterfaceDeclaration(definition) && !definition.heritageClauses)
      members = definition.members
    else if (ts.isTypeAliasDeclaration(definition) && ts.isTypeLiteralNode(definition.type))
      members = definition.type.members
  }
  if (!members || !members.every(ts.isPropertySignature)) return parameter.getText(source)
  const head = parameter
    .getText(source)
    .slice(0, type.getStart(source) - parameter.getStart(source))
  const fields = members.map((field) => field.getText(source).replace(/[;,]$/u, ''))
  return `${head}{ ${fields.join('; ')} }`
}

/** import 或 re-export 从模块里要了哪些名字，连同写在哪；默认导入要的是 default，`* as` 什么都不要。 */
function importedNames(
  statement: ts.ImportDeclaration | ts.ExportDeclaration
): Array<[ts.Node, string]> {
  if (ts.isExportDeclaration(statement))
    return statement.exportClause && ts.isNamedExports(statement.exportClause)
      ? statement.exportClause.elements
          .filter((element) => !element.isTypeOnly)
          .map((element) => [element, (element.propertyName ?? element.name).text])
      : []
  const clause = statement.importClause
  const names: Array<[ts.Node, string]> = clause?.name ? [[clause.name, 'default']] : []
  if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
    for (const element of clause.namedBindings.elements)
      if (!element.isTypeOnly) names.push([element, (element.propertyName ?? element.name).text])
  return names
}

/** 一条声明语句声明了哪些名字。 */
function declaredNamesOf(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.flatMap((declaration) =>
      ts.isIdentifier(declaration.name) ? [declaration.name.text] : []
    )
  if (
    (ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement)) &&
    statement.name &&
    ts.isIdentifier(statement.name)
  )
    return [statement.name.text]
  return []
}

/** 解析一份脚本；后缀是 .ts 时按 TypeScript 解析（手滑那条路）。 */
function parseScript(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    text,
    ProgramTarget,
    true,
    fileName.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  )
}

/** import 落不到时说给模型的那句：相对路径说落到了库里哪儿，别的说这一轮能 import 什么。 */
function unresolvedMessage(specifier: string, target: Nullable<string>): string {
  if (isRelativeSpecifier(specifier))
    return isNull(target)
      ? `找不到模块 '${specifier}'：库里的脚本路径要落在库根之内、以 .js 结尾。`
      : `找不到模块 '${specifier}'：库里没有 ${target}。`
  return isNull(readCapabilityNamespace(specifier))
    ? `找不到模块 '${specifier}'：脚本只能 import velaros 的能力模块和库里的脚本（./ 或 ../ 开头）。`
    : `找不到模块 '${specifier}'：这一轮没有这个能力模块。`
}

/** 模块在、名字不在时说给模型的那句：连同它实际导出了什么。 */
function missingExportMessage(
  specifier: string,
  name: string,
  listed: readonly string[],
  local = 'api',
  correction?: string
): string {
  if (name === 'default')
    return `'${specifier}' 没有默认导出。用 import * as ${local} from '${specifier}'，或按需导入具名成员${listed.length ? ` ${listed.join('、')}` : ''}。`
  if (correction) return `'${specifier}' 没有导出 ${name}。${correction}`
  const catalog =
    specifier.startsWith('velaros:') && ['help', 'describe', 'list', 'search'].includes(name)
      ? ' 查询能力请从 velaros:system 导入 modules，再调用 modules.search({query}) 或 modules.describe({module,exports})。'
      : ''
  return listed.length === 0
    ? `'${specifier}' 没有导出 ${name}。${catalog}`
    : `'${specifier}' 没有导出 ${name}；它导出 ${listed.join('、')}。${catalog}`
}

/**
 * 把一条 TS 诊断换算成模型面的形状。
 *
 * **程序不包装**（它本来就是个模块），所以编译器给的 0 基行号要加一才是模型写的那一行。
 */
function toDiagnostic(diagnostic: ts.Diagnostic, mainFile: string): CodeProgramDiagnostic {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
  const file = diagnostic.file
  if (!file || isUndefined(diagnostic.start))
    return { line: 1, column: 1, code: diagnostic.code, message }
  return located(file, diagnostic.start, diagnostic.code, message, mainFile)
}

/** 落在某份脚本某个位置上的一条诊断：行列号从 1 起，带上那一行的代码帧；不在交上来的这份上时带上它在库里的路径。 */
function located(
  file: ts.SourceFile,
  start: number,
  code: number,
  message: string,
  mainFile: string
): CodeProgramDiagnostic {
  const { line, character } = file.getLineAndCharacterOfPosition(start)
  const shaped: CodeProgramDiagnostic = {
    line: line + 1,
    column: character + 1,
    code,
    message,
    frame: renderDiagnosticFrame(file, line + 1, character + 1),
  }
  if (file.fileName !== mainFile) shaped.file = file.fileName.slice(LibraryRoot.length + 1)
  return shaped
}
