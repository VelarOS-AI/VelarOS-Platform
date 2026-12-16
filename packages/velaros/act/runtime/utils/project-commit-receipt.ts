import { normalize } from 'node:path'

import { isArray, isFalse, isFiniteNumber, isPlainObject, isString, isTrue } from '@velaros-ai/core'

import type { ActTracePage } from '../types/trace.js'

type Invocation = ActTracePage['turns'][number]['invocations'][number]

/** 一次已落地项目提交的规范事实；两个宿主都只从这里取字段。 */
export interface ProjectCommitReceipt {
  /** 调用身份：同一调用重复出现时用于去重。 */
  key: string
  /** 事务身份：会话 + 规范化根 + 事务号；重试换了调用号也不会重复计一次。 */
  transactionKey: string
  transactionId: string
  root: string
  paths: string[]
  diff: string
  patchOmitted: boolean
  oldRevisions: Record<string, unknown>
  newRevisions: Record<string, unknown>
  fileStats: Record<string, { additions: number; deletions: number }>
}

/** 根路径的比较键：Windows 大小写不敏感，其余平台保持原样。 */
export function projectRootKey(root: string): string {
  const value = normalize(root)
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * 从一次调用读出项目提交事实；不是已落地的 `velaros:project.commit` 就返回 null。
 *
 * 正文被裁剪时只信 Runtime 从同一诊断提取的独立事实；正文完整时以领域回执为准，
 * 并用完整回执补回诊断字符上限省掉的路径。两条路径的字段口径必须一致。
 */
export function readProjectCommitReceipt(
  sessionId: string,
  invocation: Invocation
): ProjectCommitReceipt | null {
  if (invocation.truncated || !invocation.body) {
    const { projectChange, moduleId, operation, effect } = invocation.summary
    if (
      !projectChange ||
      moduleId !== 'velaros:project' ||
      effect !== 'committed' ||
      operation !== 'commit' ||
      projectChange.lifecycle !== 'applied'
    )
      return null
    return {
      key: `${sessionId}:${invocation.id}`,
      transactionKey: JSON.stringify([
        sessionId,
        projectRootKey(projectChange.root),
        projectChange.transactionId,
      ]),
      transactionId: projectChange.transactionId,
      root: projectChange.root,
      paths: [...projectChange.changedFiles],
      diff: projectChange.diff,
      patchOmitted: projectChange.patchOmitted,
      oldRevisions: {},
      newRevisions: {},
      fileStats: readFileStats(projectChange.fileStats),
    }
  }
  try {
    const record: unknown = JSON.parse(invocation.body)
    if (!isPlainObject(record) || !isPlainObject(record.prepared) || !isPlainObject(record.receipt))
      return null
    const { prepared, receipt } = record
    if (
      prepared.sessionId !== sessionId ||
      prepared.id !== invocation.id ||
      prepared.executionId !== invocation.executionId ||
      !isPlainObject(prepared.binding) ||
      prepared.binding.moduleId !== 'velaros:project' ||
      prepared.operation !== 'commit' ||
      receipt.effect !== 'committed'
    )
      return null
    const diagnostic = receipt.diagnostic
    if (
      !isPlainObject(diagnostic) ||
      diagnostic.code !== 'PROJECT_TRANSACTION_COMMITTED' ||
      diagnostic.truncated ||
      !isString(diagnostic.message)
    )
      return null
    const fact: unknown = JSON.parse(diagnostic.message)
    if (
      !isPlainObject(fact) ||
      !isString(fact.root) ||
      !isString(fact.transactionId) ||
      fact.lifecycle !== 'applied' ||
      !isArray(fact.changedFiles) ||
      !fact.changedFiles.every(isString)
    )
      return null
    const value = isPlainObject(receipt.value) ? receipt.value : {}
    if (isFalse(value.changed)) return null
    // 领域诊断有独立的字符上限。完整成功回执仍在时，用它恢复被该上限省掉的路径。
    const completePaths = value.changedFiles
    const paths =
      isArray(completePaths) &&
      completePaths.every(isString) &&
      completePaths.length === fact.changedFiles.length + Number(fact.omittedFiles) &&
      fact.changedFiles.every((path, index) => path === completePaths[index])
        ? completePaths
        : fact.changedFiles
    return {
      key: `${sessionId}:${invocation.id}`,
      transactionKey: JSON.stringify([
        sessionId,
        projectRootKey(fact.root),
        fact.transactionId,
      ]),
      transactionId: fact.transactionId,
      root: fact.root,
      paths,
      diff: isString(value.diff) ? value.diff : '',
      patchOmitted: isTrue(value.diffTruncated) || !value.diff,
      oldRevisions: isPlainObject(value.oldRevisions) ? value.oldRevisions : {},
      newRevisions: isPlainObject(value.newRevisions) ? value.newRevisions : {},
      fileStats: readFileStats(fact.fileStats),
    }
  } catch {
    return null
  }
}

/** 行数独立于补丁正文保存；无完整统计的历史回执继续使用实际补丁。 */
function readFileStats(value: unknown): ProjectCommitReceipt['fileStats'] {
  if (!isPlainObject(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([path, stats]) => {
      if (
        !isPlainObject(stats) ||
        !isFiniteNumber(stats.additions) ||
        !Number.isSafeInteger(stats.additions) ||
        stats.additions < 0 ||
        !isFiniteNumber(stats.deletions) ||
        !Number.isSafeInteger(stats.deletions) ||
        stats.deletions < 0
      )
        return []
      return [[path, { additions: stats.additions, deletions: stats.deletions }]]
    })
  )
}
