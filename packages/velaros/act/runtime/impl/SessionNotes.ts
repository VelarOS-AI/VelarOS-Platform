import type { ContextRecord, ContextRecordSelection, ContextStorage } from '@velaros-ai/context'
import { isNull, isUndefined } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { WorkspaceEntry } from '../../system/types/workspace.js'
import type {
  RuntimeNoteContent,
  RuntimeNoteRead,
  SessionNotesSnapshot,
  WorkspaceNote,
} from '../types/memory.js'
import { noteEntry, notePageLimit, noteReadRange } from '../utils/session-notes.js'

/** 借用会话原始存储读取当前授权范围内的工作笔记，不建立执行与模型资源。 */
export interface SessionNotesApi {
  /** 读取固定快照，按历史重置与当前任务水位裁剪笔记及其版本。 */
  load(
    signal: AbortSignal,
    selective?: boolean,
    selections?: readonly ContextRecordSelection[]
  ): Promise<SessionNotesSnapshot>
  /** 按稳定键分页读取当前笔记目录，包含已移出驻留窗口的条目。 */
  list(
    input: { after?: string; limit?: number },
    signal: AbortSignal
  ): Promise<{ items: readonly WorkspaceEntry[]; nextAfter: Nullable<string> }>
  /** 按确定版本与原有字符分页读取笔记正文。 */
  readNote(input: RuntimeNoteRead, signal: AbortSignal): Promise<RuntimeNoteContent>
}

/** 当前笔记读取的唯一存储机制，与执行会话和控制租约共用任务授权边界。 */
export class SessionNotes implements SessionNotesApi {
  private static readonly NoteTitlePrefix = 'workspace:note:'
  private static readonly HistoryResetTitle = 'search:history-reset'

  public constructor(
    private readonly id: string,
    private readonly storage: ContextStorage
  ) {}

  /** 在同一次快照里固定旧任务授权水位和需要读取的笔记头。 */
  private async catalog(signal: AbortSignal, selections?: readonly ContextRecordSelection[]) {
    signal.throwIfAborted()
    const selected = selections
      ? await this.storage.selectSnapshot(this.id, [
          { title: SessionNotes.HistoryResetTitle, latest: true },
          ...selections,
        ])
      : undefined
    const snapshot = selections
      ? selected
        ? { ...selected.metadata, records: selected.records }
        : null
      : await this.storage.load(this.id)
    signal.throwIfAborted()
    const reset = Math.max(
      snapshot?.records.findLast((record) => record.title === SessionNotes.HistoryResetTitle)
        ?.sequence ?? 0,
      snapshot?.task?.startedSequence ?? 0
    )
    const records = [
      ...new Map(
        (snapshot?.records ?? [])
          .filter(
            (record) =>
              record.sequence > reset && record.title.startsWith(SessionNotes.NoteTitlePrefix)
          )
          .map((record) => [record.title, record])
      ).values(),
    ]
    return { snapshot, reset, records }
  }

  /** 仅在调用方需要正文的记录上读取并解码。 */
  private async readRecord(record: ContextRecord, signal: AbortSignal): Promise<WorkspaceNote> {
    signal.throwIfAborted()
    const body = await this.storage.get(this.id, record.objectId)
    signal.throwIfAborted()
    if (isNull(body)) throw new AppError('NOT_FOUND', '工作笔记原文缺失')
    return JSON.parse(body) as WorkspaceNote
  }

  public async load(
    signal: AbortSignal,
    selective = false,
    selections: readonly ContextRecordSelection[] = []
  ): Promise<SessionNotesSnapshot> {
    const { snapshot, reset, records } = await this.catalog(
      signal,
      selective
        ? [{ titlePrefix: SessionNotes.NoteTitlePrefix, latestPerTitle: true }, ...selections]
        : undefined
    )
    const notes = []
    for (const record of records)
      notes.push({ record, note: await this.readRecord(record, signal) })
    return { snapshot, reset, notes }
  }

  public async list(
    input: { after?: string; limit?: number },
    signal: AbortSignal
  ): Promise<{ items: readonly WorkspaceEntry[]; nextAfter: Nullable<string> }> {
    const limit = notePageLimit(input.limit)
    const { records } = await this.catalog(signal, [
      { titlePrefix: SessionNotes.NoteTitlePrefix, latestPerTitle: true },
    ])
    const matching = records
      .filter(
        (record) =>
          isUndefined(input.after) ||
          record.title.slice(SessionNotes.NoteTitlePrefix.length) > input.after
      )
      .sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
    const items: WorkspaceEntry[] = []
    for (const record of matching.slice(0, limit))
      items.push(noteEntry(await this.readRecord(record, signal), record))
    return { items, nextAfter: matching.length > limit ? items.at(-1)!.key : null }
  }

  public async readNote(input: RuntimeNoteRead, signal: AbortSignal): Promise<RuntimeNoteContent> {
    const { offset, limit } = noteReadRange(input)
    const {
      records: [record],
    } = await this.catalog(signal, [
      { title: `${SessionNotes.NoteTitlePrefix}${input.key}`, latest: true },
    ])
    if (!record) throw new AppError('MEMORY_NOT_FOUND', '工作笔记不存在')
    const note = await this.readRecord(record, signal)
    if (note.key !== input.key) throw new AppError('MEMORY_NOT_FOUND', '工作笔记不存在')
    if (note.revision !== input.revision)
      throw new AppError('WORKSPACE_CONFLICT', '笔记版本已变化，请刷新目录')
    return {
      entry: noteEntry(note, record),
      text: note.body.slice(offset, offset + limit),
      totalChars: note.body.length,
      offset,
    }
  }
}
