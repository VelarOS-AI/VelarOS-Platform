import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, spyOn, test } from 'bun:test'

import { createIgnorePolicy } from '@velaros-ai/core/path-rules'

import { createLocalFileSearch } from '../impl/files/LocalFileSearch.js'
import {
  buildLineMatcher,
  shouldSkipProtectedSearchDirectory,
  shouldSkipSearchEntry,
} from '../utils/local-search.js'
import { ProjectTuning } from '../utils/tuning.js'

describe('Local file search visibility', () => {
  test('逐行正则复用有界护栏，保留列号、大小写与 UTF-16 空匹配语义', () => {
    const match = buildLineMatcher({ pattern: 'a', regex: true })
    expect([...match('aAa', 2)]).toEqual([1, 2])
    expect([...match('Aa', 5)]).toEqual([1, 2])
    expect([...match('aAa', 0)]).toEqual([])
    expect([
      ...buildLineMatcher({ pattern: 'a', regex: true, caseSensitive: true })('AaA', 5),
    ]).toEqual([2])
    expect([...buildLineMatcher({ pattern: '', regex: true })('🙂b', 10)]).toEqual([1, 2, 3, 4])
    expect([...buildLineMatcher({ pattern: 'a' })('aAa', 2)]).toEqual([1, 2, 3])
    expect([...buildLineMatcher({ pattern: '' })('abc', 2)]).toEqual([])
    let failure: unknown
    try {
      buildLineMatcher({ pattern: '(', regex: true })
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: 'VALIDATION' })
  })

  test('owns generic search filtering without Workspace imports', () => {
    expect(shouldSkipSearchEntry('.git', true, false)).toBe(true)
    expect(shouldSkipSearchEntry('node_modules', true, true)).toBe(true)
    expect(shouldSkipSearchEntry('src', true, false)).toBe(false)
    expect(shouldSkipSearchEntry('.git', true, false, true)).toBe(false)
  })

  test('protects direct macOS TCC roots but allows nested requested roots', () => {
    expect(
      shouldSkipProtectedSearchDirectory({
        platform: 'darwin',
        homeDir: '/Users/example',
        rootPath: '/Users/example',
        candidatePath: '/Users/example/Library',
      })
    ).toBe(true)
    expect(
      shouldSkipProtectedSearchDirectory({
        platform: 'darwin',
        homeDir: '/Users/example',
        rootPath: '/Users/example/Library',
        candidatePath: '/Users/example/Library',
      })
    ).toBe(false)
    expect(
      shouldSkipProtectedSearchDirectory({
        platform: 'win32',
        homeDir: 'C:\\Users\\example',
        rootPath: 'C:\\Users\\example',
        candidatePath: 'C:\\Users\\example\\Library',
      })
    ).toBe(false)
  })

  test('按公共件的忽略策略判定仓库内的条目', async () => {
    const rootPath = await mkdtemp(join(tmpdir(), 'velaros-file-search-'))
    try {
      await mkdir(join(rootPath, '.git'))
      await mkdir(join(rootPath, 'ignored'))
      await writeFile(
        join(rootPath, '.gitignore'),
        ['ignored/', '*.log', '!important.log'].join('\n')
      )

      const policy = createIgnorePolicy(rootPath, { rulesFrom: 'repository' })
      expect(await policy.shouldSkip(join(rootPath, 'ignored'), true)).toBe(true)
      expect(await policy.shouldSkip(join(rootPath, 'debug.log'), false)).toBe(true)
      expect(await policy.shouldSkip(join(rootPath, 'important.log'), false)).toBe(false)

      const unrestrictedPolicy = createIgnorePolicy(rootPath, {
        rulesFrom: 'repository',
        unrestricted: true,
      })
      expect(await unrestrictedPolicy.shouldSkip(join(rootPath, 'ignored'), true)).toBe(false)
    } finally {
      await rm(rootPath, { recursive: true, force: true })
    }
  })

  test('global path search reports truncated only when more matches exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'velaros-file-search-'))
    const statEntries = spyOn(fs, 'lstat')
    try {
      for (const name of ['file1.txt', 'file2.txt', 'file3.txt'])
        await writeFile(join(root, name), name)
      const search = createLocalFileSearch({ homeDir: root })
      const capped = await search.search(root, { query: 'file', limit: 2 })
      expect(capped.count).toBe(2)
      expect(capped.truncated).toBe(true)
      const complete = await search.search(root, { query: 'file', limit: 3 })
      expect(complete.count).toBe(3)
      expect(complete.truncated).toBe(false)
      expect([...new Set(statEntries.mock.calls.map(([path]) => path))]).toEqual([root])
    } finally {
      statEntries.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('content search preserves match details and skips oversized files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'velaros-file-search-'))
    try {
      await writeFile(join(root, 'small.txt'), 'a needle\n')
      const large = Buffer.alloc(ProjectTuning.localSearch.fileBytes + 1, 'a')
      large.write('a needle\n')
      await writeFile(join(root, 'large.txt'), large)
      const result = await createLocalFileSearch({ homeDir: root }).search(root, {
        query: 'needle',
        mode: 'content',
      })
      expect(result.matches).toEqual([
        { path: 'small.txt', line: 1, column: 3, excerpt: 'a needle' },
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === 'win32')(
    'content search skips pipes instead of hanging on them',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'velaros-file-search-fifo-'))
      try {
        const pipe = join(root, 'pipe')
        expect(spawnSync('mkfifo', [pipe]).status).toBe(0)
        await writeFile(join(root, 'a.txt'), 'needle\n')
        // 原来读命名管道会一直挂着，abort 也收不回。
        const found = await createLocalFileSearch({ homeDir: root }).search(root, {
          query: 'needle',
          mode: 'content',
        })
        expect(found.matches?.map((match) => match.path)).toEqual(['a.txt'])
        expect((await lstat(pipe)).isFIFO()).toBe(true)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )
})
