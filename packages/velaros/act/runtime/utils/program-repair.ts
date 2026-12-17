import ts from 'typescript'

import { isEmpty, isUndefined } from '@velaros-ai/core'
import { CodeSurfaceLimits } from '@velaros-ai/script'
import type {
  CodeProgramDiagnostic,
  CodeProgramRequest,
  KernelScriptSessionApi,
} from '@velaros-ai/script'

import { checkModelProgram, devProjectNames } from './program-checks.js'

/** 长行按出错列居中，保留唯一定位所需上下文，不让行首吃掉整段反馈。 */
export function diagnosticContext(
  source: string,
  item: CodeProgramDiagnostic
): CodeProgramDiagnostic {
  const shell =
    !item.file &&
    [1109, 1206, 1005].includes(item.code) &&
    /\$\{[a-zA-Z_]\w*\[(?:@|\*)\]\}/u.test(source)
  const message = shell
    ? `疑似 Shell 展开式被 JS 模板解释；请将内层原文放进 blobs.script（import {blobs} from 'velaros:program'），参数另走 argv。 ${item.message}`
    : item.message
  const diagnostic = { ...item, message: message.slice(0, 500) }
  if (item.file || (item.frame && item.frame.length <= 240)) return diagnostic
  const text = source.split(/\r\n|[\r\n\u2028\u2029]/u, item.line)[item.line - 1]
  if (isUndefined(text)) return diagnostic
  const start = Math.max(0, item.column - 61)
  const prefix = `${item.line} | ${start ? '…' : ''}`
  const snippet = text.slice(start, start + 120)
  const caret = prefix.length + Math.min(snippet.length, Math.max(0, item.column - 1 - start))
  return {
    ...diagnostic,
    frame: `${prefix}${snippet}${text.length > start + 120 ? '…' : ''}\n${' '.repeat(caret)}^`,
  }
}

/** 自动采用只允许输出字面数据，不允许调用、插值、计算属性、展开或访问器。 */
function dataOnly(node: ts.Expression): boolean {
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(dataOnly)
  if (ts.isObjectLiteralExpression(node))
    return node.properties.every(
      (property) =>
        ts.isPropertyAssignment(property) &&
        !ts.isComputedPropertyName(property.name) &&
        dataOnly(property.initializer)
    )
  return (
    ts.isNumericLiteral(node) ||
    ts.isStringLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
      node.kind
    )
  )
}

/** 不是靠禁用几个危险的 API 判断安全；只接受独立、无其他语句的字面量日志。 */
function safeLog(file: ts.SourceFile): boolean {
  const [statement] = file.statements
  if (file.statements.length !== 1 || !ts.isExpressionStatement(statement)) return false
  const call = statement.expression
  return (
    ts.isCallExpression(call) &&
    call.expression.getText(file) === 'console.log' &&
    call.arguments.length === 1 &&
    dataOnly(call.arguments[0])
  )
}

/** 只在确定来自 project-tools.js 的顶层 edit 调用里定位缺少 newText 的末项；只建议、不代写。 */
function missingEditKeys(file: ts.SourceFile): number[] {
  const names = devProjectNames(file)
  const offsets: number[] = []
  for (const statement of file.statements) {
    const value = ts.isExpressionStatement(statement)
      ? statement.expression
      : ts.isVariableStatement(statement)
        ? statement.declarationList.declarations[0]?.initializer
        : undefined
    const call = value && ts.isAwaitExpression(value) ? value.expression : value
    if (
      !call ||
      !ts.isCallExpression(call) ||
      !names.has(call.expression.getText(file)) ||
      call.arguments.length !== 1
    )
      continue
    const arg = call.arguments[0]
    for (const item of ts.isArrayLiteralExpression(arg) ? arg.elements : [arg]) {
      if (!ts.isObjectLiteralExpression(item) || item.properties.length !== 3) continue
      const [path, old, dangling] = item.properties
      if (
        ts.isPropertyAssignment(path) &&
        path.name.getText(file) === 'path' &&
        ts.isPropertyAssignment(old) &&
        old.name.getText(file) === 'oldText' &&
        ts.isPropertyAssignment(dangling) &&
        ts.isStringLiteral(dangling.name) &&
        !dangling.initializer.getWidth(file)
      )
        offsets.push(dangling.name.getStart(file))
    }
  }
  return offsets
}

/** 只在解析器报错点附近生成单标点候选；不闭合代码块，不猜嵌套实参归属。 */
function candidates(file: ts.SourceFile, diagnostics: readonly CodeProgramDiagnostic[]) {
  const source = file.text
  // Bash ${array[@]} 在 JS 模板中不是表达式。仅在确实命中模板插值时给出转义建议，不自动采用。
  if (diagnostics.every((item) => [1109, 1206].includes(item.code))) {
    const { line, column } = diagnostics[0]
    const at = file.getLineStarts()[line - 1] + column - 1
    const head = source.lastIndexOf('${', at)
    if (head < 0 || at - head > 80 || !/^\$\{[a-zA-Z_]\w*\[(?:@|\*)\]\}/u.test(source.slice(head)))
      return []
    const span = (node: ts.Node): boolean => {
      if (ts.isTaggedTemplateExpression(node)) return false
      return (
        (ts.isTemplateSpan(node) && node.pos === head + 2) ||
        Boolean(ts.forEachChild(node, spanMatch))
      )
    }
    const spanMatch = (node: ts.Node): true | undefined => (span(node) ? true : undefined)
    return span(file) ? [[{ start: head, remove: '', insert: '\\' }]] : []
  }
  if (diagnostics.every((item) => item.code === 1005 && item.message.includes("':'"))) {
    const keys = missingEditKeys(file)
    return keys.length === diagnostics.length
      ? [keys.map((start) => ({ start, remove: '', insert: 'newText:' }))]
      : []
  }
  if (diagnostics.length !== 1) return []
  const [{ code, line, column, message }] = diagnostics
  const start = file.getLineStarts()[line - 1] + column - 1
  const token = source[start]
  const choices = []
  if ((code === 1128 || code === 1005) && token && ')]}'.includes(token))
    choices.push([{ start, remove: token, insert: '' }])
  if (code === 1005 && message.includes("','")) {
    if (token === '}') choices.push([{ start, remove: '', insert: ')' }])
    else if (token && /[\s]/u.test(source[start - 1]) && /[\d'"a-zA-Z]/u.test(token))
      choices.push([{ start, remove: '', insert: ',' }])
  }
  if (
    code === 1005 &&
    message.includes("')'") &&
    start === source.length &&
    file.statements.length === 1 &&
    ts.isExpressionStatement(file.statements[0]) &&
    ts.isCallExpression(file.statements[0].expression) &&
    file.statements[0].expression.arguments.every(dataOnly)
  )
    choices.push([{ start, remove: '', insert: ')' }])
  return choices
}

/** 位置只用于本地定位；交回给模型的短片段必须在原文中唯一，且能被同一 edits 机制应用。 */
function uniqueEdit(text: string, start: number, remove: string, insert: string) {
  const left = Math.max(0, start - 22)
  const oldText = text.slice(left, start + remove.length + 12)
  if (!oldText || text.indexOf(oldText) !== left || text.lastIndexOf(oldText) !== left)
    return undefined
  return {
    oldText,
    newText: text.slice(left, start) + insert + oldText.slice(start - left + remove.length),
  }
}

/** 没有执行路径。一次候选轮，先过真实编辑与完整校验；多解、库脚本和截断诊断不修。 */
export function proposeRepair(
  program: CodeProgramRequest,
  diagnostics: readonly CodeProgramDiagnostic[],
  script: Pick<KernelScriptSessionApi, 'check' | 'edit'>
) {
  if (
    program.modules ||
    program.path ||
    isEmpty(diagnostics) ||
    diagnostics.length > 3 ||
    diagnostics.some((item) => item.file || ![1005, 1128, 1109, 1206].includes(item.code))
  )
    return undefined
  const file = ts.createSourceFile(
    'program.js',
    program.source,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS
  )
  const valid = []
  for (const changes of candidates(file, diagnostics)) {
    const edits = changes.map(({ start, remove, insert }) =>
      uniqueEdit(program.source, start, remove, insert)
    )
    if (edits.some(isUndefined)) continue
    const patch = edits.filter((item) => !isUndefined(item))
    const edited = script.edit(program, patch)
    if (
      !edited.ok ||
      !edited.changed ||
      edited.program.source.length > CodeSurfaceLimits.sourceChars
    )
      continue
    const check = script.check(edited.program)
    if (!check.ok || check.wroteTypeScript || checkModelProgram(edited.program)) continue
    const fixed = ts.createSourceFile(
      'program.js',
      edited.program.source,
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.JS
    )
    const change = changes[0]
    const point = file.getLineAndCharacterOfPosition(change.start)
    valid.push({
      program: edited.program,
      check,
      edits: patch,
      automatic: changes.length === 1 && ['', ',', ')'].includes(change.insert) && safeLog(fixed),
      detail: {
        line: point.line + 1,
        column: point.character + 1,
        removed: change.remove,
        inserted: change.insert,
      },
    })
  }
  return valid.length === 1 ? valid[0] : undefined
}
