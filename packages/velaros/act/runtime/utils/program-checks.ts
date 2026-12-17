import ts from 'typescript'

import { isPlainObject, isString, isNull, isArray } from '@velaros-ai/core'
import type { CodeProgramDiagnostic, CodeProgramRequest } from '@velaros-ai/script'

/** 只识别具名导入和直接 const 绑定，不推断别名链、动态接收者或函数体内的遮蔽。 */
function imports(file: ts.SourceFile, module: string, member: string) {
  const names = new Set<string>()
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== module
    )
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings))
      for (const binding of bindings.elements)
        if ((binding.propertyName ?? binding.name).text === member) names.add(binding.name.text)
  }
  return names
}

/** 绑定到标准开发工具的 edit 调用名，不按任意对象的同名方法匹配。 */
export function devProjectNames(file: ts.SourceFile) {
  const factories = imports(file, './scripts/project-tools.js', 'project')
  const names = imports(file, './scripts/project-tools.js', 'edit')
  for (const statement of file.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(name) &&
        initializer &&
        ts.isCallExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        factories.has(initializer.expression.text)
      )
        names.add(`${name.text}.edit`)
    }
  }
  return names
}

/** 对约定的 JSON 批次执行必要条件检查。实际路径、内容和权限仍由项目事务核验。 */
function invalidBatch(data: unknown) {
  // 单项也是合法 DevChange；不能因为变量名是复数就要求数组。
  const batch = isArray(data) ? data : [data]
  if (!batch.length) return 'input.edits 需要非空数组'
  for (const [index, item] of batch.entries()) {
    const where = `input.edits[${index}]`
    if (!isPlainObject(item) || !isString(item.path) || !item.path.trim())
      return `${where}: 需要 path`
    if ('oldText' in item || 'newText' in item) {
      if (
        !isString(item.oldText) ||
        !item.oldText ||
        !isString(item.newText) ||
        'before' in item ||
        'after' in item
      )
        return `${where}: 需要 {path,oldText,newText}`
    } else if (
      !(isString(item.before) || isNull(item.before)) ||
      !(isString(item.after) || isNull(item.after))
    )
      return `${where}: 需要 {path,before,after}`
  }
  return undefined
}

/** 仅为顶层 await 名称调用做词法绑定，不加载磁盘声明、依赖或执行模块。 */
function bindings(file: ts.SourceFile) {
  const program = ts.createProgram(
    [file.fileName],
    { allowJs: true, noLib: true, noResolve: true, noEmit: true },
    {
      getSourceFile: (key) => (key === file.fileName ? file : undefined),
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (key) => key,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      fileExists: (key) => key === file.fileName,
      readFile: (key) => (key === file.fileName ? file.text : undefined),
    }
  )
  return program.getTypeChecker()
}

/** Shell 数组下标也可能是合法 JS。仅拦截未绑定的典型 Bash 内置数组，保留真实 JS 插值、转义和标签模板。 */
function shellConflict(
  file: ts.SourceFile,
  bound: (identifier: ts.Identifier) => boolean
): Optional<CodeProgramDiagnostic> {
  function visit(node: ts.Node): Optional<CodeProgramDiagnostic> {
    if (ts.isTaggedTemplateExpression(node)) return undefined
    if (ts.isTemplateSpan(node)) {
      const value = node.expression
      if (
        ts.isElementAccessExpression(value) &&
        ts.isIdentifier(value.expression) &&
        ['PIPESTATUS', 'BASH_SOURCE', 'BASH_REMATCH'].includes(value.expression.text) &&
        ts.isNumericLiteral(value.argumentExpression) &&
        !bound(value.expression)
      ) {
        const point = file.getLineAndCharacterOfPosition(value.getStart(file))
        return {
          code: 2304,
          line: point.line + 1,
          column: point.character + 1,
          message: `JS 模板中的 ${value.expression.text} 没有绑定；Shell 源码请用 velaros:program 的 blobs.script 原样传递，另传参数。`,
        }
      }
    }
    return ts.forEachChild(node, visit)
  }
  return visit(file)
}

/** 只处理顶层必然错误；不对未知全局、动态 JS 或可选分支做全量类型检查。 */
export function checkModelProgram(program: CodeProgramRequest): Optional<CodeProgramDiagnostic> {
  const { source, input } = program
  if (
    !source.includes('${') &&
    !source.includes('project-tools.js') &&
    !source.includes('velaros:program') &&
    !/\bawait\s+[$\w]+\s*\(/u.test(source) &&
    !/[\d'"]\s*\(/u.test(source)
  )
    return undefined
  const file = ts.createSourceFile(
    'program.js',
    source,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS
  )
  let checker: Optional<ts.TypeChecker>
  const bound = (name: ts.Identifier) =>
    Boolean((checker ??= bindings(file)).getSymbolAtLocation(name))
  if (source.includes('${')) {
    const conflict = shellConflict(file, bound)
    if (conflict) return conflict
  }
  const edit = devProjectNames(file)
  const inputs = imports(file, 'velaros:program', 'input')
  const blobs = imports(file, 'velaros:program', 'blobs')
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) continue
    const value = ts.isExpressionStatement(statement)
      ? statement.expression
      : ts.isVariableStatement(statement)
        ? statement.declarationList.declarations[0]?.initializer
        : undefined
    const expr = value && ts.isAwaitExpression(value) ? value.expression : value
    if (!value || !expr) continue
    const issue = (node: ts.Node, message: string): CodeProgramDiagnostic => {
      const point = file.getLineAndCharacterOfPosition(node.getStart(file))
      return { line: point.line + 1, column: point.character + 1, code: 2345, message }
    }
    if (!ts.isCallExpression(expr)) continue
    const callee = expr.expression
    if (
      ts.isAwaitExpression(value) &&
      ts.isIdentifier(callee) &&
      !ts.isOptionalChain(expr) &&
      !Object.hasOwn(globalThis, callee.text) &&
      !['require', 'arguments'].includes(callee.text) &&
      !source.includes('globalThis') &&
      !source.includes('global.') &&
      !bound(callee)
    )
      return { ...issue(callee, `找不到调用名称： ${callee.text}`), code: 2304 }
    if (ts.isStringLiteral(callee) || ts.isNumericLiteral(callee))
      return issue(callee, '字面量不能当作函数调用')
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isPropertyAccessExpression(callee.expression) &&
      ts.isIdentifier(callee.expression.expression) &&
      blobs.has(callee.expression.expression.text) &&
      !Object.hasOwn(program.blobs ?? {}, callee.expression.name.text) &&
      !ts.isOptionalChain(callee) &&
      !ts.isOptionalChain(expr)
    )
      return issue(callee, `缺少原文绑定： ${callee.expression.name.text}`)
    const arg = expr.arguments[0]
    if (
      !edit.has(callee.getText(file)) ||
      !arg ||
      !ts.isPropertyAccessExpression(arg) ||
      !ts.isIdentifier(arg.expression) ||
      !inputs.has(arg.expression.text) ||
      arg.name.text !== 'edits'
    )
      continue
    const message = invalidBatch(isPlainObject(input) ? input.edits : undefined)
    if (message) return issue(arg, message)
  }
  return undefined
}
