/** 指令接收方与动态任务材料分离；此清单不授予能力。 */
export type InstructionAudience = 'main' | 'worker' | 'auxiliary'

/** 已装配块的来源及启用条件，正文只由所属生成器提供。 */
export interface RuntimeInstructionBlock {
  readonly id: string
  readonly owner: string
  readonly audience: InstructionAudience
  readonly source: string
  readonly revision: string
  readonly enabled: boolean
  readonly condition: string
  readonly text: string
}

/** 实际系统指令及其有序来源；动态帧材料不在此清单中。 */
export interface RuntimeInstructionManifest {
  readonly language: 'en' | 'zh'
  readonly text: string
  readonly blocks: readonly RuntimeInstructionBlock[]
}

/** 成对维护的中英文提示正文。 */
export type PromptText = { readonly zh: string; readonly en: string }

/** 生成器使用的提示词或运行时材料定义。 */
export type PromptDefinition = {
  readonly id: string
  readonly target: 'agent' | 'kernel' | 'runtime' | 'search'
  readonly placement: string
  readonly history?: string
} & (
  | PromptText
  | { readonly messages: Readonly<Record<string, PromptText>> }
  | { readonly source: string }
)

/** 按场景组织的提示词审查目录。 */
export interface PromptTree {
  readonly [name: string]: PromptTree | PromptDefinition
}
