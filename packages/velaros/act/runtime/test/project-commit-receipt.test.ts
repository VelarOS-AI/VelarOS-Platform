import { expect, test } from 'bun:test'

import { readProjectCommitReceipt } from '../utils/project-commit-receipt.js'

function invocation(options: {
  id?: string
  executionId?: string
  truncated?: boolean
  body?: string
  summary?: Record<string, unknown>
}) {
  return {
    id: options.id ?? 'i1',
    executionId: options.executionId ?? 'e1',
    truncated: options.truncated ?? false,
    body: options.body,
    summary: options.summary ?? {},
  } as never
}

const summaryReceipt = {
  moduleId: 'velaros:project',
  operation: 'commit',
  effect: 'committed',
  projectChange: {
    root: '/repo',
    transactionId: 'tx-1',
    lifecycle: 'applied',
    changedFiles: ['a.ts'],
    diff: '',
    patchOmitted: true,
    fileStats: { 'a.ts': { additions: 2, deletions: 1 } },
  },
}

test('a truncated receipt is reconstructed from the independent commit facts', () => {
  const receipt = readProjectCommitReceipt(
    's1',
    invocation({ truncated: true, summary: summaryReceipt })
  )
  expect(receipt).not.toBeNull()
  expect(receipt?.root).toBe('/repo')
  expect(receipt?.transactionId).toBe('tx-1')
  expect(receipt?.paths).toEqual(['a.ts'])
  expect(receipt?.patchOmitted).toBe(true)
  expect(receipt?.fileStats).toEqual({ 'a.ts': { additions: 2, deletions: 1 } })
})

function bodyReceipt(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    prepared: {
      sessionId: 's1',
      id: 'i1',
      executionId: 'e1',
      binding: { moduleId: 'velaros:project' },
      operation: 'commit',
    },
    receipt: {
      effect: 'committed',
      diagnostic: {
        code: 'PROJECT_TRANSACTION_COMMITTED',
        truncated: false,
        message: JSON.stringify({
          root: '/repo',
          transactionId: 'tx-1',
          lifecycle: 'applied',
          changedFiles: ['a.ts'],
          omittedFiles: 1,
        }),
      },
      value: {
        changed: true,
        changedFiles: ['a.ts', 'b.ts'],
        diff: '--- a/a.ts\n+++ b/a.ts\n',
        oldRevisions: { 'a.ts': 'old' },
        newRevisions: { 'a.ts': 'new' },
      },
      ...overrides,
    },
  })
}

test('a complete body keeps the domain diff and restores paths cut by the diagnostic limit', () => {
  const receipt = readProjectCommitReceipt('s1', invocation({ body: bodyReceipt() }))
  expect(receipt).not.toBeNull()
  expect(receipt?.paths).toEqual(['a.ts', 'b.ts'])
  expect(receipt?.diff).toContain('+++ b/a.ts')
  expect(receipt?.oldRevisions).toEqual({ 'a.ts': 'old' })
  expect(receipt?.newRevisions).toEqual({ 'a.ts': 'new' })
  expect(receipt?.patchOmitted).toBe(false)
})

test('non-commit, unfinished and foreign receipts are rejected instead of guessed', () => {
  expect(
    readProjectCommitReceipt(
      's1',
      invocation({
        truncated: true,
        summary: { ...summaryReceipt, effect: 'prepared' },
      })
    )
  ).toBeNull()
  expect(
    readProjectCommitReceipt('s2', invocation({ body: bodyReceipt() }))
  ).toBeNull()
  expect(readProjectCommitReceipt('s1', invocation({ body: 'not json' }))).toBeNull()
})
