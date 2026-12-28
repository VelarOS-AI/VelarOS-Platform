# 仓库脚本

从仓库根目录运行下列命令。工具链版本见 [源码开发说明](../README.zh-CN.md#从源码开发)，实际调用关系以 [根清单](../package.json)、各包的 `package.json` 和 [工作流](../.github/workflows) 为准。

## 开发与交付

| 职责 | 从哪里运行 | 所属目录和执行场景 |
| --- | --- | --- |
| 构建和类型检查 | `bun run build`、`bun run build:incremental`、`bun run typecheck` | [build](build) 按 workspace 依赖构建。类型检查跨包读取 `dist` 声明，首次检出先构建。 |
| 快速、全量和专项检查 | `bun run check`、`bun run check:full`、[专项命令](../docs/gate-coverage-matrix.md) | [quality](quality) 汇总日常检查。CI 的快速门禁有五分钟预算，`check:full` 另含完整测试与门禁。 |
| 模块所有权与包边界 | `bun run check:module-ownership`、[各域门禁](../docs/gate-coverage-matrix.md#domain-gates) | [ownership](ownership) 管模块合同，架构与兼容性门禁由 [core](core)、[kernel](kernel)、[agent](agent)、[model](model)、[capabilities](capabilities) 和 [velaros](velaros) 各自维护。 |
| 生成目录、模型面和提示词 | `bun run generate:package-catalog`、`bun run generate:script`、`bun run generate:act-catalog`、`bun run generate:prompts` | [build](build) 管包目录，[script](script) 管生成的模型面与 Act 目录，[提示词生成器](generate-prompts.ts) 管生成的提示词。对应的 `check:*` 命令校验产物。 |
| Desktop 和 ADE 宿主包 | `bun run check:release-source` | [独立包](../host-runtime/package.json) 使用 `host-runtime@<版本>` 发布，验证打包、隔离安装、宿主行为和 Windows 产品标识。见[消费仓升级](../docs/engineering/platform-consumer-updates.md)。 |
| Feature v2 作者合同 | `bun run generate:feature-contract`、`bun run check:feature-contract` | [生成器](capabilities/feature-contract.mjs) 从公开入口重建 `baselines/features/manifest-v2.mjs` 和 `.d.mts`。在源提交安装依赖后运行，检查时可附 `--against <目录>` 核验消费方副本。 |
| 依赖与浏览器产物 | `bun run check:lockfile-consistency`、`bun run check:dependency-licenses`、`bun run check:dependency-security`、`bun run check:devtools-performance-engine` | [capabilities](capabilities) 管 workspace 锁文件，[quality](quality) 管许可证，[security](security) 管依赖补丁与审计，[browser](browser) 管固定版本的 DevTools 产物。依赖审计需要联网。 |
| 发布与消费者验证 | `bun run release:verify <tag>`、`bun run check:package-pack -- <包目录>`、`bun run check:host-contract-consumer` | [release](release) 管源码身份、隔离打包和消费者验收。发布身份预检需要已推送的正式 tag 和干净工作区。正式发布与手动消费者升级步骤见 [发布流程](../docs/engineering/local-package-release.md) 与 [消费者更新](../docs/engineering/platform-consumer-updates.md)。 |

文档入口变更后运行 `bun run generate:docs-index`。本地用 `bun run check:docs --base HEAD` 定位受影响的设计与验收，参见 [文档治理](../docs/architecture/documentation.md)。

## 评测与基准

| 套件 | 入口与用途 |
| --- | --- |
| Harbor | `bun run test:evaluation` 执行 Harbor 的本地回归。[Harbor 手册](agent/harbor/README.md)列出容器准备、执行、离线测试和费用边界。 |
| 长任务和 Desktop | [长任务手册](agent/long-tasks/README.md)说明 macOS 任务准备、隔离执行、评分和归档。 |
| 协议与机制 A/B | [ScriptAct 验收规范](../docs/engineering/scriptact-acceptance-criteria.md)和[机制对照手册](agent/mechanism-ab/README.md)提供冻结条件与复现步骤。离线验证分别用 `node scripts/agent/protocol-ab/check-cases.mjs` 和 `node --test scripts/agent/mechanism-ab/preflight.test.mjs`。机制预检依赖 POSIX `/bin/sh`，其结算模块也由长任务使用。 |
| 工作模型工具目录 | 构建后运行 `node scripts/agent/benchmark-tool-load.mjs`，使用中英双语、基础及多模块配置，核验操作发现、订单汇总、连续请求缓存键和指令稳定性。输出编码字符数，不请求供应商。 |
| 历史整理时间对照 | 构建后运行 `node scripts/agent/benchmark-history-timing.mjs`，修复并验证同一 CRLF 解析器，对照冷启动、复用、重开、换路由与授权重置后的派发、就绪与封卷。使用固定驱动，不调用供应商。 |
| 任务账本对照 | 构建后运行 `node scripts/agent/benchmark-task-ledger.mjs`，比较冷缓存关闭、影子、自动和热缓存关闭、自动五组固定输入，再对相同前八轮的结束、修复和超窗分叉各跑常规与延后两组，检查原文回读、重开账本与代码面清单。模型答复、估算和用量为固定夹具。追加毫秒数（如 `1809`）可额外回放六组后台响应延迟，缺报用量返回 null。 |
| 多轮任务调度 | 构建宿主包后运行 `node host-runtime/benchmark-task-routing.mjs`。使用 `ARK_API_KEY` 和可选的 `ARK_MODEL` 向方舟派发十一轮合成请求。输出关系判断、指代命中、任务恢复、工具选择、耗时分位数、令牌与缓存统计。默认独立重放每个判断场景，用于验证历史选择和缺失环境复判。实际会话根据首轮、新目标和新文件等事件决定是否前置判断。追加 `--work` 并行测试真实主模型与辅助模型，使用本地 Python、rg 和临时文件核对八轮操作，不安装依赖或执行模型生成的代码。可用 `ARK_MAIN_REASONING=low` 与默认的 `medium` 对比推理档位，不改产品配置。用 `node --test host-runtime/benchmark-task-work.test.mjs` 离线验收并发读取、计量与回读检查。追加 `--work --project` 可运行跨文件筛选、假设、修订和回读的八轮发布任务。只允许读取三个夹具文件和写入一个结果文件。追加 `--long` 在隔离会话并行运行两组各九轮的对账和排期验证，附加 `--baseline` 可对照每轮均前置判断的策略。按最终接纳事件验收纯文本和工具交付，报告计量、耗时和断言结果。两类用例追加 `--review` 可等待每轮真实后台维护，分列前台耗时、简报耗时与用量、上轮核对项计数、交付状态和结果断言。产品不等待这次维护。 |
| 上下文召回基准 | 构建后运行 `node scripts/agent/benchmark-context-recall.mjs`，在临时 SQLite 数据库中比较目录授权与材料召回路径。结果以 JSON 输出到终端，无模型调用。 |

评测任务定义、独立评分器和冻结清单随所属套件维护。实验结果或历史报告应记录对应提交、复现命令和环境，原始运行日志、轨迹和凭据放在已忽略的工作目录。

旧的上下文目录、元数据、投影、查询和存储基准已经退出当前入口。源码保存在 `f1a1eae8` 的 `scripts/agent/benchmark-context-{directories,metadata,projection,queries,storage}.mjs`。例如 `git show f1a1eae8:scripts/agent/benchmark-context-storage.mjs` 可查阅存储基准。历史比较应使用同版本的 runtime 和存储实现。

## 新增与退役

- 新增、改名或退役正式入口时，同步更新调用方和本页。调整门禁时，同时更新[门禁覆盖表](../docs/gate-coverage-matrix.md)。
- 长期手动维护入口在所属说明中给出可直接运行的命令、运行条件、写入范围和验证办法。辅助模块、测试与夹具随调用方维护。
- 一次性迁移、诊断或验证脚本放到 `.velaros-workspace/scripts/<任务>/`，有长期复用或复现需求时再随对应工具或套件入库。
- 清理前核对包命令、工作流、代码导入、动态加载和冻结清单，也查手册、历史报告及已知外部调用。历史实验需要退出现行入口时，在报告里保留可定位到版本的复现方法。

### 宿主发行与消费

`scripts/release/host-build.mjs` 在隔离目录安装打包后的构建工具，并以两个宿主的资源规则验收。`bun run check:release-source` 覆盖宿主包和工程包。单包使用 `host-build@1.2.0` 、`engineering@1.1.0` 或 `host-runtime@1.2.0` 标签。消费端执行 `bun scripts/release/sync-platform-consumer.mjs --consumer <目录> --release-ref <标签>`，支持平台成对标签、三个独立包和 `ui@1.1.33`。追加 `--validate-only` 只校验。工具用 GitHub API 核验标签、归档和摘要，写入清单、锁文件与缓存。随后在消费仓执行冻结安装。

`release/accept-hosts.mjs` 按 `release/host-versions.json` 执行[双宿主候选验收](../docs/engineering/platform-consumer-updates.md)，通过后才可显式晋升。
