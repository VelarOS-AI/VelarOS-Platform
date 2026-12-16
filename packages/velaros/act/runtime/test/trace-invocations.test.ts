import { expect, test } from 'bun:test'

import { readTraceInvocations } from '../utils/trace-invocations.js'

function invocation(id: string, executionId = 'e' + id) {
  return { id, executionId, summary: { moduleId: 'velaros:project', operation: 'commit' } }
}

function page(options: {
  sessionId?: string
  rootSessionId?: string
  turns?: Array<{ turnId: string; sequence: number; invocations?: unknown[]; agents?: unknown[] }>
  nextAfter?: number | null
  activity?: Array<{
    executionId: string
    startedSequence: number
    resultRef?: string
    invocations?: unknown[]
  }>
  activityNext?: number | null
  branches?: unknown[]
}) {
  const sessionId = options.sessionId ?? 'root'
  return {
    sessionId,
    rootSessionId: options.rootSessionId ?? 'root',
    branches: options.branches ?? [],
    nextAfter: options.nextAfter ?? null,
    sessionActivity: {
      entries: (options.activity ?? []).map((entry) => ({
        executionId: entry.executionId,
        startedSequence: entry.startedSequence,
        resultRef: entry.resultRef,
        invocations: entry.invocations ?? [],
      })),
      nextAfter: options.activityNext ?? null,
    },
    turns: (options.turns ?? []).map((turn) => ({
      turnId: turn.turnId,
      request: { sequence: turn.sequence },
      invocations: turn.invocations ?? [],
      executions: [{ executionId: 'e' + turn.turnId }],
      agents: turn.agents ?? [],
    })),
  } as never
}

function reader(pages: Record<string, ReturnType<typeof page>[]>) {
  const seen: Array<{ sessionId: string }> = []
  const read = async (query: { sessionId: string }) => {
    seen.push({ sessionId: query.sessionId })
    const queue = pages[query.sessionId]
    const next = queue?.shift()
    if (!next) throw new Error('unexpected read for ' + query.sessionId)
    return next
  }
  return { read: read as never, seen }
}

test('paged receipts follow both cursors, deduplicate calls and stop when both finish', async () => {
  const { read } = reader({
    root: [
      page({
        turns: [{ turnId: 't1', sequence: 1, invocations: [invocation('a'), invocation('b')] }],
        nextAfter: 1,
        activity: [
          { executionId: 'ea', startedSequence: 5, resultRef: 'r', invocations: [invocation('a')] },
        ],
        activityNext: 5,
      }),
      page({
        turns: [{ turnId: 't2', sequence: 2, invocations: [invocation('c')] }],
        nextAfter: null,
        activity: [
          { executionId: 'eb', startedSequence: 6, resultRef: 'r', invocations: [invocation('d')] },
        ],
        activityNext: null,
      }),
    ],
  })

  const result = await readTraceInvocations({ read, rootSessionId: 'root' })
  expect(result.records.map((item) => item.invocation.id).sort()).toEqual(['a', 'b', 'c', 'd'])
})

test('only the root turn ids are filtered and child sessions are followed when given', async () => {
  const { read, seen } = reader({
    root: [
      page({
        turns: [
          {
            turnId: 'keep',
            sequence: 1,
            invocations: [invocation('a')],
            agents: [{ sessionId: 'child' }],
          },
          { turnId: 'skip', sequence: 2, invocations: [invocation('b')] },
        ],
      }),
    ],
    child: [
      page({
        sessionId: 'child',
        turns: [{ turnId: 'c1', sequence: 1, invocations: [invocation('c')] }],
      }),
    ],
  })

  const result = await readTraceInvocations({ read, rootSessionId: 'root', turnIds: ['keep'] })
  expect(result.records.map((item) => item.invocation.id).sort()).toEqual(['a', 'c'])
  expect(seen.map((item) => item.sessionId)).toEqual(['root', 'child'])
})

test('without turn ids the reader stays on the root session', async () => {
  const { read, seen } = reader({
    root: [
      page({
        turns: [
          {
            turnId: 't1',
            sequence: 1,
            invocations: [invocation('a')],
            agents: [{ sessionId: 'child' }],
          },
        ],
      }),
    ],
  })
  const result = await readTraceInvocations({ read, rootSessionId: 'root' })
  expect(result.records).toHaveLength(1)
  expect(seen.map((item) => item.sessionId)).toEqual(['root'])
})

test('baseline moves the cursors to just before the last read sequence', async () => {
  const { read } = reader({
    root: [
      page({
        turns: [{ turnId: 't1', sequence: 4, invocations: [invocation('a')] }],
        activity: [{ executionId: 'ea', startedSequence: 9, invocations: [invocation('b')] }],
      }),
    ],
  })
  const result = await readTraceInvocations({ read, rootSessionId: 'root', baseline: true })
  expect(result.cursors.get('root')).toEqual({ after: 3, activityAfter: 8 })
})

test('a foreign session and a stuck cursor are protocol failures, not silent skips', async () => {
  const foreign = reader({ root: [page({ rootSessionId: 'other' })] })
  await expect(
    readTraceInvocations({ read: foreign.read, rootSessionId: 'root' })
  ).rejects.toMatchObject({
    code: 'PERMISSION',
  })

  let calls = 0
  const stuck = async () => {
    calls += 1
    return page({ nextAfter: 1 })
  }
  await expect(
    readTraceInvocations({
      read: stuck as never,
      rootSessionId: 'root',
      cursors: new Map([['root', { after: 1 }]]),
    })
  ).rejects.toMatchObject({ code: 'PROTOCOL' })
  expect(calls).toBe(1)
})
