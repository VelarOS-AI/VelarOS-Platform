import type { ActDecodedTurn, ActPreview, ActTurnDecoder } from '@velaros-ai/agent'
import { isEmpty, isFalse, isUndefined, optionalWhen } from '@velaros-ai/core'
import {
  modelRequestEncoder,
  type ModelResponseFormat,
  type ModelToolCall,
} from '@velaros-ai/kernel'

import { GoalLimits } from '../../system/contract/constants.js'
import { ExecutionObservabilityLimits, ObservationLimits } from '../contract/constants.js'
import {
  NativeBlobSchema,
  NativeDoneSchema,
  NativeExecutionSchema,
  NativeObservationControlSchema,
  NativeObservationProgramSchema,
  NativeObservationSchema,
} from '../contract/surface.js'
import type {
  NativeBlobInput,
  NativeDoneInput,
  NativeExecutionInput,
  NativeObservationInput,
} from '../types/native-tools.js'
import type { ScriptProtocolRecord } from '../types/program.js'
import type { ScriptProtocolOptions } from '../types/runtime.js'
import { nativeProgramToolInput, nativeToolName } from '../utils/native-protocol.js'
import { scriptInputCopy } from '../utils/program-context.js'
import { prompt } from '../utils/prompts.generated.js'
import { executionLanguages, protocolConfig, protocolFailure } from '../utils/script-protocol.js'
import { compileScriptRecords, programPreviewIdentity } from '../utils/script-records.js'

/** 原生 JSON 与文本传输共用声明语义；完整响应通过后才执行。 */
export interface NativeTurnDecoderApi extends ActTurnDecoder {}

export class NativeTurnDecoder implements NativeTurnDecoderApi {
  public readonly instructions: string
  public readonly response: ModelResponseFormat
  private readonly config
  private readonly executionSchema
  private readonly observationSchema
  private readonly inputs: Readonly<Record<string, unknown>>
  private text = ''
  private calls: ModelToolCall[] = []
  private records: ScriptProtocolRecord[] = []
  private done = false
  private completion?: string
  private finalMessage?: string
  private chars = 0
  private ended = false
  private previewIndex = 0

  public constructor(
    options: ScriptProtocolOptions = {},
    inputs: Readonly<Record<string, unknown>> = {},
    private readonly canFinishText: () => boolean = () => true,
    private readonly allowPlainReply = true,
    private readonly promptLanguage?: 'en' | 'zh',
    snapshots = true
  ) {
    this.config = protocolConfig(options)
    // 会话启动时确定语言集合。验证与发给模型的合同使用同一份投影。
    const schema = structuredClone(NativeExecutionSchema)
    const fields = schema.properties.options.properties
    const languages = executionLanguages(this.config)
    if (languages.length === 1) Reflect.deleteProperty(fields, 'language')
    else Object.assign(fields.language, { enum: languages })
    if (!this.config.interpreters) Reflect.deleteProperty(fields, 'pipe')
    else Object.assign(fields.pipe.items.properties.language, { enum: languages })
    if (!Object.keys(inputs).length)
      Reflect.deleteProperty(schema.properties.options.properties, 'inputRef')
    // 多语言入口先展示语言选项，再展示源码。省略选项仍按原协议执行。
    const { code, ...otherFields } = schema.properties
    this.executionSchema =
      languages.length > 1 ? { ...schema, properties: { ...otherFields, code } } : schema
    this.observationSchema = isFalse(this.config.observationPrograms)
      ? NativeObservationControlSchema
      : snapshots
        ? NativeObservationSchema
        : NativeObservationProgramSchema
    this.inputs = scriptInputCopy(inputs)
    const name = (kind: ScriptProtocolRecord['kind'] | 'done') => nativeToolName(kind, this.config)
    if (new Set(this.config.allowed.map(name)).size !== this.config.allowed.length)
      throw protocolFailure('原生工具名称必须唯一')
    const descriptions = {
      execute:
        (languages.includes('bash')
          ? prompt(promptLanguage, 'protocol.native-tools.bash-example') + ' '
          : languages.length > 1
            ? prompt(promptLanguage, 'protocol.native-tools.source') + ' '
            : '') +
        prompt(
          promptLanguage,
          'protocol.native-tools.execute',
          ExecutionObservabilityLimits.pageChars,
          ExecutionObservabilityLimits.maxPageChars
        ),
      observe: isFalse(this.config.observationPrograms)
        ? prompt(
            promptLanguage,
            'protocol.native-tools.observe-unavailable',
            this.config.observationUnavailableReason ??
              prompt(promptLanguage, 'protocol.program.readonly-unsupported'),
            ObservationLimits.defaultList,
            ObservationLimits.maxList,
            ObservationLimits.defaultReadChars,
            ObservationLimits.maxReadChars
          )
        : prompt(promptLanguage, 'protocol.native-tools.observe'),
      blobs: prompt(promptLanguage, 'protocol.native-tools.blobs'),
      done: prompt(promptLanguage, 'protocol.native-tools.done'),
    }
    this.response = {
      type: 'tools',
      tools: this.config.allowed.map((kind) => ({
        name: name(kind),
        description: descriptions[kind],
        schema:
          kind === 'done'
            ? NativeDoneSchema
            : kind === 'blobs'
              ? NativeBlobSchema
              : kind === 'observe'
                ? this.observationSchema
                : this.executionSchema,
      })),
    }
    // 文字答复与工具执行是并行的两条路：只写“直接回复文字”会让模型以为本轮不能执行。
    const actionNames = this.config.allowed
      .map((kind) => name(kind))
      .filter((tool) => tool !== name('done'))
      .join(', ')
    this.instructions = [
      this.config.allowed.includes('done')
        ? allowPlainReply
          ? actionNames
            ? prompt(promptLanguage, 'protocol.native-tools.plain', name('done'), actionNames)
            : prompt(promptLanguage, 'protocol.native-tools.answer', name('done'))
          : prompt(promptLanguage, 'protocol.native-tools.finish', name('done'))
        : '',
      (this.config.allowed.includes('execute') ||
        (this.config.allowed.includes('observe') && !isFalse(this.config.observationPrograms))) &&
      !isEmpty(Object.keys(this.inputs))
        ? prompt(
            promptLanguage,
            'protocol.native-tools.inputs',
            Object.keys(this.inputs)
              .map((key) => `host:${key}`)
              .join(', ')
          )
        : '',
    ]
      .filter(Boolean)
      .join('\n')
  }

  public reset(): void {
    this.text = ''
    this.calls = []
    this.records = []
    this.done = false
    this.completion = undefined
    this.finalMessage = undefined
    this.chars = 0
    this.ended = false
    this.previewIndex = 0
  }

  public push(text: string): readonly ActPreview[] {
    this.consume(text.length)
    this.text += text
    return [{ type: 'text', text }]
  }

  public acceptTool(call: ModelToolCall): readonly ActPreview[] {
    this.consume(JSON.stringify(call).length)
    const kind = this.config.allowed.find((kind) => nativeToolName(kind, this.config) === call.name)
    if (!kind || !call.id || call.id.length > 256 || this.calls.some((item) => item.id === call.id))
      throw protocolFailure(prompt(this.promptLanguage, 'protocol.native-validation.tool-call'))
    if (this.done)
      throw protocolFailure(prompt(this.promptLanguage, 'protocol.validation.after-done'))
    if (kind !== 'done' && this.records.length >= this.config.maxBlocks)
      throw protocolFailure(prompt(this.promptLanguage, 'protocol.validation.operation-budget'))
    const schema =
      kind === 'done'
        ? NativeDoneSchema
        : kind === 'blobs'
          ? NativeBlobSchema
          : kind === 'observe'
            ? this.observationSchema
            : this.executionSchema
    let input: NativeExecutionInput | NativeObservationInput | NativeBlobInput | NativeDoneInput
    const toolInput =
      kind === 'execute' || kind === 'observe'
        ? nativeProgramToolInput(call.input, this.promptLanguage)
        : call.input
    try {
      input = modelRequestEncoder.output(
        { type: 'json', name: call.name, description: '控制声明', schema },
        toolInput
      ) as typeof input
    } catch (error) {
      throw protocolFailure(
        prompt(
          this.promptLanguage,
          'protocol.native-validation.arguments',
          call.name,
          error instanceof Error ? error.message : String(error)
        )
      )
    }
    this.calls.push({ ...call, input })
    if (kind === 'done') {
      const { completion, message } = input as NativeDoneInput
      if (
        !isUndefined(completion) &&
        (!completion.trim() || completion.trim().length > GoalLimits.reasonChars)
      )
        throw protocolFailure(
          prompt(
            this.promptLanguage,
            'protocol.native-validation.completion-evidence',
            GoalLimits.reasonChars
          )
        )
      this.done = true
      this.completion = completion?.trim()
      // 流式文本可能在工具事件之前或之后到达，响应结束后才合并两个正文来源。
      this.finalMessage = message
      return []
    }
    const previews: ActPreview[] = []
    let record: ScriptProtocolRecord
    if (kind === 'blobs') {
      const { name, text } = input as NativeBlobInput
      record = { kind, args: [name], body: text }
    } else {
      const { code, options = {} } = input as NativeExecutionInput | NativeObservationInput
      if (JSON.stringify(options).length > this.config.maxHeaderChars)
        throw protocolFailure(
          prompt(this.promptLanguage, 'protocol.native-validation.options-budget')
        )
      record = { kind, args: [options], body: code }
      // 仅更新计划没有实际程序，也没有对应的执行位置。
      if (
        kind === 'execute' &&
        !code.trim() &&
        Object.keys(options).length === 1 &&
        Object.hasOwn(options, 'plan')
      ) {
        this.records.push(record)
        return previews
      }
      // 内嵌原文只补展示事件，不新增声明或改变程序绑定作用域。
      for (const [blobName, text] of Object.entries(options.blobs ?? {})) {
        const index = this.previewIndex++
        previews.push(
          { type: 'program', index, kind: 'blobs', blobName, phase: 'start', text: '' },
          { type: 'program', index, kind: 'blobs', phase: 'delta', text },
          { type: 'program', index, kind: 'blobs', phase: 'end', text: '' }
        )
      }
    }
    this.records.push(record)
    const index = this.previewIndex++
    const identity = programPreviewIdentity(kind, record.args[0])
    return [
      ...previews,
      {
        type: 'program',
        index,
        kind,
        ...identity,
        phase: 'start',
        text: '',
      },
      { type: 'program', index, kind, phase: 'delta', text: record.body },
      { type: 'program', index, kind, phase: 'end', text: '' },
    ]
  }

  public finish(): ActDecodedTurn {
    this.consume(0)
    this.ended = true
    const events: ActPreview[] = []
    const final = this.finalMessage
    if (final?.trim() && final.trim() !== this.text.trim()) {
      const text = `${this.text && !this.text.endsWith('\n') ? '\n' : ''}${final}`
      this.text += text
      events.push({ type: 'text', text })
    }
    // 验收依据不会展示给用户；完整响应缺少答复时先修复，不能静默完成任务。
    if (this.done && this.allowPlainReply && !this.text.trim())
      throw protocolFailure(prompt(this.promptLanguage, 'protocol.native-validation.final-reply'))
    const submission = compileScriptRecords(
      this.records,
      this.config,
      this.inputs,
      NativeExecutionSchema
    )
    if (
      this.canFinishText() &&
      !this.done &&
      (!this.allowPlainReply ||
        !this.config.allowed.includes('done') ||
        !this.text.trim() ||
        !isEmpty(this.calls)) &&
      isUndefined(submission.observe) &&
      isEmpty(submission.executions) &&
      isUndefined(submission.plan)
    ) {
      const tools = this.config.allowed
        .filter((kind) => kind !== 'blobs')
        .map((kind) => nativeToolName(kind, this.config))
        .join(' / ')
      const guidance = prompt(
        this.promptLanguage,
        this.allowPlainReply && this.config.allowed.includes('done')
          ? 'protocol.native-validation.plain-or-tool'
          : 'protocol.native-validation.tool-required',
        tools
      )
      throw protocolFailure(
        this.records.some((record) => record.kind === 'blobs')
          ? `${guidance}\n${prompt(this.promptLanguage, 'protocol.native-validation.unused-blob')}`
          : guidance
      )
    }
    return {
      message: this.text,
      // 无工具的普通答复也走既有完成校验；等待中的工作和活动目标不会因此绕过验收。
      done:
        this.done ||
        (this.allowPlainReply &&
          isEmpty(this.calls) &&
          Boolean(this.text.trim()) &&
          this.canFinishText() &&
          this.config.allowed.includes('done')),
      completion: this.completion,
      // 每个原生调用都需要持久配对回执，包括只含 blobs/done 的响应。
      submission: optionalWhen(!isEmpty(this.calls), submission),
      events,
    }
  }

  private consume(chars: number): void {
    if (this.ended) throw protocolFailure('完整响应只能接收一次')
    this.chars += chars
    if (this.chars > this.config.maxChars)
      throw protocolFailure(prompt(this.promptLanguage, 'protocol.validation.response-budget'))
  }
}
