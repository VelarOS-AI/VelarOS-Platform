/** 能力管理的统一模型入口。 */
export type { FeaturesOperationsApi } from '../impl/FeaturesOperations.js'
/** 作者清单及宿主快照的可移植 SDK。 */
export type { FeatureManifestSdkApi } from '../impl/FeatureManifestSdk.js'
/** 宿主复用的文案字段、语言选择与官方发布校验。 */
export {
  assertBilingualFeature,
  featureLocalizationFields,
  resolveFeatureText,
  validateFeatureText,
} from '../utils/feature-text.js'
