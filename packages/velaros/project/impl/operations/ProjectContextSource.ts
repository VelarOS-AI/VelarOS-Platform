import { createHash } from 'node:crypto'

import type {
  ContextReadStamp,
  ContextSourceCapabilities,
  ContextSourceHit,
  ContextSourcePort,
  ContextSourceRead,
  ContextTarget,
  ContextTaskScope,
  ContextTime,
  ContextViewForm,
} from '@velaros-ai/context'
import { toOptional } from '@velaros-ai/core'
import { isString } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import { ProjectErrorCodes } from '../../contract/constants.js'
import type { ProjectContextSourceOptions } from '../../contract/requires.js'
import type { Range } from '../../types/common.js'
import type { FileStatResult } from '../../types/io.js'

/** 项目证据的读取口，路径、编码、符号与版本沿用项目内核。 */
export interface ProjectContextSourceApi extends ContextSourcePort {}

/** 当前项目只读证据适配器，写入仍经过项目事务。 */
export class ProjectContextSource implements ProjectContextSourceApi {
  public readonly id: string
  public readonly capabilities: ContextSourceCapabilities = {
    snapshot: false,
    revision: true,
    conditionalWrite: 'best-effort',
  }

  public constructor(private readonly options: ProjectContextSourceOptions) {
    this.id = options.id
  }

  public async authorize(
    scope: ContextTaskScope,
    target: ContextTarget,
    signal: AbortSignal
  ): Promise<boolean> {
    return !!(await this.statWithinScope(scope, target, signal))
  }

  public async search(
    scope: ContextTaskScope,
    query: string,
    limit: number,
    signal: AbortSignal
  ): Promise<readonly ContextSourceHit[]> {
    signal.throwIfAborted()
    if (this.options.sessionId && this.options.sessionId !== scope.sessionId)
      throw new AppError('DENIED', '会话不在此证据源范围内')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new AppError('VALIDATION', '候选查询上限必须为 1–100')
    const result = await this.options.kernel.search({ query, maxResults: limit, regex: false })
    signal.throwIfAborted()
    return result.hits.slice(0, limit).map((hit) => ({
      target: {
        kind: 'resource',
        sourceId: this.id,
        resourceId: hit.path,
        selector: hit.range
          ? ({ kind: 'lines', start: hit.range.startLine, end: hit.range.endLine } as const)
          : undefined,
      },
      preview: (hit.snippet ?? '').slice(0, 500),
      forms: ['excerpt', 'full'],
    }))
  }

  public async read(
    scope: ContextTaskScope,
    target: ContextTarget,
    form: ContextViewForm,
    time: ContextTime,
    maxBytes: number,
    signal: AbortSignal
  ): Promise<ContextSourceRead> {
    const stat = await this.statWithinScope(scope, target, signal)
    if (!stat || target.kind !== 'resource')
      throw new AppError('DENIED', '目标不在项目范围内')
    if (time.kind !== 'after-step')
      throw new AppError('UNSUPPORTED_TIME', '项目源提供当前版本；历史正文需使用已归档的材料引用')
    if (!stat.exists || stat.kind !== 'file')
      throw new AppError('SOURCE_UNAVAILABLE', '文件不存在或不是文件')
    if (!stat.readableText || stat.isBinary)
      throw new AppError('UNSUPPORTED_MEDIA', '此资源需要二进制或文档适配器')
    let range: Optional<Partial<Range>>
    if (target.selector?.kind === 'lines')
      range = { startLine: target.selector.start, endLine: target.selector.end }
    if (target.selector?.kind === 'symbol') {
      const name = target.selector.name
      const symbols = (await this.options.kernel.listSymbols(target.resourceId)).filter(
        (symbol) => symbol.name === name
      )
      if (symbols.length !== 1)
        throw new AppError('AMBIGUOUS_SYMBOL', '符号不存在或不唯一，请提供精确范围')
      range = symbols[0]!.range
    }
    const result =
      form === 'metadata'
        ? null
        : await this.options.kernel.read({
            path: target.resourceId,
            baseRevision: toOptional(stat.revision),
            range,
            maxBytes,
            maxChars: maxBytes,
          })
    signal.throwIfAborted()
    if (result && !isString(result.content))
      throw new AppError('UNSUPPORTED_MEDIA', '源没有返回文本正文')
    const original =
      result?.content ??
      JSON.stringify({
        path: target.resourceId,
        revision: stat.revision,
        sizeBytes: stat.sizeBytes,
        textEncoding: stat.textEncoding,
        lineCount: stat.lineCount,
      })
    let text = original
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      let bytes = 0
      text = ''
      for (const point of original) {
        const length = Buffer.byteLength(point, 'utf8')
        if (bytes + length > maxBytes) break
        text += point
        bytes += length
      }
    }
    const complete = text.length === original.length && !result?.truncated
    return {
      text,
      complete,
      form: complete ? form : 'excerpt',
      mediaType: 'text/plain',
      stamp: {
        sourceId: this.id,
        resourceId: target.resourceId,
        revision: result?.snapshot.revision ?? stat.revision,
        contentHash: createHash('sha256').update(text).digest('hex'),
        observedAt: new Date().toISOString(),
        consistency: 'revision-checkable',
      },
    }
  }

  public async validate(
    scope: ContextTaskScope,
    stamp: ContextReadStamp,
    signal: AbortSignal
  ): Promise<'current' | 'changed' | 'unknown'> {
    const stat = await this.statWithinScope(
      scope,
      { kind: 'resource', sourceId: stamp.sourceId, resourceId: stamp.resourceId },
      signal
    )
    return stat?.revision && stat.revision === stamp.revision ? 'current' : 'changed'
  }

  /** 复用已通过路径核对的版本元数据，避免为授权和读取各扫描一次正文。 */
  private async statWithinScope(
    scope: ContextTaskScope,
    target: ContextTarget,
    signal: AbortSignal
  ): Promise<FileStatResult | undefined> {
    signal.throwIfAborted()
    if (
      target.kind !== 'resource' ||
      target.sourceId !== this.id ||
      (this.options.sessionId && this.options.sessionId !== scope.sessionId)
    )
      return undefined
    try {
      const stat = await this.options.kernel.stat({ path: target.resourceId })
      signal.throwIfAborted()
      return stat
    } catch (error) {
      signal.throwIfAborted()
      const reason = (error as { reason?: unknown } | null)?.reason
      if (
        reason === ProjectErrorCodes.permissionDenied ||
        reason === ProjectErrorCodes.targetNotFound
      )
        return undefined
      throw error
    }
  }
}

/** 项目的上下文证据源，供运行时物化证据视图；正文与修改操作使用同一份项目版本权威。 */
export function createProjectContextSource(
  options: ProjectContextSourceOptions
): ProjectContextSourceApi {
  return new ProjectContextSource(options)
}
