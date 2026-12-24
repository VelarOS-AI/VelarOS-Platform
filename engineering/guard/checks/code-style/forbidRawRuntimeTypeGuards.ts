import ts from 'typescript'

import { defineCheck } from '../../core/defineCheck.js'
import { planNamedImportInSource } from '../../utils/ensureNamedImport.js'

import { fixReplaceSpan, type HelperImportSources, readHelperImportSources } from './_fix.js'
import {
  collectCodeStyleFiles,
  getCachedSourceFile,
  lineOf,
  snippetOf,
  unwrapParensExpression,
  walk,
} from './_shared.js'
import { CodeStyleFixPhase } from './fixPhases.js'

/** 单次原生类型检测可以使用正式 helper；不合并多次读取或改变 null 的含义。 */
const forbidRawRuntimeTypeGuards = defineCheck({
  id: 'code-style/forbid-raw-runtime-type-guards',
  title: 'Forbid raw typeof / Array.isArray (use global isString / isArray / …)',
  description:
    '单次 typeof 与 primitive 的比较或原生 Array.isArray 可使用正式 helper；裸 object 检测保留 null 语义。',
  verifies: [
    '`typeof expr ===/!== primitive`（primitive 为 string/number/boolean/function/bigint/symbol）。',
    "`typeof expr === 'object' && expr !== null` 合并为 `isObject(expr)`。",
    '`Array.isArray(x)` → `isArray(x)`。',
  ],
  tags: ['code-style', 'type-guards'],
  defaultSeverity: 'error',
  run({ context, report }) {
    const section = report.section('Raw runtime type guards')
    const helpers = readHelperImportSources(context)
    for (const info of collectCodeStyleFiles(context)) {
      const sourceFile = getCachedSourceFile(context, info)

      walk(sourceFile, (node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        ) {
          const merged = readTypeofObjectStrictNotNullMerge(node, sourceFile)
          if (merged) {
            if (!isBoundIdentifier(merged.expr, sourceFile)) return
            const line = lineOf(sourceFile, node)
            const replacement = `isObject(${formatGuardOperand(merged.expr, sourceFile)})`
            section.add({
              ruleId: 'merge-typeof-object-not-null',
              file: info.relativePath,
              line,
              message: `${info.relativePath}:${line}: "${snippetOf(sourceFile, node)}" — \`!== null\` 与 \`typeof … === 'object'\` 联写时冗余；同一值应整体写成 isObject(${formatGuardOperand(merged.expr, sourceFile)})（等价于 typeof === 'object' 且排除 null）。`,
              fingerprintInput: `${info.relativePath}::${line}::merge-typeof-object`,
              ...fixReplaceRange(info.relativePath, node, replacement, helpers),
              fixPhase: CodeStyleFixPhase.rawRuntimeTypeGuards,
            })
            return
          }
        }

        if (ts.isCallExpression(node) && isBareArrayIsArrayCall(node)) {
          if (hasValueBinding('Array', node, sourceFile)) return
          const arg = node.arguments[0]
          if (!arg) return
          const line = lineOf(sourceFile, node)
          const inner = formatGuardOperand(arg, sourceFile)
          const replacement = `isArray(${inner})`
          section.add({
            ruleId: 'array-is-array',
            file: info.relativePath,
            line,
            message: `${info.relativePath}:${line}: "${snippetOf(sourceFile, node)}" — use ${replacement}.`,
            fingerprintInput: `${info.relativePath}::${line}::array-is-array`,
            ...fixReplaceRange(info.relativePath, node, replacement, helpers),
            fixPhase: CodeStyleFixPhase.rawRuntimeTypeGuards,
          })
          return
        }

        if (!ts.isBinaryExpression(node)) return
        const op = node.operatorToken.kind
        if (
          op !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
          op !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
          op !== ts.SyntaxKind.EqualsEqualsToken &&
          op !== ts.SyntaxKind.ExclamationEqualsToken
        )
          return
        if (isUnderTypeofObjectMerge(node)) return

        const typeofPrim = readTypeofComparedToNonUndefinedString(node)
        if (!typeofPrim) return

        if (typeofPrim.primitive === 'undefined') return
        const operand = unwrapParensExpression(typeofPrim.operand)
        if (ts.isIdentifier(operand) && !isBoundIdentifier(operand, sourceFile)) return

        const line = lineOf(sourceFile, node)

        if (typeofPrim.primitive === 'object') return

        const guardFn = typeofPrimitiveToGuard(typeofPrim.primitive)
        if (!guardFn) return

        const negated =
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken

        const inner = formatGuardOperand(typeofPrim.operand, sourceFile)
        const replacement = negated ? `!${guardFn}(${inner})` : `${guardFn}(${inner})`
        section.add({
          ruleId: `typeof-${typeofPrim.primitive}`,
          file: info.relativePath,
          line,
          message: `${info.relativePath}:${line}: "${snippetOf(sourceFile, node)}" — use ${replacement}.`,
          fingerprintInput: `${info.relativePath}::${line}::typeof-${typeofPrim.primitive}`,
          ...fixReplaceRange(info.relativePath, node, replacement, helpers),
          fixPhase: CodeStyleFixPhase.rawRuntimeTypeGuards,
        })
      })
    }
  },
})

function typeofPrimitiveToGuard(primitive: string): string | undefined {
  switch (primitive) {
    case 'string':
      return 'isString'
    case 'number':
      return 'isNumber'
    case 'boolean':
      return 'isBoolean'
    case 'function':
      return 'isFunction'
    case 'bigint':
      return 'isBigInt'
    case 'symbol':
      return 'isSymbol'
    default:
      return undefined
  }
}

function fixReplaceRange(
  relativePath: string,
  node: ts.Node,
  replacement: string,
  helpers: HelperImportSources
) {
  return fixReplaceSpan({
    relativePath,
    start: node.getFullStart(),
    end: node.getEnd(),
    replacement,
    helpers,
    preserveLeadingTrivia: true,
  })
}

function isBareArrayIsArrayCall(node: ts.CallExpression): boolean {
  if (node.arguments.length !== 1) return false
  const ex = node.expression
  if (!ts.isPropertyAccessExpression(ex) || ex.name.text !== 'isArray') return false
  return ts.isIdentifier(ex.expression) && ex.expression.text === 'Array'
}

function readTypeofObjectStrictNotNullMerge(
  node: ts.BinaryExpression,
  sourceFile: ts.SourceFile
): { expr: ts.Expression } | undefined {
  const left = tryParseTypeofEqualsPrimitive(node.left, 'object')
  const rightNull = tryParseStrictInequalityNull(node.right)
  if (left && rightNull && expressionsTextEqual(left, rightNull, sourceFile)) return { expr: left }
  const leftNull = tryParseStrictInequalityNull(node.left)
  const rightObj = tryParseTypeofEqualsPrimitive(node.right, 'object')
  if (leftNull && rightObj && expressionsTextEqual(leftNull, rightObj, sourceFile))
    return { expr: leftNull }
  return undefined
}

function tryParseTypeofEqualsPrimitive(
  node: ts.Node,
  primitive: string
): ts.Expression | undefined {
  if (!ts.isBinaryExpression(node)) return undefined
  const op = node.operatorToken.kind
  if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.EqualsEqualsToken)
    return undefined
  if (
    ts.isTypeOfExpression(node.left) &&
    ts.isStringLiteral(node.right) &&
    node.right.text === primitive
  )
    return node.left.expression
  if (
    ts.isTypeOfExpression(node.right) &&
    ts.isStringLiteral(node.left) &&
    node.left.text === primitive
  )
    return node.right.expression
  return undefined
}

function tryParseStrictInequalityNull(node: ts.Node): ts.Expression | undefined {
  if (!ts.isBinaryExpression(node)) return undefined
  if (node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return undefined
  if (node.left.kind === ts.SyntaxKind.NullKeyword) return node.right
  if (node.right.kind === ts.SyntaxKind.NullKeyword) return node.left
  return undefined
}

function expressionsTextEqual(
  a: ts.Expression,
  b: ts.Expression,
  sourceFile: ts.SourceFile
): boolean {
  return a.getText(sourceFile) === b.getText(sourceFile)
}

function isUnderTypeofObjectMerge(node: ts.BinaryExpression): boolean {
  const parent = node.parent
  if (
    !ts.isBinaryExpression(parent) ||
    parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
  )
    return false
  return readTypeofObjectStrictNotNullMerge(parent, node.getSourceFile()) !== undefined
}

function readTypeofComparedToNonUndefinedString(
  node: ts.BinaryExpression
): { operand: ts.Expression; primitive: string } | undefined {
  const op = node.operatorToken.kind
  if (
    op !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    op !== ts.SyntaxKind.ExclamationEqualsEqualsToken &&
    op !== ts.SyntaxKind.EqualsEqualsToken &&
    op !== ts.SyntaxKind.ExclamationEqualsToken
  )
    return undefined

  let typeofExpr: ts.TypeOfExpression | undefined
  let lit: ts.StringLiteral | undefined
  if (ts.isTypeOfExpression(node.left) && ts.isStringLiteral(node.right)) {
    typeofExpr = node.left
    lit = node.right
  } else if (ts.isTypeOfExpression(node.right) && ts.isStringLiteral(node.left)) {
    typeofExpr = node.right
    lit = node.left
  } else {
    return undefined
  }

  return { operand: typeofExpr.expression, primitive: lit.text }
}

function hasValueBinding(name: string, node: ts.Node, sourceFile: ts.SourceFile): boolean {
  return (
    planNamedImportInSource(
      sourceFile.fileName,
      sourceFile.text,
      '',
      name,
      node.getStart(sourceFile)
    ).kind !== 'insert'
  )
}

function isBoundIdentifier(expression: ts.Expression, sourceFile: ts.SourceFile): boolean {
  return ts.isIdentifier(expression) && hasValueBinding(expression.text, expression, sourceFile)
}

function formatGuardOperand(expression: ts.Expression, sourceFile: ts.SourceFile): string {
  const text = expression.getText(sourceFile)
  if (
    ts.isIdentifier(expression) ||
    expression.kind === ts.SyntaxKind.ThisKeyword ||
    expression.kind === ts.SyntaxKind.SuperKeyword ||
    ts.isNonNullExpression(expression) ||
    ts.isPropertyAccessExpression(expression) ||
    ts.isElementAccessExpression(expression) ||
    ts.isMetaProperty(expression)
  )
    return text
  return `(${text})`
}

export { forbidRawRuntimeTypeGuards }
