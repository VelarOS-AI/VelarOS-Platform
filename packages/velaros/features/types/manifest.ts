import type { FeatureCategories, FeatureContributionPoints } from '../contract/constants.js'

/** @AgentView 插件的主要用途。技能提供方法，工具提供操作，扩展改变宿主行为。 */
export type FeatureCategory = (typeof FeatureCategories)[number]

/** @AgentView 同一语种的展示名称和对外说明。 */
export interface FeatureText {
  readonly name: string
  readonly description: string
}

/** @AgentView 原文及其他语言的完整文案。语言标签遵循 BCP 47。 */
export interface LocalizedFeatureText extends FeatureText {
  readonly defaultLocale?: string
  readonly translations?: Readonly<Record<string, FeatureText>>
}

/** 注册键的资源种类与宿主发布的显示位置。 */
export type FeatureContributionKind = (typeof FeatureContributionPoints.kinds)[number]
export type FeaturePageSlot = (typeof FeatureContributionPoints.pageSlots)[number]
export type FeatureActionSlot = (typeof FeatureContributionPoints.actionSlots)[number]
export type FeatureActionInputSource =
  (typeof FeatureContributionPoints.actionInputs)[FeatureActionSlot]
export type FeatureActionResult = (typeof FeatureContributionPoints.actionResults)[number]
export type FeatureServiceStart = (typeof FeatureContributionPoints.serviceStarts)[number]

/** 单个只读上下文键；依赖键中的身份必须出现在清单的 featureDependencies。 */
export type FeatureWhen = 'project.bound' | `dependency.${string}.enabled`

/** 局部页面 ID 在所属 Feature 中稳定，视图由宿主按安装代次隔离加载。 */
export interface FeaturePageContribution {
  readonly id: string
  readonly label: string
  readonly slot: FeaturePageSlot
  readonly view: string
  readonly when?: FeatureWhen
}

/** 指向一项公开操作；跨包调用别名模块时由 featureId 指明声明过的依赖。 */
export interface FeatureOperationReference {
  readonly featureId?: string
  readonly module: string
  readonly operation: string
}

/** 字段值来自触发位置提供的上下文，宿主按目标操作合同校验实际入参。 */
export interface FeatureActionContribution {
  readonly id: string
  readonly label: string
  readonly slot: FeatureActionSlot
  readonly call: FeatureOperationReference
  readonly input?: Readonly<Record<string, { readonly from: FeatureActionInputSource }>>
  readonly result?: FeatureActionResult
  readonly when?: FeatureWhen
}

/** 独占键为跨 Feature 共享的宿主资源；服务本身仍使用普通注册键。 */
export interface FeatureServiceContribution {
  readonly id: string
  readonly entry: string
  readonly start: FeatureServiceStart
  readonly exclusiveKey?: string
}

/** 作者显式对外提供的本包操作。路由、应用授权与调用者身份由宿主持有。 */
export interface FeatureApiContribution {
  readonly id: string
  readonly label: string
  readonly call: Pick<FeatureOperationReference, 'module' | 'operation'>
}

/** 同一位置可挂载多项贡献，由宿主依注册键稳定排序。 */
export interface FeatureContributions {
  readonly api?: readonly FeatureApiContribution[]
  readonly pages?: readonly FeaturePageContribution[]
  readonly actions?: readonly FeatureActionContribution[]
  readonly services?: readonly FeatureServiceContribution[]
}

/** 产品级依赖使用 Feature 身份和 npm 语义版本范围，缺省为必需。 */
export interface FeatureDependency {
  readonly id: string
  readonly version: string
  readonly optional?: boolean
}

/** 复用现行 Feature 工具模块的实现与自包含操作声明。 */
export interface FeatureRuntimeModule {
  readonly module: string
  readonly entry: string
  readonly contract: string
}

/** 包和能力名为公开或请求的声明，宿主决定实际绑定和授权。 */
export interface FeatureManifestRuntime {
  readonly packages?: readonly string[]
  readonly modules?: readonly FeatureRuntimeModule[]
  readonly hostCapabilities?: readonly string[]
  readonly sdkCapabilities?: readonly string[]
}

/** 作者的 feature.json v2。交付来源、启用状态和安装代次由宿主另行持有。 */
export interface FeatureManifestV2 extends LocalizedFeatureText {
  readonly schemaVersion: 2
  readonly category?: FeatureCategory
  readonly id: string
  readonly version: string
  readonly hostApi: string
  readonly prompt?: string
  readonly instructions?: string
  readonly permissions?: readonly string[]
  readonly runtime?: FeatureManifestRuntime
  readonly contributes?: FeatureContributions
  readonly featureDependencies?: readonly FeatureDependency[]
}

/** 宿主从真实的操作合同取得的公开操作及其所有者。 */
export interface FeatureExportedOperation extends FeatureOperationReference {
  readonly featureId: string
}

/** 检验一份启用候选快照时由宿主提供的事实。 */
export interface FeatureSnapshotOptions {
  readonly hostApiVersion: string
  readonly operations?: readonly FeatureExportedOperation[]
  readonly reservedFeatureIds?: readonly string[]
  readonly reservedContributionKeys?: readonly string[]
}

/** 其余校验全部通过；这些动作因可选依赖缺失或版本不符暂不可用。 */
export interface FeatureSnapshotValidation {
  readonly unavailableActionKeys: readonly string[]
}
