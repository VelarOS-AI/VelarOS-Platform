# 系统代理接入与故障记录

## 2026-12-01 Workbench 获取远端超时

Windows 已启用系统代理，Workbench 获取 VelarOS-Platform 远端时仍在连接 `github.com:443` 阶段超时。用 Electron 系统会话解析 GitHub，返回了 `PROXY 127.0.0.1:7897`，HTTP 请求成功。给 Git 单次传入同一个代理后，`git ls-remote` 成功。Workbench 的模型、账号等请求已有 Chromium 传输入口，Git 是单独的进程，启动时只继承了应用或登录 shell 的环境。桌面端使用的近似 HTTP 封装也收到了 Core 的同一实现。

## 宿主接入

Platform 的 `SystemProxyTransport` 放在 Core 的 `impl/SystemProxyTransport.ts`，随基础包的 Core 入口交付。Electron 应用把自己的网络会话注入，保留会话分区。调用 `transport.fetch` 发送应用的 HTTP 请求，包括流式响应和取消。Workbench 的账号、模型、搜索、更新查询和统计上报使用同一个传输入口。Desktop 的账号、模型、搜索和共享 HTTP 客户端使用同一个 Core 工具。

```ts
import { session } from 'electron'
import { SystemProxyTransport } from '@velaros-ai/velaros/core'

const transport = new SystemProxyTransport(() =>
  session.fromPartition('host-http', { cache: false })
)

const url = 'https://example.com/repository.git'
const env = await transport.environmentFor(url, process.env)
```

启动子进程时把 `env` 交给进程启动 API。使用客户端实际访问的 HTTP 或 HTTPS URL。Workbench 的获取、拉取、推送和克隆按这一路径准备 Git 环境，推送优先取独立的 `pushurl`。Git 自己解释仓库或远端的显式代理配置。

环境只作用于本次启动。调用者已有的协议代理或通用代理保留，`NO_PROXY` 由客户端解释。系统为目标返回 `DIRECT` 时保留直连，Git SSH、本地仓库等非 HTTP 目标沿用各自的网络或文件访问方式。每次启动重新解析系统路由，解析出错时向调用方报告。日志和错误消息应避免包含代理凭据或目标 URL 的登录信息。

环境变量适用于目的地已知、支持代理变量的客户端。一个进程访问多个目的地时，若目的地需要不同路由，应按请求使用宿主传输，或在客户端适配器内分别处理。Chromium 会话可以自行处理代理认证和系统的有序回退。为命令启动时解析一个代理不能接管任意终端进程的网络。

## 本地联调与发布

应用构建产物与实际加载的 Platform 归档要匹配。Electron 启动时若在主进程打包文件的导入语句处报错，先核对应用加载的 `@velaros-ai/velaros/core` 是否导出 `SystemProxyTransport`。本地开发可以临时链接由当前 Platform 源码构建的基础归档。发布时两端再同步正式的 Platform 基础包与能力包版本、归档快照和锁文件。
