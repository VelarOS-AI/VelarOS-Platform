import { resourceScorer, waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { FeatureLimits } from '../contract/constants.js'

import type { FeaturesOperationContext } from '../contract/requires.js'
import type {
  FeatureDefinition,
  FeatureIdInput,
  FeatureInstallInput,
  FeatureLoaded,
  FeaturePathInput,
  FeatureResource,
  FeatureSearchInput,
  FeatureSummary,
} from '../types/features.js'
import { featureGuide } from '../utils/guide.js'
import { featureIdentity, featurePath } from '../utils/identity.js'

/** @AgentView Feature 能力目录、按需加载和安装管理。默认引用只指定初始上下文，全部已安装能力均可发现和按需加载。说明、工具实现与 npm 依赖由同一能力版本管理。 */
export interface FeaturesOperationsApi {
  /** @AgentView 查询原生 Feature 格式、Codex Skill 导入和宿主 SDK 规范。
   * @OperationEffect none
   */
  guide(ctx: FeaturesOperationContext): Promise<string>
  /** @AgentView 列出全部能力的用途、安装状态与默认引用，正文按需 load。
   * @OperationEffect none
   */
  list(ctx: FeaturesOperationContext): Promise<readonly FeatureSummary[]>
  /** @AgentView 按任务或名称搜索本轮可加载的能力、人员和项目技能。query 最多 512 个字符，limit 为 1 至 20 的整数，默认 5。返回摘要，按 id 调用 load。
   * @OperationEffect none
   */
  search(
    input: FeatureSearchInput,
    ctx: FeaturesOperationContext
  ): Promise<readonly FeatureResource[]>
  /** @AgentView 按身份加载本轮可用的完整 Skill 说明和资源目录，不要求预先引用。id 最多 214 个字符。新 npm 包从下一次程序执行生效。
   * @OperationEffect none
   */
  load(input: FeatureIdInput, ctx: FeaturesOperationContext): Promise<FeatureLoaded>
  /** @AgentView 静态校验 Feature、Codex Skill 或 Markdown；path 最多 4096 个字符。不执行来源代码、不安装依赖。
   * @OperationEffect none
   */
  validate(input: FeaturePathInput, ctx: FeaturesOperationContext): Promise<FeatureDefinition>
  /** @AgentView 安装或升级本机来源，下一轮可用。path 最多 4096 个字符；发布前由宿主确认，依赖脚本默认关闭。
   * @OperationEffect write
   * @OperationModes execute
   */
  install(input: FeatureInstallInput, ctx: FeaturesOperationContext): Promise<FeatureSummary>
  /** @AgentView 卸载能力并撤销后续调用，id 最多 214 个字符；在途执行及后台任务持有的文件继续受租约保护。
   * @OperationEffect write
   * @OperationModes execute
   */
  remove(input: FeatureIdInput, ctx: FeaturesOperationContext): Promise<void>
}

/** 产品能力管理与执行协议共用宿主授权和效果回执。 */
class FeaturesOperations implements FeaturesOperationsApi {
  public async guide(ctx: FeaturesOperationContext): Promise<string> {
    ctx.abortSignal.throwIfAborted()
    return featureGuide
  }
  public async list(ctx: FeaturesOperationContext): Promise<readonly FeatureSummary[]> {
    ctx.abortSignal.throwIfAborted()
    const features = await waitWithSignal(ctx.features.list(), ctx.abortSignal)
    return features.map((feature) => ({
      ...feature,
      selected: !!ctx.features.selection?.some(
        (item) => item.id === feature.id && item.generation === feature.generation
      ),
    }))
  }
  public async search(
    input: FeatureSearchInput,
    ctx: FeaturesOperationContext
  ): Promise<readonly FeatureResource[]> {
    const { query, limit = 5 } = input
    ctx.abortSignal.throwIfAborted()
    if (
      !query.trim() ||
      query.length > FeatureLimits.queryChars ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > FeatureLimits.results
    )
      throw new AppError('VALIDATION', '技能查询或结果数量超出范围')
    const resources = ctx.features.discover
      ? await waitWithSignal(ctx.features.discover(ctx.abortSignal), ctx.abortSignal)
      : (await this.list(ctx))
          .filter((item) => item.installed)
          .map((item) => ({
            id: item.id,
            summary: item.name + ' ' + item.description,
            scope: 'global' as const,
            default: item.selected,
          }))
    const score = resourceScorer(query)
    return resources
      .map((resource) => ({ resource, score: score(resource.id, resource.summary) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) => b.score - a.score || Number(!!b.resource.default) - Number(!!a.resource.default)
      )
      .slice(0, limit)
      .map((item) => item.resource)
  }
  public async load(input: FeatureIdInput, ctx: FeaturesOperationContext): Promise<FeatureLoaded> {
    ctx.abortSignal.throwIfAborted()
    return waitWithSignal(
      ctx.features.load({ id: featureIdentity(input) }, ctx.abortSignal),
      ctx.abortSignal
    )
  }
  public async validate(
    input: FeaturePathInput,
    ctx: FeaturesOperationContext
  ): Promise<FeatureDefinition> {
    ctx.abortSignal.throwIfAborted()
    return waitWithSignal(
      ctx.features.validate({ path: featurePath(input) }, ctx.abortSignal),
      ctx.abortSignal
    )
  }
  public async install(
    input: FeatureInstallInput,
    ctx: FeaturesOperationContext
  ): Promise<FeatureSummary> {
    ctx.recordEffect('none')
    ctx.abortSignal.throwIfAborted()
    const path = featurePath(input)
    const allowDependencyScripts = input.allowDependencyScripts
    const request: FeatureInstallInput = Object.freeze({
      path,
      ...(allowDependencyScripts === undefined ? {} : { allowDependencyScripts }),
    })
    await waitWithSignal(ctx.features.validate({ path }, ctx.abortSignal), ctx.abortSignal)
    ctx.abortSignal.throwIfAborted()
    await waitWithSignal(ctx.authorize('install', request, ctx.abortSignal), ctx.abortSignal)
    ctx.abortSignal.throwIfAborted()
    ctx.recordEffect('unknown')
    const result = await ctx.features.install(request, ctx.abortSignal)
    ctx.recordEffect('committed')
    return result
  }
  public async remove(input: FeatureIdInput, ctx: FeaturesOperationContext): Promise<void> {
    ctx.recordEffect('none')
    ctx.abortSignal.throwIfAborted()
    const request: FeatureIdInput = Object.freeze({ id: featureIdentity(input) })
    await waitWithSignal(ctx.authorize('remove', request, ctx.abortSignal), ctx.abortSignal)
    ctx.abortSignal.throwIfAborted()
    ctx.recordEffect('unknown')
    await ctx.features.remove(request, ctx.abortSignal)
    ctx.recordEffect('committed')
  }
}

/** 统一能力模型操作的无状态实现。 */
export const featuresOperations: FeaturesOperationsApi = new FeaturesOperations()
