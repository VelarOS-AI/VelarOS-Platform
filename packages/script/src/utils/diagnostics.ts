import ts from 'typescript'

import { CodeSurfaceLimits } from '../contract/constants.js'

import { CodeSurfaceTuning } from './tuning.js'

/** 仅在真实 TypeError 后补充同一源码行的开发工具返回形状，不改变程序、异常码或执行结果。 */
export function explainDevFailure(source: string, message: string, line: unknown): string {
  if (
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !source.includes('project-tools.js') ||
    !/is not a function|is not iterable|must be of type string/u.test(message)
  )
    return message
  const file = ts.createSourceFile(
    'program.js',
    source,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS
  )
  const methods = new Set<string>()
  const owners = new Set<string>()
  const factories = new Set<string>()
  const values = new Set<string>()
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.endsWith('project-tools.js')
    )
      continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) owners.add(bindings.name.text)
    if (bindings && ts.isNamedImports(bindings))
      for (const item of bindings.elements) {
        const key = (item.propertyName ?? item.name).text
        if (key === 'project') factories.add(item.name.text)
        if (['ls', 'lines', 'read'].includes(key)) methods.add(item.name.text)
      }
  }
  function reads(node: ts.Node): boolean {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node))
      return reads(node.expression)
    if (!ts.isCallExpression(node)) return false
    const fn = node.expression
    if (ts.isIdentifier(fn)) return methods.has(fn.text)
    return (
      ts.isPropertyAccessExpression(fn) &&
      ts.isIdentifier(fn.expression) &&
      owners.has(fn.expression.text) &&
      ['ls', 'lines', 'read'].includes(fn.name.text)
    )
  }
  for (const statement of file.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!initializer || !ts.isIdentifier(name)) continue
      if (
        ts.isCallExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        factories.has(initializer.expression.text)
      )
        owners.add(name.text)
      if (reads(initializer)) values.add(name.text)
    }
  }
  const target = line - 1
  function matches(node: ts.Node): boolean {
    if (
      file.getLineAndCharacterOfPosition(node.end).line < target ||
      file.getLineAndCharacterOfPosition(node.getStart(file)).line > target
    )
      return false
    if (
      ts.isPropertyAccessExpression(node) &&
      [
        'slice',
        'split',
        'trim',
        'indexOf',
        'includes',
        'match',
        'replace',
        'map',
        'filter',
      ].includes(node.name.text)
    ) {
      const value = node.expression
      if (reads(value) || (ts.isIdentifier(value) && values.has(value.text))) return true
    }
    return Boolean(ts.forEachChild(node, (child) => (matches(child) ? true : undefined)))
  }
  if (!matches(file)) return message
  return (
    message +
    '；project-tools.js 的 read/lines/ls 返回 {text,truncated}。请先 await，再对 .text 调用字符串方法；编辑前核对 truncated。'
  ).slice(0, CodeSurfaceLimits.failureChars)
}

/** 为检查器的结构化诊断生成有界源码行与列定位。 */
export function renderDiagnosticFrame(file: ts.SourceFile, line: number, column: number): string {
  // 复用诊断位置已经建立的行索引，只读这一行；CRLF 需要去掉两个字符。
  const source = file.text
  const starts = file.getLineStarts()
  const start = starts[line - 1] ?? source.length
  const next = starts[line]
  const end =
    next === undefined
      ? source.length
      : next - (source[next - 1] === '\n' && source[next - 2] === '\r' ? 2 : 1)
  const limit = start + CodeSurfaceTuning.frameLineChars
  const text = end > limit ? `${source.slice(start, limit)}…` : source.slice(start, end)
  const gutter = String(line)
  const caret = Math.max(0, Math.min(column - 1, text.length))
  return `${gutter} | ${text}\n${' '.repeat(gutter.length)} | ${' '.repeat(caret)}^`
}
