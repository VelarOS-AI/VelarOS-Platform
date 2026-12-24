import ts from 'typescript'

import { unwrapParensExpression } from './_shared.js'

function formatBooleanCondition(condition: ts.Expression, sourceFile: ts.SourceFile): string {
  const unwrapped = unwrapParensExpression(condition)
  if (isSyntacticBooleanExpression(unwrapped)) return unwrapped.getText(sourceFile)
  return `!!${formatPrefixOperand(unwrapped, sourceFile)}`
}

function formatNegatedCondition(condition: ts.Expression, sourceFile: ts.SourceFile): string {
  const unwrapped = unwrapParensExpression(condition)
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.ExclamationToken
  )
    return formatBooleanCondition(unwrapped.operand, sourceFile)

  return `!${formatPrefixOperand(unwrapped, sourceFile)}`
}

function formatConditionForAnd(condition: ts.Expression, sourceFile: ts.SourceFile): string {
  const unwrapped = unwrapParensExpression(condition)
  if (isSyntacticBooleanExpression(unwrapped)) {
    if (ts.isBinaryExpression(unwrapped)) return `(${unwrapped.getText(sourceFile)})`
    if (ts.isConditionalExpression(unwrapped)) return `(${unwrapped.getText(sourceFile)})`
    return unwrapped.getText(sourceFile)
  }
  return `!!${formatPrefixOperand(unwrapped, sourceFile)}`
}

function formatPrefixOperand(expression: ts.Expression, sourceFile: ts.SourceFile): string {
  const text = expression.getText(sourceFile)
  if (
    ts.isIdentifier(expression) ||
    expression.kind === ts.SyntaxKind.ThisKeyword ||
    expression.kind === ts.SyntaxKind.SuperKeyword ||
    ts.isCallExpression(expression) ||
    ts.isPropertyAccessExpression(expression) ||
    ts.isElementAccessExpression(expression) ||
    ts.isNonNullExpression(expression)
  )
    return text
  return `(${text})`
}

const BooleanBinaryOperators = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
])

function isSyntacticBooleanExpression(expression: ts.Expression): boolean {
  const unwrapped = unwrapParensExpression(expression)
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword || unwrapped.kind === ts.SyntaxKind.FalseKeyword)
    return true
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.ExclamationToken
  )
    return true
  if (ts.isBinaryExpression(unwrapped)) {
    if (BooleanBinaryOperators.has(unwrapped.operatorToken.kind)) return true
    if (
      unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )
      return (
        isSyntacticBooleanExpression(unwrapped.left) &&
        isSyntacticBooleanExpression(unwrapped.right)
      )
    return false
  }

  return false
}

export { formatBooleanCondition, formatConditionForAnd, formatNegatedCondition }
