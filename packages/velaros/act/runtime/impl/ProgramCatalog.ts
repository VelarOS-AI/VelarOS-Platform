import type {
  ContextContent,
  ContextRecord,
  ContextRecordSelection,
  ContextRecordSnapshot,
  ContextRef,
  ContextStorage,
} from '@velaros-ai/context'
import { createContextReference } from '@velaros-ai/context'
import { isNull, isPlainObject, isString, Log } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import type { ModuleBinding } from '@velaros-ai/kernel'
import { type CodeProgramRequest, scriptOutputs } from '@velaros-ai/script'

import type {
  ProgramDescribeInput,
  ProgramDescriptor,
  ProgramPage,
  ProgramPublishInput,
  ProgramQuery,
} from '../../system/types/programs.js'
import type { ProgramCatalogValidator } from '../contract/requires.js'
import type { ProgramLeaseState } from '../types/runtime.js'
import { catalogPublication, catalogQuery } from '../utils/program-catalog.js'

/** 会话内程序目录的发布和发现。 */
export interface ProgramCatalogApi {
  /** 发布前在当前授权下检查程序并按版本提交。 */
  publish(input: ProgramPublishInput, signal: AbortSignal): Promise<ProgramDescriptor>
  /** 分页列出当前可用程序。 */
  list(query: ProgramQuery, signal: AbortSignal): Promise<ProgramPage>
  /** 按名称或不可变引用复核程序。 */
  describe(input: ProgramDescribeInput, signal: AbortSignal): Promise<ProgramDescriptor>
}

/** 只有目录拥有版本冲突、授权复核与可发现性策略。记录和租约由同一事务提交。 */
export class ProgramCatalog implements ProgramCatalogApi {
  public constructor(
    private readonly sessionId: string,
    private readonly storage: ContextStorage,
    private readonly records: {
      state(): Promise<ProgramLeaseState>
      snapshot(
        selections: readonly ContextRecordSelection[]
      ): Promise<Nullable<ContextRecordSnapshot>>
      readProgram(ref: string, offset: number, limit: number): Promise<ContextContent>
      record(
        title: string,
        body: string,
        id?: string,
        sources?: readonly ContextRef[]
      ): Promise<ContextRecord>
      update(
        change: (state: ProgramLeaseState, reset: number) => ProgramLeaseState,
        additions: readonly ContextRecord[],
        signal: AbortSignal
      ): Promise<void>
    },
    private readonly catalogValidator?: ProgramCatalogValidator
  ) {}
  public async publish(
    request: ProgramPublishInput,
    signal: AbortSignal
  ): Promise<ProgramDescriptor> {
    const input = catalogPublication(request)
    if (!this.catalogValidator)
      throw AppError.withFields('UNAVAILABLE', '程序检查端口未装配', { effect: 'none' })
    const program: CodeProgramRequest = { source: input.source, modules: input.modules }
    let dependencies: readonly ModuleBinding[]
    try {
      dependencies = await this.catalogValidator.validate(program, signal)
    } catch (error) {
      const failure = AppError.from(error)
      throw AppError.withFields(failure.code, failure.message, { effect: 'none' })
    }
    const sourceRef = (await createContextReference(this.storage, this.sessionId)).id
    const descriptor: ProgramDescriptor = {
      name: input.name,
      revision: (input.baseRevision ?? 0) + 1,
      purpose: input.purpose,
      inputDescription: input.inputDescription,
      sourceRef,
      contentRevision: scriptOutputs.hash(program),
      dependencies,
    }
    const additions = [
      await this.records.record(`script:${sourceRef}`, JSON.stringify(program), sourceRef),
      await this.records.record(
        `script:version:${sourceRef}`,
        JSON.stringify({ sourceRef, baseObservation: null, kind: 'execution' }),
        undefined,
        [{ sessionId: this.sessionId, id: sourceRef }]
      ),
      await this.records.record(
        `script:catalog:${sourceRef}`,
        JSON.stringify(descriptor),
        undefined,
        [{ sessionId: this.sessionId, id: sourceRef }]
      ),
    ]
    await this.records.update(
      (state, reset) => {
        const catalog = state.programCatalogReset === reset ? state.programCatalog : undefined
        const previous = catalog?.[input.name]
        if ((previous?.revision ?? 0) !== (input.baseRevision ?? 0))
          throw AppError.withFields(
            'CONFLICT',
            '程序名称版本已经变化；读取当前 revision 后再发布',
            { effect: 'none' }
          )
        return {
          ...state,
          programCatalogReset: reset,
          programCatalog: { ...catalog, [input.name]: descriptor },
        }
      },
      additions,
      signal
    )
    return descriptor
  }

  private async catalogAvailable(
    descriptor: ProgramDescriptor,
    signal: AbortSignal
  ): Promise<boolean> {
    if (!this.catalogValidator) return false
    const snapshot = await this.records.snapshot([
      { refId: descriptor.sourceRef },
      { title: 'search:history-reset', latest: true },
    ])
    const source = snapshot?.records.find((item) => item.ref.id === descriptor.sourceRef)
    const reset = Math.max(
      snapshot?.metadata.task?.startedSequence ?? 0,
      snapshot?.records.findLast((item) => item.title === 'search:history-reset')?.sequence ?? 0
    )
    if (!source || source.sequence <= reset) return false
    const material = await this.records.readProgram(descriptor.sourceRef, 0, 1)
    try {
      if (await this.catalogValidator.unchanged(descriptor.dependencies, signal)) return true
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof AppError) || !['PERMISSION', 'NOT_FOUND'].includes(error.code))
        throw error
      Log.tag('ActRuntime').debug('程序目录项失去当前授权或依赖挂载', { error })
      return false
    }
    const raw = await this.storage.get(this.sessionId, material.record.objectId)
    if (isNull(raw)) return false
    const program = JSON.parse(raw) as CodeProgramRequest
    try {
      await this.catalogValidator.validate(program, signal)
      return true
    } catch (error) {
      signal.throwIfAborted()
      if (
        !(error instanceof AppError) ||
        !['VALIDATION', 'PERMISSION', 'NOT_FOUND'].includes(error.code)
      )
        throw error
      Log.tag('ActRuntime').debug('程序目录项未通过当前源码与 import 检查', { error })
      return false
    }
  }

  public async list(input: ProgramQuery, signal: AbortSignal): Promise<ProgramPage> {
    const { query, offset, limit } = catalogQuery(input)
    const items: ProgramDescriptor[] = []
    for (const descriptor of Object.values((await this.records.state()).programCatalog ?? {})) {
      signal.throwIfAborted()
      if (
        query &&
        !`${descriptor.name}\n${descriptor.purpose}`.toLowerCase().includes(query.toLowerCase())
      )
        continue
      if (await this.catalogAvailable(descriptor, signal)) items.push(descriptor)
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    return {
      items: items.slice(offset, offset + limit),
      nextOffset: offset + limit < items.length ? offset + limit : null,
    }
  }

  public async describe(
    input: ProgramDescribeInput,
    signal: AbortSignal
  ): Promise<ProgramDescriptor> {
    if (
      !isPlainObject(input) ||
      Object.keys(input).length !== 1 ||
      !('name' in input ? isString(input.name) : 'sourceRef' in input && isString(input.sourceRef))
    )
      throw new AppError('VALIDATION', 'describe 需要 name 或 sourceRef')
    let descriptor: Optional<ProgramDescriptor>
    if ('name' in input) descriptor = (await this.records.state()).programCatalog?.[input.name]
    else {
      const record = (
        await this.records.snapshot([{ title: `script:catalog:${input.sourceRef}`, latest: true }])
      )?.records.findLast((item) => item.title === `script:catalog:${input.sourceRef}`)
      const raw = record ? await this.storage.get(this.sessionId, record.objectId) : null
      if (!isNull(raw)) descriptor = JSON.parse(raw)
    }
    if (!descriptor || !(await this.catalogAvailable(descriptor, signal)))
      throw new AppError('NOT_FOUND', '当前授权与重置范围内没有该程序')
    return descriptor
  }
}
