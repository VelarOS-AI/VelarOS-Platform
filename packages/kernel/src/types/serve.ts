import type { ScopeRef } from './wire.js'

/** 外部 Client 请求把一件能力绑进会话时交上来的东西。 */
export interface KernelClientCapabilityBindRequest {
  /** 要绑的能力 id。 */
  readonly capabilityId: string
  /** 只绑这几个操作；`null` 表示这件能力上的全部操作。 */
  readonly operations: Nullable<readonly string[]>
  /** 只在这个作用域内绑；`null` 表示不限作用域。 */
  readonly scope: Nullable<ScopeRef>
}

/** 客户端准入策略对一次绑定请求的判定：准或不准，不准时带原因。 */
export type KernelClientAccessDecision =
  | { readonly status: 'granted' }
  | { readonly status: 'denied'; readonly reason: string }

/** 一条已经绑进会话的能力要求：调用来时按它判断这次调用在不在授权范围里。 */
export interface BoundCapabilityRequirement {
  /** 绑的是哪件能力。 */
  readonly capabilityId: string
  /** 准许的操作集合；`null` 表示这件能力上的全部操作。 */
  readonly operations: Nullable<ReadonlySet<string>>
  /** 准许的作用域；`null` 表示不限作用域。 */
  readonly scope: Nullable<ScopeRef>
}

/** 一条能力会话的账本记录：会话 id 加它绑下的全部能力要求。 */
export interface CapabilitySessionRecord {
  /** 会话 id，连接内唯一，随连接断开一起作废。 */
  readonly sessionId: string
  /** 本会话绑下的能力要求，逐条判定调用是否被覆盖。 */
  readonly requires: readonly BoundCapabilityRequirement[]
}

/**
 * 服务面的生命周期状态。
 *
 * `failed` 是启动失败后的终态：少了它，启动失败后的状态一直停在 `idle`，于是会话打开与能力
 * 调用都回「可重试」，而 `start()` 只会重放同一个失败——调用方按提示重试，永远得到同一句话。
 */
export type KernelServiceStatus = 'idle' | 'started' | 'failed' | 'disposed'

/**
 * 启动器要跑哪个已安装的 Kernel 版本，由它回答。
 *
 * 启动器刻意不认识安装布局；那是 `kernel-updater` 的事，由它把解析好的入口交过来。两边分开，
 * 换版本就永远不会和起进程抢同一份状态。
 */
export interface KernelVersionResolver {
  /** 解析当前激活的版本；解析不出来时抛错，启动器不再往下 spawn。 */
  resolveActiveVersion(): Promise<KernelVersionTarget>
}

/** 一个可以被 spawn 起来的 Kernel 版本：版本号加起它要用的入口、解释器、参数与环境。 */
export interface KernelVersionTarget {
  /** 这个目标的版本号，失败信息里回显它。 */
  readonly version: string
  /** Kernel 入口脚本或可执行文件的绝对路径。 */
  readonly entryPoint: string
  /** 用哪个解释器跑，缺省是当前进程的 `process.execPath`。 */
  readonly execPath?: string
  /** 追加在入口之后的命令行参数。 */
  readonly args?: readonly string[]
  /** 叠加在当前进程环境之上的环境变量。 */
  readonly env?: Readonly<Record<string, string>>
}
