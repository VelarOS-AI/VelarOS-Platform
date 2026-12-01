# Platform 文档

从 [模块设计索引](architecture/modules.md) 按包、能力单元或职责组查找现行设计、源码、用法与验收。改代码前读目标章节，跨模块改动继续沿章节链接核对调用方。

## 架构

| 主题 | 入口 |
| --- | --- |
| 平台与宿主 | [平台边界](architecture/platform-boundaries.md) · [仓库拓扑](architecture/repository-topology.md) · [基础与能力发行](architecture/unified-platform-release.md) |
| 运行与模型 | [运行主链](architecture/platform-runtime.md) · [Runtime 组成模块](architecture/runtime-components.md) · [可定制工作流](architecture/configurable-workflows.md) · [运行保障](architecture/runtime-assurance.md) |
| 协议、程序与上下文 | [文本协议](architecture/scriptact-text-protocol.md) · [增量编辑](architecture/script-incremental-edit.md) · [长程上下文](architecture/long-running-context.md) · [观察租约](architecture/script-context-leases.md) · [声明式观察](architecture/script-output-observation.md) · [动态上下文](architecture/observe-dynamic-context.md) |
| 文件、进程与存储 | [项目、Execution 与 Sandbox](architecture/workspace-execution.md) · [Core 与长期记忆](architecture/core-and-storage.md) · [存储适配](architecture/storage.md) · [共享资源](architecture/shared-resources.md) |
| 产品能力 | [能力与协作](architecture/product-capabilities.md) · [模型自管理](architecture/act-system-space.md) · [高级搜索](architecture/advanced-search.md) · [Skill 运行](architecture/skill-runtime.md) · [浏览器与 Bridge](architecture/browser-scriptact-bridge.md) |
| 设计治理 | [文档与代码关联](architecture/documentation.md) · [模块结构](architecture/module-ownership.md) · [README 规范](architecture/module-readme.md) · [架构决策](decisions/README.md) |

## 开发、接入与发布

- [仓库入口](../README.zh-CN.md) · [维护指南](engineering/maintainer-handoff.md) · [代码规范](engineering/code-standard.md) · [运行时接入](../packages/velaros/act/runtime/README.md)。
- [Act 能力目录](../packages/velaros/act/README.md) · [源码包目录](generated/package-catalog.json) · [系统代理](engineering/system-proxy.md)。
- [测试与平台支持](engineering/testing.md) · [门禁覆盖](gate-coverage-matrix.md) · [依赖安全](engineering/dependency-security.md)。
- [GitHub 发布](engineering/local-package-release.md) · [消费者更新](engineering/platform-consumer-updates.md)。

## 评测

- [ScriptAct 验收规范](engineering/scriptact-acceptance-criteria.md) · [评测故障诊断](engineering/scriptact-evaluation-lessons.md) · [长任务运行器](../scripts/agent/long-tasks/README.md)。
