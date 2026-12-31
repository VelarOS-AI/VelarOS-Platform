import type { TaskPlanStep } from '@velaros-ai/context'

import type { ObservationHistoryRequest } from './observation.js'
import type { ScriptObservationEdit, ScriptSnapshotObservation } from './runtime.js'

/** 与文本声明头同源的程序选项；组合约束由共用编译器核对。 */
export interface NativeProgramOptions {
  readonly input?: unknown
  readonly inputRef?: string
  readonly modules?: Readonly<Record<string, string>>
  readonly blobs?: Readonly<Record<string, string>>
  readonly sourceRef?: string
  readonly edits?: ScriptObservationEdit['edits']
}

/** 一次性执行独有的语言与调度选项。 */
export interface NativeExecutionOptions extends NativeProgramOptions {
  /** 默认 Node，可选当前宿主已配置的语言。 */
  readonly language?: string
  /** 按顺序将完整 stdout 送入下一个程序的 stdin，最多 8 步。 */
  readonly pipe?: readonly { readonly language: string; readonly code: string }[]
  /** 替换模型自己的计划，最多 16 步，每个标题 1 到 160 个字符；空数组清除。 */
  readonly plan?: readonly TaskPlanStep[]
  /** 多程序默认并行；false 等待前序完成，true 表示有限并行任务，service 用于需立即取得句柄的常驻服务。 */
  readonly async?: boolean | 'service'
  /** 空 code 时检查、等待或停止已有执行；等待通道与检查/停止通道独立，可在普通执行槽满时使用。 */
  readonly control?: NativeExecutionControl
  /** 本次程序计时，整数毫秒 1..86400000；省略为 120000，父任务期限和取消优先。 */
  readonly timeoutMs?: number
}

/** 持续观察的控制选项；history 只选择下一帧的局部历史，不替换当前观察。 */
export interface NativeObservationOptions extends NativeProgramOptions {
  /** 默认六轮，可指定一次或更短的业务轮数。同源刷新延用原租期。 */
  readonly lease?: 'once' | { readonly turns: number }
  /** 空 code，且只提供 history；结果仅进入下一帧 dynamic，不进入普通结果增量。 */
  readonly history?: ObservationHistoryRequest
  readonly snapshot?: ScriptSnapshotObservation['snapshot']
  readonly refresh?: boolean
  readonly clear?: true
}

/** exec 的源码与选项载荷。 */
export interface NativeExecutionInput {
  /** 直接执行的源码。默认 Node ESM，可选宿主提供的其他语言。 */
  readonly code: string
  readonly options?: NativeExecutionOptions
}

/** observe 不暴露一次性执行的调度与结果租约字段。 */
export interface NativeObservationInput {
  readonly code: string
  readonly options?: NativeObservationOptions
}

/** 宿主没有授权快照提供者时，保留源码、历史和控制选项。 */
export interface NativeObservationProgramInput {
  readonly code: string
  readonly options?: Omit<NativeObservationOptions, 'snapshot'>
}

/** 程序观察后端不可用时仍可选择局部历史或退订，不接受程序源码。 */
export interface NativeObservationControlInput {
  readonly code: ''
  readonly options: { readonly history: ObservationHistoryRequest } | { readonly clear: true }
}

/** 同一完整响应内供程序读取的原文绑定。 */
export interface NativeBlobInput {
  readonly name: string
  readonly text: string
}

/** 显式完成声明；完成依据与展示答复分别传递。 */
export interface NativeDoneInput {
  readonly completion?: string
  readonly message?: string
}

/** 当前任务作业控制，源码由宿主固定；调用者不能在控制通道运行自定义代码。 */
export type NativeExecutionControl =
  | {
      readonly kind: 'read'
      readonly executionId: string
      readonly cursor?: number
      readonly limit?: number
    }
  | { readonly kind: 'stop'; readonly executionId: string }
  | {
      readonly kind: 'wait'
      readonly executionId: string
      /** 省略等到终态；显式传整数毫秒 1..60000 时到期返回当前状态。 */
      readonly waitMs?: number
      readonly cursor?: number
      readonly limit?: number
    }
