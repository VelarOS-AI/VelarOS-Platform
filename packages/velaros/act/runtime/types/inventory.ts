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

/** 默认工作流使用的执行深度。 */
export type WorkflowDepth = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 选择工作流时的运行角色。 */
export type WorkflowKind = 'main' | 'worker' | 'search' | 'maintenance'

/** 宿主选择该会话工作流所需的条件。 */
export interface WorkflowSelection {
  readonly sessionId: string
  readonly kind: WorkflowKind
  readonly depth: WorkflowDepth
  readonly language: 'en' | 'zh'
}

/** 按阶段修改工作引导和按授权展示的操作分支。 */
export interface WorkflowCustomization {
  /** 默认扩展内置树；替换时只用宿主管理的指引和分支。 */
  readonly mode?: 'extend' | 'replace'
  /** 指引设为 null 可移除该阶段的默认指引。 */
  readonly stages?: Readonly<Partial<Record<WorkflowStage, Nullable<string>>>>
  /** 使用内置 ID 或注册方的命名空间 ID 移除分支。 */
  readonly omitBranches?: readonly string[]
  /** 同名分支覆盖原定义；操作必须在本会话中实际授权。 */
  readonly branches?: readonly WorkflowBranch[]
}

/** 会话开始时同步决定工作流，返回 undefined 使用默认值。 */
export type WorkflowHook = (selection: WorkflowSelection) => Optional<WorkflowCustomization>

/** 宿主按当前会话读取适用资源，每个工作帧重新求值。 */
export interface WorkflowRequest {
  /** 当前工作帧包含调度前不可见的约定、计划或活动目标，答复必须使用主任务上下文。 */
  readonly requiresMain?: true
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
  /** 仅展示有选路的操作时，标明模块可查的操作总数。 */
  readonly operationCount?: number
  /** 程序导入的公共模块名。 */
  readonly module: string
  /** 系统组合包的值导出名。 */
  readonly member?: string
  /** 默认用法归入的阶段；模型也可在其他阶段调用。 */
  readonly stage: WorkflowStage
  /** 与真实模块目录同源的用途。 */
  readonly summary: string
  /** 真实操作名与简述。空简述表示正文按预算折叠，操作仍可调用，可通过 modules.search 查用途。 */
  readonly operations: Readonly<Record<string, string>>
  /**
   * 照这个模块的真实导入方式生成的一行语句；预算不足时整列省略，声明仍可按 documentationPath 补查。
   */
  readonly import?: string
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
  /** 可通过 modules 查询、未在稳定目录逐项列出的系统成员或专用诊断模块。 */
  readonly onDemand?: readonly string[]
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
