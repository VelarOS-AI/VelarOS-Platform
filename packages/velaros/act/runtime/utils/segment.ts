import type { ContextRecord, ContextRef } from '@velaros-ai/context'
import { Log } from '@velaros-ai/core'
import { isEmpty, isPlainObject } from '@velaros-ai/core'

import type {
  FoldedGoals,
  LedgerList,
  SegmentHandoff,
  SegmentLedgers,
  VolumeNarrativeRecord,
  VolumeView,
} from '../types/segment.js'

import { prompt } from './prompts.generated.js'
import { ActRuntimeTuning } from './tuning.js'

/** 引用卡只含身份与召回方式，内容确定，重复渲染逐字相同。 */
export function historyReference(record: ContextRecord): string {
  return JSON.stringify({
    origin: record.kind === 'assistant' ? 'assistant-script' : 'runtime-execution',
    sequence: record.sequence,
    ref: record.ref,
    representation: 'reference',
    bodyIncluded: false,
    totalChars: record.chars,
    reason: 'lease-expired-or-released',
    read: {
      module: 'velaros:system',
      export: 'materials',
      operation: 'read',
      input: { ref: record.ref },
    },
  })
}

/** 冻结正文首行的元数据说明它是全文还是摘录。 */
export function frozenRepresentation(content: string): 'full' | 'excerpt' {
  try {
    return JSON.parse(content.slice(0, content.indexOf('\n'))).representation === 'excerpt'
      ? 'excerpt'
      : 'full'
  } catch {
    Log.tag('ActRuntime').debug('segment 已进入异常处理或降级分支')
    return 'full'
  }
}

/** 模型响应里第一个控制段之前的第一行说明文字。 */
export function responseProse(text: string): Optional<string> {
  const lines = text.split('\n')
  const control = lines.findIndex((line) => line.startsWith('@@'))
  return (control < 0 ? lines : lines.slice(0, control)).find((line) => line.trim())?.trim()
}

/** 归档正文按 JSON 解析；不是 JSON 的旧记录当作没有结构的正文。 */
export function archivedJson(raw: Nullable<string>): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw)
    return isPlainObject(value) ? value : {}
  } catch {
    Log.tag('ActRuntime').debug('segment 已进入异常处理或降级分支')
    return {}
  }
}

/** 截到 limit 个字符，截掉的部分用省略号标出。 */
export function clipped(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 截到骨架每行的上限。 */
export function skeletonLine(text: string): string {
  return clipped(text, ActRuntimeTuning.volumeLineChars)
}

/** 底座里的长期单：否定尝试跨卷累积，未解问题取最新写下的叙事，用户约束取输入摘要；各自去重，最新的在前。 */
export function segmentLedgers(
  narratives: readonly VolumeNarrativeRecord[],
  constraints: ReadonlyArray<{ readonly ref: ContextRef; readonly items: readonly string[] }>
): SegmentLedgers {
  const latest = narratives.at(-1)
  return {
    negativeAttempts: ledgerList(
      [...narratives]
        .reverse()
        .map((item) => ({ ref: item.ref, items: item.narrative.negativeAttempts }))
    ),
    unresolved: ledgerList(latest ? [{ ref: latest.ref, items: latest.narrative.unresolved }] : []),
    constraints: ledgerList(constraints),
  }
}

/** 按出处顺序去重并截短；超出条数上限的只计数，保留它们出处的引用。 */
function ledgerList(
  groups: ReadonlyArray<{ readonly ref: ContextRef; readonly items: readonly string[] }>
): LedgerList {
  const seen = new Set<string>()
  const items: string[] = []
  const sources: ContextRef[] = []
  let omitted = 0
  for (const group of groups)
    for (const item of group.items) {
      const text = item.trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      if (items.length < ActRuntimeTuning.ledgerItems) {
        items.push(clipped(text, ActRuntimeTuning.ledgerItemChars))
        continue
      }
      omitted++
      if (
        sources.length < ActRuntimeTuning.ledgerSources &&
        !sources.some((ref) => ref.id === group.ref.id)
      )
        sources.push(group.ref)
    }
  return { items, omitted, sources }
}

/** 有界长期单增量：正文保留最新项，省略来源仍可分页回到不可变历史。 */
export function extendLedger(
  previous: LedgerList,
  groups: ReadonlyArray<{ readonly ref: ContextRef; readonly items: readonly string[] }>
): LedgerList {
  const next = ledgerList(groups)
  const seen = new Set(next.items)
  const items = [...next.items]
  let omitted = previous.omitted + next.omitted
  for (const item of previous.items) {
    if (seen.has(item)) continue
    seen.add(item)
    if (items.length < ActRuntimeTuning.ledgerItems) items.push(item)
    else omitted++
  }
  return {
    items,
    omitted,
    sources: [...next.sources, ...groups.map((group) => group.ref), ...previous.sources]
      .filter((ref, index, all) => all.findIndex((item) => item.id === ref.id) === index)
      .slice(0, ActRuntimeTuning.ledgerSources),
  }
}

/** 一张长期单在底座里的一行；空单不占行。 */
function ledgerLine(label: string, list: LedgerList, promptLanguage?: 'en' | 'zh'): string[] {
  if (isEmpty(list.items)) return []
  const omitted = list.omitted
    ? prompt(
        promptLanguage,
        'context.segment.omitted-ledger',
        list.omitted,
        JSON.stringify(list.sources)
      )
    : ''
  return [
    prompt(promptLanguage, 'context.segment.ledger', label, JSON.stringify(list.items), omitted),
  ]
}

/** 超出骨架上限时保留开头约三分之一和结尾，中间只记省略的行数。 */
export function boundedSkeleton(lines: readonly string[], promptLanguage?: 'en' | 'zh'): string {
  const limit = ActRuntimeTuning.volumeSkeletonChars
  const text = lines.join('\n')
  if (text.length <= limit) return text
  const head: string[] = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > limit / 3) break
    head.push(line)
    used += line.length + 1
  }
  const tail: string[] = []
  for (const line of [...lines].reverse()) {
    if (used + line.length + 1 > limit - 40) break
    tail.unshift(line)
    used += line.length + 1
  }
  return [
    ...head,
    prompt(
      promptLanguage,
      'context.segment.omitted-lines',
      lines.length - head.length - tail.length
    ),
    ...tail,
  ].join('\n')
}

/** 较早的卷在目录里保留一段摘要或骨架节选；最新一卷已有完整骨架和叙事。 */
function earlierVolumeDigest(view: VolumeView): Optional<string> {
  const source = view.narrative?.summary || view.volume.skeleton || ''
  const text = source.replace(/\s+/gu, ' ').trim()
  return text ? clipped(text, ActRuntimeTuning.volumeDigestChars) : undefined
}

/**
 * 段底座正文：卷目录、最近一卷的骨架与叙事、长期单、段起点之前的任务目标、段起点的笔记快照。
 * 整段请求里它逐字不变，笔记的新版本出现在最后一条消息里。
 */
export function segmentBase(
  input: {
    readonly handoff?: SegmentHandoff
    readonly index: number
    readonly from: number
    readonly volumes: readonly VolumeView[]
    readonly ledgers: SegmentLedgers
    readonly goals: FoldedGoals
    readonly notes: ReadonlyArray<{ readonly text: string } & Record<string, unknown>>
    /** 超出卡片数的驻留笔记数。 */
    readonly omitted: number
  },
  promptLanguage?: 'en' | 'zh'
): string {
  const latest = input.volumes.at(-1)
  return [
    prompt(promptLanguage, 'context.segment.base', input.index, input.from),
    ...(input.handoff
      ? [prompt(promptLanguage, 'context.segment.handoff'), JSON.stringify(input.handoff)]
      : []),
    ...(!isEmpty(input.volumes)
      ? [
          prompt(promptLanguage, 'context.segment.volumes'),
          ...input.volumes.map((view, index) => {
            const { ref, volume, narrative } = view
            const latest = input.volumes.length - 1
            const digest =
              index < latest && index >= latest - ActRuntimeTuning.volumeDigests
                ? earlierVolumeDigest(view)
                : undefined
            return JSON.stringify({
              level: volume.level,
              from: volume.from,
              through: volume.through,
              turns: volume.turns,
              results: volume.results,
              failures: volume.failures,
              effects: volume.effects,
              inputs: volume.inputs,
              notes: volume.notes,
              ref,
              ...(digest ? { digest } : {}),
            })
          }),
          prompt(
            promptLanguage,
            'context.segment.latest',
            latest!.volume.from + 1,
            latest!.volume.through
          ),
          latest!.volume.skeleton || prompt(promptLanguage, 'context.segment.narrative-only'),
          ...(latest!.narrative
            ? [
                prompt(promptLanguage, 'context.segment.narrative'),
                JSON.stringify(latest!.narrative),
              ]
            : []),
        ]
      : []),
    ...ledgerLine(
      prompt(promptLanguage, 'context.segment.negative'),
      input.ledgers.negativeAttempts,
      promptLanguage
    ),
    ...ledgerLine(
      prompt(promptLanguage, 'context.segment.unresolved'),
      input.ledgers.unresolved,
      promptLanguage
    ),
    ...ledgerLine(
      prompt(promptLanguage, 'context.segment.constraints'),
      input.ledgers.constraints,
      promptLanguage
    ),
    ...(!isEmpty(input.goals.items)
      ? [
          prompt(promptLanguage, 'context.segment.earlier-goals'),
          ...input.goals.items.map(
            ({ line, ...metadata }) => `${JSON.stringify(metadata)} ${line}`
          ),
          ...(input.goals.omitted
            ? [prompt(promptLanguage, 'context.segment.omitted-goals', input.goals.omitted)]
            : []),
        ]
      : []),
    prompt(promptLanguage, 'context.segment.notes'),
    ...input.notes.flatMap(({ text, ...metadata }) => [JSON.stringify(metadata), text]),
    ...(input.omitted
      ? [prompt(promptLanguage, 'context.segment.omitted-notes', input.omitted)]
      : []),
  ].join('\n')
}
