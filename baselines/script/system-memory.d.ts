/** 用同一个入口查找和维护跨会话复用的记忆。归属和提供方由宿主授权。 */
declare module 'velaros:system-memory' {
  /** 本轮依赖以往偏好、约定或决定时，按主题召回。
   */
  export function recall(input: RecallMemoryInput): Promise<RecalledMemories>

  /** 用户明确要求记住或更新时保存。以回执状态确认。
   */
  export function save(input: SaveMemoryInput): Promise<MemoryChangeReceipt>

  /** 用户要求忘记时删除对应条目。
   */
  export function remove(input: RemoveMemoryInput): Promise<MemoryChangeReceipt>

  /** 按主题查相关记忆，query 最多 2000 个字符。 */
  interface RecallMemoryInput {
    readonly query: string
    /** 只检索指定归属。省略时合并默认可查的库，不会查询要求点名的云端库。 */
    readonly scope?: MemoryScopeKind
  }

  /** 供本轮参考的少量长期记忆。partial 表示部分归属暂时不可用，unavailable 表示均不可用。 */
  interface RecalledMemories {
    readonly status: 'completed' | 'partial' | 'unavailable'
    readonly items: ReadonlyArray<{
      readonly id: string
      readonly text: string
      readonly scope: MemoryScopeKind
    }>
  }

  /** 保存一条可跨会话复用的事实。text 最多 20000 个字符。更新时传召回得到的 id（最多 240 字符），维持原归属。有多个归属时新增必须传 scope。项目约定传 project，个人偏好传 user，成员经验传 person。 */
  interface SaveMemoryInput {
    readonly text: string
    readonly id?: string
    readonly scope?: MemoryScopeKind
  }

  /** 记忆操作回执。completed 表示已落库，pending 表示已受理，unknown 表示结果待确认。removed 只用于删除。 */
  interface MemoryChangeReceipt {
    readonly status: 'completed' | 'pending' | 'failed' | 'unknown'
    readonly id?: string
    readonly removed?: boolean
  }

  /** 删除召回得到的条目。id 最多 240 个字符。 */
  interface RemoveMemoryInput {
    readonly id: string
  }

  /** 记忆的归属。user 是用户，project 是当前项目，person 是当前人员。 */
  type MemoryScopeKind = 'user' | 'project' | 'person'
}
