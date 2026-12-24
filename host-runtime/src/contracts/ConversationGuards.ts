import {
  isArray,
  isBoolean,
  isFiniteNumber,
  isNonBlankString,
  isNull,
  isPlainObject,
  isString,
  isUndefined,
} from '@velaros-ai/velaros/core'
import {
  ConversationScriptSourceMaxChars,
  ConversationScriptPreviewLimits,
  ConversationThinkingMaxChars,
  ConversationWidgetLimits,
  ConversationCommandOutputMaxChars,
  ConversationAgentTextMaxChars,
  ConversationInteractionLimits,
  ConversationScriptNotice,
  ConversationTextNotice,
  ConversationThinkingNotice,
  type InteractionField,
  type InteractionAnswer,
  type InteractionOption,
  type ConversationScriptProjection,
  type ConversationTextProjection,
  type ConversationThinkingProjection,
  type ConversationWidgetProjection,
  type ConversationCommandOutputProjection,
  type ConversationAgentProjection,
  type ConversationInteractionProjection,
} from './ConversationContracts.js'
const ScriptStatuses = [
  'writing',
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'discarded',
]

const ScriptKinds = ['execute', 'observe', 'blobs']

const CallStatuses = ['pending', 'succeeded', 'failed', 'cancelled']

const CallEffects = ['none', 'committed', 'partial', 'unknown']

/** 只接受形状完整、正文有界的脚本卡投影，未知内容不能修改消息。 */
export function isConversationScriptProjection(
  value: unknown
): value is ConversationScriptProjection {
  if (
    !isPlainObject(value) ||
    (!isUndefined(value.language) &&
      value.language !== 'node' &&
      value.language !== 'python' &&
      value.language !== 'shell') ||
    !isString(value.id) ||
    !value.id.startsWith('conversation:script:') ||
    !isString(value.kind) ||
    !ScriptKinds.includes(value.kind) ||
    !(isUndefined(value.startedAt) || (isFiniteNumber(value.startedAt) && value.startedAt >= 0)) ||
    !(isNull(value.durationMs) || (isFiniteNumber(value.durationMs) && value.durationMs >= 0)) ||
    !isString(value.runId) ||
    !isString(value.turnId) ||
    !isString(value.status) ||
    !ScriptStatuses.includes(value.status) ||
    !isString(value.source) ||
    value.source.length > ConversationScriptSourceMaxChars ||
    !isBoolean(value.sourceTruncated) ||
    !(
      isUndefined(value.repairNote) ||
      (isString(value.repairNote) && value.repairNote.length <= 160)
    ) ||
    !(isUndefined(value.blobName) || isString(value.blobName)) ||
    !(
      isUndefined(value.processOutput) ||
      (isString(value.processOutput) &&
        value.processOutput.length <= ConversationScriptPreviewLimits.output)
    ) ||
    !(isUndefined(value.processOutputTruncated) || isBoolean(value.processOutputTruncated)) ||
    !(isNull(value.error) || isString(value.error)) ||
    !isArray(value.calls)
  )
    return false
  return value.calls.every(
    (call) =>
      isPlainObject(call) &&
      isString(call.moduleId) &&
      isString(call.operation) &&
      isString(call.status) &&
      CallStatuses.includes(call.status) &&
      isString(call.effect) &&
      CallEffects.includes(call.effect) &&
      isString(call.input) &&
      call.input.length <= ConversationScriptPreviewLimits.input &&
      isString(call.output) &&
      call.output.length <= ConversationScriptPreviewLimits.output &&
      isBoolean(call.inputTruncated) &&
      isBoolean(call.outputTruncated)
  )
}

/** 校验跨进程传来的正文投影，避免未知 notice 修改消息。 */
export function isConversationTextProjection(value: unknown): value is ConversationTextProjection {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    value.id.startsWith('conversation:') &&
    isString(value.runId) &&
    isString(value.turnId) &&
    isString(value.text) &&
    (isUndefined(value.parentInput) ||
      (isPlainObject(value.parentInput) &&
        (isUndefined(value.parentInput.appliedTurnId) ||
          isString(value.parentInput.appliedTurnId)))) &&
    isString(value.phase) &&
    ['preview', 'accepted', 'rejected'].includes(value.phase)
  )
}

/** 校验跨进程传来的思考投影，避免未知 notice 修改消息。 */
export function isConversationThinkingProjection(
  value: unknown
): value is ConversationThinkingProjection {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    value.id.startsWith('conversation:thinking:') &&
    isString(value.runId) &&
    isString(value.turnId) &&
    isString(value.text) &&
    value.text.length <= ConversationThinkingMaxChars &&
    isString(value.phase) &&
    ['update', 'rejected'].includes(value.phase)
  )
}

/** 只接受形状完整、长度与高度都在约定里的小部件。 */
export function isConversationWidgetProjection(
  value: unknown
): value is ConversationWidgetProjection {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    isString(value.runId) &&
    isString(value.title) &&
    value.title.length <= ConversationWidgetLimits.titleChars &&
    isString(value.code) &&
    value.code.length <= ConversationWidgetLimits.codeChars &&
    isFiniteNumber(value.height) &&
    value.height >= ConversationWidgetLimits.minHeight &&
    value.height <= ConversationWidgetLimits.maxHeight
  )
}

export function isConversationCommandOutputProjection(
  value: unknown
): value is ConversationCommandOutputProjection {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    isString(value.text) &&
    value.text.length <= ConversationCommandOutputMaxChars
  )
}

const AgentStatuses = ['running', 'awaiting_input', 'completed', 'failed', 'aborted']

/** 只接受形状完整、正文有界的子 Agent 线程投影。 */
export function isConversationAgentProjection(
  value: unknown
): value is ConversationAgentProjection {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    value.id.startsWith('conversation:agent:') &&
    isNonBlankString(value.agentId) &&
    (isNull(value.anchorId) || isString(value.anchorId)) &&
    (isUndefined(value.title) ||
      (isNonBlankString(value.title) && value.title.length <= ConversationAgentTextMaxChars)) &&
    isString(value.task) &&
    value.task.length <= ConversationAgentTextMaxChars &&
    isString(value.profile) &&
    (isUndefined(value.personName) || isNonBlankString(value.personName)) &&
    (isUndefined(value.model) || isString(value.model)) &&
    isString(value.phase) &&
    ['researching', 'executing', 'synthesizing', 'verifying', 'requesting-model'].includes(
      value.phase
    ) &&
    isString(value.status) &&
    AgentStatuses.includes(value.status) &&
    isString(value.answer) &&
    value.answer.length <= ConversationAgentTextMaxChars &&
    (isNull(value.error) || isString(value.error)) &&
    isFiniteNumber(value.startedAt) &&
    isFiniteNumber(value.updatedAt) &&
    isArray(value.activity) &&
    value.activity.every(
      (event) =>
        isPlainObject(event) &&
        (isUndefined(event.timestamp) ||
          (isFiniteNumber(event.timestamp) && event.timestamp >= 0)) &&
        ((event.kind === ConversationScriptNotice &&
          isConversationScriptProjection(event.payload)) ||
          (event.kind === ConversationTextNotice && isConversationTextProjection(event.payload)) ||
          (event.kind === ConversationThinkingNotice &&
            isConversationThinkingProjection(event.payload)))
    )
  )
}

function optionalFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  validate: (field: unknown) => boolean
): boolean {
  return fields.every((field) => isUndefined(value[field]) || validate(value[field]))
}

function oneOf(value: unknown, choices: readonly string[]): value is string {
  return isString(value) && choices.includes(value)
}

function isInteractionOptions(value: unknown): value is InteractionOption[] {
  return (
    isArray(value) &&
    value.every(
      (option) =>
        isPlainObject(option) &&
        isString(option.id) &&
        isString(option.label) &&
        optionalFields(option, ['description'], isString) &&
        optionalFields(option, ['recommended'], isBoolean)
    )
  )
}

function isInteractionField(value: unknown): value is InteractionField {
  return (
    isPlainObject(value) &&
    isString(value.id) &&
    isString(value.label) &&
    oneOf(value.kind, ['text', 'number', 'boolean', 'choice']) &&
    (isUndefined(value.options) || isInteractionOptions(value.options)) &&
    optionalFields(value, ['multiple', 'required'], isBoolean) &&
    optionalFields(value, ['placeholder'], isString)
  )
}

function isInteractionAnswer(value: unknown): value is InteractionAnswer {
  return (
    isPlainObject(value) &&
    optionalFields(value, ['text', 'reason'], isString) &&
    optionalFields(value, ['approved', 'declined'], isBoolean) &&
    (isUndefined(value.choices) || (isArray(value.choices) && value.choices.every(isString))) &&
    (isUndefined(value.values) ||
      (isPlainObject(value.values) &&
        Object.values(value.values).every(
          (field) =>
            isString(field) ||
            isFiniteNumber(field) ||
            isBoolean(field) ||
            (isArray(field) && field.every(isString))
        )))
  )
}

export function isConversationInteractionProjection(
  value: unknown
): value is ConversationInteractionProjection {
  return (
    isPlainObject(value) &&
    isString(value.runId) &&
    optionalFields(value, ['showDetails'], isBoolean) &&
    isString(value.id) &&
    isString(value.message) &&
    oneOf(value.kind, ['choice', 'form', 'input', 'confirm', 'danger', 'login', 'capability']) &&
    oneOf(value.status, ['pending', 'answered', 'declined', 'expired']) &&
    (isUndefined(value.options) || isInteractionOptions(value.options)) &&
    (isUndefined(value.fields) ||
      (isArray(value.fields) && value.fields.every(isInteractionField))) &&
    optionalFields(value, ['multiple', 'allowText'], isBoolean) &&
    (isUndefined(value.operation) ||
      (isPlainObject(value.operation) &&
        isString(value.operation.label) &&
        optionalFields(value.operation, ['target'], isString))) &&
    (isUndefined(value.answer) || isInteractionAnswer(value.answer)) &&
    value.message.length <= ConversationInteractionLimits.messageChars
  )
}
