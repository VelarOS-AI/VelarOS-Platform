const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

/** 先拆开驼峰标识符，匹配时仍保留每个完整词的边界。 */
function searchText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
}

/** 归一化英语常见复数词尾，不把一个完整词匹配到另一个词的中间。 */
function searchWords(text: string): Set<string> {
  const words = text.replace(/\p{Script=Han}+/gu, ' ').match(/[\p{L}\p{N}]{2,}/gu) ?? []
  return new Set(words.map((word) => (/^[a-z]{3,}[^siu]s$/u.test(word) ? word.slice(0, -1) : word)))
}

/** 授权范围内按包计算词的稀有度，防止一个操作很多的包主导权重。 */
export function rankOperationTerms(
  query: string,
  operations: ReadonlyArray<{
    name: string
    summary: string
    packageName: string
    packageId: string
    packageSummary: string
  }>
): number[] {
  const text = searchText(query)
  // 中文词作为主要证据。相邻字对只为分词不一致补充低权重证据。
  const han = new Map(
    [...text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map((match) => [match[1]!, 0.3])
  )
  for (const { segment, isWordLike } of segmenter.segment(text))
    if (isWordLike && segment.length >= 2 && /\p{Script=Han}/u.test(segment)) han.set(segment, 1)
  const keywords = searchWords(text)
  const packages = new Map<string, { metadata: Map<string, number>; hits: Set<string> }>()
  const add = (matches: Map<string, number>, field: string, weight: number): void => {
    const value = searchText(field)
    for (const term of searchWords(value))
      if (keywords.has(term) && weight > (matches.get(term) ?? 0)) matches.set(term, weight)
    for (const [term, strength] of han) {
      const score = strength * weight
      if (score > (matches.get(term) ?? 0) && value.includes(term)) matches.set(term, score)
    }
  }
  const evidence = operations.map(({ name, summary, packageName, packageId, packageSummary }) => {
    let pack = packages.get(packageId)
    if (!pack) {
      const metadata = new Map<string, number>()
      add(metadata, packageName, 1)
      add(metadata, packageSummary, 0.4)
      pack = { metadata, hits: new Set<string>() }
      packages.set(packageId, pack)
    }
    const matches = new Map(pack.metadata)
    add(matches, summary, 1)
    add(matches, name, 1.5)
    for (const term of matches.keys()) pack.hits.add(term)
    return matches
  })
  const frequency = new Map<string, number>()
  for (const pack of packages.values())
    for (const term of pack.hits) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  // 平滑加权，常见词仍可帮助辨认任务，单个罕见词不会独占排序。
  const inverseFrequency = new Map(
    [...frequency].map(([term, count]) => [
      term,
      1 + Math.log1p((packages.size - count) / (count + 1)) / 2,
    ])
  )
  return evidence.map((matches) => {
    let score = 0
    for (const [term, weight] of matches) score += weight * inverseFrequency.get(term)!
    return score
  })
}
