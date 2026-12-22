/**
 * 字符串语义化辅助（显式函数形式）。
 *
 * 一律具名导出：本包作为 npm 库嵌入宿主，禁改 `globalThis` 与 `String.prototype`。
 */
import { isEmpty } from './array.js'

/** 是否为空或纯空白。 */
export function isBlank(value: string): boolean {
  return isEmpty(value.trim())
}

/**
 * 把切割位置挪到码点边界上，避免把一个代理对（emoji 等增补平面字符）切成两半。
 *
 * `index` 是 `slice` 的切口（第 `index` 个 UTF-16 单元之前）。只有切口正好落在
 * 「高位代理项 + 低位代理项」中间时才需要挪：`'backward'` 往前退一格（整对丢掉，截前缀时用），
 * `'forward'` 往后进一格（整对留下，截尾巴时用）。其余情况原样返回。
 */
export function clampToCodePointBoundary(
  value: string,
  index: number,
  bias: 'backward' | 'forward' = 'backward'
): number {
  if (index <= 0) return 0
  if (index >= value.length) return value.length

  // 0xd800–0xdbff 是高位代理项、0xdc00–0xdfff 是低位代理项，两者相邻才构成一个码点。
  const leading = value.charCodeAt(index - 1)
  const trailing = value.charCodeAt(index)
  const splitsPair =
    leading >= 0xd800 && leading <= 0xdbff && trailing >= 0xdc00 && trailing <= 0xdfff
  if (!splitsPair) return index

  return bias === 'forward' ? index + 1 : index - 1
}

/** 超出 `maxLen` 时截断并加省略号；切口按码点边界回退，不会切开代理对。 */
export function truncate(value: string, maxLen: number, ellipsis = '…'): string {
  if (value.length <= maxLen) return value

  return value.slice(0, clampToCodePointBoundary(value, maxLen)) + ellipsis
}

/** 取末尾最多 `maxChars` 个 UTF-16 单元；切口按码点边界前进，不会切开代理对。 */
export function takeTail(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value

  return value.slice(clampToCodePointBoundary(value, value.length - maxChars, 'forward'))
}

/** 遍历一块解码文本中的行片段，给出 UTF-16 切片范围，以及是否遇到换行。 */
export function* textLineSpans(
  chunk: string
): Iterable<readonly [from: number, to: number, terminated: boolean]> {
  let from = 0
  while (from < chunk.length) {
    const newline = chunk.indexOf('\n', from)
    if (newline < 0) {
      yield [from, chunk.length, false]
      return
    }
    yield [from, newline, true]
    from = newline + 1
  }
}

/** 为同一查询复用去重的词和中文相邻字对。完整资源标识优先于描述匹配。 */
export function resourceScorer(query: string): (id: string, summary: string) => number {
  const text = query.normalize('NFKC').toLowerCase()
  const ids = new Set(text.match(/[a-z0-9_@.$:/-]+/gu))
  const terms = new Set([
    ...(text.match(/[a-z0-9]{2,}/gu) ?? []),
    ...[...text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map((match) => match[1]!),
  ])
  return (id, summary) => {
    const name = id.toLowerCase()
    if (ids.has(name) || ids.has('$' + name)) return terms.size * 2 + 1
    const description = summary.normalize('NFKC').toLowerCase()
    let score = 0
    for (const term of terms) {
      if (name.includes(term)) score += 2
      else if (description.includes(term)) score++
    }
    return score
  }
}
