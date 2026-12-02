# VelarOS Platform

[English](README.md) · [最新版本](https://github.com/VelarOS-AI/VelarOS-Platform/releases/latest) · [文档](docs/readme.md)

本仓库是 VelarOS Platform 的公开源码仓库。VelarOS Platform 是用于构建 AI Agent 的 TypeScript 运行时与能力框架。Runtime 在 Node.js 中运行 Agent 生成的程序，管理会话与上下文，由 Kernel 核对能力调用的权限。模型接入、存储和执行策略由宿主应用提供。

## 安装

GitHub Releases 提供两种可安装的归档。

| 包 | 用途 |
| --- | --- |
| `@velaros-ai/velaros` | 基础运行时，包含 Kernel、模型接入、脚本执行、会话和记忆。 |
| `@velaros-ai/capabilities` | 按需接入项目工作区、浏览器、桌面自动化、办公文档等能力。 |

打开[最新版本](https://github.com/VelarOS-AI/VelarOS-Platform/releases/latest)，将 `release-manifest.json` 里的归档 URL 写入依赖。使用能力包时，两份归档需固定到同一版本。清单同时记录源码提交与校验摘要。依赖解析和升级方式见[发行接入说明](docs/architecture/unified-platform-release.md)。

## 开始使用

- [Runtime 接入示例](packages/velaros/act/runtime/README.md)演示如何创建 Node.js 运行时、打开会话、提交输入和读取事件。
- [脚本执行](packages/script/README.md)说明 Agent 程序如何通过 Kernel 调用能力。
- [运行架构](docs/architecture/platform-runtime.md)说明用户输入、模型响应和能力执行之间的关系。
- [源码工作区包目录](docs/generated/package-catalog.json)列出当前维护的源码包及其公开入口。

## 从源码开发

使用 [Bun 1.4.3](https://bun.sh/) 和 Node.js 24.22.0 或更新版本。

```sh
git clone https://github.com/VelarOS-AI/VelarOS-Platform.git
cd VelarOS-Platform
bun install --frozen-lockfile
bun run build
bun run check
```

仓库命令见[脚本索引](scripts/README.md)，完整检查和宿主环境要求见[测试与平台支持](docs/engineering/testing.md)。

## 许可证与安全

VelarOS Platform 采用 [Apache License 2.0](LICENSE)。安全漏洞可按[安全政策](SECURITY.md)私下报告。
