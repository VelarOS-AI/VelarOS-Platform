// 对照评测可等待原有后台简报。产品会话不等待，评测分开记录前台和收尾。
export function reviewModel(bind, row) {
  return async (_, purpose) => {
    if (!process.argv.includes('--review')) throw Error('maintenance disabled')
    const driver = bind(purpose ?? 'auxiliary')
    return {
      id: driver.id,
      limits: driver.limits,
      dispatchAware: driver.dispatchAware,
      estimate: (request) => driver.estimate(request),
      async *stream(...args) {
        for await (const delta of driver.stream(...args)) {
          if (delta.type === 'usage') {
            row.maintenance = {
              input: delta.inputTokens,
              output: delta.outputTokens,
              cached: delta.cacheReadTokens,
            }
          }
          yield delta
        }
      },
    }
  }
}

export async function settleReview(history, directory, row, index) {
  if (!process.argv.includes('--review')) return
  const started = performance.now()
  await history.suggestions(directory, String(index), 'zh')
  row.reviewMs = Math.round(performance.now() - started)
  row.briefReady = !!(await history.detail(directory))
}

// 不回传答复。按独立验收项给出缺失下标，避免把 1751 中的 51 当作运费。
export function checkDeliverables(answer, expected) {
  const text = answer.replace(/(?<=\d)[,，](?=\d{3}(?!\d))/gu, '')
  const numbers = new Set((text.match(/-?\d+(?:\.\d+)?/gu) ?? []).map(Number))
  const missing = expected.flatMap((item, i) => {
    const matches = typeof item === 'number' ? numbers.has(item) : item.test(text)
    return matches ? [] : [i]
  })
  return { total: expected.length, missing }
}
