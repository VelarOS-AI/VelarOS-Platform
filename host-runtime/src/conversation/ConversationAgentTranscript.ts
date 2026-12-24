import type { ActRunEvent } from '@velaros-ai/velaros/agent'
import type { ActTurnTrace } from '@velaros-ai/velaros/contracts'
import { isPlainObject, isString, Log } from '@velaros-ai/velaros/core'

import type { ConversationAgentProjection } from '../contracts/ConversationContracts.js'

import { ConversationScriptBoard } from './ConversationScripts.js'
import { ConversationTextBoard } from './ConversationText.js'
import { ConversationThinkingBoard } from './ConversationThinking.js'

type Activity = NonNullable<ConversationAgentProjection['activity']>

/** 子会话使用主会话的脚本卡投影，按回合保存完整过程，重读只替换已有快照。 */
export class ConversationAgentTranscript {
  public phase: ConversationAgentProjection['phase'] = 'requesting-model'
  private readonly items = new Map<string, Activity[number]>()
  /** 回合的原始时间；0 表示历史未提供时间，不能冒充本次活动。 */
  private readonly turnTimes = new Map<string, number>()
  private turnId?: string
  private readonly replies = new Map<string, string>()
  private readonly appliedInputs = new Map<string, string>()
  private readonly answers = new Map<string, { turnId: string; timestamp: number }>()
  private preview = ''
  private readonly board: ConversationScriptBoard
  private readonly text: ConversationTextBoard
  public constructor(
    private readonly onChange: () => void,
    options: { showScriptLanguage?: boolean; rejection?: 'retain' | 'withdraw' }
  ) {
    this.board = new ConversationScriptBoard((payload) => {
      this.update({ kind: 'conversation-script', payload })
    }, options)
    this.text = new ConversationTextBoard(
      (payload) => this.update({ kind: 'conversation-text', payload }),
      options.rejection ?? 'retain'
    )
  }
  private readonly thinking = new ConversationThinkingBoard((payload) =>
    this.update({ kind: 'conversation-thinking', payload })
  )

  public live(event: ActRunEvent): void {
    this.parentInput(event, this.turnId ?? '', Date.now())
    if (event.type !== 'reasoning') this.thinking.flush()
    if (event.type !== 'text') this.text.flush()
    if (event.type === 'answer') {
      this.answers.set(event.id, { turnId: this.turnId ?? '', timestamp: Date.now() })
      const reply = this.replies.get(event.id)
      if (isString(reply)) this.reply(event.id, reply)
    }
    if (event.type === 'interaction') {
      const turnId = this.turnId ?? `conversation:communication:${event.runId}`
      if (!this.turnTimes.has(turnId)) this.turnTimes.set(turnId, Date.now())
      this.update({
        kind: 'conversation-text',
        payload: {
          id: `conversation:communication:${event.request.id}`,
          runId: event.runId,
          turnId,
          phase: 'accepted',
          text: event.request.message,
        },
      })
    }
    const previousPhase = this.phase
    if (event.type === 'state') {
      if (event.status === 'thinking') this.phase = 'researching'
      if (event.status === 'executing') this.phase = 'executing'
      if (event.status === 'completed') this.phase = 'synthesizing'
    }
    if (event.type === 'text') this.phase = 'synthesizing'
    if (event.type === 'answer') this.phase = 'executing'
    if (this.phase !== previousPhase) this.onChange()
    if (event.type === 'turn') {
      this.turnId = event.turnId
      if (!this.turnTimes.has(event.turnId)) this.turnTimes.set(event.turnId, Date.now())
      this.preview = ''
    }
    const turnId = this.turnId
    if (!turnId) return
    if (event.type === 'program') this.board.program(turnId, event)
    if (event.type === 'reasoning') this.thinking.append(turnId, event.runId, event.text)
    const payload = { id: `conversation:${event.runId}:${turnId}`, runId: event.runId, turnId }
    if (event.type === 'text') {
      this.preview += event.text
      this.text.preview({ ...payload, phase: 'preview', text: this.preview })
    }
    if (event.type === 'accepted') {
      this.board.accept(event.turnId)
      this.text.settle({ ...payload, phase: 'accepted', text: event.text })
    }
    if (event.type === 'rejected') {
      this.thinking.reject(turnId)
      this.board.reject(turnId)
      this.text.settle({ ...payload, phase: 'rejected', text: '' })
    }
    if (event.type === 'error') this.text.settle({ ...payload, phase: 'rejected', text: '' })
  }

  public trace(trace: ActTurnTrace): void {
    const timestamp = Date.parse(trace.request.createdAt ?? '')
    this.turnTimes.set(
      trace.turnId,
      Number.isFinite(timestamp) ? timestamp : (this.turnTimes.get(trace.turnId) ?? 0)
    )
    this.board.trace(trace)
    let text: string | undefined
    for (const record of trace.records) {
      if (record.title !== 'act:event' || record.truncated || !record.body) continue
      try {
        const value: unknown = JSON.parse(record.body)
        if (isPlainObject(value) && value.type === 'accepted' && isString(value.text))
          text ??= value.text
        this.parentInput(
          value,
          trace.turnId,
          Date.parse(record.createdAt ?? '') || this.turnTimes.get(trace.turnId) || 0
        )
        if (isPlainObject(value) && value.type === 'answer' && isString(value.id)) {
          const time = Date.parse(record.createdAt ?? '')
          this.answers.set(value.id, {
            turnId: trace.turnId,
            timestamp: Number.isFinite(time)
              ? time
              : (this.answers.get(value.id)?.timestamp ?? this.turnTimes.get(trace.turnId) ?? 0),
          })
        }
        if (
          isPlainObject(value) &&
          value.type === 'interaction' &&
          isString(value.runId) &&
          isPlainObject(value.request) &&
          isString(value.request.id) &&
          isString(value.request.message)
        )
          this.update({
            kind: 'conversation-text',
            timestamp: Date.parse(record.createdAt ?? '') || this.turnTimes.get(trace.turnId) || 0,
            payload: {
              id: `conversation:communication:${value.request.id}`,
              runId: value.runId,
              turnId: trace.turnId,
              phase: 'accepted',
              text: value.request.message,
            },
          })
      } catch (error) {
        Log.tag('ConversationAgentTranscript').debug('通信记录无法解析', { error })
      }
    }
    if (text)
      this.update({
        kind: 'conversation-text',
        payload: {
          id: `conversation:${trace.runId}:${trace.turnId}`,
          runId: trace.runId,
          turnId: trace.turnId,
          phase: 'accepted',
          text,
        },
      })
    for (const [id, reply] of this.replies) this.reply(id, reply)
  }

  /** 父任务回复单独成块，不覆盖子任务正式输出。 */
  public reply(id: string, text: string): void {
    this.replies.set(id, text)
    const question = this.items.get(`conversation:communication:${id}`)
    if (!question || question.kind !== 'conversation-text') return
    const answer = this.answers.get(id)
    this.update({
      kind: 'conversation-text',
      timestamp:
        answer?.timestamp ?? question.timestamp ?? this.turnTimes.get(question.payload.turnId) ?? 0,
      payload: {
        ...question.payload,
        turnId: answer?.turnId || question.payload.turnId,
        id: `conversation:communication:reply:${id}`,
        text,
      },
    })
  }

  private parentInput(value: unknown, turnId: string, timestamp: number): void {
    if (
      !isPlainObject(value) ||
      !isPlainObject(value.ref) ||
      !isString(value.ref.sessionId) ||
      !isString(value.ref.id) ||
      !isString(value.runId)
    )
      return
    const id = `conversation:communication:send:${value.ref.sessionId}:${value.ref.id}`
    if (
      value.type === 'input' &&
      isPlainObject(value.origin) &&
      value.origin.kind === 'parent' &&
      isString(value.origin.sessionId) &&
      isString(value.text)
    ) {
      this.update({
        kind: 'conversation-text',
        timestamp,
        payload: {
          id,
          runId: value.runId,
          turnId,
          phase: 'accepted',
          text: value.text,
          parentInput: { appliedTurnId: this.appliedInputs.get(id) },
        },
      })
    }
    if (value.type === 'input-applied' && isString(value.turnId)) {
      this.appliedInputs.set(id, value.turnId)
      const previous = this.items.get(id)
      if (previous?.kind === 'conversation-text')
        this.update({
          ...previous,
          payload: {
            ...previous.payload,
            parentInput: { appliedTurnId: value.turnId },
          },
        })
    }
  }

  public snapshot(): Activity {
    return [...this.items.values()]
      .filter(
        (item) =>
          !item.payload.id.startsWith('conversation:communication:') ||
          item.payload.id.startsWith('conversation:communication:reply:') ||
          item.payload.id.startsWith('conversation:communication:send:')
      )
      .map((item) => ({
        ...item,
        timestamp: item.timestamp ?? this.turnTimes.get(item.payload.turnId) ?? 0,
      }))
      .sort((left, right) => left.timestamp - right.timestamp)
  }

  public settle(): void {
    this.thinking.flush()
    this.text.flush()
    this.board.settle()
    for (const item of this.items.values())
      if (item.kind === 'conversation-text' && item.payload.phase === 'preview')
        this.text.settle({ ...item.payload, phase: 'rejected', text: '' })
  }

  private update(item: Activity[number]): void {
    const previous = this.items.get(item.payload.id)
    this.items.set(item.payload.id, { ...item, timestamp: item.timestamp ?? previous?.timestamp })
    this.onChange()
  }
}
