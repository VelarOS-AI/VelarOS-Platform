import ts from 'typescript'

import { defineCheck } from '../../core/defineCheck.js'
import type { FixContext } from '../../core/fixContext.js'

import { formatBooleanCondition, formatNegatedCondition } from './_booleanExpression.js'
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

/**
 * JSX 的 data-* 属性可以直接接收 boolean，React DOM 会输出 `"true"` / `"false"`。
 *
 * 因此前端代码不需要重复写 `data-x={cond ? 'true' : 'false'}`。
 */
const preferBooleanDataAttributes = defineCheck({
  id: 'code-style/prefer-boolean-data-attributes',
  title: 'Prefer boolean data attributes',
  description:
    'JSX data-* 属性直接传 boolean，由 React DOM 输出 true/false 字符串，避免手写字符串布尔三元。',
  verifies: [
    '识别 `data-*={cond ? "true" : "false"}` 与反向写法。',
    '只处理 data-* 属性，不改变 aria-* 或普通字符串枚举。',
    'arch-guard run --fix 自动替换为 boolean 表达式。',
  ],
  tags: ['code-style', 'frontend'],
  defaultSeverity: 'error',
  run({ context, report }) {
    const section = report.section('Prefer boolean data attributes')
    const helpers = readHelperImportSources(context)
    for (const info of collectCodeStyleFiles(context, { frontendOnly: true })) {
      if (!info.relativePath.endsWith('.tsx')) continue
      const sourceFile = getCachedSourceFile(context, info)
      walk(sourceFile, (node) => {
        if (!ts.isJsxAttribute(node)) return
        const plan = readBooleanDataAttributeReplacement(node, sourceFile)
        if (!plan) return

        const line = lineOf(sourceFile, node)
        section.add({
          ruleId: 'string-boolean-data-attribute',
          file: info.relativePath,
          line,
          message: `${info.relativePath}:${line}: "${snippetOf(sourceFile, node)}" — ${plan.attributeName} 可直接传 boolean，写成 **${plan.replacement}**（可 \`arch-guard run --fix\`）。`,
          fingerprintInput: `${info.relativePath}::${line}::${plan.attributeName}`,
          fixPhase: CodeStyleFixPhase.preferBooleanDataAttribute,
          fixStartOffset: plan.node.getStart(sourceFile),
          applyFix: fixReplaceText(
            info.relativePath,
            sourceFile,
            plan.node,
            plan.replacement,
            helpers
          ),
        })
      })
    }
  },
})

interface BooleanDataAttributeReplacement {
  attributeName: string
  node: ts.Expression
  replacement: string
}

function readBooleanDataAttributeReplacement(
  attribute: ts.JsxAttribute,
  sourceFile: ts.SourceFile
): BooleanDataAttributeReplacement | undefined {
  if (!ts.isIdentifier(attribute.name)) return undefined
  const attributeName = attribute.name.text
  if (!attributeName.startsWith('data-')) return undefined
  if (!attribute.initializer || !ts.isJsxExpression(attribute.initializer)) return undefined

  const expression = attribute.initializer.expression
  if (!expression) return undefined
  const rootExpression = unwrapParensExpression(expression)
  if (!ts.isConditionalExpression(rootExpression)) return undefined

  const conditional = rootExpression
  const whenTrue = readBooleanAttributeLiteral(unwrapParensExpression(conditional.whenTrue))
  const whenFalse = readBooleanAttributeLiteral(unwrapParensExpression(conditional.whenFalse))
  if (whenTrue === 'true' && whenFalse === 'false')
    return {
      attributeName,
      node: conditional,
      replacement: formatBooleanCondition(conditional.condition, sourceFile),
    }
  if (whenTrue === 'false' && whenFalse === 'true')
    return {
      attributeName,
      node: conditional,
      replacement: formatNegatedCondition(conditional.condition, sourceFile),
    }
  return undefined
}

function readBooleanAttributeLiteral(node: ts.Expression): 'true' | 'false' | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (node.text === 'true' || node.text === 'false') return node.text
    return undefined
  }
  return undefined
}

function fixReplaceText(
  relativePath: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  replacement: string,
  helpers: HelperImportSources
): (ctx: FixContext) => void {
  return fixReplaceSpan({
    relativePath,
    start: node.getStart(sourceFile),
    end: node.getEnd(),
    replacement,
    helpers,
  }).applyFix
}

export { preferBooleanDataAttributes }
