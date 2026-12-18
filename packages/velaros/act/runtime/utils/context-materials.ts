import { isArray, isPlainObject, isString } from '@velaros-ai/core'

import { prompt } from './prompts.generated.js'

/** 只展开整理协议的正文槽；归档不变，业务 JSON 字符串不递归解码。 */
export function contextMaterialPrompt(serialized: string, promptLanguage?: 'en' | 'zh'): string {
  const value: unknown = JSON.parse(serialized)
  const bodies: string[] = []
  const pages = (items: unknown, path: string): unknown => {
    if (!isArray(items)) return items
    return items.map((item, index) => {
      if (!isPlainObject(item) || !isString(item.text)) return item
      const { text, ...metadata } = item
      const pointer = `${path}/${index}/text`
      bodies.push(JSON.stringify({ ...metadata, pointer, shownChars: text.length }), text)
      return { ...metadata, bodyPointer: pointer, shownChars: text.length }
    })
  }
  if (!isPlainObject(value)) return serialized
  const header = { ...value }
  if (Object.hasOwn(header, 'records')) header.records = pages(header.records, '/records')
  if (isPlainObject(header.material)) {
    const material = { ...header.material }
    for (const key of ['inputs', 'recent'])
      if (Object.hasOwn(material, key)) material[key] = pages(material[key], `/material/${key}`)
    header.material = material
  }
  return [
    prompt(promptLanguage, 'maintenance.material.header'),
    JSON.stringify(header),
    ...bodies,
  ].join('\n')
}

/** 原生工具要求对象根；仅展开生成合同的根引用，保留全部定义与严格字段约束。 */
export function contextMaterialInput(
  schema: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const definitions = schema.definitions as Readonly<Record<string, Record<string, unknown>>>
  return { ...definitions[(schema.$ref as string).split('/').at(-1)!], definitions }
}

/** 整理结果区分直接观察、模型归因和真实验证。 */
export function contextEvidenceGuidance(promptLanguage?: 'en' | 'zh'): string {
  return prompt(promptLanguage, 'maintenance.guidance.evidence')
}

/** 从生成的 submit 合同中选出只读历史叙事子树，不向后台模型暴露其他补丁字段。 */
export function historyNarrativeInput(schema: Readonly<Record<string, unknown>>, review = false) {
  const root = contextMaterialInput(schema)
  const properties = root.properties as Record<string, { $ref: string }>
  const definitions: Record<string, unknown> = {}
  const visit = (node: unknown) => {
    if (!isPlainObject(node) && !isArray(node)) return
    if (isPlainObject(node) && isString(node.$ref)) {
      const key = node.$ref.split('/').at(-1)!
      if (Object.hasOwn(definitions, key)) return
      definitions[key] = (root.definitions as Record<string, unknown>)[key]
      visit(definitions[key])
    } else for (const child of Object.values(node)) visit(child)
  }
  visit(properties.volume)
  const narrative = contextMaterialInput({ ...properties.volume, definitions })
  if (!review) return narrative
  // 建议只存在于本次后台提交协议，不能成为可写的计划补丁。
  return {
    ...narrative,
    properties: {
      ...(narrative.properties as Record<string, unknown>),
      suggestedChecks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['step', 'resultId', 'check'],
          properties: {
            step: { type: 'integer' },
            resultId: { type: 'string' },
            check: { type: 'string' },
          },
        },
      },
    },
  }
}
