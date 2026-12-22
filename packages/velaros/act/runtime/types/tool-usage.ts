/** 当前任务的公开操作计数。只统计 Kernel 记录，目录命中不算实际调用。 */
export interface ToolOperationUsage {
  readonly module: string
  /** 系统成员使用 member.method。 */
  readonly operation: string
  /** 在 search 返回页出现的次数。 */
  readonly matches: number
  /** 已确认交付的帧尾推荐次数。 */
  readonly routed: number
  /** 至少一次推荐后是否出现过实际调用。 */
  readonly usedAfterRoute: boolean
  /** 命中附带可读参数指南的次数。 */
  readonly guides: number
  /** 在 describe 交付的声明元数据中出现的次数。 */
  readonly descriptions: number
  readonly calls: number
  readonly succeeded: number
  readonly failed: number
  readonly cancelled: number
  readonly pending: number
  /** 按执行登记与调用登记顺序的首次结果。 */
  readonly first?: 'succeeded' | 'failed' | 'cancelled' | 'pending'
}

/** 当前任务的宿主统计。无输入、回执正文、搜索词和脚本源码。 */
export interface TaskToolUsage {
  /** 已归档的原生工具往返，按入口统计。不会解析 Node 源码。 */
  readonly exchanges: Readonly<Record<string, number>>
  /** 总调用数包含目录和系统调用，不包含直接 Node API。 */
  readonly calls: number
  /** 能力发现、说明加载和外部模块实际调用次数，按调用身份去重。 */
  readonly skills: {
    readonly discovery: number
    readonly loads: number
    readonly providerCalls: number
  }
  readonly directory: {
    readonly list: number
    readonly search: number
    readonly describe: number
    /** 同一目录操作及同一入参指纹的再次调用。 */
    readonly repeated: number
  }
  readonly operations: readonly ToolOperationUsage[]
}

/** 单次审计的临时计数，只在生成宿主快照期间可写。 */
export type ToolOperationCounts = {
  -readonly [K in keyof ToolOperationUsage]: ToolOperationUsage[K]
}
