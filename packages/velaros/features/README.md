# Features

Feature 提供产品能力的发现、加载与管理合同，安装分发及资源由产品宿主绑定。Skill 是能力内部的按需操作知识，npm 与模块由执行环境装配。

主分类 `category` 使用 `FeatureCategories` 中的一个值。skill 提供方法和知识，tool 提供操作，extension 改变宿主界面或行为。清单可以混合声明多种贡献，分类不参与授权、加载、启停或安装判断。

## 用法

```ts
import { featuresOperations, type FeaturesOperationContext } from '@velaros-ai/velaros/features'

async function discover(context: FeaturesOperationContext) {
  const matches = await featuresOperations.search({ query: 'React 性能', limit: 3 }, context)
  return matches
}
```

```ts
import { assertBilingualFeature, featureManifestSdk, resolveFeatureText } from '@velaros-ai/velaros/features/contracts'

const report = featureManifestSdk.parse({
  schemaVersion: 2, category: 'extension', id: 'project-report', name: '项目周报', description: '查看项目周报。',
  defaultLocale: 'zh-CN',
  translations: { en: { name: 'Project report', description: 'View weekly project reports.' } },
  version: '1.0.0', hostApi: '^1.0.0',
  contributes: {
    pages: [{ id: 'overview', label: '周报', slot: 'sidebar', view: 'ui/overview.html' }],
  },
})
assertBilingualFeature(report) // 官方发版流程
const english = resolveFeatureText(report, 'en-US')
const { unavailableActionKeys } = featureManifestSdk.validateSnapshot([report], {
  hostApiVersion: '1.0.0',
})
```

v1 清单和云端目录可在已有 Zod 对象中展开同一组可选字段。

```ts
import { z } from 'zod'
import { featureLocalizationFields, validateFeatureText } from '@velaros-ai/velaros/features/contracts'

const catalogText = z.strictObject({
  name: z.string(), description: z.string(), ...featureLocalizationFields,
})
function readCatalogText(input: unknown) {
  const feature = catalogText.parse(input)
  if (feature.defaultLocale !== undefined || feature.translations !== undefined) validateFeatureText(feature)
  return feature
}
```

## 入口

- `@velaros-ai/velaros/features` 提供源码工作区的宿主端口、模型操作和清单 SDK。
- `@velaros-ai/velaros/features/contracts` 提供源码工作区的可移植数据和 v2 SDK。对应的能力发行包子路径为 `@velaros-ai/capabilities/features/contracts`。

## 约定

`name` 和 `description` 始终保存原文，单语第三方可只填这一对。`defaultLocale` 可标注原文，`translations` 为其他语言记录完整名称和说明。v2 解析器自动检查本地化字段，v1 和目录宿主可调用 `validateFeatureText`。官方发版与内置装配根据可信来源调用 `assertBilingualFeature`，中英文品牌名可以相同。[语言匹配与校验边界](../../../docs/architecture/product-capabilities.md#v2-作者清单与注册)

`search` 返回当前范围的 id、摘要、来源与默认标记，`load` 按 id 读取正文。默认引用影响同分排序，不限制能力目录和按需加载，也不裁剪工具权限。管理写入复用宿主确认及 Kernel 效果回执，来源正文不提升授权。依赖安装及后台任务继续使用固定环境和租约。

作者在 `feature.json` 中声明 `pages`、`actions`、`services` 和 `featureDependencies`。文件预览器的匹配与默认选择仍在设计阶段。宿主在候选启用快照中提供已核实的操作。校验失败可读取 `AppError.code`、`context.path` 和 `message`。[贡献、版本和冲突规则](../../../docs/architecture/product-capabilities.md#features)

锁定 Runtime 的宿主可从同一 Platform 提交复制以下两个文件到同一目录。Node 构建脚本和 Electron/Vite 通过 `.mjs` 导入同名 SDK、文案函数与 Zod shape，TypeScript 使用 `import type { FeatureManifestV2 } from './manifest-v2.mjs'`。运行时共享宿主的 `zod`、`semver` 和 `@velaros-ai/velaros/core/error`。在源提交运行 `bun run generate:feature-contract` 可重建产物，`bun run check:feature-contract --against <副本目录>` 可逐字节核验消费方的两份文件。[ESM 快照](../../../baselines/features/manifest-v2.mjs) · [类型声明](../../../baselines/features/manifest-v2.d.mts)

`contributes.api` 可按 `{id, label, call: {module, operation}}` 声明允许宿主对外提供的本包操作。SDK 核验同包的真实导出和重复 ID，宿主核验来源、效果及每个应用的授权。
