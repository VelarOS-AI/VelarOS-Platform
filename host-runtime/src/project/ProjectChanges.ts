import { isAbsolute, win32 } from 'node:path'
import { formatPatch, parsePatch } from 'diff'
import { runtimeReports } from '@velaros-ai/velaros'
import { Log } from '@velaros-ai/velaros/core'
import { ProjectChangeLimits as Limits } from '../contracts/ProjectLimits.js'
const log = Log.tag('ProjectChanges')
export type ProjectReceipt = NonNullable<ReturnType<typeof runtimeReports.readProjectCommitReceipt>>
interface ChangeFile {
  root: string
  path: string
  status: 'added' | 'deleted' | 'modified'
  additions: number
  deletions: number
  binary: boolean
  patches: string[]
  patchOmitted: boolean
  statsOmitted: boolean
}
/** 宿主先筛选允许的项目和会话，再按顺序交给同一份预算与归并逻辑。 */
export class ProjectChanges {
  readonly files = new Map<string, ChangeFile>()
  readonly omittedFiles = new Set<string>()
  private readonly patchedFiles = new Set<string>()
  private patchChars = 0
  add(
    root: string,
    prefix: string,
    paths: readonly string[],
    diff: string,
    commit?: ProjectReceipt
  ) {
    const { files, omittedFiles, patchedFiles } = this
    const patches = splitPatches(diff, prefix)
    // 统计与版本键沿用回执原路径，卡片身份和打开路径相对于绑定根。
    for (const local of paths) {
      const path = prefix + local
      if (!safePath(local) || !safePath(path)) continue
      const key = `${root}\0${path}`
      let file = files.get(key)
      const isFirstChange = !file
      if (!file) {
        if (files.size >= Limits.files) {
          omittedFiles.add(key)
          continue
        }
        file = {
          root,
          path,
          status: 'modified',
          additions: 0,
          deletions: 0,
          binary: false,
          patches: [],
          patchOmitted: false,
          statsOmitted: false,
        }
        files.set(key, file)
      }
      const filePatches = patches.get(local) ?? []
      // 状态与行数规则由平台统一实现；多次操作不伪装为首尾净状态。
      runtimeReports.mergeCommitFile(file, {
        firstChange: isFirstChange,
        added:
          !!commit &&
          Object.hasOwn(commit.newRevisions, local) &&
          !Object.hasOwn(commit.oldRevisions, local),
        deleted: commit?.newRevisions[local] === 'deleted',
        patchOmitted: !diff,
        stats:
          commit && Object.hasOwn(commit.fileStats, local) ? commit.fileStats[local] : undefined,
        patches: filePatches,
        hasPatchText: filePatches.length > 0,
      })
      let filePatchChars = file.patches.reduce((total, patch) => total + patch.length, 0)
      if (file.additions + file.deletions > Limits.patchLinesPerFile) {
        this.patchChars -= filePatchChars
        file.patches = []
        patchedFiles.delete(key)
        file.patchOmitted = true
        continue
      }
      for (const patch of filePatches) {
        if (
          filePatchChars + patch.text.length > Limits.patchCharsPerFile ||
          this.patchChars + patch.text.length > Limits.patchCharsTotal ||
          (!patchedFiles.has(key) && patchedFiles.size >= Limits.patchFiles)
        ) {
          file.patchOmitted = true
          continue
        }
        file.patches.push(patch.text)
        patchedFiles.add(key)
        filePatchChars += patch.text.length
        this.patchChars += patch.text.length
      }
    }
  }
}
export function safePath(path: string): boolean {
  return (
    Boolean(path) &&
    path.length <= Limits.pathChars &&
    !isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    !/^[a-z]:/iu.test(path) &&
    !path.includes('\\') &&
    !path.split('/').includes('..') &&
    !path.includes('\0')
  )
}
function splitPatches(
  diff: string,
  prefix: string
): Map<string, Array<{ text: string; additions: number; deletions: number }>> {
  const result = new Map<string, Array<{ text: string; additions: number; deletions: number }>>()
  if (!diff) return result
  try {
    for (const patch of parsePatch(diff)) {
      const path = patch.newFileName?.replace(/^b\//u, '')
      if (!path || !safePath(path)) continue
      if (prefix) {
        if (patch.oldFileName === 'a/' + path) patch.oldFileName = 'a/' + prefix + path
        patch.newFileName = 'b/' + prefix + path
      }
      const lines = patch.hunks.flatMap((hunk) => hunk.lines)
      const parts = result.get(path) ?? []
      parts.push({
        text: formatPatch(patch),
        additions: lines.filter((line) => line.startsWith('+')).length,
        deletions: lines.filter((line) => line.startsWith('-')).length,
      })
      result.set(path, parts)
    }
  } catch (error) {
    log.caught('受控事务补丁无法解析，保留提交文件身份', error)
  }
  return result
}

/** 只有完整回执携带提交时间。摘要沿用追踪顺序，排在有时间的编辑器保存之前。 */
export function projectCommitTime(invocation: { truncated: boolean; body: string }): number {
  if (invocation.truncated || !invocation.body) return 0
  try {
    const timestamp = JSON.parse(invocation.body)?.receipt?.lifecycle?.settledAt
    if (typeof timestamp === 'string') {
      const time = Date.parse(timestamp)
      if (Number.isFinite(time)) return time
    }
  } catch (error) {
    log.caught('项目提交回执时间不可用', error)
  }
  return 0
}
