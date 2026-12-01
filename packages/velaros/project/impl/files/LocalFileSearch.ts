/**
 * 本机全局搜索：`LocalFileSearch`，接口 `LocalFileSearchApi` 在本文件的类上方，由 `createLocalFileSearch` 创建。
 * 给宿主自己的界面用（模型列目录、搜文本用命令）；遍历时跳过哪些条目由 `@velaros-ai/core/path-rules` 的忽略策略判定。
 */

import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, relative } from 'node:path'

import { AppError } from '@velaros-ai/core/error'
import { createIgnorePolicy } from '@velaros-ai/core/path-rules'
import { textCodec, textFileIo } from '@velaros-ai/core/text-files'

import type { LocalFileSearchOptions } from '../../contract/requires.js'
import type {
  FileSearchEntry,
  FileSearchMatch,
  FileSearchOptions,
  FileSearchResult,
} from '../../types/local-search.js'
import {
  buildLineMatcher,
  matchesSearchPath,
  normalizeExtensions,
  shouldSkipProtectedSearchDirectory,
  shouldSkipSearchEntry,
} from '../../utils/local-search.js'
import { ProjectTuning } from '../../utils/tuning.js'

/** 按配置建一个本机全局搜索；配置全可缺省。 */
export function createLocalFileSearch(options: LocalFileSearchOptions = {}): LocalFileSearchApi {
  return new LocalFileSearch(options)
}

/**
 * 本机全局搜索：在一棵目录树里按路径名或按文件内容找东西，给宿主自己的界面用。
 *
 * 实现是 `LocalFileSearch`，宿主创建并持有。遍历按名字排序、不跟随符号链接；
 * 跳过隐藏项、依赖和构建目录、gitignore 忽略的条目、macOS 受隐私保护的目录，includeHidden 和 unrestricted 可以放开。
 */
export interface LocalFileSearchApi {
  /**
   * 在 rootPath（绝对路径，宿主解析好的）下搜索。
   * mode 为 paths（默认）时按相对路径匹配（contains、exact 或 fuzzy），可按扩展名和条目类型过滤；
   * mode 为 content 时逐行搜文件内容（字面或正则），跳过大于 1MB 或读不出文本的文件，每个文件最多 maxResultsPerFile 条（默认 5）。
   * 找够 limit 条（默认 60）就停并标 truncated，最深 maxDepth 层（默认 6）。根目录不存在时报 NOT_FOUND。
   */
  search(
    rootPath: string,
    options: FileSearchOptions,
    abortSignal?: AbortSignal
  ): Promise<FileSearchResult>
}

export class LocalFileSearch implements LocalFileSearchApi {
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string

  constructor(options: LocalFileSearchOptions) {
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? homedir()
  }

  public async search(
    rootPath: string,
    options: FileSearchOptions,
    abortSignal?: AbortSignal
  ): Promise<FileSearchResult> {
    abortSignal?.throwIfAborted()
    const rootStats = await lstat(rootPath).catch(() => null)
    if (!rootStats) {
      throw new AppError('NOT_FOUND', `搜索的根目录不存在：${rootPath}`)
    }
    return options.mode === 'content'
      ? this.searchContent(rootPath, options, abortSignal)
      : this.searchPaths(rootPath, options, abortSignal)
  }

  /** 按相对路径搜：条目类型和扩展名先筛一遍，再按匹配方式比对，结果按路径排序。 */
  private async searchPaths(
    rootPath: string,
    options: FileSearchOptions,
    abortSignal?: AbortSignal
  ): Promise<FileSearchResult> {
    const query = options.query.trim()
    const limit = options.limit ?? ProjectTuning.localSearch.limit
    const entries: FileSearchEntry[] = []
    const extensions = normalizeExtensions(options.extensions)
    const entryTypes = new Set(options.entryTypes ?? ['file', 'directory'])
    let matched = 0

    await this.walk(rootPath, options, abortSignal, async (absolutePath, type) => {
      if (!entryTypes.has(type)) return false
      if (
        type === 'file' &&
        extensions.size > 0 &&
        !extensions.has(extname(absolutePath).toLowerCase())
      )
        return false

      const relativePath = relative(rootPath, absolutePath) || '.'
      if (!matchesSearchPath(relativePath, query, options.pathMatchMode ?? 'contains')) return false
      matched += 1
      if (entries.length < limit) entries.push({ path: relativePath, type })
      // 多找到一条就足以说明还有更多，truncated 才可能为真；再往下遍历只是白费。
      return matched > limit
    })

    entries.sort((left, right) => left.path.localeCompare(right.path, 'en'))
    return {
      mode: 'paths',
      rootPath,
      count: entries.length,
      truncated: matched > entries.length,
      entries,
    }
  }

  /** 按内容搜：逐个文件逐行匹配，跳过过大或读不出文本的文件，每个文件最多 maxResultsPerFile 条。 */
  private async searchContent(
    rootPath: string,
    options: FileSearchOptions,
    abortSignal?: AbortSignal
  ): Promise<FileSearchResult> {
    const limit = options.limit ?? ProjectTuning.localSearch.limit
    const maxResultsPerFile = options.maxResultsPerFile ?? ProjectTuning.localSearch.resultsPerFile
    const extensions = normalizeExtensions(options.extensions)
    const matches: FileSearchMatch[] = []
    const matcher = buildLineMatcher({
      pattern: options.query.trim(),
      regex: options.regex,
      caseSensitive: options.caseSensitive,
    })

    const truncated = await this.walk(
      rootPath,
      options,
      abortSignal,
      async (absolutePath, type) => {
        if (type !== 'file') return false
        if (extensions.size > 0 && !extensions.has(extname(absolutePath).toLowerCase()))
          return false
        const stats = await lstat(absolutePath).catch(() => null)
        // 只读普通文件：命名管道这类读起来可能永远等不到数据。
        if (!stats?.isFile() || stats.size > ProjectTuning.localSearch.fileBytes) return false

        abortSignal?.throwIfAborted()
        // 认不出是文本（二进制、非法字节、认不出的编码）的文件跳过，不读成替换字符再去匹配。
        const bytes = await textFileIo
          .readBounded(absolutePath, ProjectTuning.localSearch.fileBytes)
          .catch(() => {
            // arch-guard:silent-catch-ok 无法读取的文件跳过，搜索继续处理其他条目。
          })
        if (!bytes) return false
        const textFile = textCodec.decode(bytes)
        if (!textFile) return false

        let perFileMatches = 0
        const lines = textFile.content.split(/\r?\n/)
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          abortSignal?.throwIfAborted()
          const line = lines[lineIndex] ?? ''
          for (const column of matcher(
            line,
            Math.min(limit - matches.length, maxResultsPerFile - perFileMatches)
          )) {
            matches.push({
              path: relative(rootPath, absolutePath) || basename(absolutePath),
              line: lineIndex + 1,
              column,
              excerpt: line.trim(),
            })
            perFileMatches += 1
            if (matches.length >= limit || perFileMatches >= maxResultsPerFile) break
          }
          if (matches.length >= limit || perFileMatches >= maxResultsPerFile) break
        }

        return matches.length >= limit
      }
    )

    return {
      mode: 'content',
      rootPath,
      count: matches.length,
      truncated: truncated || matches.length >= limit,
      matches,
    }
  }

  /**
   * 深度优先遍历搜索根：按名字排序、不跟随符号链接、最深 maxDepth 层；跳过隐藏项与依赖目录、gitignore 忽略的条目、受系统保护的目录。
   * onEntry 返回 true 表示已经够了，遍历立刻停下并返回 true。
   */
  private async walk(
    rootPath: string,
    options: FileSearchOptions,
    abortSignal: Optional<AbortSignal>,
    onEntry: (absolutePath: string, type: FileSearchEntry['type']) => Promise<boolean>
  ): Promise<boolean> {
    abortSignal?.throwIfAborted()
    const maxDepth = options.maxDepth ?? ProjectTuning.localSearch.maxDepth
    const ignorePolicy = createIgnorePolicy(rootPath, {
      rulesFrom: 'repository',
      unrestricted: options.unrestricted,
    })
    const visit = async (directory: string, depth: number): Promise<boolean> => {
      abortSignal?.throwIfAborted()
      if (depth > maxDepth) return false
      // 只在要进入目录时重新核对类型，避免把已被替换成符号链接的目录当作普通目录。
      const stats = await lstat(directory).catch(() => null)
      if (!stats?.isDirectory()) return false
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
      entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
      for (const entry of entries) {
        abortSignal?.throwIfAborted()
        if (entry.isSymbolicLink()) continue
        const isDirectory = entry.isDirectory()
        if (
          shouldSkipSearchEntry(
            entry.name,
            isDirectory,
            !!options.includeHidden,
            !!options.unrestricted
          )
        )
          continue
        const currentPath = join(directory, entry.name)
        if (await ignorePolicy.shouldSkip(currentPath, isDirectory)) continue
        if (
          isDirectory &&
          shouldSkipProtectedSearchDirectory({
            platform: this.platform,
            homeDir: this.homeDir,
            rootPath,
            candidatePath: currentPath,
          })
        )
          continue
        if (await onEntry(currentPath, isDirectory ? 'directory' : 'file')) return true
        if (isDirectory && (await visit(currentPath, depth + 1))) return true
      }
      return false
    }

    return visit(rootPath, 1)
  }
}
