/** 模型使用的能力管理模块身份。 */
export const FeaturesModuleId = 'velaros:features' as const

/** 能力定位与来源输入的公开边界。 */
export const FeatureLimits = Object.freeze({
  /** 能力身份最多字符数。 */
  idChars: 214,
  /** 搜索接受的查询长度和单次返回条数。 */
  queryChars: 512,
  /** 单次返回的技能摘要数。 */
  results: 20,
  /** 本机来源路径最多字符数。 */
  pathChars: 4096,
})

/** 插件的主要用途，仅用于目录展示，不授予能力。 */
export const FeatureCategories = Object.freeze(['skill', 'tool', 'extension'] as const)

/** hostApi 1.x 的声明式贡献词汇；作者类型与清单校验共用。 */
export const FeatureContributionPoints = Object.freeze({
  kinds: Object.freeze(['page', 'action', 'service', 'api'] as const),
  pageSlots: Object.freeze(['sidebar', 'settings'] as const),
  actionSlots: Object.freeze(['text-selection', 'chat'] as const),
  actionInputs: Object.freeze({ 'text-selection': 'selection.text', chat: 'chat.input' } as const),
  actionResults: Object.freeze(['inline', 'none'] as const),
  serviceStarts: Object.freeze(['onEnable'] as const),
})
