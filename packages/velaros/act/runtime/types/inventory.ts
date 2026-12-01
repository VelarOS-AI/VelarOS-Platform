import type { WorkflowStages } from '../contract/constants.js'

/** 任务工作树的标准阶段。阶段供模型选路，按任务需要往返。 */
export type WorkflowStage = (typeof WorkflowStages)[number]

/** 指向当前会话中的公共模块、组合成员与操作。 */
export interface WorkflowOperation {
  readonly module: string
  readonly member?: string
  readonly operation: string
}

/** 定向传给该操作的资源标识，例如 Feature、协作者档案或图片模型。 */
export interface WorkflowResource {
  readonly id: string
  readonly summary: string
  readonly default?: boolean
  /** 资源已经核实的入参字段，可与任务参数合并后直接调用。 */
  readonly input?: Readonly<Record<string, string>>
}

/** 当前工作树的选路分支。有目标操作时仅按当前授权展示，注册本身不增加权限。 */
export interface WorkflowBranch {
  readonly id: string
  readonly stage: WorkflowStage
  readonly when: string
  readonly use?: WorkflowOperation
  readonly guidance?: string
  readonly resources?: readonly WorkflowResource[]
}

/** 宿主按当前会话读取适用资源，每个工作帧重新求值。 */
export interface WorkflowRequest {
  readonly sessionId: string
  readonly audience: 'main' | 'worker'
  readonly language: 'en' | 'zh'
}

/** 返回空数组即可退出当前上下文。通过取消信号终止正在进行的读取。 */
export type WorkflowProvider = (
  request: WorkflowRequest,
  signal: AbortSignal
) => readonly WorkflowBranch[] | Promise<readonly WorkflowBranch[]>

/** 当前授权能力的简短入口；完整声明与示例按需查询。 */
export interface RuntimeCapabilityHint {
  /** 程序导入的公共模块名。 */
  readonly module: string
  /** 系统组合包的值导出名。 */
  readonly member?: string
  /** 默认用法归入的阶段；模型也可在其他阶段调用。 */
  readonly stage: WorkflowStage
  /** 与真实模块目录同源的用途。 */
  readonly summary: string
  /** 真实操作名与简述。空简述表示正文按预算折叠，操作仍可调用。 */
  readonly operations: Readonly<Record<string, string>>
}

/** 已安装的环境依赖；工作区覆盖以实际执行入口解析为准。 */
export interface RuntimePackageHint {
  /** npm 导入名，alias 保留别名。 */
  readonly name: string
  /** 显式选择本次宿主安装的 import，版本取 fallbackVersion。 */
  readonly runtimeImport?: string
  /** 后备安装清单的版本；工作区包可覆盖它，实际身份由执行进程目录提供。 */
  readonly fallbackVersion?: string
  /** 提供该包的已选择 Skill。 */
  readonly skill?: string
  /** 对应安装的读取诊断，避免将损坏条目误报为可用。 */
  readonly error?: string
}

/** 所选 Skill 的按需使用引子。 */
export interface RuntimeSkillHint {
  /** Skill 身份。 */
  readonly name: string
  /** 本次环境中的版本。 */
  readonly version: string
  /** 简短用途，资源正文从运行时目录按需读取。 */
  readonly description: string
}

/** 首帧及后续每帧的环境索引，数量包括因预算折叠的条目。 */
export interface RuntimeInventory {
  /** 当前已授权并可按需导入的能力。 */
  readonly capabilities: readonly RuntimeCapabilityHint[]
  /** 基础包、所选 Skill 和自管环境的已安装直接依赖。 */
  readonly packages: readonly RuntimePackageHint[]
  /** 当前 Node 环境选择的 Skill。 */
  readonly skills: readonly RuntimeSkillHint[]
  /** 已匹配当前协议、依赖和授权的内置与宿主分支。 */
  readonly branches?: ReadonlyArray<WorkflowBranch & { readonly live?: true }>
  /** 各目录完整数量，超过展示数量时按需读取完整目录。 */
  readonly totals: {
    readonly capabilities: number
    readonly packages: number
    readonly skills: number
    readonly branches?: number
    /** 由宿主本帧注入的分支数量，包含预算折叠项。 */
    readonly liveBranches?: number
  }
  /** 当前 npm 快照身份与读取失败的诊断。 */
  readonly npm?: { readonly environment?: string; readonly error?: string }
}
