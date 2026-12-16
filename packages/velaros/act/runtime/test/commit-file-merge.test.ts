import { expect, test } from 'bun:test'

import type { MergedFileChange } from '../utils/commit-file-merge.js'
import { mergeCommitFile } from '../utils/commit-file-merge.js'

const empty = (): MergedFileChange => ({
  status: 'modified',
  additions: 0,
  deletions: 0,
  patchOmitted: false,
  statsOmitted: false,
})

test('a first change derives its status from the receipt revisions', () => {
  const added = empty()
  mergeCommitFile(added, {
    firstChange: true,
    added: true,
    deleted: false,
    patchOmitted: false,
    patches: [],
    hasPatchText: true,
  })
  expect(added.status).toBe('added')

  const deleted = empty()
  mergeCommitFile(deleted, {
    firstChange: true,
    added: false,
    deleted: true,
    patchOmitted: false,
    patches: [],
    hasPatchText: true,
  })
  expect(deleted.status).toBe('deleted')
})

test('a repeated change collapses to modified', () => {
  const file = empty()
  mergeCommitFile(file, {
    firstChange: true,
    added: true,
    deleted: false,
    patchOmitted: false,
    patches: [],
    hasPatchText: true,
  })
  mergeCommitFile(file, {
    firstChange: false,
    added: true,
    deleted: false,
    patchOmitted: false,
    patches: [],
    hasPatchText: true,
  })
  expect(file.status).toBe('modified')
})

test('receipt stats win and missing stats fall back to parsed patches', () => {
  const withStats = empty()
  mergeCommitFile(withStats, {
    firstChange: true,
    added: false,
    deleted: false,
    patchOmitted: false,
    stats: { additions: 3, deletions: 1 },
    patches: [{ additions: 9, deletions: 9 }],
    hasPatchText: true,
  })
  expect(withStats).toMatchObject({ additions: 3, deletions: 1 })

  const fromPatches = empty()
  mergeCommitFile(fromPatches, {
    firstChange: true,
    added: false,
    deleted: false,
    patchOmitted: false,
    patches: [{ additions: 2, deletions: 1 }],
    hasPatchText: true,
  })
  expect(fromPatches).toMatchObject({ additions: 2, deletions: 1, statsOmitted: false })
})

test('line counts without a patch body mark the patch as omitted', () => {
  const file = empty()
  mergeCommitFile(file, {
    firstChange: true,
    added: false,
    deleted: false,
    patchOmitted: false,
    stats: { additions: 4, deletions: 2 },
    patches: [],
    hasPatchText: false,
  })
  expect(file.patchOmitted).toBe(true)
})

test('no stats and no patches records that the statistics are unknown', () => {
  const file = empty()
  mergeCommitFile(file, {
    firstChange: true,
    added: false,
    deleted: false,
    patchOmitted: false,
    patches: [],
    hasPatchText: false,
  })
  expect(file.statsOmitted).toBe(true)
  expect(file.patchOmitted).toBe(false)
})
