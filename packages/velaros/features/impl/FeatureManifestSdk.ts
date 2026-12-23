import type {
  FeatureContributionKind,
  FeatureManifestV2,
  FeatureSnapshotOptions,
  FeatureSnapshotValidation,
} from '../types/manifest.js'
import { parseFeatureManifest } from '../utils/manifest.js'
import { featureContributionKey, satisfiesFeatureVersion } from '../utils/manifest-fields.js'
import { validateFeatureSnapshot } from '../utils/snapshot.js'

/** 作者与宿主共用的静态清单和快照校验，可在渲染进程运行。 */
export interface FeatureManifestSdkApi {
  /** 解析已解码的 JSON，返回独立的 v2 作者清单或抛出带字段路径的 AppError。 */
  parse(input: unknown): FeatureManifestV2
  /** 按 npm semver 核验完整版本和范围，格式错误时返回 false。 */
  satisfiesVersion(version: string, range: string): boolean
  /** 由稳定身份、种类和局部 ID 生成注册键。 */
  contributionKey(featureId: string, kind: FeatureContributionKind, localId: string): string
  /** 校验拟启用的完整集合和可信操作目录，返回可选依赖缺席时应撤下的动作。 */
  validateSnapshot(
    manifests: readonly FeatureManifestV2[],
    options: FeatureSnapshotOptions
  ): FeatureSnapshotValidation
}

/** SDK 不持有安装状态，解析、预检及注册键均使用相同的字段规则。 */
class FeatureManifestSdk implements FeatureManifestSdkApi {
  public parse(input: unknown): FeatureManifestV2 {
    return parseFeatureManifest(input)
  }
  public satisfiesVersion(version: string, range: string): boolean {
    return satisfiesFeatureVersion(version, range)
  }
  public contributionKey(
    featureId: string,
    kind: FeatureContributionKind,
    localId: string
  ): string {
    return featureContributionKey(featureId, kind, localId)
  }
  public validateSnapshot(
    manifests: readonly FeatureManifestV2[],
    options: FeatureSnapshotOptions
  ): FeatureSnapshotValidation {
    return validateFeatureSnapshot(manifests, options)
  }
}

export const featureManifestSdk: FeatureManifestSdkApi = new FeatureManifestSdk()
