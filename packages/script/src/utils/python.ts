import type { OperationDescriptor } from '@velaros-ai/kernel'
import { PythonModuleBindings } from '../contract/constants.js'
import type { CodeRunRequest } from '../types/runner.js'

/** 对普通 Python 保持无桥。已接入桌面的宿主仍支持动态载入。操作始终在服务端核验。 */
export function pythonBindings(
  request: Pick<CodeRunRequest, 'source' | 'mode' | 'operations' | 'host'>
) {
  if (request.mode === 'observe') return []
  const granted = (id: string) => Boolean(request.operations[id]?.length)
  if (!/\bvelaros\b/u.test(request.source) && !PythonModuleBindings.computer.some(granted))
    return []
  return Object.entries(PythonModuleBindings).flatMap(([member, candidates]) => {
    const namespace = candidates.find(granted)
    if (!namespace) return []
    const info = request.host?.modules[namespace]
    const operations = info?.operations ?? request.operations[namespace]!
    return operations.length ? [{ member, namespace, operations, help: info?.operationHelp }] : []
  })
}

/** 仅在拒绝未配置的语言时构造替代列表，不尝试按另一种语言解释同一段源码。 */
export function unavailableLanguage(
  name: string,
  runner: {
    readonly python?: boolean
    readonly interpreters?: readonly string[]
  }
): string {
  const choices = ['node', ...(runner.python ? ['python'] : []), ...(runner.interpreters ?? [])]
  return `当前宿主未提供语言 ${name}。可用语言：${choices.join(', ')}。请按目标语言改写源码。`
}

/** 只投影一层字段名，避免在每次启动时解析 TS 或复制整份 Schema。 */
export function pythonOperationHelp(operation: OperationDescriptor): string {
  const { input, summary } = operation
  const ref = input.$ref?.split('/').at(-1)
  const shape = (ref && input.definitions?.[ref]) || input
  const args = Object.keys(shape.properties ?? {}).map((key) =>
    shape.required?.includes(key) ? key : key + '?'
  )
  return (summary + (args.length ? ' (' + args.join(', ') + ')' : '')).slice(0, 512)
}
