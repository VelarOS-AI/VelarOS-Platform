/** 当前任务的原文与回执。通过已经给出的引用定向读取。 */
declare module 'velaros:system-materials' {
  /** 按种类和标题查原文目录。仅在需要找引用时使用。
   */
  export function list(input: MemoryQuery): Promise<MemoryPage>

  /** 按回执或材料引用分页读原文。读取不会重跑操作。
   */
  export function read(input: MemoryReadInput): Promise<MemoryContent>

  /** 结果已经替代且仍占用展示预算时，停止它的自动展示。原文仍可读取。
   */
  export function release(input: MemoryReleaseInput): Promise<MemoryRetention>

  /**
   * 查当前任务的材料目录：kind 按种类筛（notes 笔记、inputs 用户输入、image 上传图片（ref.id 即 attachmentId）、programs 脚本、results 执行结果、history 回复与结果、artifacts 交付物），默认全部；
   * query 按标题关键词筛；after 是上一页的 nextAfter，through 固定目录快照的结束序号；limit 每页最多 64 项。
   */
  interface MemoryQuery {
    readonly kind?:
      | 'all'
      | 'notes'
      | 'inputs'
      | 'image'
      | 'programs'
      | 'results'
      | 'history'
      | 'artifacts'
    readonly query?: string
    readonly after?: number
    readonly through?: number
    readonly limit?: number
  }

  /**
   * 材料目录的一页；nextAfter 不是 null 就把它当 after 接着翻。
   */
  interface MemoryPage {
    readonly items: readonly MemoryListItem[]
    readonly nextAfter: number | null
  }

  /** 按引用读一页原文：ref 是目录里的引用（或它的 id），offset、limit 按 UTF-16 字符算，一页最多 60000 个字符。读取不续租、不重跑脚本。解析 JSON 前须拼齐各页；处理上传原图用 velaros:images 的 read({attachmentId})。
   * 补读执行结果、目标或当前决策状态归档中的字段时传展示给出的 pointer（JSON Pointer，以 / 开头，最多 4096 个字符）；字符串返回原文，其他值返回 JSON，offset 与 limit 针对选中字段。省略 pointer 时读整份归档。
   * 当前目标的原文跨任务可读，与 goal.get 的范围一致；目标历史版本沿用原有任务材料授权。
   * 脚本失败后，先按 progress.feedback.recovery.index 读取调用索引；invocation 填索引中的 id，ref 仍为该失败脚本结果。此时读的是原始调用回执（outcome/effect/value/error），pointer 针对该回执；省略 pointer 读整份回执。未落定的调用明确不可用，不会重跑。
   */
  interface MemoryReadInput {
    readonly ref: string | ContextRef
    readonly invocation?: string
    readonly pointer?: string
    readonly offset?: number
    readonly limit?: number
  }

  /** 读到的一页原文；有 pointer 时 text、offset、totalChars 属于选中字段，record 仍标识完整归档。字符串字段不带 JSON 引号，其他字段为 JSON。
   * 补齐必需输出块时，使用 runtime.decision.missing 的 read 输入从 offset 0 读该块，逐页原样 output(page, {key:唯一键,view:{mode:'full'}})。
   * delivery 是宿主绑定的交付回执，不要改写；只有完整页对象的正文实际完整进入当前模型历史才计入原块的交付证明。
   * 下一页 offset 为 page.offset + page.text.length；同一块 value pointer 或省略 pointer 的整份归档，只有本次历史中完整页的字符范围连续覆盖全文才核销。
   * 读取本身、只输出 page.text、局部字段或尚有缺页都不核销原块缺口；展示额度不足时分批交付，原文仍按原引用召回，不自动 release。
   */
  interface MemoryContent extends ContextContent {
    readonly pointer?: string
    /** 调用召回回显；此类页不会签发必需输出块的 delivery 证明。 */
    readonly invocation?: string
    readonly delivery?: { readonly receipt: ContextRef }
  }

  /** 释放一份笔记或执行结果的自动展示；原文仍然可以 read。 */
  interface MemoryReleaseInput {
    readonly ref: string | ContextRef
  }

  /** 调整驻留的结果：笔记交回它的当前版本，执行结果交回租约。 */
  type MemoryRetention = WorkspaceEntry | ResultRetained | ResultReleased

  /** 目录里的一份材料：原文元数据；是笔记时还带着 key、revision与 resident。 */
  interface MemoryListItem extends ContextRecord {
    readonly key?: string
    readonly revision?: number
    readonly resident?: boolean
  }

  /**
   * 原文引用：sessionId 与 id 一起定位一份不可变原文；只能在授权给你的会话范围里读。
   */
  interface ContextRef {
    readonly sessionId: string
    /** 新记录签发 8 位十六进制引用，按会话精确查找；历史身份继续按原值读取。 */
    readonly id: string
  }

  /**
   * 读到的一页原文：text 从第 offset 个字符开始（按 UTF-16 算），totalChars 是整份正文的字符数，没读完就从 offset + text.length 接着读。
   */
  interface ContextContent {
    readonly record: ContextRecord
    readonly text: string
    readonly totalChars: number
    readonly offset: number
  }

  /**
   * 一份笔记的当前版本：ref 是这一版正文的引用，chars 是正文字符数，resident 表示它是否自动展示。
   */
  interface WorkspaceEntry {
    readonly key: string
    readonly revision: number
    readonly title: string
    readonly ref: ContextRef
    readonly resident: boolean
    readonly chars: number
  }

  /** 执行结果续租了：remainingTurns 是还会自动展示多少个成功回合，segment 表示到该结果随历史封段，task 表示到任务结束；executed 为假，脚本没有重跑。 */
  interface ResultRetained {
    readonly ref: string
    readonly remainingTurns: ScriptRetention
    readonly executed: false
  }

  /** 执行结果不再自动展示；executed 为假，脚本没有重跑。 */
  interface ResultReleased {
    readonly ref: string
    readonly released: true
    readonly executed: false
  }

  /**
   * 一份原文的元数据：sequence 是它在会话里的序号，chars 是正文字符数，sources 是它引用的原文，createdAt 是 ISO 时间；正文按 ref 另读。
   */
  interface ContextRecord {
    readonly ref: ContextRef
    readonly sequence: number
    readonly kind: ContextRecordKind
    readonly title: string
    readonly objectId: string
    readonly chars: number
    readonly sources: readonly ContextRef[]
    readonly createdAt: string
  }

  /**
   * 执行结果的自动展示期限：成功业务回合数（1 到 32）；'segment' 保留到该结果随历史封段，'task' 保留到任务结束。主动释放仍立即生效，正文展示受上下文容量约束。
   */
  type ScriptRetention = number | 'segment' | 'task'

  /**
   * 原文的来源：user 用户输入、assistant 模型回复、tool 能力回执、event 运行事件、note 笔记、checkpoint 检查点、audit 审计记录。
   */
  type ContextRecordKind =
    | 'user'
    | 'assistant'
    | 'tool'
    | 'event'
    | 'note'
    | 'checkpoint'
    | 'audit'
}
