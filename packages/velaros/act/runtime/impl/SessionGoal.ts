import type {
  ContextCompletionCommitPort,
  ContextRecord,
  ContextStorage,
} from '@velaros-ai/context'
import { createContextReference } from '@velaros-ai/context'
import { isNull } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import type { GoalControl, GoalState, GoalUpdate } from '../../system/types/goal.js'
import type { GoalFrame } from '../types/goal.js'
import { goalChange, goalFrame } from '../utils/goal.js'

/** 会话目标与模型、宿主共用同一原始存储。 */
export interface SessionGoalApi {
  /** 返回当前快照，包括删除墓碑。 */
  get(signal: AbortSignal): Promise<Nullable<GoalState>>
  /** 宿主随提交给出的完整目标；模型自行建立目标仍使用 update 的内容上限。 */
  seed(objective: string, baseRevision: number, signal: AbortSignal): Promise<GoalState>
  /** 正文按展示预算投影；引用绑定同一个不可变目标版本。 */
  frame(maxChars: number, signal: AbortSignal): Promise<Nullable<GoalFrame>>
  /** CAS 更新，不能隐式覆盖另一目标。 */
  update(input: GoalUpdate, signal: AbortSignal): Promise<GoalState>
  /** 宿主专属删除及用户控制。 */
  control(input: GoalControl, signal: AbortSignal): Promise<GoalState>
  /** 只准备同存储收尾；实际发布由任务完成 CAS 一起执行。 */
  completion(goal: GoalState, reason: string): ContextCompletionCommitPort
}
/** 不依赖工作笔记驻留和单次任务边界的目标账本。 */
export class SessionGoal implements SessionGoalApi {
  public constructor(
    private readonly id: string,
    private readonly storage: ContextStorage
  ) {}
  private async snapshot(signal: AbortSignal) {
    signal.throwIfAborted()
    const selected = await this.storage.selectSnapshot(this.id, [
      { title: 'session:goal', latest: true },
    ])
    const state = selected ? { ...selected.metadata, records: selected.records } : null
    const record = state?.records.findLast((item) => item.title === 'session:goal')
    const body = record ? await this.storage.get(this.id, record.objectId) : null
    signal.throwIfAborted()
    if (record && isNull(body)) throw new AppError('NOT_FOUND', '目标原文缺失')
    return { state, record, goal: isNull(body) ? null : (JSON.parse(body) as GoalState) }
  }
  public async get(signal: AbortSignal) {
    return (await this.snapshot(signal)).goal
  }
  public seed(objective: string, baseRevision: number, signal: AbortSignal) {
    return this.commit({ baseRevision, objective }, signal, 'user')
  }
  public async frame(maxChars: number, signal: AbortSignal) {
    const { goal, record } = await this.snapshot(signal)
    return goal && record ? goalFrame(goal, record.ref, maxChars) : null
  }
  public update(input: GoalUpdate, signal: AbortSignal) {
    return this.commit(input, signal)
  }
  public control(input: GoalControl, signal: AbortSignal) {
    return this.commit(input, signal)
  }
  public completion(goal: GoalState, reason: string): ContextCompletionCommitPort {
    return {
      prepare: async (signal) => {
        const { state, goal: current } = await this.snapshot(signal)
        if (
          !state ||
          current?.id !== goal.id ||
          current.revision !== goal.revision ||
          current.status !== 'active'
        )
          throw new AppError('GOAL_CONFLICT', '完成期间目标已变化，请按最新目标状态决定是否收尾')
        const next = goalChange(
          current,
          {
            baseRevision: current.revision,
            status: 'complete',
            reason,
          },
          Date.now(),
          current.id
        )
        const body = JSON.stringify(next)
        const objectId = await this.storage.put(this.id, body)
        signal.throwIfAborted()
        return {
          version: state.version,
          records: [
            {
              ref: await createContextReference(this.storage, this.id),
              kind: 'audit',
              title: 'session:goal',
              objectId,
              chars: body.length,
              sources: [],
              createdAt: new Date(next.updatedAt).toISOString(),
            },
          ],
        }
      },
    }
  }
  private async commit(
    input: GoalUpdate | GoalControl,
    signal: AbortSignal,
    source: 'model' | 'user' = 'model'
  ): Promise<GoalState> {
    for (let attempt = 0; attempt < 32; attempt++) {
      const { state, goal } = await this.snapshot(signal)
      if (!state) throw new AppError('GOAL_INPUT', '先登记用户输入，再建立目标')
      const next = goalChange(
        goal,
        input,
        Date.now(),
        (await createContextReference(this.storage, this.id)).id,
        source
      )
      const body = JSON.stringify(next)
      const objectId = await this.storage.put(this.id, body)
      const record: ContextRecord = {
        ref: await createContextReference(this.storage, this.id),
        sequence: (state.records.at(-1)?.sequence ?? 0) + 1,
        kind: 'audit',
        title: 'session:goal',
        objectId,
        chars: body.length,
        sources: [],
        createdAt: new Date(next.updatedAt).toISOString(),
      }
      signal.throwIfAborted()
      {
        const { records: _records, ...metadata } = state
        // 计划和工作树共用任务快照。替换或删除目标时一并清理旧步骤，暂停和恢复保留进度。
        const task = metadata.task
        if (task?.plan && (goal?.id !== next.id || next.status === 'removed'))
          metadata.task = { ...task, revision: task.revision + 1, plan: undefined }
        if (
          await this.storage.compareAndSwapMetadata(
            this.id,
            state.version,
            { ...metadata, version: state.version + 1 },
            [record]
          )
        )
          return next
      }
    }
    throw new AppError('GOAL_BUSY', '目标正在变化，请重新读取后重试')
  }
}
