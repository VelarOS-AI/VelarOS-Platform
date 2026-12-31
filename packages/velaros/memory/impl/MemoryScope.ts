/**
 * 一个作用域里的记忆：`MemoryScope`，接口 `MemoryScopeApi` 在本文件的类上方。
 * 读写只落在这个作用域的目录里：一条记忆一个 `<id>.md`，目录第一次写入时才建，目录里的 `.scope` 原样记着作用域字符串。
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isPresent, Log } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { writeFileAtomically } from '@velaros-ai/core/utils/FilePersistence'

import { ConventionLimits } from '../contract/constants.js'
import type { MemoryScopePort } from '../contract/requires.js'
import type {
  ConventionReservation,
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
  memoryIdOfFile,
  memoryRevision,
  ownsReservation,
  parseMemoryContents,
  parseMemoryFile,
  serializeMemoryFile,
} from '../utils/entry-file.js'
import {
  memoryPathExists,
  readDirectoryNames,
  readMemoryEntries,
  readTextIfExists,
  removeFileIfExists,
  withMemoryWriteLock,
} from '../utils/fs.js'
import { removeInput, saveInput } from '../utils/input.js'
import { ScopeRecordFileName } from '../utils/scope-directory.js'

/** 一个作用域里的条目读写端口。 */
export interface MemoryScopeApi extends MemoryScopePort {
  /** 由本地宿主绑定的自动整理身份，普通作用域没有此授权。 */
  readonly automation?: {
    /** 当前条目的授权归属类别。 */
    readonly kind: 'project' | 'user' | 'person'
    /** 同一归属的任务准入与取消使用的稳定标识。 */
    readonly key: string
  }
  /** recent 读取近期有效条目供开场选择，true 只查近期手动条目，数组仅复核指定手动键。 */
  list(signal?: AbortSignal, manual?: true | 'recent' | readonly string[]): Promise<MemoryEntry[]>
  /** 管理列表仅显示有效的自动条目和人工条目，顺带回收失效版本。 */
  listCurrent(signal?: AbortSignal): Promise<MemoryEntry[]>
  /** 在本地写入之后分批回收过期和已撤回的自动正文。 */
  reclaim(signal?: AbortSignal): Promise<number>
  /** 按一个明确主题读取生效的本地约定。 */
  readConvention(id: string, signal: AbortSignal): Promise<Nullable<MemoryEntry>>
  /** 读取当前约定的有效性、来源和前一版本，无正文。 */
  conventionState(id: string, signal: AbortSignal): Promise<Nullable<ConventionState>>
  /** 预留本地自动版本。删除和显式编辑优先，明确更正期间旧值停止自动召回。 */
  reserveSuggestion(
    ownerKey: string,
    candidate: { id: string; source: string; text: string; value: string; issuedAt: number },
    signal: AbortSignal
  ): Promise<Nullable<ConventionReservation>>
  /** 未采用的预留也要按尝试身份结算。取消后的清理独立于已中止的任务信号。 */
  settleSuggestion(
    reservation: ConventionReservation,
    status: 'skipped' | 'failed' | 'cancelled'
  ): Promise<boolean>
  /** 在条目锁内核实撤回值，包括已停止召回的旧值和未采用的提议。 */
  withdrawSuggestion(
    ownerKey: string,
    id: string,
    source: string,
    value: string,
    issuedAt: number,
    signal: AbortSignal
  ): Promise<boolean>
  /** 只消费当前来源和预留版本，冲突时不写入。 */
  acceptSuggestion(
    input: MemorySaveInput,
    reservation: ConventionReservation,
    signal: AbortSignal
  ): Promise<MemorySaved>
}

export class MemoryScope implements MemoryScopeApi {
  private static readonly conventionId = /^auto-[a-z][a-z0-9-]{0,47}$/
  readonly automation?: MemoryScopeApi['automation']

  constructor(
    private readonly scope: string,
    private readonly directory: string,
    privateOwner?: 'user' | 'person'
  ) {
    if (scope.startsWith('project:'))
      this.automation = { kind: 'project', key: scope.slice('project:'.length) }
    else if (privateOwner) this.automation = { kind: privateOwner, key: privateOwner + ':' + scope }
  }

  public async list(
    signal?: AbortSignal,
    manual?: true | 'recent' | readonly string[]
  ): Promise<MemoryEntry[]> {
    if (manual && !this.automation) return []
    const entries: MemoryEntry[] = []
    for await (const { id, raw } of readMemoryEntries(this.directory, signal, manual)) {
      const entry = parseMemoryFile(id, raw)
      if (this.automation && id.startsWith('auto-'))
        entry.validity = (
          await this.state(join(this.directory, memoryFileName(id)), raw, signal)
        )?.status
      if (manual === 'recent' && entry.validity && !['active', 'manual'].includes(entry.validity))
        continue
      entries.push(entry)
    }
    signal?.throwIfAborted()
    return entries.sort(compareByRecency)
  }

  public async listCurrent(signal?: AbortSignal) {
    const entries = await this.list(signal)
    const retired = entries.filter((e) => e.validity === 'expired' || e.validity === 'withdrawn')
    if (retired.length)
      await this.reclaimIds(
        retired.map((e) => e.id),
        signal
      )
    return entries.filter((e) => !e.validity || e.validity === 'manual' || e.validity === 'active')
  }

  public async reclaim(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.automation) return 0
    const names = await readDirectoryNames(this.directory)
    return this.reclaimIds(names.map(memoryIdOfFile).filter(isPresent), signal)
  }

  private async reclaimIds(ids: string[], signal?: AbortSignal) {
    let count = 0
    for (const id of ids) {
      signal?.throwIfAborted()
      if (!MemoryScope.conventionId.test(id)) continue
      const path = join(this.directory, memoryFileName(id))
      try {
        const record = await readTextIfExists(path + '.suggestion', signal)
        if (!record) continue
        const prior: ConventionState = JSON.parse(record)
        if (!prior.revision || !prior.source || !Number.isSafeInteger(prior.issuedAt)) continue
        const expired =
          prior.status === 'active' &&
          Number.isSafeInteger(prior.expiresAt) &&
          prior.expiresAt! > 0 &&
          prior.expiresAt! <= Date.now()
        if (!expired && prior.status !== 'withdrawn') continue
        // 重新核对元数据和正文。相同内容的续期、人工修改、正在纠正的版本均不可删。
        const removed = await withMemoryWriteLock(
          path,
          async () => {
            if ((await readTextIfExists(path + '.suggestion', signal)) !== record) return false
            const raw = await readTextIfExists(path, signal)
            if (!raw || memoryRevision(raw) !== prior.revision) return false
            const barrier: ConventionState = {
              status: expired ? 'expired' : 'withdrawn',
              revision: null,
              issuedAt: prior.issuedAt,
              source: prior.source,
              withdrawnBy: prior.withdrawnBy,
            }
            signal?.throwIfAborted()
            if (!(await removeFileIfExists(path))) return false
            await writeFileAtomically(path + '.suggestion', JSON.stringify(barrier))
            return true
          },
          signal
        )
        if (removed && ++count >= ConventionLimits.reclaimBatch) break
      } catch (error) {
        signal?.throwIfAborted()
        Log.tag('MemoryFile').debug('跳过本轮不可回收的自动记忆', error)
      }
    }
    return count
  }

  public async readConvention(id: string, signal: AbortSignal): Promise<Nullable<MemoryEntry>> {
    if (!this.automation || !MemoryScope.conventionId.test(id)) return null
    const raw = await readTextIfExists(join(this.directory, memoryFileName(id)), signal)
    if (!isPresent(raw)) return null
    const state = await this.state(join(this.directory, memoryFileName(id)), raw, signal)
    if (
      !state ||
      !['active', 'manual'].includes(state.status) ||
      state.revision !== memoryRevision(raw)
    )
      return null
    return { ...parseMemoryFile(id, raw), validity: state.status }
  }

  public async conventionState(
    id: string,
    signal: AbortSignal
  ): Promise<Nullable<ConventionState>> {
    if (!this.automation || !MemoryScope.conventionId.test(id)) return null
    const path = join(this.directory, memoryFileName(id))
    const raw = await readTextIfExists(path, signal)
    return this.state(path, raw, signal)
  }

  private async state(
    path: string,
    raw: Nullable<string>,
    signal?: AbortSignal
  ): Promise<Nullable<ConventionState>> {
    if (!this.automation) return null
    const record = await readTextIfExists(path + '.suggestion', signal)
    const revision = isPresent(raw) ? memoryRevision(raw) : null
    const saved: Nullable<ConventionState> = record ? JSON.parse(record) : null
    // 不认识的版本（含外部编辑）永远不允许后台替换。删除标记不能被外部删文件解除。
    if (!saved || saved.revision !== revision) {
      if (revision) return { status: 'manual', revision }
      return saved
        ? { status: 'deleted', revision, issuedAt: saved.issuedAt, source: saved.source }
        : null
    }
    if (saved.status === 'pending' && !(Number(saved.expiresAt) > Date.now()))
      return { ...saved, status: 'failed', attempt: undefined, expiresAt: undefined }
    if (saved.status === 'active' && !(Number(saved.expiresAt) > Date.now()))
      return { ...saved, status: 'expired' }
    return saved
  }

  public async reserveSuggestion(
    ownerKey: string,
    candidate: { id: string; source: string; text: string; value: string; issuedAt: number },
    signal: AbortSignal
  ): Promise<Nullable<ConventionReservation>> {
    const { id, source, value, issuedAt } = candidate
    if (
      !this.automation ||
      this.automation.key !== ownerKey ||
      !Number.isSafeInteger(issuedAt) ||
      !MemoryScope.conventionId.test(id) ||
      !/^[a-f0-9]{64}$/.test(source)
    )
      return null
    const path = join(this.directory, memoryFileName(id))
    await mkdir(this.directory, { recursive: true })
    return withMemoryWriteLock(
      path,
      async () => {
        const raw = await readTextIfExists(path, signal)
        const prior = await this.state(path, raw, signal)
        if (
          (prior?.issuedAt !== undefined && issuedAt < prior.issuedAt) ||
          (prior &&
            ['deleted', 'withdrawn', 'expired'].includes(prior.status) &&
            issuedAt === prior.issuedAt) ||
          prior?.status === 'manual' ||
          prior?.withdrawnBy === source ||
          (prior?.source === source && prior.status !== 'failed')
        )
          return null
        const proposedHash = memoryRevision(value)
        if (prior?.status === 'active' && prior.acceptedHash === proposedHash) return null
        const reservation = {
          id,
          source,
          revision: prior?.revision ?? null,
          attempt: crypto.randomUUID(),
        }
        const next: ConventionState = {
          status: 'pending',
          issuedAt,
          source,
          revision: reservation.revision,
          attempt: reservation.attempt,
          acceptedHash: prior?.acceptedHash,
          proposedHash,
          statementHash: memoryRevision(candidate.text),
          expiresAt: Date.now() + ConventionLimits.reservationMs,
        }
        await writeFileAtomically(path + '.suggestion', JSON.stringify(next), { signal })
        return reservation
      },
      signal
    )
  }

  public async settleSuggestion(
    reservation: ConventionReservation,
    status: 'skipped' | 'failed' | 'cancelled'
  ) {
    if (!this.automation || !MemoryScope.conventionId.test(reservation.id)) return false
    const path = join(this.directory, memoryFileName(reservation.id))
    return withMemoryWriteLock(path, async () => {
      const state = await this.state(path, await readTextIfExists(path))
      if (!ownsReservation(state, reservation)) return false
      const next: ConventionState = { ...state, status, attempt: undefined, expiresAt: undefined }
      await writeFileAtomically(path + '.suggestion', JSON.stringify(next))
      return true
    })
  }

  public async withdrawSuggestion(
    ownerKey: string,
    id: string,
    source: string,
    value: string,
    issuedAt: number,
    signal: AbortSignal
  ) {
    if (
      !this.automation ||
      this.automation.key !== ownerKey ||
      !Number.isSafeInteger(issuedAt) ||
      !MemoryScope.conventionId.test(id) ||
      !/^[a-f0-9]{64}$/.test(source)
    )
      return false
    const path = join(this.directory, memoryFileName(id))
    if (!(await memoryPathExists(path + '.suggestion'))) return false
    return withMemoryWriteLock(
      path,
      async () => {
        const current = await this.state(path, await readTextIfExists(path, signal), signal)
        const hash = memoryRevision(value)
        if (
          !current ||
          (current.issuedAt !== undefined && issuedAt < current.issuedAt) ||
          current.status === 'withdrawn' ||
          (current.acceptedHash !== hash && current.proposedHash !== hash)
        )
          return false
        const next: ConventionState = {
          status: 'withdrawn',
          issuedAt,
          revision: current.revision,
          source: current.source,
          withdrawnBy: source,
        }
        await writeFileAtomically(path + '.suggestion', JSON.stringify(next), { signal })
        return true
      },
      signal
    )
  }

  public async acceptSuggestion(
    input: MemorySaveInput,
    reservation: ConventionReservation,
    signal: AbortSignal
  ): Promise<MemorySaved> {
    if (
      !this.automation ||
      !MemoryScope.conventionId.test(input.id) ||
      reservation.id !== input.id ||
      !/^[a-f0-9]{64}$/.test(reservation.source)
    )
      throw new AppError('PERMISSION', '长期记忆来源无效')
    return this.write(input, signal, reservation)
  }

  public save(input: MemorySaveInput, signal?: AbortSignal): Promise<MemorySaved> {
    return this.write(input, signal)
  }

  private async write(
    input: MemorySaveInput,
    signal?: AbortSignal,
    reservation?: ConventionReservation
  ): Promise<MemorySaved> {
    signal?.throwIfAborted()
    const entry = saveInput(input)
    const path = join(this.directory, memoryFileName(entry.id))
    await mkdir(this.directory, { recursive: true })
    return withMemoryWriteLock(
      path,
      async () => {
        const previous = await readTextIfExists(path, signal)
        let accepted: Optional<ConventionState>
        if (reservation) {
          const state = await this.state(path, previous, signal)
          if (
            !ownsReservation(state, reservation) ||
            state.statementHash !== memoryRevision(entry.content)
          )
            throw new AppError('CONFLICT', '长期记忆来源或预留版本已失效')
          accepted = state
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
        if (this.automation && entry.id.startsWith('auto-')) {
          const next: ConventionState = reservation
            ? {
                status: 'active',
                source: reservation.source,
                issuedAt: accepted?.issuedAt,
                acceptedHash: accepted?.proposedHash,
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
    const automatic = this.automation && id.startsWith('auto-')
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
        if (automatic) {
          const state = await this.state(path, previous, signal)
          await writeFileAtomically(
            path + '.suggestion',
            JSON.stringify({
              status: 'deleted',
              revision: null,
              issuedAt: Date.now(),
              source: state?.source,
            }),
            { signal }
          )
        }
        return { removed: await removeFileIfExists(path) }
      },
      signal
    )
  }
}
