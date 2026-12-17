/**
 * 交出结果。只 output 下一轮真正需要的事实：数据在脚本里先筛选、计算、聚合，读到的全部内容不必都交出来。
 */
declare module 'velaros' {
  export const output: ScriptOutput

  /** 仅 exec。替换局部 JSON 快照或同步取值函数，在 handoff 或正常结束时取最新值。调用 observe.publish() 可主动刷新后台快照，不唤醒。 */
  export const observe: {
      (value: unknown): void;
      publish(): Promise<void>;
  }

  /** 仅 exec。封存快照和数据（含封装共 2048 字符），终止执行并交还模型；不返回，先保存检查点。 */
  export const handoff: (data?: unknown) => never

  /**
   * 交出一个值给下一轮看：按 JSON 保存，对象里值为 undefined 的字段省略，数组里的空位或 undefined 变成 null，只有交出 undefined 本身会报错；一次执行最多 64 块。
   * 原始 JSON 输出合计最多 1000000 个字符；超限块拒绝采集，不会截断后保存为完整原值。
   * type 为 text 或 code 时值必须是字符串，list 必须是数组；对象或混合结果省略 type，或用 json。静态可确定的类型矛盾在执行前拒绝，动态未知值在 output 调用时校验。
   * view 与 configure 只控制展示，不减少原始采集量；调用 output 前由脚本筛选、聚合，或分页分次执行，避免交出超限原值。
   * configure 要在第一次 output 之前调用。
   */
  interface ScriptOutput {
    /**
     * 交出一个值：同步值立即输出；传入 Promise 时脚本继续执行，Promise 解析后的值自动作为输出进入后续上下文，
     * 返回的 Promise 可显式 await 来阻塞等待。Promise 失败时以文本输出失败信息。
     */
    (value: unknown, options?: ScriptOutputOptions): void | Promise<void>
    configure(config: ScriptOutputConfig): void
  }

  /**
   * 这一块输出的用途与展示：key 是本次执行里唯一的稳定名字（字母或数字开头，只用字母、数字与 _ . -，最多 96 个字符），整理工具凭它调整展示；
   * purpose 说明持续观察它的原因（最多 1000 个字符）；priority 是 high、normal 或 low，只影响预算分配；
   * required 为 true 表示这块原值是做决定必需的，必须带 key，放不下时报告缺口、收尾要等它补齐，只用于少量关键事实。
   */
  interface ScriptOutputOptions {
    readonly key?: string
    readonly purpose?: string
    readonly type?: ScriptOutputType
    /** 代码的语言标签，最多 80 个字符。 */
    readonly language?: string
    readonly priority?: 'high' | 'normal' | 'low'
    readonly required?: boolean
    readonly view?: ScriptOutputView
  }

  /**
   * 整份输出的展示预算：maxChars 包括输出目录与省略说明（最多 200000），实际分配由宿主决定；交的放不下时每块只露出一部分，
   * 显式配置优先于各块 view.maxChars 的申请，0 表示不展示；未配置且没有块申请时使用默认预算。结果头里写着这次实际给的 displayChars。要看的内容多（几个大文件、长文），就分几次执行各交一部分。
   */
  interface ScriptOutputConfig {
    readonly maxChars?: number
  }

  /**
   * 内容类型：不给时字符串按 text、数组按 list、其余按 json 展示；code 可再配 language。它不改变来源的可信度。
   */
  type ScriptOutputType = 'text' | 'code' | 'json' | 'list' | 'image' | 'file'

  /**
   * 怎么展示（只影响你下一轮看到多少；原值在采集上限内完整保存，可以按引用召回）：
   * mode 默认 auto，按展示预算挑内容；full 要求整个值放得下，放不下就只给引用；reference 只给引用；summary 只展示整理服务已生成、版本匹配的摘要，没有就给引用。
   * process 仅展示显式提供的进程事实与日志引用，不读取日志推断成败；businessStatus 始终 unknown。传普通 JSON 对象（Error 须显式提取字段），缺失或畸形状态保持 unknown；不能与 paths/lines/maxItems/edge 组合。
   * maxChars 本块最多展示多少字符（最多 200000）；未 configure 整体预算时，显式正数也申请本块所需的有限展示份额，实际仍受宿主总预算限制，不保证全文。reference/summary 不扩大整体申请；lines 是一基闭区间 [起, 止]；maxItems 列表最多展示几项；edge 从头部或尾部选片段；paths 是 JSON Pointer 数组（最多 64 个），只展示这些字段。
   */
  interface ScriptOutputView {
    readonly mode?: 'auto' | 'full' | 'reference' | 'summary' | 'process'
    readonly maxChars?: number
    readonly lines?: readonly [number, number]
    readonly maxItems?: number
    readonly edge?: 'head' | 'tail'
    readonly paths?: readonly string[]
  }
}
