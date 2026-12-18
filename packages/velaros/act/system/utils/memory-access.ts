import { createHash } from 'node:crypto'

import { AppError } from '@velaros-ai/core/error'
import type { MemoryScopePort } from '@velaros-ai/velaros/memory'

import { MemoryRecallLimits } from '../contract/constants.js'
import type { SessionMemoryAccess, SessionMemoryPort } from '../contract/requires.js'
import type { MemoryChangeReceipt, MemoryScopeKind } from '../types/memory.js'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

/** 校验统一记忆入口的主题、正文与已授权归属。 */
export function memoryText(value: string, maximum: number): string {
  const clean = value.trim()
  if (!clean || clean.length > maximum) throw new AppError('VALIDATION', '记忆内容或主题长度无效')
  return clean
}

/** 给后端条目 ID 加上模型可用的归属。 */
export function memoryId(scope: MemoryScopeKind, id: string): string {
  return `${scope}:${id}`
}

/** 拆开召回返回的条目 ID。 */
export function memoryReference(value: string): { scope: MemoryScopeKind; id: string } {
  const match = /^(user|project|person):(.+)$/u.exec(value)
  if (!match || value.length > MemoryRecallLimits.idChars)
    throw new AppError('VALIDATION', '请使用召回返回的记忆 ID')
  return { scope: match[1] as MemoryScopeKind, id: match[2]! }
}

/** 只把写入交给宿主授权的归属。 */
export function scopePort(access: SessionMemoryAccess, kind: MemoryScopeKind): SessionMemoryPort {
  const port = access.scopes[kind]
  if (!port) throw new AppError('PERMISSION', '当前会话没有此记忆归属的授权')
  return sessionMemoryPort(port)
}

/** Markdown 记忆库用同一套召回与版本检查；宿主也可注入自己的服务。 */
export function sessionMemoryPort(value: SessionMemoryPort | MemoryScopePort): SessionMemoryPort {
  if ('recall' in value) return value
  return {
    async recall(query, signal) {
      const needle = query.normalize('NFKC').toLowerCase()
      const topics = [...segmenter.segment(needle)]
        .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2)
        .map(({ segment }) => segment)
      return (await value.list(signal))
        .filter(({ validity }) => !validity || validity === 'active' || validity === 'manual')
        .map((entry) => {
          const content = [entry.id, entry.title, entry.description, ...entry.tags, entry.content]
            .join(' ')
            .normalize('NFKC')
            .toLowerCase()
          const hits = topics.filter((word) => content.includes(word)).length
          return { entry, score: content.includes(needle) ? topics.length + 1 : hits }
        })
        .filter(({ score }) => score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, MemoryRecallLimits.page)
        .map(({ entry: { id, content } }) => ({ id, text: content }))
    },
    async save(input, signal) {
      const id = input.id ?? createHash('sha256').update(input.requestId).digest('hex').slice(0, 32)
      const current = (await value.list(signal)).find((entry) => entry.id === id)
      if (input.id && !current) throw new AppError('NOT_FOUND', '待更新的记忆已不存在')
      if (!input.id && current) return { status: 'completed', id }
      const result = await value.save(
        {
          id,
          type: current?.type ?? 'work',
          title: input.text.split(/\r?\n/u, 1)[0]!.slice(0, 100),
          description: input.text.replace(/\s+/gu, ' ').slice(0, 200),
          content: input.text,
          expectedRevision: current?.revision ?? null,
        },
        signal
      )
      return { status: 'completed', id: result.id }
    },
    async remove(id, signal) {
      const current = (await value.list(signal)).find((entry) => entry.id === id)
      if (!current) return { status: 'completed', id, removed: false }
      const result = await value.remove({ id, expectedRevision: current.revision }, signal)
      return { status: 'completed', id, removed: result.removed }
    },
  }
}

/** 让 Kernel 的回执与后台实际完成状态保持一致。 */
export function writeEffect(receipt: MemoryChangeReceipt): 'none' | 'committed' | 'unknown' {
  if (receipt.status === 'completed') return receipt.removed === false ? 'none' : 'committed'
  return receipt.status === 'failed' ? 'none' : 'unknown'
}
