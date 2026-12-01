import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { FileProjectTransactionStateStore } from '../impl/persistence/FileProjectTransactionStateStore'
import type { ProjectTransactionStatus } from '../types/transaction'

interface TransactionFixture {
  status: ProjectTransactionStatus
  appliedAt?: number
}

async function writeSnapshot(
  directory: string,
  root: string,
  name: string,
  transaction: TransactionFixture
): Promise<string> {
  const statePath = join(directory, 'state', `${name}.json`)
  await mkdir(join(directory, 'state'), { recursive: true })
  await writeFile(
    statePath,
    JSON.stringify({
      formatVersion: 3,
      revision: 1,
      root,
      transactions: [
        {
          transactionId: `tx_${name}`,
          status: transaction.status,
          patches: [],
          changedFiles: [],
          diff: '',
          changedLines: 0,
          risk: 'low',
          createdAt: 1,
          ...(transaction.appliedAt === undefined ? {} : { appliedAt: transaction.appliedAt }),
          baseSnapshots: [],
        },
      ],
      projections: [],
    })
  )
  return statePath
}

describe('FileProjectTransactionStateStore lifecycle validation', () => {
  test('rejects durable transactions whose status and appliedAt disagree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'velaros-project-state-invalid-'))
    const root = join(directory, 'project')
    await mkdir(root)

    try {
      const invalid = [
        { name: 'prepared-with-applied-at', status: 'prepared', appliedAt: 2 },
        { name: 'validated-with-applied-at', status: 'validated', appliedAt: 2 },
        { name: 'applied-without-applied-at', status: 'applied' },
        { name: 'rolled-back-without-applied-at', status: 'rolled_back' },
      ] as const

      for (const fixture of invalid) {
        const statePath = await writeSnapshot(directory, root, fixture.name, fixture)
        expect(() => new FileProjectTransactionStateStore({ path: statePath, root })).toThrow(
          'transaction status/appliedAt mismatch'
        )
        try {
          new FileProjectTransactionStateStore({ path: statePath, root })
          throw new Error('Expected invalid durable transaction to fail')
        } catch (error) {
          expect(error).toMatchObject({ reason: 'TRANSACTION_RECOVERY_CONFLICT' })
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('loads every consistent durable stable state without changing format version', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'velaros-project-state-valid-'))
    const root = join(directory, 'project')
    await mkdir(root)

    try {
      const valid = [
        { name: 'prepared', status: 'prepared' },
        { name: 'validated', status: 'validated' },
        { name: 'applied', status: 'applied', appliedAt: 0 },
        { name: 'rolled-back', status: 'rolled_back', appliedAt: 2 },
      ] as const

      for (const fixture of valid) {
        const statePath = await writeSnapshot(directory, root, fixture.name, fixture)
        const snapshot = new FileProjectTransactionStateStore({ path: statePath, root }).snapshot()
        expect(snapshot.formatVersion).toBe(3)
        expect(snapshot.transactions[0]?.status).toBe(fixture.status)
        expect(snapshot.transactions[0]?.appliedAt).toBe(fixture.appliedAt)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('commit receipts and input objects stay independent of the stored state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'velaros-project-state-isolation-'))
    const root = join(directory, 'project')
    try {
      await mkdir(root)
      const path = await writeSnapshot(directory, root, 'initial', {
        status: 'applied',
        appliedAt: 2,
      })
      const store = new FileProjectTransactionStateStore({ path, root })
      const input = store.snapshot()
      const receipt = store.commit(input)
      input.transactions[0]!.status = 'prepared'
      receipt.transactions[0]!.status = 'rolled_back'

      const current = store.snapshot()
      expect(current.revision).toBe(2)
      expect(current.transactions[0]?.status).toBe('applied')
      expect(new FileProjectTransactionStateStore({ path, root }).snapshot()).toEqual(current)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
