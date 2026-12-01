# ADR 0028 — 显式 Runtime、资源所有权与能力发行

## 决策

Runtime 装配显式存储、会话绑定和 runner 或 Node 环境。Node 入口复用同一个 Runtime，闭环拥有自行创建的资源，注入的宿主由产品保持所有权。会话恢复按真实执行身份、授权范围及模块实例核对。People、Team、项目和浏览器资源仍由产品绑定，显式装配使核心无需推断产品身份。

源工作区按模块组织。正式发行按[基础与能力的发行登记](../../scripts/release/platform-distributions.mjs)生成两个安装身份。能力包通过同 tag 的 canonical Release URL 声明基础依赖。宿主和能力包使用相同来源，确保共享 Kernel、Agent 和 Context；同字节的本地文件与 HTTPS 在 Bun 中仍可能产生两份实例。正式安装用普通依赖与锁文件记录此事实。

## 取舍与验证

产品需要显式装配所需能力和恢复绑定。能力拆分换取独立依赖闭包，成对发行需额外核对安装与共享实例。现行接口、真实归档验证和失败恢复见 [运行主链](../architecture/platform-runtime.md) 与 [发布设计](../architecture/unified-platform-release.md)。原生资源与目标平台行为由相应真实宿主验收。
