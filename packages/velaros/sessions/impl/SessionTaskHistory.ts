import type { SessionAnswer, SessionRecentTask } from '../types/sessions.js'
import { summarize, readTasks, saveTasks } from '../utils/history.js'
import { SessionHistoryLimits } from '../utils/tuning.js'

/** 单会话由宿主串行准入，目录随该会话删除，模型无法指定存储路径。 */
export interface SessionTaskHistoryApi {
  /** 准入后记录新任务，返回本轮唯一的收尾操作。 */
  begin(
    directory: string,
    text: string,
    sourceSessionId?: string
  ): (status: SessionAnswer['status']) => Promise<void>
  /** 只向可见目录投影最近几项。 */
  recent(directory: string): Promise<SessionRecentTask[]>
}

/** 内存只跟踪正在执行的会话。磁盘中的未收尾任务在重启后按中断处理。 */
class SessionTaskHistory implements SessionTaskHistoryApi {
  private readonly active = new Map<string, Promise<SessionRecentTask[]>>()

  /** 开始写入不阻塞首帧，结束写入排在开始写入之后。 */
  public begin(directory: string, text: string, sourceSessionId?: string) {
    const task: SessionRecentTask = {
      // 署名中的来源 ID 由宿主提供，不应占用摘要或被误判为凭据。
      summary: summarize(sourceSessionId ? text.replace(sourceSessionId, '…') : text),
      status: 'running',
      startedAt: Date.now(),
    }
    const pending = readTasks(directory).then(async (previous) => {
      const tasks = [task, ...previous].slice(0, SessionHistoryLimits.count)
      await saveTasks(directory, tasks)
      return tasks
    })
    this.active.set(directory, pending)
    return async (status: SessionAnswer['status']) => {
      const tasks = await pending
      if (this.active.get(directory) !== pending) return
      task.status = status
      await saveTasks(directory, tasks)
      this.active.delete(directory)
    }
  }

  /** 返回副本，避免终态更新修改已发送的目录快照。 */
  public async recent(directory: string) {
    const tasks = await (this.active.get(directory) ?? readTasks(directory))
    return tasks.map((task) => ({ ...task }))
  }
}

/** 每个宿主运行时拥有独立的活动任务表。 */
export function createSessionTaskHistory(): SessionTaskHistoryApi {
  return new SessionTaskHistory()
}
