import { type TimerLease, TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

import type { ConversationTextProjection } from '../contracts/ConversationContracts.js'

/** 同一次运行里两次正文预览至少隔多久，毫秒；与思考同一个节奏。 */
const PreviewPublishIntervalMs = 150

/**
 * 一次运行里每个模型回合的正文。Platform 每来一段文字就给一次到目前为止的整段预览，每段都整段落盘、
 * 下发太重：这里只记每个回合最新的预览，节流后整段发出，渲染层按前后两次快照的差量逐字揭示。一个回合
 * 的第一段预览立即发出，之后最多每 150 毫秒发一次；回合落定立即发出全文，校验失败时按宿主策略处理预览。
 * 别的事件发出前先调 flush 把欠的发掉，正文因此排在同一回合随后的脚本卡前面。
 */
export class ConversationTextBoard {
  /** 还没发出的最新预览，按正文身份。 */
  private readonly owed = new Map<string, ConversationTextProjection>()
  /** 已经发过预览的正文：控制校验失败时仍需保留它们。 */
  private readonly previewed = new Set<string>()
  private readonly latestPreview = new Map<string, string>()
  private readonly timers = new TimerScope({ name: 'ConversationText' })
  private flushLease?: TimerLease
  private publishedAt = 0

  public constructor(
    private readonly emit: (projection: ConversationTextProjection) => void,
    private readonly rejection: 'retain' | 'withdraw'
  ) {}

  /** 这一回合的正文预览又长了。 */
  public preview(projection: ConversationTextProjection): void {
    if (this.rejection === 'retain') this.latestPreview.set(projection.id, projection.text)
    this.owed.set(projection.id, projection)
    if (!this.previewed.has(projection.id)) {
      this.flush()
      return
    }
    this.flushLease ??= this.timers.after(
      Math.max(0, this.publishedAt + PreviewPublishIntervalMs - Date.now()),
      () => this.flush()
    )
  }

  /** 回合落定时保留最新全文；没发过正文的失败回合不新建空消息。 */
  public settle(projection: ConversationTextProjection): void {
    const previewText = this.latestPreview.get(projection.id) ?? ''
    this.latestPreview.delete(projection.id)
    this.owed.delete(projection.id)
    this.flush()
    const previewed = this.previewed.delete(projection.id)
    if (projection.phase === 'rejected' && !previewed) return
    this.emit(
      projection.phase === 'rejected' && this.rejection === 'retain'
        ? { ...projection, text: previewText }
        : projection
    )
  }

  /** 把还没发出的预览全部发出。 */
  public flush(): void {
    this.flushLease?.cancel()
    this.flushLease = undefined
    for (const projection of this.owed.values()) {
      this.previewed.add(projection.id)
      this.publishedAt = Date.now()
      this.emit(projection)
    }
    this.owed.clear()
  }
}
