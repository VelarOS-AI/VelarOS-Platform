import { isFalse, isPlainObject, isString } from '@velaros-ai/core'

import { ObservationLimits } from '../contract/constants.js'
import type { ScriptProtocolOptions } from '../types/runtime.js'

import { prompt } from './prompts.generated.js'
import { protocolConfig, protocolFailure } from './script-protocol.js'

/** 保留 exec 的原生入口名，其余声明遵循宿主命名。 */
export function nativeToolName(
  kind: 'blobs' | 'observe' | 'execute' | 'done',
  options: ScriptProtocolOptions
): string {
  return options.names?.[kind] === 'execute' && kind === 'execute'
    ? 'exec'
    : (options.names?.[kind] ?? (kind === 'execute' ? 'exec' : kind))
}

/** 部分工具传输会把 options 对象编码成字符串。解开一层后仍按原合同检查。 */
export function nativeProgramToolInput(input: unknown, language?: 'en' | 'zh'): unknown {
  if (!isPlainObject(input) || !isString(input.options)) return input
  try {
    const options: unknown = JSON.parse(input.options)
    if (isPlainObject(options)) return { ...input, options }
  } catch {
    // arch-guard:silent-catch-ok 解析失败与非对象共用下面的合同错误。
  }
  throw protocolFailure(prompt(language, 'protocol.native-validation.options-object'))
}

/** 原生传输的固定用法：按工具名称与 JSON 参数描述，示例随当前许可裁剪。 */
export function nativeProtocolRules(
  options: ScriptProtocolOptions,
  promptLanguage?: 'en' | 'zh'
): string {
  const config = protocolConfig(options)
  const { allowed, defaultRetain } = config
  const observationPrograms = allowed.includes('observe') && !isFalse(config.observationPrograms)
  const name = (kind: 'blobs' | 'observe' | 'execute' | 'done') => nativeToolName(kind, config)
  const hasProgram = allowed.includes('execute') || observationPrograms
  return [
    prompt(promptLanguage, 'protocol.native.intro'),
    allowed.includes('execute') || allowed.includes('observe')
      ? prompt(promptLanguage, 'protocol.native.source')
      : '',
    hasProgram ? prompt(promptLanguage, 'protocol.native.options') : '',
    hasProgram
      ? prompt(
          promptLanguage,
          'protocol.native.raw-content',
          allowed.includes('execute') ? name('execute') : name('observe'),
          JSON.stringify({
            code: 'import {blobs} from "velaros:program"; console.log(blobs.content)',
            options: { blobs: { content: prompt(promptLanguage, 'protocol.native.example-raw') } },
          })
        )
      : '',
    hasProgram ? prompt(promptLanguage, 'protocol.native.source-reuse') : '',
    allowed.includes('execute')
      ? prompt(
          promptLanguage,
          'protocol.native.execute',
          name('execute'),
          JSON.stringify({
            code: '',
            options: { control: { kind: 'wait', executionId: '<executionId>' } },
          }),
          defaultRetain
        )
      : '',
    observationPrograms ? prompt(promptLanguage, 'protocol.native.observe', name('observe')) : '',
    allowed.includes('observe') && allowed.includes('execute')
      ? prompt(promptLanguage, 'protocol.native.observe-separate', name('observe'), name('execute'))
      : '',
    allowed.includes('observe')
      ? prompt(
          promptLanguage,
          'protocol.native.observe-clear',
          name('observe'),
          JSON.stringify({ code: '', options: { clear: true } })
        )
      : '',
    observationPrograms
      ? prompt(
          promptLanguage,
          'protocol.native.observe-edits',
          name('observe'),
          JSON.stringify({
            code: '',
            options: {
              edits: [
                {
                  oldText: prompt(promptLanguage, 'protocol.native.example-old'),
                  newText: prompt(promptLanguage, 'protocol.native.example-new'),
                },
              ],
            },
          })
        )
      : '',
    observationPrograms
      ? prompt(
          promptLanguage,
          'protocol.native.observe-refresh',
          name('observe'),
          JSON.stringify({
            code: '',
            options: {
              sourceRef: prompt(promptLanguage, 'protocol.native.example-source'),
              refresh: true,
            },
          })
        )
      : '',
    allowed.includes('observe')
      ? prompt(
          promptLanguage,
          'protocol.native.observe-history',
          name('observe'),
          JSON.stringify({ code: '', options: { history: { kind: 'list' } } }),
          ObservationLimits.defaultList,
          ObservationLimits.maxList,
          JSON.stringify({
            code: '',
            options: {
              history: {
                kind: 'read',
                snapshotId: prompt(promptLanguage, 'protocol.native.example-snapshot'),
                pointer: '/result',
                offset: 0,
                limit: ObservationLimits.defaultReadChars,
              },
            },
          }),
          ObservationLimits.defaultReadChars,
          ObservationLimits.maxReadChars
        )
      : '',
    allowed.includes('blobs')
      ? prompt(
          promptLanguage,
          'protocol.native.blobs',
          name('blobs'),
          JSON.stringify({
            name: 'content',
            text: prompt(promptLanguage, 'protocol.native.example-preserved'),
          })
        )
      : '',
    allowed.includes('blobs') && hasProgram
      ? prompt(
          promptLanguage,
          'protocol.native.blobs-scope',
          name('blobs'),
          allowed.includes('execute') ? name('execute') : name('observe')
        )
      : '',
    allowed.includes('done')
      ? prompt(
          promptLanguage,
          'protocol.native.done',
          name('done'),
          JSON.stringify({
            message: prompt(promptLanguage, 'protocol.native.example-reply'),
            completion: prompt(promptLanguage, 'protocol.native.example-completion'),
          })
        )
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}
