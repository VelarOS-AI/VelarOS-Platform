/** 子进程宿主报告的退出状态。 */
export interface ProcessExitStatus {
  readonly exitCode?: LooseOptional<number>
  readonly signalCode?: LooseOptional<string>
}

export interface ProcessTreeSignalOptions {
  readonly platform?: Optional<NodeJS.Platform>
  readonly timeoutMs?: Optional<number>
}

/** 对单个 PID 的系统探测结果；保留失败原因供调用方决定如何处理。 */
export type ProcessProbeResult =
  | { readonly status: 'present' | 'missing' }
  | { readonly status: 'denied' | 'unknown'; readonly error: unknown }
