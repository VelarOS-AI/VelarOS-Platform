# Features

Feature 提供产品能力的发现、加载与管理合同，安装分发及资源由产品宿主绑定。Skill 是能力内部的按需操作知识，npm 与模块由执行环境装配。

## 用法

```ts
import { featuresOperations, type FeaturesOperationContext } from '@velaros-ai/velaros/features'

async function discover(context: FeaturesOperationContext) {
  const matches = await featuresOperations.search({ query: 'React 性能', limit: 3 }, context)
  return matches
}
```

## 入口

- `@velaros-ai/velaros/features`：宿主端口、模型操作和生成合同。
- `@velaros-ai/velaros/features/contracts`：能力定义、状态、选择和加载结果。

## 约定

`search` 返回当前范围的 id、摘要、来源与默认标记，`load` 按 id 读取正文。默认引用影响同分排序，不限制能力目录和按需加载，也不裁剪工具权限。管理写入复用宿主确认及 Kernel 效果回执，来源正文不提升授权。依赖安装及后台任务继续使用固定环境和租约。
