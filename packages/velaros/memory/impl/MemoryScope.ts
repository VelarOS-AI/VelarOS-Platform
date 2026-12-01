/**
 * 一个作用域里的记忆：`MemoryScope`，接口 `MemoryScopeApi` 在本文件的类上方。
 * 读写只落在这个作用域的目录里：一条记忆一个 `<id>.md`，目录第一次写入时才建，目录里的 `.scope` 原样记着作用域字符串。
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isPresent } from '@velaros-ai/core'
import { writeFileAtomically } from '@velaros-ai/core/utils/FilePersistence'

import type { MemoryScopePort } from '../contract/requires.js'
import type {
  MemoryEntry,
  MemoryIdInput,
  MemoryRemoved,
  MemorySaved,
  MemorySaveInput,
} from '../types/memory.js'
import {
  assertMemoryExpected,
  compareByRecency,
  memoryFileName,
  memoryRevision,
  parseMemoryContents,
  parseMemoryFile,
  serializeMemoryFile,
} from '../utils/entry-file.js'
import {
  memoryPathExists,
  readMemoryEntries,
  readTextIfExists,
  removeFileIfExists,
  withMemoryWriteLock,
} from '../utils/fs.js'
import { removeInput, saveInput } from '../utils/input.js'
import { ScopeRecordFileName } from '../utils/scope-directory.js'

/** 一个作用域里的条目读写端口。 */
export interface MemoryScopeApi extends MemoryScopePort {}

export class MemoryScope implements MemoryScopeApi {
  constructor(
    private readonly scope: string,
    private readonly directory: string
  ) {}

  public async list(signal?: AbortSignal): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = []
    for await (const { id, raw } of readMemoryEntries(this.directory, signal))
      entries.push(parseMemoryFile(id, raw))
    signal?.throwIfAborted()
    return entries.sort(compareByRecency)
  }

  public async save(input: MemorySaveInput, signal?: AbortSignal): Promise<MemorySaved> {
    signal?.throwIfAborted()
    const entry = saveInput(input)
    const path = join(this.directory, memoryFileName(entry.id))
    await mkdir(this.directory, { recursive: true })
    return withMemoryWriteLock(
      path,
      async () => {
        const previous = await readTextIfExists(path, signal)
        assertMemoryExpected(previous, entry.expectedRevision)
        const current = isPresent(previous) ? parseMemoryContents(entry.id, previous) : null
        const tags = entry.tags ?? current?.tags ?? []
        signal?.throwIfAborted()
        const scopeRecord = join(this.directory, ScopeRecordFileName)
        // 同一目录的写者发布相同的作用域原串，改名前管理页只会看到旧记录或没有记录。
        if (!(await memoryPathExists(scopeRecord)))
          await writeFileAtomically(scopeRecord, this.scope, { signal })
        const raw = serializeMemoryFile({ ...entry, tags }, new Date().toISOString())
        await writeFileAtomically(path, raw, { signal })
        return { id: entry.id, created: !isPresent(previous), revision: memoryRevision(raw) }
      },
      signal
    )
  }

  public async remove(input: MemoryIdInput, signal?: AbortSignal): Promise<MemoryRemoved> {
    signal?.throwIfAborted()
    const { id, expectedRevision: expected } = removeInput(input)
    const path = join(this.directory, memoryFileName(id))
    if (!(await memoryPathExists(path))) {
      assertMemoryExpected(null, expected)
      return { removed: false }
    }
    return withMemoryWriteLock(
      path,
      async () => {
        const previous = await readTextIfExists(path, signal)
        assertMemoryExpected(previous, expected)
        signal?.throwIfAborted()
        return { removed: await removeFileIfExists(path) }
      },
      signal
    )
  }
}
