import { isFiniteNumber } from '@velaros-ai/core'

import type { MergedFileChange, MergeCommitFileInput } from '../types/trace.js'
/**
 * 把一次提交对一个文件的贡献并进卡片的统计字段。
 *
 * 两个宿主的规则本来各写一遍，`patchOmitted` 的判定还不一致：一边只看回执声明，
 * 一边还会因为「没有补丁正文但有行数」而标省略。统一成后者——用户看到的是同一件事，
 * 有增删行却打不开补丁，就该标省略。
 */
export function mergeCommitFile(target: MergedFileChange, input: MergeCommitFileInput): void {
  target.status = input.firstChange
    ? input.deleted
      ? 'deleted'
      : input.added
        ? 'added'
        : 'modified'
    : 'modified'
  if (input.patchOmitted) target.patchOmitted = true
  const additions = input.stats?.additions
  const deletions = input.stats?.deletions
  const statsUsable = isFiniteNumber(additions) && isFiniteNumber(deletions)
  if (statsUsable) {
    target.additions += additions
    target.deletions += deletions
  } else {
    for (const patch of input.patches) {
      target.additions += patch.additions
      target.deletions += patch.deletions
    }
    if (!input.patches.length && !input.hasPatchText) target.statsOmitted = true
  }
  if (!input.hasPatchText && target.additions + target.deletions > 0) target.patchOmitted = true
}

/** 行数只认真实报告的整数；用它过滤回执里的脏数据。 */
export function usableLineCount(value: unknown): Nullable<number> {
  return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0 ? value : null
}
