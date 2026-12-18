import type {
  ActExecutionSummary,
  ActInvocationSummary,
  TraceInvocationReadInput,
  TraceInvocationReadResult,
  ActTurnTrace,
  ProjectCommitReceipt,
  MergeCommitFileInput,
  MergedFileChange,
} from '../types/trace.js'
import { readTraceInvocations } from '../utils/trace-invocations.js'
import { readProjectCommitReceipt } from '../utils/project-commit-receipt.js'
import { mergeCommitFile } from '../utils/commit-file-merge.js'
import { scriptCardStatus } from '../utils/script-card-status.js'

/** 宿主用同一套规则解释追踪和提交事实。 */
export interface RuntimeReportsApi {
  /** 读取去重的分支与活动回执。 */
  readTraceInvocations(input: TraceInvocationReadInput): Promise<TraceInvocationReadResult>
  /** 按原始回执核验已落地的修改。 */
  readProjectCommitReceipt(
    sessionId: string,
    invocation: ActTurnTrace['invocations'][number]
  ): Nullable<ProjectCommitReceipt>
  /** 归并文件的变更状态。 */
  mergeCommitFile(target: MergedFileChange, input: MergeCommitFileInput): void
  /** 按执行与调用回执计算脚本状态。 */
  scriptCardStatus(
    summary: Pick<ActExecutionSummary, 'status' | 'failure'>,
    calls: readonly Pick<ActInvocationSummary, 'status'>[]
  ): Exclude<ActExecutionSummary['status'], 'unknown'>
}
class RuntimeReports implements RuntimeReportsApi {
  public readTraceInvocations(input: TraceInvocationReadInput): Promise<TraceInvocationReadResult> {
    return readTraceInvocations(input)
  }
  public readProjectCommitReceipt(
    sessionId: string,
    invocation: ActTurnTrace['invocations'][number]
  ): Nullable<ProjectCommitReceipt> {
    return readProjectCommitReceipt(sessionId, invocation)
  }
  public mergeCommitFile(target: MergedFileChange, input: MergeCommitFileInput): void {
    return mergeCommitFile(target, input)
  }
  public scriptCardStatus(
    summary: Pick<ActExecutionSummary, 'status' | 'failure'>,
    calls: readonly Pick<ActInvocationSummary, 'status'>[]
  ): Exclude<ActExecutionSummary['status'], 'unknown'> {
    return scriptCardStatus(summary, calls)
  }
}
export const runtimeReports: RuntimeReportsApi = new RuntimeReports()
