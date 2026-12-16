import { isFiniteNumber } from '@velaros-ai/core'

/** 改动卡里一张文件卡的可合并字段。 */
export interface MergedFileChange {
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  patchOmitted: boolean
  statsOmitted: boolean
}

export interface MergeCommitFileInput {
  /** 这张卡在本轮第一次出现；重复出现只把状态收敛成 modified。 */
  firstChange: boolean
  /** 回执的版本表判定：新增、删除或修改。 */
  added: boolean
  deleted: boolean
  /** 回执自己声明补丁被省略。 */
  patchOmitted: boolean
  /** 回执给出本文件的行数统计；缺失时用解析出的补丁行数。 */
  stats?: { additions: number; deletions: number }
  /** 已解析出的补丁行数；用于统计缺失时的回退。 */
  patches: readonly { additions: number; deletions: number }[]
  /** 是否真的解析出了补丁正文；没有正文且统计非零时同样视为补丁被省略。 */
  hasPatchText: boolean
}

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
