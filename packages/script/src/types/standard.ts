/**
 * 标准模块给模型看的形状：`velaros`（输出通道）与 `velaros:program`（这次程序随身带来的数据）与 `velaros:dev`（项目工具）。
 * 都不经 Kernel、不占授权名额，生成器从这里写出 `contract/surface.ts` 里的声明；包内外的公开签名都不用它们。
 */
import type { ScriptOutput } from './output.js'

/**
 * 标准库 `velaros` 的模型面：脚本运行器在隔离进程里直接提供，不经 Kernel；声明由生成器从这里写出（`contract/surface.ts`）。
 * @AgentView
 * 交出结果。只 output 下一轮真正需要的事实：数据在脚本里先筛选、计算、聚合，读到的全部内容不必都交出来。
 */
export interface ScriptStandardLibrary {
  readonly output: ScriptOutput
  /** 仅 exec。替换局部 JSON 快照或同步取值函数，在 handoff 或正常结束时取最新值。调用 observe.publish() 可主动刷新后台快照，不唤醒。 */
  readonly observe: { (value: unknown): void; publish(): Promise<void> }
  /** 仅 exec。封存快照和数据（含封装共 2048 字符），终止执行并交还模型；不返回，先保存检查点。 */
  readonly handoff: (data?: unknown) => never
}

/**
 * 恒常可用的程序数据模块 `velaros:program`：随这次运行交来的参数与大段文本；声明由生成器从这里写出（`contract/surface.ts`）。
 * **我们发明的东西要导入，语言自带的不动**——`input`、`blobs` 是我们发明的，做成隐形全局等于让模型背一条只有提示词告诉过它的暗知识；
 * `console` 是 JavaScript 自带的，让模型 `import { console }` 才是真的怪。这个模块永远在常驻档，不需要租约、不占授权名额。
 * @AgentView
 * 这次程序随身带来的数据。
 */
export interface ScriptProgramData {
  /** 随程序一起交来的大段文本，按名字取。文件正文、补丁放这里，不写进源码——写进源码要过好几层转义。 */
  readonly blobs: Record<string, string>
  /** 本次程序的 input 参数（任意 JSON 值），没给是 undefined。 */
  readonly input: any
}

/** @AgentView
 * Node 内置开发工具。顶层使用执行目录，project(name) 选择绑定目录、其子目录或绝对路径。不切换全局 cwd。
 */
export interface ScriptDevLibrary {
  readonly cwd: string
  readonly project: (name: string) => DevProject
  /** 探测当前 Node、PATH、项目工具及包管理器；不执行候选，不改变 PATH。 */
  readonly environment: DevProject['environment']
  /** 按输入顺序读取，单项失败不丢失其他文件；逐项核对 error 和 truncated。 */
  readonly readMany: DevProject['readMany']
  /** 按文件分组的 ripgrep 命中；退出码 1 表示无匹配。 */
  readonly search: DevProject['search']
  /** 一次搜索连同上下文，默认前后各 3 行。 */
  readonly searchAndRead: DevProject['searchAndRead']
  /** 只读状态和差异，diff({staged:true}) 查看暂存区。 */
  readonly git: DevProject['git']
  /** UTF-8 文本。截断的结果不能用作全文编辑基线。 */
  readonly read: DevProject['read']
  /** 从 1 开始，首尾行均包含。 */
  readonly lines: DevProject['lines']
  readonly ls: DevProject['ls']
  /** ripgrep 正则，退出码 1 表示没有命中。 */
  readonly rg: DevProject['rg']
  readonly files: DevProject['files']
  /** 不启动 shell。复杂参数传 [程序, ...参数]；核对 exitCode、timedOut 和 stderr。 */
  readonly run: DevProject['run']
  /** 仅执行模式且需要宿主授权项目事务。传单个变更或数组，原样返回 commit 回执。 */
  readonly edit: DevProject['edit']
  /** Git 工作树与索引之间的差异。 */
  readonly diff: DevProject['diff']
}

/** @AgentView 项目实例上的所有方法均以 cwd 为根。 */
export interface DevProject {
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

/** @AgentView 项目环境。最多指定 24 个简单命令名，默认 node、bun、npm、pnpm、git、python3、rg。只读清单，不运行项目命令。 */
export interface DevEnvironment {
  node: string
  packageManager: string | null
  scripts: string[]
  tools: DevTool[]
}

/** @AgentView path 是进程 PATH 中的绝对路径；项目内候选单独列出，先核对可信来源。builtin 是当前 Node 或内置搜索工具。 */
export interface DevTool {
  name: string
  path: string | null
  builtin: string | null
  projectCandidates: string[]
}

/** @AgentView 最多 32 个路径；limit 是每个文件的文本上限，默认 8000，总文本上限 256000。 */
export interface DevReadResult extends DevText {
  path: string
  error?: { code: string; message: string }
}

/** @AgentView limit 是全部命中与上下文的文本总预算（默认 8000）；context 为前后行数 0..50，maxFiles 默认 20，至多 100。 */
export interface DevSearchOptions extends DevCommandOptions {
  include?: string[]
  context?: number
  maxFiles?: number
  literal?: boolean
}

/** @AgentView 有界搜索结果，line 从 1 开始。truncated 也表示部分文件、长行或不可解码的记录被省略。 */
export interface DevSearchResult {
  files: Array<{ path: string; lines: Array<{ line: number; text: string; match: boolean }> }>
  stderr: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  truncated: boolean
}

/** @AgentView 按流保留诊断、尾部和实际字符数。只用于定位问题，不替代 stdout、stderr 和退出状态。 */
export interface DevFeedback {
  hint?: string
  stdout: DevStreamSummary
  stderr: DevStreamSummary
}

/** @AgentView 从完整输出流采样的首批错误、测试统计与截断时的尾部。 */
export interface DevStreamSummary {
  chars: number
  diagnostics: string[]
  summary: string[]
  tail?: string
}

/** @AgentView 文本预算。 */
export interface DevBudget {
  /** UTF-16 字符数，默认 8000；命令两个输出流分别计。 */
  limit?: number
}

/** @AgentView 命令的输出和时间预算。 */
export interface DevCommandOptions extends DevBudget {
  /** 默认 30000 ms，受外层执行期限约束。 */
  timeoutMs?: number
}

/** @AgentView 读取或列目录的结果。 */
export interface DevText {
  text: string
  truncated: boolean
}

/** @AgentView 命令执行结果。 */
export interface DevCommandResult {
  /** 长输出或命令失败时优先阅读。仅作线索，不据此推断业务成败。 */
  feedback?: DevFeedback
  stdout: string
  stderr: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  truncated: boolean
}

/** @AgentView 单文件唯一片段或全文变更。 */
export type DevChange =
  | { path: string; oldText: string; newText: string }
  | { path: string; before: string | null; after: string | null }

/** @AgentView 项目提交回执中的主要字段。 */
export interface DevReceipt {
  changeRef: string
  requestId: string
  status: string
  changed: boolean
  changedFiles: string[]
  diff: string
  diffTruncated: boolean
}
