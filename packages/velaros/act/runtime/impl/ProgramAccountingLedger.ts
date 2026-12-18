import type { ActTracePage, ActTurnTrace } from '../types/trace.js'
import { programAccounting } from '../utils/trace-accounting.js'

/** 分页统计程序预检和执行。 */
export interface ProgramAccountingApi {
  /** 合并一页持久回合。 */
  add(turns: readonly ActTurnTrace[]): void
  /** 已去重的回合数。 */
  readonly size: number
  /** 计算当前累计值。 */
  snapshot(): ActTracePage['accounting']['programs']
}
/**
 * 跨页统计账本：先按运行与回合身份合并，再统一计算指标。
 *
 * 分页读 trace 时，同一运行的首轮与修复轮可能落在不同页；逐页相加会把同一份初稿算两次，
 * 也会让百分比失去分母含义。账本只保留最新一次读到的回合快照，不累加计数。
 */
class ProgramAccountingLedger implements ProgramAccountingApi {
  private readonly turns = new Map<string, ActTurnTrace>()

  /** 合并一页回合；同一回合重复读到时以最新快照为准。 */
  public add(turns: readonly ActTurnTrace[]): void {
    for (const turn of turns) this.turns.set(`${turn.runId}:${turn.turnId}`, turn)
  }

  public get size(): number {
    return this.turns.size
  }

  /** 当前累计范围和逐页计算同一口径，百分比不会因翻页被放大。 */
  public snapshot(): ActTracePage['accounting']['programs'] {
    return programAccounting([...this.turns.values()])
  }
}

/** 为一次跨页读取创建独立账本。 */
export function createProgramAccounting(): ProgramAccountingApi {
  return new ProgramAccountingLedger()
}
