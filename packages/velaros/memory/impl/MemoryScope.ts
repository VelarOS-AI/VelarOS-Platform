/**
 * 一个作用域里的记忆：`MemoryScope`，接口 `MemoryScopeApi` 在本文件的类上方。
 * 读写只落在这个作用域的目录里：一条记忆一个 `<id>.md`，目录第一次写入时才建，目录里的 `.scope` 原样记着作用域字符串。
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isPresent } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { writeFileAtomically } from '@velaros-ai/core/utils/FilePersistence'

import { ConventionLimits } from '../contract/constants.js'
import type { MemoryScopePort } from '../contract/requires.js'
import type {
  ConventionState,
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
export interface MemoryScopeApi extends MemoryScopePort {
  /** 按一个明确主题读取项目约定。 */
  readConvention(id: string, signal: AbortSignal): Promise<Nullable<MemoryEntry>>
  /** 读取当前约定的有效性、来源和前一版本，无正文。 */
  conventionState(id: string, signal: AbortSignal): Promise<Nullable<ConventionState>>
  /** 预留项目内自动版本。删除和显式编辑优先，明确更正期间旧值停止自动召回。 */
  reserveSuggestion(
    project: string,
    id: string,
    source: string,
    signal: AbortSignal,
    statement: string
  ): Promise<boolean>
  /** 明确撤回只让匹配的自动版本停止召回，保留用户可查看的正文。 */
  withdrawSuggestion(
    project: string,
    id: string,
    source: string,
    revision: string,
    signal: AbortSignal
  ): Promise<boolean>
  /** 只消费当前来源和预留版本，冲突时不写入。 */
  acceptSuggestion(
    input: MemorySaveInput,
    source: string,
    signal: AbortSignal
  ): Promise<MemorySaved>
}

export class MemoryScope implements MemoryScopeApi {
  constructor(
    private readonly scope: string,
    private readonly directory: string
  ) {}

  public async list(signal?: AbortSignal): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = []
    for await (const { id, raw } of readMemoryEntries(this.directory, signal)) {
      const entry = parseMemoryFile(id, raw)
      if (this.scope.startsWith('project:') && id.startsWith('auto-'))
        entry.validity = (
          await this.state(join(this.directory, memoryFileName(id)), raw, signal)
        )?.status
      entries.push(entry)
    }
    signal?.throwIfAborted()
    return entries.sort(compareByRecency)
  }

  public async readConvention(id: string, signal: AbortSignal): Promise<Nullable<MemoryEntry>> {
    if (!this.scope.startsWith('project:') || !/^auto-[a-z-]{1,48}$/.test(id)) return null
    const raw = await readTextIfExists(join(this.directory, memoryFileName(id)), signal)
    if (!isPresent(raw)) return null
    const state = await this.state(join(this.directory, memoryFileName(id)), raw, signal)
    if (
      !state ||
      !['active', 'manual'].includes(state.status) ||
      state.revision !== memoryRevision(raw)
    )
      return null
    return parseMemoryFile(id, raw)
  }

  public async conventionState(
    id: string,
    signal: AbortSignal
  ): Promise<Nullable<ConventionState>> {
    if (!this.scope.startsWith('project:') || !/^auto-[a-z-]{1,48}$/.test(id)) return null
    const path = join(this.directory, memoryFileName(id))
    const raw = await readTextIfExists(path, signal)
    return this.state(path, raw, signal)
  }

  private async state(
    path: string,
    raw: Nullable<string>,
    signal?: AbortSignal
  ): Promise<Nullable<ConventionState>> {
    if (!this.scope.startsWith('project:')) return null
    const record = await readTextIfExists(path + '.suggestion', signal)
    const revision = isPresent(raw) ? memoryRevision(raw) : null
    const saved: Nullable<ConventionState> = record ? JSON.parse(record) : null
    // 不认识的版本（含外部编辑）永远不允许后台替换。删除标记不能被外部删文件解除。
    if (!saved || saved.revision !== revision) {
      if (revision) return { status: 'manual', revision }
      return saved ? { status: 'deleted', revision } : null
    }
    if (saved.status === 'active' && !(Number(saved.expiresAt) > Date.now()))
      return { ...saved, status: 'expired' }
    return saved
  }

  public async reserveSuggestion(
    project: string,
    id: string,
    source: string,
    signal: AbortSignal,
    statement: string
  ): Promise<boolean> {
    if (
      this.scope !== 'project:' + project ||
      !/^auto-[a-z-]{1,48}$/.test(id) ||
      !/^[a-f0-9]{64}$/.test(source)
    )
      return false
    const path = join(this.directory, memoryFileName(id))
    await mkdir(this.directory, { recursive: true })
    return withMemoryWriteLock(
      path,
      async () => {
        const raw = await readTextIfExists(path, signal)
        const prior = await this.state(path, raw, signal)
        if (prior?.status === 'deleted' || prior?.status === 'manual' || prior?.source === source)
          return false
        if (raw && prior?.status === 'active' && parseMemoryContents(id, raw).content === statement)
          return false
        const next: ConventionState = {
          status: 'pending',
          revision: prior?.revision ?? null,
          source,
        }
        await writeFileAtomically(path + '.suggestion', JSON.stringify(next), { signal })
        return true
      },
      signal
    )
  }

  public async withdrawSuggestion(
    project: string,
    id: string,
    source: string,
    revision: string,
    signal: AbortSignal
  ) {
    if (
      this.scope !== 'project:' + project ||
      !/^auto-[a-z-]{1,48}$/.test(id) ||
      !/^[a-f0-9]{64}$/.test(source)
    )
      return false
    const path = join(this.directory, memoryFileName(id))
    if (!(await memoryPathExists(path))) return false
    return withMemoryWriteLock(
      path,
      async () => {
        const current = await this.state(path, await readTextIfExists(path, signal), signal)
        if (current?.status !== 'active' || current.revision !== revision) return false
        const next: ConventionState = { status: 'withdrawn', revision, source }
        await writeFileAtomically(path + '.suggestion', JSON.stringify(next), { signal })
        return true
      },
      signal
    )
  }

  public async acceptSuggestion(
    input: MemorySaveInput,
    source: string,
    signal: AbortSignal
  ): Promise<MemorySaved> {
    if (
      !this.scope.startsWith('project:') ||
      !/^auto-[a-z-]{1,48}$/.test(input.id) ||
      !/^[a-f0-9]{64}$/.test(source)
    )
      throw new AppError('PERMISSION', '项目记忆来源无效')
    return this.write(input, signal, source)
  }

  public save(input: MemorySaveInput, signal?: AbortSignal): Promise<MemorySaved> {
    return this.write(input, signal)
  }

  private async write(
    input: MemorySaveInput,
    signal?: AbortSignal,
    source?: string
  ): Promise<MemorySaved> {
    signal?.throwIfAborted()
    const entry = saveInput(input)
    const path = join(this.directory, memoryFileName(entry.id))
    await mkdir(this.directory, { recursive: true })
    return withMemoryWriteLock(
      path,
      async () => {
        const previous = await readTextIfExists(path, signal)
        if (source) {
          const state = await this.state(path, previous, signal)
          if (state?.status !== 'pending' || state.source !== source)
            throw new AppError('CONFLICT', '项目记忆来源或预留版本已失效')
          assertMemoryExpected(previous, state.revision)
        } else assertMemoryExpected(previous, entry.expectedRevision)
        const current = isPresent(previous) ? parseMemoryContents(entry.id, previous) : null
        const tags = entry.tags ?? current?.tags ?? []
        signal?.throwIfAborted()
        const scopeRecord = join(this.directory, ScopeRecordFileName)
        // 同一目录的写者发布相同的作用域原串，改名前管理页只会看到旧记录或没有记录。
        if (!(await memoryPathExists(scopeRecord)))
          await writeFileAtomically(scopeRecord, this.scope, { signal })
        const raw = serializeMemoryFile({ ...entry, tags }, new Date().toISOString())
        const revision = memoryRevision(raw)
        if (this.scope.startsWith('project:') && entry.id.startsWith('auto-')) {
          const next: ConventionState = source
            ? {
                status: 'active',
                source,
                revision,
                replaces: previous ? memoryRevision(previous) : undefined,
                expiresAt: Date.now() + ConventionLimits.lifetimeMs,
              }
            : { status: 'manual', revision }
          // 先发布正文，再授予自动替换权。中断留下的未知版本按手工记录保护。
          await writeFileAtomically(path, raw, { signal })
          await writeFileAtomically(path + '.suggestion', JSON.stringify(next))
        } else await writeFileAtomically(path, raw, { signal })
        return { id: entry.id, created: !isPresent(previous), revision }
      },
      signal
    )
  }

  public async remove(input: MemoryIdInput, signal?: AbortSignal): Promise<MemoryRemoved> {
    signal?.throwIfAborted()
    const { id, expectedRevision: expected } = removeInput(input)
    const path = join(this.directory, memoryFileName(id))
    const automatic = this.scope.startsWith('project:') && id.startsWith('auto-')
    if (!(await memoryPathExists(automatic ? this.directory : path))) {
      assertMemoryExpected(null, expected)
      return { removed: false }
    }
    return withMemoryWriteLock(
      path,
      async () => {
        const previous = await readTextIfExists(path, signal)
        assertMemoryExpected(previous, expected)
        signal?.throwIfAborted()
        if (automatic)
          await writeFileAtomically(
            path + '.suggestion',
            JSON.stringify({ status: 'deleted', revision: null }),
            { signal }
          )
        return { removed: await removeFileIfExists(path) }
      },
      signal
    )
  }
}
