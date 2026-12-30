import ts from 'typescript'

import { isUndefined } from '@velaros-ai/core'
import { isBoolean, isEmpty, isFalse, isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import {
  DefaultScriptProtocolTransport,
  ExecutionObservabilityLimits,
  ObservationLimits,
  ScriptProtocolLimits,
} from '../contract/constants.js'
import type { ScriptDeclaration, ScriptProtocolOptions } from '../types/runtime.js'

import { scriptInputCopy } from './program-context.js'
import { prompt } from './prompts.generated.js'

/** 生成可修复的协议错误，不包含整段业务原文。 */
export function protocolFailure(
  message: string,
  line?: number,
  language: 'en' | 'zh' = 'zh'
): Error {
  return AppError.withFields(
    'SCRIPT_PROTOCOL',
    isUndefined(line) ? message : prompt(language, 'protocol.validation.line', line, message),
    { line }
  )
}

/** 读取受限字面量 AST，不执行访问器、调用、变量或对象展开。 */
function literalValue(node: ts.Expression, language: 'en' | 'zh' | undefined, depth = 0): unknown {
  if (depth > 32) throw protocolFailure(prompt(language, 'protocol.decision.argument-depth'))
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text)
    if (Number.isFinite(value)) return value
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  )
    return -Number(node.operand.text)
  if (ts.isArrayLiteralExpression(node))
    return node.elements.map((value) => literalValue(value, language, depth + 1))
  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = Object.create(null)
    for (const property of node.properties) {
      if (
        !ts.isPropertyAssignment(property) ||
        !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      )
        throw protocolFailure(prompt(language, 'protocol.decision.literal-argument'))
      const key = property.name.text
      if (Object.hasOwn(result, key))
        throw protocolFailure(prompt(language, 'protocol.decision.duplicate-argument', key))
      result[key] = literalValue(property.initializer, language, depth + 1)
    }
    return result
  }
  throw protocolFailure(prompt(language, 'protocol.decision.literal-argument'))
}

/** 把无参名称与调用形式统一为名称和字面量参数列表。 */
export function parseDeclaration(text: string, language?: 'en' | 'zh'): ScriptDeclaration {
  const source = ts.createSourceFile(
    'scriptact-control.js',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  )
  if (
    !isEmpty(
      (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics
    ) ||
    source.statements.length !== 1
  )
    throw protocolFailure(prompt(language, 'protocol.decision.declaration'))
  const statement = source.statements[0]
  if (!ts.isExpressionStatement(statement))
    throw protocolFailure(prompt(language, 'protocol.decision.declaration'))
  const expression = statement.expression
  if (ts.isIdentifier(expression)) return { name: expression.text, args: [] }
  if (
    !ts.isCallExpression(expression) ||
    !ts.isIdentifier(expression.expression) ||
    expression.questionDotToken ||
    expression.typeArguments
  )
    throw protocolFailure(prompt(language, 'protocol.decision.declaration'))
  return {
    name: expression.expression.text,
    args: expression.arguments.map((value) => literalValue(value, language)),
  }
}

/** 校验并冻结同源的声明名称与预算配置。 */
export function protocolConfig(options: ScriptProtocolOptions = {}) {
  if (
    Object.keys(options).some(
      (key) =>
        ![
          'transport',
          'allowed',
          'defaultRetain',
          'names',
          'markerPrefix',
          'presentation',
          'python',
          'interpreters',
          'observationPrograms',
          'observationUnavailableReason',
          ...Object.keys(ScriptProtocolLimits),
        ].includes(key)
    )
  )
    throw protocolFailure('未知协议配置')
  const names = {
    blobs: 'blobs',
    observe: 'observe',
    execute: 'execute',
    done: 'done',
    ...options.names,
  }
  if (
    Object.keys(names).some((key) => !['blobs', 'observe', 'execute', 'done'].includes(key)) ||
    Object.values(names).some((name) => !isString(name) || !/^[A-Za-z_$][\w$]*$/u.test(name)) ||
    new Set(Object.values(names)).size !== 4
  )
    throw protocolFailure('协议声明名称必须合法且唯一')
  for (const name of Object.values(names))
    if (parseDeclaration(`${name}()`).name !== name)
      throw protocolFailure('声明名称不能是保留关键字')
  const markerPrefix = options.markerPrefix ?? '@@s'
  if (!/^@@[A-Za-z0-9_]{1,24}$/u.test(markerPrefix)) throw protocolFailure('协议标记前缀无效')
  const limits = {
    ...ScriptProtocolLimits,
    ...Object.fromEntries(Object.entries(options).filter(([key]) => key in ScriptProtocolLimits)),
  }
  if (
    Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1) ||
    limits.maxChars > 2_000_000 ||
    limits.maxHeaderChars > 65_536 ||
    limits.maxIdleWhitespaceChars > 2_000_000 ||
    limits.maxBlocks > 128 ||
    limits.concurrency > 16
  )
    throw protocolFailure('协议预算超出范围')
  const allowed = options.allowed ?? ['blobs', 'observe', 'execute', 'done']
  if (
    !allowed.length ||
    new Set(allowed).size !== allowed.length ||
    allowed.some((name) => !Object.hasOwn(names, name))
  )
    throw protocolFailure('控制声明许可无效')
  // 段内稳定保留，封段时统一退役；显式曝光期限仍由宿主或脚本决定。
  const defaultRetain = options.defaultRetain ?? 'segment'
  if (
    defaultRetain !== 'task' &&
    defaultRetain !== 'segment' &&
    (!Number.isSafeInteger(defaultRetain) || defaultRetain < 1 || defaultRetain > 32)
  )
    throw protocolFailure('缺省租约无效')
  if (!isUndefined(options.presentation) && options.presentation !== 'node')
    throw protocolFailure('执行说明配置无效')
  if (!isUndefined(options.transport) && !['text', 'tools'].includes(options.transport))
    throw protocolFailure('协议传输需要 text 或 tools')
  if (!isUndefined(options.observationPrograms) && !isBoolean(options.observationPrograms))
    throw protocolFailure('程序观察可用性必须是布尔值')
  if (
    !isUndefined(options.observationUnavailableReason) &&
    !isString(options.observationUnavailableReason)
  )
    throw protocolFailure('程序观察不可用原因必须是字符串')
  const observation: { observationPrograms?: boolean; observationUnavailableReason?: string } = {}
  if (!isUndefined(options.observationPrograms))
    observation.observationPrograms = options.observationPrograms
  if (!isUndefined(options.observationUnavailableReason))
    observation.observationUnavailableReason = options.observationUnavailableReason
  if (!isUndefined(options.python) && !isBoolean(options.python))
    throw protocolFailure('python 必须是布尔值')
  if (
    !isUndefined(options.interpreters) &&
    (!Array.isArray(options.interpreters) ||
      options.interpreters.some(
        (name) =>
          !isString(name) ||
          !/^[a-zA-Z][a-zA-Z0-9_+-]{0,31}$/u.test(name) ||
          name === 'node' ||
          name === 'python'
      ))
  )
    throw protocolFailure('解释器名称无效')
  const configured = {
    ...(options.interpreters ? { interpreters: options.interpreters } : {}),
    ...(options.python ? { python: true } : {}),
    transport: options.transport ?? DefaultScriptProtocolTransport,
    names,
    markerPrefix,
    ...limits,
    allowed,
    defaultRetain,
    ...observation,
  }
  // JSON 合同要求缺席字段不出现；undefined 不是可持久化的参数。
  if (options.presentation) Object.assign(configured, { presentation: options.presentation })
  return scriptInputCopy(configured)
}

/** 原生合同与文本校验使用同一份已发现语言。 */
export function executionLanguages(config: ScriptProtocolOptions): string[] {
  return ['node', ...(config.python ? ['python'] : []), ...(config.interpreters ?? [])]
}

/** 空响应或孤立原文的修复说明，普通答复和本帧控制头都是合法入口。 */
export function protocolDecisionInstructions(
  marker: string,
  { allowed, names }: Pick<ReturnType<typeof protocolConfig>, 'allowed' | 'names'>,
  allowPlainReply = true,
  promptLanguage?: 'en' | 'zh'
): string {
  const lines = [
    prompt(
      promptLanguage,
      'protocol.decision.missing',
      allowPlainReply
        ? prompt(promptLanguage, 'protocol.decision.plain-or-deliver')
        : prompt(promptLanguage, 'protocol.decision.deliver'),
      allowed
        .filter((kind) => kind !== 'blobs')
        .map((kind) => names[kind])
        .join(' / ')
    ),
    allowPlainReply
      ? prompt(promptLanguage, 'protocol.decision.plain-header')
      : prompt(promptLanguage, 'protocol.decision.internal-header'),
  ]
  const program = allowed.includes('execute')
    ? 'execute'
    : allowed.includes('observe')
      ? 'observe'
      : undefined
  if (program)
    lines.push(
      prompt(promptLanguage, 'protocol.decision.continue', marker, names[program]),
      prompt(
        promptLanguage,
        'protocol.decision.continue-body',
        program === 'observe' ? prompt(promptLanguage, 'protocol.decision.readonly') : '',
        marker
      )
    )
  if (allowed.includes('done'))
    lines.push(prompt(promptLanguage, 'protocol.decision.finish', marker, names.done))
  lines.push(prompt(promptLanguage, 'protocol.decision.interaction'))
  return lines.join('\n')
}

/** 两种传输共享运行语义；字段路径、载荷编码与调用示例由各传输说明。 */
export function protocolProgramRules(
  options: ScriptProtocolOptions,
  promptLanguage?: 'en' | 'zh'
): string {
  const { allowed, maxBlocks, observationPrograms, observationUnavailableReason } =
    protocolConfig(options)
  return [
    allowed.includes('execute') || allowed.includes('observe') || allowed.includes('blobs')
      ? prompt(promptLanguage, 'protocol.program.atomic', maxBlocks)
      : '',
    allowed.includes('execute') || (allowed.includes('observe') && observationPrograms !== false)
      ? prompt(promptLanguage, 'runtime.script.workflow')
      : '',
    allowed.includes('execute') ? prompt(promptLanguage, 'protocol.program.ordering') : '',
    allowed.includes('observe')
      ? isFalse(observationPrograms)
        ? prompt(
            promptLanguage,
            'protocol.program.observe-unavailable',
            observationUnavailableReason ??
              prompt(promptLanguage, 'protocol.program.readonly-unsupported')
          )
        : prompt(
            promptLanguage,
            'protocol.program.observe',
            ObservationLimits.defaultChars,
            ObservationLimits.maxChars,
            ObservationLimits.leaseTurns
          )
      : '',
    allowed.includes('blobs') ? prompt(promptLanguage, 'protocol.program.blob-identity') : '',
    allowed.includes('execute') || (allowed.includes('observe') && !isFalse(observationPrograms))
      ? prompt(promptLanguage, 'protocol.program.blob-guidance')
      : '',
    allowed.includes('execute') || (allowed.includes('observe') && !isFalse(observationPrograms))
      ? prompt(promptLanguage, 'protocol.program.archive-edits')
      : '',
    allowed.includes('done') ? prompt(promptLanguage, 'protocol.program.completion') : '',
    allowed.includes('execute') ? prompt(promptLanguage, 'protocol.program.plain') : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** 会话内不变的完整语法进入稳定前缀；帧标记与宿主输入引用只由帧尾提供。 */
export function protocolRules(
  options: ScriptProtocolOptions,
  promptLanguage: 'en' | 'zh' | undefined,
  snapshots: boolean
): string {
  const { names, allowed, defaultRetain } = protocolConfig(options)
  const observationPrograms = allowed.includes('observe') && !isFalse(options.observationPrograms)
  const unavailable =
    allowed.includes('observe') && !observationPrograms
      ? prompt(promptLanguage, 'protocol.text.observe-unavailable', names.observe)
      : ''
  return [
    prompt(promptLanguage, 'protocol.text.header'),
    unavailable,
    allowed.includes('execute')
      ? prompt(promptLanguage, 'protocol.text.source', names.execute)
      : '',
    allowed.includes('execute')
      ? prompt(
          promptLanguage,
          'protocol.text.jobs',
          defaultRetain,
          ExecutionObservabilityLimits.pageChars,
          ExecutionObservabilityLimits.maxPageChars
        )
      : '',
    observationPrograms
      ? prompt(promptLanguage, 'protocol.text.observe', names.observe, names.observe)
      : '',
    observationPrograms && snapshots
      ? prompt(promptLanguage, 'protocol.text.snapshot', names.observe)
      : '',
    allowed.includes('observe')
      ? prompt(
          promptLanguage,
          'protocol.text.history',
          names.observe,
          ObservationLimits.defaultList,
          ObservationLimits.maxList,
          names.observe,
          ObservationLimits.defaultReadChars,
          ObservationLimits.maxReadChars
        )
      : '',
    allowed.includes('blobs') ? prompt(promptLanguage, 'protocol.text.blobs', names.blobs) : '',
    allowed.includes('execute') || observationPrograms
      ? prompt(promptLanguage, 'protocol.text.options')
      : '',
    allowed.includes('done') ? prompt(promptLanguage, 'protocol.text.done', names.done) : '',
    prompt(promptLanguage, 'protocol.text.tail'),
  ]
    .filter(Boolean)
    .join('\n')
}

/** 帧尾只放当前控制身份、可执行示例和输入引用；修复仍使用同一帧的快照。 */
export function protocolInstructions(
  marker: string,
  options: ScriptProtocolOptions,
  inputs: Readonly<Record<string, unknown>>,
  promptLanguage?: 'en' | 'zh'
): string {
  const { names, allowed } = protocolConfig(options)
  const observationPrograms = allowed.includes('observe') && !isFalse(options.observationPrograms)
  return [
    prompt(
      promptLanguage,
      'protocol.text-frame.marker',
      marker,
      allowed.map((kind) => names[kind]).join(', ')
    ),
    allowed.includes('execute') || observationPrograms
      ? prompt(
          promptLanguage,
          'protocol.text-frame.program',
          marker,
          allowed.includes('execute') ? names.execute : names.observe
        )
      : '',
    allowed.includes('observe') && !observationPrograms
      ? prompt(promptLanguage, 'protocol.text-frame.history', marker, names.observe, marker)
      : '',
    allowed.includes('done')
      ? prompt(promptLanguage, 'protocol.text-frame.done', marker, names.done)
      : '',

    (allowed.includes('execute') || observationPrograms) && !isEmpty(Object.keys(inputs))
      ? prompt(
          promptLanguage,
          'protocol.text-frame.inputs',
          Object.keys(inputs)
            .map((name) => `host:${name}`)
            .join(', ')
        )
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}
