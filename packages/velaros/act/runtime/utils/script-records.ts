import { TaskPlanLimits } from '@velaros-ai/context'
import {
  isBoolean,
  isEmpty,
  isFalse,
  isObject,
  isPlainObject,
  isString,
  isTrue,
  isUndefined,
} from '@velaros-ai/core'
import { modelRequestEncoder } from '@velaros-ai/kernel'
import { CodeSurfaceLimits, type CodeRunnerApi } from '@velaros-ai/script'

import { ExecutionsModuleId, ExecutionWaitLimits } from '../../system/contract/constants.js'
import { ExecutionObservabilityLimits, ObservationLimits } from '../contract/constants.js'
import type { NativeExecutionControl, NativeExecutionInput } from '../types/native-tools.js'
import type { ScriptProtocolRecord, ScriptProtocolSubmission } from '../types/program.js'
import type { ScriptSubmission } from '../types/session.js'

import { scriptInputCopy } from './program-context.js'
import { executionLanguages, type protocolConfig, protocolFailure } from './script-protocol.js'
import { checkScriptSubmission } from './script-submission.js'

/** 只传递展示所需的声明字段，程序是否可执行仍由整轮协议检查决定。 */
export function programPreviewIdentity(
  kind: ScriptProtocolRecord['kind'],
  first: unknown
): { blobName?: string; language?: string } {
  if (kind === 'blobs' && isString(first)) return { blobName: first }
  if (kind === 'execute' && isPlainObject(first) && isString(first.language))
    return { language: first.language }
  return {}
}

/** 仅分发已校验的结构化控制，固定源码用于展示与归档。保留 Kernel 授权与回执，壁钟由调度器管理。 */
export function controlRunner(control: NativeExecutionControl): CodeRunnerApi {
  const { kind, ...input } = control
  return {
    environment: 'node',
    async run(_request, dispatch, _log, signal) {
      signal?.throwIfAborted()
      const { value, error } = await dispatch(
        { callId: 1, namespace: ExecutionsModuleId, operation: kind, input },
        () => () => {}
      )
      signal?.throwIfAborted()
      return error ? { ok: false, error, logs: [] } : { ok: true, value, logs: [] }
    },
  }
}

/** 两种传输共用声明绑定与预检，完整响应通过后才交给运行时。 */
export function compileScriptRecords(
  records: readonly ScriptProtocolRecord[],
  config: ReturnType<typeof protocolConfig>,
  inputs: Readonly<Record<string, unknown>>,
  executionSchema: Readonly<Record<string, unknown>>
): ScriptProtocolSubmission {
  const blobs: Record<string, string> = Object.create(null)
  for (const record of records.filter((record) => record.kind === 'blobs')) {
    const name = record.args[0]
    if (record.args.length !== 1 || !isString(name) || !name || name.length > 256)
      throw protocolFailure('blobs 必须提供一个非空名称', record.line)
    if (Object.hasOwn(blobs, name)) throw protocolFailure(`原文名称重复：${name}`, record.line)
    blobs[name] = record.body
  }
  let observe: ScriptProtocolSubmission['observe']
  let plan: ScriptProtocolSubmission['plan']
  let observationTurns: number | undefined
  let planOnly = false
  const executions: Array<ScriptProtocolSubmission['executions'][number]> = []
  for (const record of records.filter((record) => record.kind !== 'blobs')) {
    if (record.args.length > 1) throw protocolFailure('程序声明最多接受一个选项对象', record.line)
    const options = !isEmpty(record.args) ? record.args[0] : {}
    if (!isPlainObject(options)) throw protocolFailure('程序选项必须是对象', record.line)
    const {
      lease,
      async: background,
      timeoutMs,
      control,
      inputRef,
      clear,
      history,
      plan: steps,
      ...fields
    } = options as Record<string, unknown>
    if (!isUndefined(lease)) {
      const turns =
        lease === 'once'
          ? 1
          : isPlainObject(lease) && Object.keys(lease).length === 1
            ? lease.turns
            : undefined
      if (
        record.kind !== 'observe' ||
        history ||
        clear ||
        typeof turns !== 'number' ||
        !Number.isSafeInteger(turns) ||
        turns < 1 ||
        turns > ObservationLimits.leaseTurns
      )
        throw protocolFailure('观察租约无效', record.line)
      observationTurns = turns
    }
    if (!isUndefined(steps)) {
      if (record.kind !== 'execute' || !isUndefined(control) || !isUndefined(plan))
        throw protocolFailure('只允许为一次业务执行提交计划，执行控制不接受计划', record.line)
      try {
        const checked = modelRequestEncoder.output(
          { type: 'json', name: 'exec', description: '任务计划', schema: executionSchema },
          { code: '', options: { plan: steps } }
        ) as NativeExecutionInput
        plan = checked.options!.plan!
        if (
          plan.length > TaskPlanLimits.steps ||
          plan.some(({ title }) => !title.trim() || title.length > TaskPlanLimits.titleChars)
        )
          throw protocolFailure(
            `计划最多 ${TaskPlanLimits.steps} 步，标题需有 1 到 ${TaskPlanLimits.titleChars} 个字符`,
            record.line
          )
        for (const [index, step] of plan.entries()) {
          const { after = [], waitFor = [] } = step
          if (
            after.length !== new Set(after).size ||
            after.some((n) => !Number.isSafeInteger(n) || n < 1 || n > index) ||
            waitFor.length > TaskPlanLimits.steps ||
            new Set(waitFor).size !== waitFor.length ||
            waitFor.some(
              (id) => !id.trim() || id !== id.trim() || id.length > TaskPlanLimits.titleChars
            )
          )
            throw protocolFailure(
              '步骤依赖必须是之前的步骤序号或不重复的执行、子任务身份',
              record.line
            )
          if (
            (step.status === 'done' || step.status === 'in_progress') &&
            after.some((n) => plan![n - 1]!.status !== 'done')
          )
            throw protocolFailure('前置步骤尚未完成', record.line)
        }
      } catch (error) {
        throw protocolFailure(error instanceof Error ? error.message : String(error), record.line)
      }
      if (!record.body.trim() && Object.keys(options).length === 1 && isEmpty(Object.keys(blobs))) {
        planOnly = true
        continue
      }
    }
    if (record.kind === 'observe' && !isUndefined(observe))
      throw protocolFailure('一份响应最多更新一次观察', record.line)
    if (
      record.kind === 'observe' &&
      isFalse(config.observationPrograms) &&
      !Object.hasOwn(options, 'history') &&
      !Object.hasOwn(options, 'clear')
    )
      throw protocolFailure(
        `只读程序观察不可用：${config.observationUnavailableReason ?? '宿主未声明只读程序约束支持'}；此入口只接受空源码与独立 history 或 clear:true 选项`,
        record.line
      )
    if (
      (record.kind === 'observe' &&
        (Object.hasOwn(options, 'async') ||
          Object.hasOwn(options, 'language') ||
          Object.hasOwn(options, 'timeoutMs'))) ||
      (!isUndefined(background) && !isBoolean(background) && background !== 'service')
    )
      throw protocolFailure(
        '调度选项无效：async 必须是布尔值或 service；observe 不接受 async、language 或 timeoutMs，请去掉这些执行专用字段',
        record.line
      )
    if (!isUndefined(history)) {
      if (
        record.kind !== 'observe' ||
        Object.keys(options).length !== 1 ||
        !isEmpty(record.body) ||
        !isEmpty(Object.keys(blobs))
      )
        throw protocolFailure(
          '历史观察只能提供 history 选项并使用空源码，不能附带其他程序或原文选项',
          record.line
        )
      try {
        const candidate = scriptInputCopy({ observe: { history } })
        checkScriptSubmission(candidate)
        observe = candidate.observe
      } catch (error) {
        throw protocolFailure(error instanceof Error ? error.message : String(error), record.line)
      }
      continue
    }
    if (!isUndefined(control)) {
      if (
        record.kind !== 'execute' ||
        background ||
        record.body.trim() ||
        !isEmpty(Object.keys(fields)) ||
        !isUndefined(inputRef) ||
        !isUndefined(clear) ||
        !isEmpty(Object.keys(blobs))
      )
        throw protocolFailure('执行控制只接受空源码、control 与调度选项', record.line)
      let checked: NativeExecutionInput
      try {
        checked = modelRequestEncoder.output(
          { type: 'json', name: 'exec', description: '执行控制', schema: executionSchema },
          { code: '', options }
        ) as NativeExecutionInput
      } catch (error) {
        throw protocolFailure(
          `执行控制参数无效：${error instanceof Error ? error.message : String(error)}`,
          record.line
        )
      }
      const command = checked.options!.control!
      const { kind, ...target } = command
      const controlTimeout =
        command.kind === 'wait' && isUndefined(command.waitMs)
          ? undefined
          : ExecutionObservabilityLimits.controlTimeoutMs +
            (kind === 'wait' ? ExecutionWaitLimits.maxMs : 0)
      const title = { read: '读取执行状态', wait: '等待执行完成', stop: '停止指定执行' }[kind]
      const source = `// ${title}\nimport {executions} from 'velaros:system'; export default await executions.${kind}(${JSON.stringify(target)});`
      const candidate = {
        execute: {
          source,
          retainTurns: 1,
          ...(isUndefined(timeoutMs) ? {} : { timeoutMs }),
        },
      }
      checkScriptSubmission(candidate)
      executions.push({
        program: {
          ...candidate.execute,
          ...(isUndefined(controlTimeout)
            ? {}
            : {
                timeoutMs: Math.min(
                  (timeoutMs as number | undefined) ?? controlTimeout,
                  controlTimeout
                ),
              }),
        },
        async: false,
        control: command,
      })
      continue
    }
    if (!isUndefined(clear)) {
      if (
        !isTrue(clear) ||
        record.kind !== 'observe' ||
        Object.keys(options).length !== 1 ||
        !isEmpty(record.body)
      )
        throw protocolFailure('清除观察必须仅提供 clear:true 选项并使用空源码', record.line)
      observe = null
      continue
    }
    if (!isUndefined(inputRef)) {
      if (
        'input' in fields ||
        !isString(inputRef) ||
        !inputRef.startsWith('host:') ||
        !Object.hasOwn(inputs, inputRef.slice(5))
      )
        throw protocolFailure('宿主参数引用无效或与 input 冲突', record.line)
      fields.input = inputs[inputRef.slice(5)]
    }
    if ('source' in fields || 'retainTurns' in fields || 'retain' in fields || 'format' in fields)
      throw protocolFailure('源码只通过 code 或正文提交，保留策略由宿主管理', record.line)
    const reference = 'sourceRef' in fields || 'edits' in fields || 'snapshot' in fields
    const sourceAssertion =
      record.kind === 'execute' &&
      'sourceRef' in fields &&
      'edits' in fields &&
      !('snapshot' in fields) &&
      !isEmpty(record.body)
        ? record.body
        : undefined
    if (reference && !isEmpty(record.body) && isUndefined(sourceAssertion))
      throw protocolFailure('引用或编辑模式必须使用空源码', record.line)
    if (sourceAssertion && sourceAssertion.length > CodeSurfaceLimits.sourceChars)
      throw protocolFailure(
        `用于核对的完整源码最多 ${CodeSurfaceLimits.sourceChars} 字符`,
        record.line
      )
    const languages = executionLanguages(config)
    if (
      !isUndefined(fields.language) &&
      (languages.length === 1 || !isString(fields.language) || !languages.includes(fields.language))
    )
      throw protocolFailure(`当前可用语言：${languages.join(', ')}`, record.line)
    if (!isUndefined(fields.pipe) && !config.interpreters)
      throw protocolFailure('当前宿主不支持 pipe', record.line)
    const program: Record<string, unknown> = { ...fields }
    if (!reference) program.source = record.body
    if (!isEmpty(Object.keys(blobs))) {
      if (
        program.blobs &&
        isObject(program.blobs) &&
        Object.keys(program.blobs).some((name) => Object.hasOwn(blobs, name))
      )
        throw protocolFailure('原文绑定与程序内 blobs 重名', record.line)
      if (program.blobs && !isPlainObject(program.blobs))
        throw protocolFailure('blobs 必须是对象', record.line)
      program.blobs = { ...(program.blobs as Optional<Record<string, string>>), ...blobs }
    }
    let parsed: ScriptSubmission
    if (record.kind === 'execute') {
      program.retainTurns = config.defaultRetain
      if (!isUndefined(timeoutMs)) program.timeoutMs = timeoutMs
    }
    try {
      const candidate = scriptInputCopy({ [record.kind]: program })
      checkScriptSubmission(candidate)
      if (
        candidate.execute &&
        'source' in candidate.execute &&
        candidate.execute.pipe?.some((step) => !languages.includes(step.language))
      )
        throw protocolFailure(`pipe 可用语言：${languages.join(', ')}`, record.line)
      parsed = candidate
    } catch (error) {
      throw protocolFailure(error instanceof Error ? error.message : String(error), record.line)
    }
    if (record.kind === 'observe') observe = parsed.observe
    else
      executions.push({
        program: parsed.execute!,
        async: background,
        ...(isUndefined(sourceAssertion) ? {} : { sourceAssertion }),
      })
  }
  if (planOnly && (!isEmpty(executions) || !isUndefined(observe)))
    throw protocolFailure('独立更新计划时只提交一个空源码声明')
  // @N 仅在本次提交内引用第 N 个执行。整批验证后才会生成真实执行身份。
  for (const step of plan ?? [])
    for (const id of step.waitFor ?? []) {
      if (!id.startsWith('@')) continue
      const item = executions[Number(id.slice(1)) - 1]
      if (!/^@[1-9]\d*$/.test(id) || !item || item.control || item.async === 'service')
        throw protocolFailure('waitFor 中 @N 只能引用本批第 N 个有限程序，从 1 计数')
    }
  return {
    observe,
    executions,
    ...(isUndefined(plan) ? {} : { plan }),
    ...(observationTurns ? { observationTurns } : {}),
  }
}
