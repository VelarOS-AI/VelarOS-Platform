# 测试与平台支持

Platform 的生产程序在宿主提供的 Node.js 中执行；Bun 用于包管理、仓库命令和部分 TypeScript 测试。两者的 HTTP、进程与文件系统实现不相同，不能用其中一个的通过结果替代另一个。

## 环境与命令

- 发布必须使用根 package.json 固定的 Bun 版本；日常验证报告同时记录实际 Bun 与 Node 版本。
- 隔离验收在 Linux 使用 bubblewrap，在 macOS 使用 Seatbelt。项目搜索验收使用真实 rg，缺失时的回退结果单独记录。参见 [Sandbox](../architecture/workspace-execution.md#sandbox)。
- 完整开发工作区要求 Node.js 24.22.0 或更新版本。Platform 发布的两份运行包以 Node.js 24 为最低主版本。SQLite 适配器单独要求 Node.js 22.13 或更新版本。
- 先执行 `bun install --frozen-lockfile`。根开发依赖提供浏览器合同检查所用的 Vite；Velaros 开发依赖提供 React 和 Electron，产品消费者按公开 peer 合同提供自己的宿主。
- `bun run format` 统一源码格式。`bun run check` 是 CI 的快速门禁。`bun run check:full` 运行构建、类型检查、lint、完整测试与发布门禁。
- `bun run test` 是全量测试入口。它按包运行各自声明的 Node/Bun 测试命令；检查第一处失败后仍需区分其他包的独立结果。
- `bun run check:dependency-security` 核验本地补丁及依赖漏洞；`check:agent-browser` 验证浏览器合同不带 Node 内建依赖；`check:readme-examples` 检查模块 README 示例；`check:docs` 检查架构导航与变更关联；`check:public-readiness` 检查公开元数据和链接；`check:module-ownership` 检查所有权与合同。

完整检查不会因为源码已经公开而放宽。发布包仍要求通过现有发布门；本机的部分检查通过不能作为发布凭据。

## Windows 验证边界

### Bun HTTP 命名管道

Script 的能力桥在 Windows 使用每次执行独占的命名管道，在 POSIX 使用 Unix socket。Bun 的 `node:http.Server.listen(pipe)` 在已验证的 Windows 兼容场景返回 `ENOENT`，但 `node:net` 可以监听同一管道。运行器在 Windows + Bun 且 HTTP server 提供 connection 处理器时，使用 net 接受连接并交给原来的 HTTP server 解析、鉴权和分发；Node 宿主继续走原来的 HTTP 监听路径。缺少 HTTP connection 处理器的 Bun 会立即返回 `UNAVAILABLE`。发布版本由根清单决定。连接上限保持 64，执行结束会销毁所有接入连接并关闭监听器。

`packages/script/test/subprocess.test.ts` 的传输回归在 Windows + Bun 1.4.3 实跑，覆盖错误凭据、未授权操作和路径、非法 JSON、16 路并发、超时取消、未完成调用、闲置连接与监听器清理。Skills 的真实 Node 集成测试也验证 ESM/CJS、预加载和 Kernel 能力调用。

管道兼容不等于默认进程宿主支持 Windows。`executeNativeNode` / `nodeSubprocessCodeRunner` 依赖 POSIX 进程组，仍在 Windows 拒绝执行；相关集成测试显式按平台跳过，另有回归确认拒绝返回 `UNAVAILABLE`。缺少 HTTP 连接处理器的旧版 Bun 另测能力桥拒绝且不启动宿主执行器；传输用例在这种运行时明确跳过。Windows 产品必须通过 `NodeCodeRunnerOptions` 注入拥有进程树回收与权限约束的实际宿主。跳过项不是 Windows 验收通过，POSIX 执行语义仍需在 POSIX 环境运行。

### 文件权限与路径

Windows 的 Node 文件接口不实现 POSIX 的完整 uid/gid/mode/umask 语义。专门验证 0600、0700、可执行位或 umask 的用例仅在 POSIX 运行；编码、字节、符号链接和事务测试在所有平台继续运行，并核对写入前后操作系统实际报告的 mode 相同。非法 mode 的拒绝仍在所有平台测试。Windows ACL 隔离需要产品宿主单独验证。

Windows 不允许用原子 rename 覆盖只读文件。外部程序把事务目标设为只读后，rollback 会失败并保留当下字节与只读状态；调用方明确恢复写权限后可重试。专门的 Windows 回归验证这一行为。库不会为了完成回滚偷偷解除外部设置的只读保护。POSIX 的“回滚后保留外部 chmod”承诺继续按原用例验证。

动态 ESM 导入必须使用 `pathToFileURL(path).href` 或原始 URL 的 `href`，不能把 Windows 绝对路径当模块 URL，也不能把 URL 的 `pathname` 当本机路径。当前安全探针、Node 正则回归与跨进程记忆回归使用这一规则。

文件系统绝对路径的断言使用本平台分隔符；公开的相对路径合同仍使用 `/`。模型模板生成器将 CRLF 统一成 LF，验收比较时必须使用相同规则，继续逐字校验模板内容。

### SQLite 清理

Node 测试的 `t.after` 按登记顺序执行。创建目录时先登记删除、随后才登记关闭连接，会在 Windows 遇到 `EBUSY`。fixture 必须拥有它创建的连接，在同一个清理钩子中先关闭全部连接，再删除独占临时目录；重开和重复 close 的幂等性仍由原验收覆盖。
