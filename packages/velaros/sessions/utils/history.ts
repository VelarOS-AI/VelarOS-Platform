import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isArray, isPlainObject, isString, Log } from '@velaros-ai/core'
import { writeTextFileAtomically } from '@velaros-ai/core/utils/FilePersistence'

import type { SessionRecentTask } from '../types/sessions.js'
import { SessionHistoryLimits } from './tuning.js'

const HistoryFile = 'recent-tasks.json'

/** 只保留短任务片段，不收录答案、文件、工具输出或含明显凭证的输入。 */
export function summarize(text: string): string {
  if (
    /https?:|密码|密钥|令牌|凭据|口令|验证码|私钥|secret|password|passwd|token|bearer|api[-_ ]?key|[a-z0-9_-]{24}/iu.test(
      text
    )
  )
    return '…'
  const summary = text.replace(/\s+/gu, ' ').trim()
  return summary.slice(0, SessionHistoryLimits.summaryChars) || '…'
}

/** 目录摘要损坏或暂不可用不影响执行。 */
export async function readTasks(directory: string): Promise<SessionRecentTask[]> {
  try {
    const data: unknown = JSON.parse(await readFile(join(directory, HistoryFile), 'utf8'))
    if (!isArray(data)) return []
    const tasks: SessionRecentTask[] = []
    for (const entry of data.slice(0, SessionHistoryLimits.count)) {
      if (!isPlainObject(entry) || !isString(entry.summary) || typeof entry.startedAt !== 'number')
        continue
      const status = entry.status
      if (
        status !== 'running' &&
        status !== 'completed' &&
        status !== 'waiting' &&
        status !== 'cancelled' &&
        status !== 'failed' &&
        status !== 'interrupted'
      )
        continue
      tasks.push({
        summary: summarize(entry.summary),
        startedAt: entry.startedAt,
        status: status === 'running' ? 'interrupted' : status,
      })
    }
    return tasks
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      Log.tag('Sessions').debug('近期任务不可读')
    return []
  }
}

/** 原子更新，投影失败不能改变任务真实结果。 */
export async function saveTasks(directory: string, tasks: SessionRecentTask[]) {
  try {
    await writeTextFileAtomically(join(directory, HistoryFile), JSON.stringify(tasks))
  } catch (error) {
    Log.tag('Sessions').caught('近期任务保存失败', error)
  }
}
