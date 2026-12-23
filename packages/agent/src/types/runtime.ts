import type { ModelHistoryMessage } from '@velaros-ai/kernel'

import type { ActChildSession } from '../contract/requires.js'

import type { ActImage, ActInteraction } from './act.js'

/** 已接受出线的稳定前缀，含经宿主授权的状态事件；图片只在当前投影仍授权展示时复用。 */
export interface ActRequestTranscript {
  readonly requestId: string
  /** 即使当轮尾部不可留，历史中的事件也必须持续核对授权。 */
  readonly journal?: { scope: string; observationScope?: string; complete: boolean }
  readonly logical: readonly ModelHistoryMessage[]
  /** 编码器标明可保留的完整消息，不能从消息正文截取。 */
  readonly sent: readonly ModelHistoryMessage[]
  /** 每个逻辑条目在 sent 中的 canonical 消息位置，不是供应商展开后的工具行号。 */
  readonly positions: readonly number[]
  readonly body: string
  readonly images: readonly ActImage[]
}
import type { AgentJob } from './delegation.js'

/** 打开的会话持有已接受请求的实际前缀，跨次提交仍逐条核对逻辑历史后复用。 */
export interface ActRequestPrefix {
  /** 容量重建时清除；宿主重开时按最后已接纳请求恢复，不能跨会话共享。 */
  transcript?: ActRequestTranscript
  /** 与纯文本基线分开保存；图片过期后可以退回文本基线，不保留失效图像。 */
  visualTranscript?: ActRequestTranscript
  /** 会话级容量回收状态；跨 submit 保留，关闭或重新打开会话后释放。 */
  recovery?: {
    modelId: string
    accepted: number
    cache?: {
      segment: string
      revision: number
      samples: readonly { input: number; read: number }[]
    }
    tokens?: number
    increases: readonly number[]
    rebuiltAt?: number
    maintenance?: {
      at: number
      segment?: string
      logical: readonly ModelHistoryMessage[]
      body: string
    }
  }
}

/** 调度器持有活动权；持久状态不包含这些进程对象。 */
export interface ActiveAgentJob {
  /** 已接纳且仍等待回答落盘的请求。 */
  readonly replying: Set<string>
  /** 当前不可变状态。 */
  job: AgentJob
  /** 父取消及宿主取消共用的信号。 */
  controller: AbortController
  /** 工厂打开后用于引导与收束的会话。 */
  session?: ActChildSession
  /** 首个运行事件或启动失败后结算；等待者分别绑定自己的取消范围。 */
  ready: Promise<void>
  /** 当前运行已经接纳且仍可接收引导，收束阶段为 false。 */
  accepting: boolean
  /** 包含终态持久化的运行承诺。 */
  promise: Promise<void>
}

/** 在途交互的 Promise 只存于活动运行，重启后以中断事实恢复。 */
export interface ActPendingInteraction {
  /** 已持久化的问题身份。 */
  readonly request: ActInteraction
  /** 完成当前交互。 */
  resolve(value: unknown): void
  /** 取消或记录持久化失败。 */
  reject(reason: unknown): void
}
