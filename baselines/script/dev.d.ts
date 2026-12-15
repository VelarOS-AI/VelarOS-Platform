/**
 * Node 内置开发工具。顶层使用执行目录，project(name) 选择绑定目录、其子目录或绝对路径。不切换全局 cwd。
 */
declare module 'velaros:dev' {
  export const cwd: string

  export const project: (name: string) => DevProject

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
    read(path: string, options?: DevBudget): Promise<DevText>
    lines(path: string, start: number, end: number, options?: DevBudget): Promise<DevText>
    ls(path?: string, options?: DevBudget): Promise<DevText>
    rg(pattern: string, options?: DevCommandOptions): Promise<DevCommandResult>
    files(glob?: string, options?: DevCommandOptions): Promise<DevCommandResult>
    run(command: string | string[], options?: DevCommandOptions): Promise<DevCommandResult>
    edit(changes: DevChange | DevChange[]): Promise<DevReceipt>
    diff(options?: DevCommandOptions): Promise<DevCommandResult>
  }

  /** 文本预算。 */
  interface DevBudget {
    /** UTF-16 字符数，默认 8000；命令两个输出流分别计。 */
    limit?: number
  }

  /** 读取或列目录的结果。 */
  interface DevText {
    text: string
    truncated: boolean
  }

  /** 命令的输出和时间预算。 */
  interface DevCommandOptions extends DevBudget {
    /** 默认 30000 ms，受外层执行期限约束。 */
    timeoutMs?: number
  }

  /** 命令执行结果。 */
  interface DevCommandResult {
    stdout: string
    stderr: string
    exitCode: number | null
    signal: string | null
    timedOut: boolean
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
}
