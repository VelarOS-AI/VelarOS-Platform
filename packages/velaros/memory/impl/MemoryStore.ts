/**
 * 记忆库：`MemoryStore` 与工厂 `createMemoryStore`，接口 `MemoryStoreApi` 在本文件的类上方。
 * 宿主给一个根目录；根下一个作用域一个目录。作用域字符串由产品层给，目录按原串隔离。
 */

import { isAbsolute, join } from 'node:path'

import { isPresent } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { MemoryStoreOptions } from '../contract/requires.js'
import type { MemoryIdInput, MemoryScopeSummary } from '../types/memory.js'
import { parseMemoryContents } from '../utils/entry-file.js'
import { readMemoryEntries, readSubdirectoryNames, readTextIfExists } from '../utils/fs.js'
import { removeInput } from '../utils/input.js'
import {
  compareScopeSummaries,
  scopeDirectoryName,
  ScopeRecordFileName,
} from '../utils/scope-directory.js'

import type { MemoryScopeApi } from './MemoryScope.js'
import { MemoryScope } from './MemoryScope.js'

/** 记忆库：按作用域取出一份记忆，列出有记忆的作用域。 */
export interface MemoryStoreApi {
  /** 同步核对删除输入并返回独立快照，供宿主在自己的写屏障前准入；不读磁盘，不承诺当前版本或删除已提交，remove 仍会重新核对。 */
  prepareRemove(input: MemoryIdInput): MemoryIdInput
  /** 取一个作用域：之后的读写只落在它的目录里。project: 前缀绑定项目，其他范围由宿主显式授予个人或成员自动整理权。 */
  scope(scope: string, privateOwner?: 'user' | 'person'): MemoryScopeApi
  /** 列出有记忆的作用域，给管理页用：作用域原串、条数、最近一次更新，最近更新的在前。 */
  listScopes(): Promise<MemoryScopeSummary[]>
}

export class MemoryStore implements MemoryStoreApi {
  constructor(private readonly root: string) {}

  public prepareRemove(input: MemoryIdInput): MemoryIdInput {
    return removeInput(input)
  }

  public scope(scope: string, privateOwner?: 'user' | 'person'): MemoryScopeApi {
    if (!scope.trim())
      throw new AppError('VALIDATION', '作用域是空的：产品层要给一个非空的作用域字符串')
    return new MemoryScope(scope, join(this.root, scopeDirectoryName(scope)), privateOwner)
  }

  public async listScopes(): Promise<MemoryScopeSummary[]> {
    // 根目录里的普通文件（Finder 的 .DS_Store、宿主以前留下的东西）不是作用域，只看子目录。
    const summaries: MemoryScopeSummary[] = []
    for (const name of await readSubdirectoryNames(this.root)) {
      const summary = await this.summarize(name)
      if (isPresent(summary)) summaries.push(summary)
    }
    return summaries.sort(compareScopeSummaries)
  }

  /** 一个作用域目录的概况：没有 `.scope` 的目录不是记忆库建的，一条记忆都没有的也不列。 */
  private async summarize(directoryName: string): Promise<Nullable<MemoryScopeSummary>> {
    const directory = join(this.root, directoryName)
    const scope = await readTextIfExists(join(directory, ScopeRecordFileName))
    if (!isPresent(scope)) return null
    let count = 0
    let updatedAt = ''
    for await (const { id, raw } of readMemoryEntries(directory)) {
      const entry = parseMemoryContents(id, raw)
      count += 1
      if (entry.updatedAt > updatedAt) updatedAt = entry.updatedAt
    }
    return count ? { scope, count, updatedAt } : null
  }
}

/** 造一个记忆库：root 是宿主给的根目录，要是绝对路径。 */
export function createMemoryStore(options: MemoryStoreOptions): MemoryStoreApi {
  if (!isAbsolute(options.root))
    throw new AppError('VALIDATION', `记忆的根目录要是绝对路径，现在是 ${options.root}`)
  return new MemoryStore(options.root)
}
