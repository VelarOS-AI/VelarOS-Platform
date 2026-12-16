/**
 * Node 内置开发工具。顶层使用执行目录，project(name) 选择绑定目录、其子目录或绝对路径。不切换全局 cwd。
 */
declare module 'velaros:dev' {
  export const cwd: string

  export const project: (name: string) => DevProject

  /** 探测当前 Node、PATH、项目工具及包管理器；不执行候选，不改变 PATH。 */
  export const environment: DevProject['environment']

  /** 按输入顺序读取，单项失败不丢失其他文件；逐项核对 error 和 truncated。 */
  export const readMany: DevProject['readMany']

  /** 按文件分组的 ripgrep 命中；退出码 1 表示无匹配。 */
  export const search: DevProject['search']

  /** 一次搜索连同上下文，默认前后各 3 行。 */
  export const searchAndRead: DevProject['searchAndRead']

  /** 只读状态和差异，diff({staged:true}) 查看暂存区。 */
  export const git: DevProject['git']

  /** UTF-8 文本。截断的结果不能用作全文编辑基线。 */
  export const read: DevProject['read']

  /** 从 1 开始，首尾行均包含。 */
  export const lines: DevProject['lines']

  export const ls: DevProject['ls']

  /** ripgrep 正则，退出码 1 表示没有命中。 */
  export const rg: DevProject['rg']

  export const files: DevProject['files']

  /** 不启动 shell。复杂参数传 [程序, ...参数]；核对 exitCode、timedOut 和 stderr。 */
  export const run: DevProject['run']

  /** 仅执行模式且需要宿主授权项目事务。传单个变更或数组，原样返回 commit 回执。 */
  export const edit: DevProject['edit']

  /** Git 工作树与索引之间的差异。 */
  export const diff: DevProject['diff']

  /** 项目实例上的所有方法均以 cwd 为根。 */
  interface DevProject {
    readonly cwd: string
    environment(names?: string[]): Promise<DevEnvironment>
    readMany(paths: string[], options?: DevBudget): Promise<DevReadResult[]>
    search(pattern: string, options?: DevSearchOptions): Promise<DevSearchResult>
    searchAndRead(options: DevSearchOptions & { pattern: string }): Promise<DevSearchResult>
    readonly git: {
      status(options?: DevCommandOptions): Promise<DevCommandResult>
      diff(options?: DevCommandOptions & { staged?: boolean }): Promise<DevCommandResult>
    }
    read(path: string, options?: DevBudget): Promise<DevText>
    lines(path: string, start: number, end: number, options?: DevBudget): Promise<DevText>
    ls(path?: string, options?: DevBudget): Promise<DevText>
    rg(pattern: string, options?: DevCommandOptions): Promise<DevCommandResult>
    files(glob?: string, options?: DevCommandOptions): Promise<DevCommandResult>
    run(command: string | string[], options?: DevCommandOptions): Promise<DevCommandResult>
    edit(changes: DevChange | DevChange[]): Promise<DevReceipt>
    diff(options?: DevCommandOptions): Promise<DevCommandResult>
  }

  /** 项目环境。最多指定 24 个简单命令名，默认 node、bun、npm、pnpm、git、python3、rg。只读清单，不运行项目命令。 */
  interface DevEnvironment {
    node: string
    packageManager: string | null
    scripts: string[]
    tools: DevTool[]
  }

  /** 文本预算。 */
  interface DevBudget {
    /** UTF-16 字符数，默认 8000；命令两个输出流分别计。 */
    limit?: number
  }

  /** 最多 32 个路径；limit 是每个文件的文本上限，默认 8000，总文本上限 256000。 */
  interface DevReadResult extends DevText {
    path: string
    error?: { code: string; message: string }
  }

  /** limit 是全部命中与上下文的文本总预算（默认 8000）；context 为前后行数 0..50，maxFiles 默认 20，至多 100。 */
  interface DevSearchOptions extends DevCommandOptions {
    include?: string[]
    context?: number
    maxFiles?: number
    literal?: boolean
  }

  /** 有界搜索结果，line 从 1 开始。truncated 也表示部分文件、长行或不可解码的记录被省略。 */
  interface DevSearchResult {
    files: Array<{ path: string; lines: Array<{ line: number; text: string; match: boolean }> }>
    stderr: string
    exitCode: number | null
    signal: string | null
    timedOut: boolean
    truncated: boolean
  }

  /** 命令的输出和时间预算。 */
  interface DevCommandOptions extends DevBudget {
    /** 默认 30000 ms，受外层执行期限约束。 */
    timeoutMs?: number
  }

  /** 命令执行结果。 */
  interface DevCommandResult {
    /** 长输出或命令失败时优先阅读。仅作线索，不据此推断业务成败。 */
    feedback?: DevFeedback
    stdout: string
    stderr: string
    exitCode: number | null
    signal: string | null
    timedOut: boolean
    truncated: boolean
  }

  /** 读取或列目录的结果。 */
  interface DevText {
    text: string
    truncated: boolean
  }

  /** 单文件唯一片段或全文变更。 */
  type DevChange =
    | { path: string; oldText: string; newText: string }
    | { path: string; before: string | null; after: string | null }

  /** 项目提交回执中的主要字段。 */
  interface DevReceipt {
    changeRef: string
    requestId: string
    status: string
    changed: boolean
    changedFiles: string[]
    diff: string
    diffTruncated: boolean
  }

  /** path 是进程 PATH 中的绝对路径；项目内候选单独列出，先核对可信来源。builtin 是当前 Node 或内置搜索工具。 */
  interface DevTool {
    name: string
    path: string | null
    builtin: string | null
    projectCandidates: string[]
  }

  /** 按流保留诊断、尾部和实际字符数。只用于定位问题，不替代 stdout、stderr 和退出状态。 */
  interface DevFeedback {
    hint?: string
    stdout: DevStreamSummary
    stderr: DevStreamSummary
  }

  /** 从完整输出流采样的首批错误、测试统计与截断时的尾部。 */
  interface DevStreamSummary {
    chars: number
    diagnostics: string[]
    summary: string[]
    tail?: string
  }
}
