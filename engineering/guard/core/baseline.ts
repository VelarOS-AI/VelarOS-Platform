import { existsSync, readFileSync } from 'node:fs'

import { writeFileAtomically } from '../utils/atomicWrite.js'

import { computeFingerprint, type Violation, violationKey } from './violation.js'

/** 冻结身份同时包含规则指纹、违规正文摘要与出现配额；文件按键排序写出。 */
interface BaselineEntry {
  checkId: string
  ruleId: string
  fingerprint: string
  message: string
  file?: string
  addedAt?: string
  /** 与行号无关的违规正文摘要，必须与当前违规一致。 */
  contentDigest: string
  /** 同一指纹和摘要允许出现几次；省略表示1次。 */
  count?: number
}

interface BaselineFile {
  version: 1
  entries: readonly BaselineEntry[]
}

/** 指纹命中但没能豁免的记录——审查用，说明基线里冻的不是眼前这条（或者已经冻满了）。 */
interface BaselineContentMismatch {
  entry: BaselineEntry
  /** 当前这条同 fingerprint 的违规。 */
  violation: Violation
  /**
   * `content` = 该指纹下所有条目的内容摘要都对不上（行号撞车，冻的是另一条违规）；
   * `quota`   = 内容对得上，但这条冻结记录的配额已经用完（同形态违规变多了）。
   */
  kind: 'content' | 'quota'
}

/** 一个豁免键下的额度：条目本体 + 总配额。**不可变**——用了多少记在 {@link BaselineScan} 里。 */
interface WaiverSlot {
  entries: readonly BaselineEntry[]
  capacity: number
}

/**
 * 内存中的 baseline：一份**只读**的冻结事实，构造时加载，查询时按 violationKey 命中。
 *
 * 这里不存「本趟用掉了多少配额」。判定带副作用是个陷阱：`--fix` 会把同一份 baseline
 * 连着跑好几趟（每轮修复后重跑全部 check），查一次扣一次的话，第二趟拿到的是被第一趟
 * 耗尽的配额，于是本该豁免的存量违规集体变红——`run --fix` 判红、`verify` 判绿，
 * 同一棵树两个答案。账要单独开：见 {@link BaselineScan}。
 */
class Baseline {
  /** `checkId::ruleId::fingerprint::<digest>` → 额度。同一指纹可以冻多条不同内容。 */
  private readonly slots: ReadonlyMap<string, WaiverSlot>
  /** `checkId::ruleId::fingerprint` → 该指纹下的全部条目，用于识别「撞上了但内容不符」。 */
  private readonly byFingerprint: ReadonlyMap<string, readonly BaselineEntry[]>

  constructor(entries: readonly BaselineEntry[]) {
    const slots = new Map<string, { entries: BaselineEntry[]; capacity: number }>()
    const byFingerprint = new Map<string, BaselineEntry[]>()
    for (const entry of entries) {
      const waiverKey = waiverKeyFromBaselineEntry(entry)
      const slot = slots.get(waiverKey) ?? { entries: [], capacity: 0 }
      slot.entries.push(entry)
      slot.capacity += normalizeEntryCount(entry.count)
      slots.set(waiverKey, slot)

      const key = keyFromBaselineEntry(entry)
      const bucket = byFingerprint.get(key)
      if (bucket) bucket.push(entry)
      else byFingerprint.set(key, [entry])
    }
    this.slots = slots
    this.byFingerprint = byFingerprint
  }

  /**
   * 开一本新账，用来过一遍**一趟**扫描的违规。
   *
   * 每趟一本：账本不共享，配额就不可能跨趟串味。想多跑一趟的调用方只需要再开一本，
   * 不需要记得「重置」什么——没有可忘的步骤，就没有这一类 bug。
   */
  public openScan(): BaselineScan {
    return new BaselineScan(this.slots, this.byFingerprint)
  }

  /** 指纹相同的条目是否多于一条——说明该指纹本身没有区分力。 */
  public get collidingFingerprintCount(): number {
    let count = 0
    for (const bucket of this.byFingerprint.values()) {
      if (bucket.length > 1) count += 1
    }
    return count
  }

  /** 全部条目（含未命中），供 baseline 命令做合并写回。 */
  public get allEntries(): BaselineEntry[] {
    const result: BaselineEntry[] = []
    for (const slot of this.slots.values()) result.push(...slot.entries)
    return result
  }
}

/**
 * 一趟扫描的豁免账：配额消耗与指纹撞车都记在这里，{@link Baseline} 本身一个字节都不改。
 *
 * `staleEntries` / `matchedEntries` 说的都是「**这一趟**」的事实。多趟运行（`--fix`）应当
 * 每趟开一本新账，并以最后一趟为准——那才是修完之后这棵树的真实状态。
 */
class BaselineScan {
  /** 豁免键 → 本趟已用配额。 */
  private readonly used = new Map<string, number>()
  private readonly mismatches: BaselineContentMismatch[] = []

  /** 由 {@link Baseline.openScan} 构造：冻结事实只读传入，账本归本对象。 */
  constructor(
    private readonly slots: ReadonlyMap<string, WaiverSlot>,
    private readonly byFingerprint: ReadonlyMap<string, readonly BaselineEntry[]>
  ) {}

  /** 是否被 baseline 豁免；命中时在**本账**上扣掉一份配额。 */
  public isWaived(violation: Violation): boolean {
    const key = violationKey(violation)
    const bucket = this.byFingerprint.get(key)
    if (!bucket || bucket.length === 0) return false

    // 精确命中：指纹与内容摘要都对上，且还有配额。
    const exactKey = `${key}::${contentDigestOfViolation(violation)}`
    const exact = this.slots.get(exactKey)
    if (exact && this.consume(exactKey, exact)) return true

    this.mismatches.push({
      entry: (exact?.entries[0] ?? bucket[0])!,
      violation,
      kind: exact ? 'quota' : 'content',
    })
    return false
  }

  private consume(waiverKey: string, slot: WaiverSlot): boolean {
    const used = this.used.get(waiverKey) ?? 0
    if (used >= slot.capacity) return false
    this.used.set(waiverKey, used + 1)
    return true
  }

  /** 本趟中未被任何违规命中的 baseline 条目（清理候选）。 */
  public get staleEntries(): BaselineEntry[] {
    const result: BaselineEntry[] = []
    for (const [waiverKey, slot] of this.slots) {
      if ((this.used.get(waiverKey) ?? 0) === 0) result.push(...slot.entries)
    }
    return result
  }

  /**
   * 本趟仍然命中的 baseline 条目，**配额收缩到实际用量**。
   *
   * `prune` 写的就是这份：配额 3 只用掉 1 的条目留着 2 份空白支票，那和 stale 条目是同一种债。
   */
  public get matchedEntries(): BaselineEntry[] {
    const result: BaselineEntry[] = []
    for (const [waiverKey, slot] of this.slots) {
      const used = this.used.get(waiverKey) ?? 0
      if (used === 0) continue

      // 同一豁免键下的条目内容逐字相同（指纹相同 → 同文件同行同规则；摘要相同 → 同内容），
      // 合并成一条带配额的记录是无损的。
      result.push(withEntryCount(slot.entries[0]!, used))
    }
    return result
  }

  /** 指纹撞上但没豁免的记录——审查用，说明基线里冻的不是眼前这条。 */
  public get contentMismatches(): readonly BaselineContentMismatch[] {
    return this.mismatches
  }
}

/** 配额解析：缺席 / 非法值一律当 1，不当无限——身份字段出错时必须收紧而不是放宽。 */
function normalizeEntryCount(count: number | undefined): number {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return 1
  return count
}

/** 写回时省略 `count: 1`，保持单次配额条目简洁。 */
function withEntryCount(entry: BaselineEntry, count: number): BaselineEntry {
  if (count <= 1) {
    const { count: _dropped, ...rest } = entry
    return rest
  }
  return { ...entry, count }
}

/**
 * 把一批条目按豁免键收敛成「一条 + 配额」。
 *
 * 写入口（`baseline update`）用它：同一 (指纹, 内容摘要) 的 N 条违规必须冻成 `count: N`，
 * 而不是去重成一条。去重会让重冻本身变成一张空白支票——同形态的第 N+1 条以后永远不红；
 * 不去重又会让 `update` 之后紧跟的 `verify` 立刻判红（配额只有 1，却有 N 条要豁免），
 * 也就是 `update` 不再幂等。
 */
function collapseEntriesByWaiverKey(entries: readonly BaselineEntry[]): BaselineEntry[] {
  const order: string[] = []
  const byKey = new Map<string, { entry: BaselineEntry; count: number }>()
  for (const entry of entries) {
    const key = waiverKeyFromBaselineEntry(entry)
    const existing = byKey.get(key)
    if (existing) {
      existing.count += normalizeEntryCount(entry.count)
      continue
    }
    order.push(key)
    byKey.set(key, { entry, count: normalizeEntryCount(entry.count) })
  }
  return order.map((key) => {
    const slot = byKey.get(key)!
    return withEntryCount(slot.entry, slot.count)
  })
}

/** 一条条目当前占用的配额（缺省 1）。 */
function entryWaiverCount(entry: BaselineEntry): number {
  return normalizeEntryCount(entry.count)
}

function keyFromBaselineEntry(entry: BaselineEntry): string {
  return `${entry.checkId}::${entry.ruleId}::${entry.fingerprint}`
}

/**
 * 豁免键：指纹 + 内容摘要。
 *
 * 一个指纹可以合法地冻着**多条**内容不同的违规（`file::line::kind` 这类 fingerprintInput
 * 本来就区分不出同行的两条），所以基线按 (指纹, 摘要) 存，不按指纹去重——否则全仓重冻之后
 * 同指纹的第二条会立刻判红，`baseline update` 就不再是幂等的。每条记录必须带正文摘要。
 */
function waiverKeyFromBaselineEntry(entry: BaselineEntry): string {
  return `${keyFromBaselineEntry(entry)}::${entry.contentDigest}`
}

/**
 * 从违规 message 里剥掉开头的 `path:line:` / `path:line:column:` 定位前缀。
 *
 * 内容摘要要对**行号漂移免疫**：加一行 import、上面插一段注释，都不该让摘要变化。
 * 只剥开头的定位前缀，消息正文里真正描述内容的部分（代码片段、标识符名）原样保留。
 */
function normalizeMessageForContentDigest(message: string): string {
  return message.replace(/^(\S*?):(\d+)(?::(\d+))?:\s?/, '$1: ')
}

/** 计算违规的内容摘要（与行号无关）。 */
function contentDigestForMessage(message: string): string {
  return computeFingerprint(['content:v1', normalizeMessageForContentDigest(message)])
}

function contentDigestOfViolation(violation: Violation): string {
  return contentDigestForMessage(violation.message)
}

/** 从磁盘加载 baseline 文件。文件不存在时返回空 baseline。 */
function loadBaselineFile(filePath: string): Baseline {
  return new Baseline(readBaselineEntries(filePath))
}

/** 读出 baseline 条目数组（文件不存在时为空）。 */
function readBaselineEntries(filePath: string): BaselineEntry[] {
  if (!existsSync(filePath)) return []
  const text = readFileSync(filePath, 'utf-8')
  const parsed = JSON.parse(text) as Partial<BaselineFile>
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error(`arch-guard: invalid baseline file at ${filePath}`)
  }
  if (
    parsed.entries.some(
      (entry) => !entry || typeof entry.contentDigest !== 'string' || !entry.contentDigest
    )
  )
    throw new Error(`arch-guard: baseline entries require contentDigest at ${filePath}`)
  return [...parsed.entries]
}

/** 把一条违规转成 baseline 条目（带内容摘要）。 */
function baselineEntryFromViolation(violation: Violation): BaselineEntry {
  const entry: BaselineEntry = {
    checkId: violation.checkId,
    ruleId: violation.ruleId,
    fingerprint: violation.fingerprint,
    message: violation.message,
    contentDigest: contentDigestOfViolation(violation),
  }
  if (violation.file !== undefined) entry.file = violation.file
  return entry
}

/** 把当前 violations 序列化成 baseline 文件，原子写盘。 */
function writeBaselineFile(filePath: string, violations: readonly Violation[]): void {
  writeBaselineEntriesFile(filePath, violations.map(baselineEntryFromViolation))
}

/**
 * 把 baseline entries 原样写回，保留现有 message / file / addedAt 元数据。
 *
 * 内容一模一样时**连文件都不碰**：改了 mtime 就会惊动 watcher / 增量构建，也让
 * 「这条命令到底动没动棘轮」这个问题多一种含糊答案。写盘面只有一种诚实形态——变了才写。
 */
function writeBaselineEntriesFile(filePath: string, entries: readonly BaselineEntry[]): void {
  const next = serializeBaselineEntries(entries)
  if (existsSync(filePath) && readFileSync(filePath, 'utf-8') === next) return
  writeFileAtomically(filePath, next)
}

/** 序列化成最终文件内容（按豁免键排序，便于 git diff 审查）。 */
function serializeBaselineEntries(entries: readonly BaselineEntry[]): string {
  const sortedEntries = [...entries].sort((a, b) =>
    waiverKeyFromBaselineEntry(a).localeCompare(waiverKeyFromBaselineEntry(b))
  )

  const payload: BaselineFile = {
    version: 1,
    entries: sortedEntries,
  }

  return `${JSON.stringify(payload, null, 2)}\n`
}

export {
  Baseline,
  baselineEntryFromViolation,
  BaselineScan,
  collapseEntriesByWaiverKey,
  contentDigestForMessage,
  entryWaiverCount,
  keyFromBaselineEntry,
  loadBaselineFile,
  normalizeMessageForContentDigest,
  readBaselineEntries,
  serializeBaselineEntries,
  waiverKeyFromBaselineEntry,
  writeBaselineEntriesFile,
  writeBaselineFile,
}
export type { BaselineContentMismatch, BaselineEntry, BaselineFile }
