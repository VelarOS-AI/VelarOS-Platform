# Core、存储与长期记忆

## Core

Core 提供共享错误、结果、取消、文件和并发原语。进程、存储和适配器复用这些行为，公开能力仍由各自模块决定。对取消后的提交、清理和返回顺序有影响的原语变更，应同时核对下游调用方。见 [Core 不变量](../../packages/core/spec/invariants.md)。

## Core Logger

Logger 将结构化事件送往宿主选择的输出端，级别与范围过滤在输出前收敛。日志不能改变主链结果，宿主决定输出位置和留存。优化时按开启与关闭过滤的真实事件流分别比较分配与吞吐，并核对 [Logger 不变量](../../packages/core/src/logger/spec/invariants.md)。

## Core Platform

Platform 将平台标识和显式环境投影为路径、shell 和命令规格。纯合同可在渲染进程使用。Node 的共享资源端口负责本机 I/O，系统代理从宿主会话获得网络能力。[共享资源](shared-resources.md) · [系统代理](../engineering/system-proxy.md) · [Platform 不变量](../../packages/core/src/platform/spec/invariants.md)

跨平台路径规则可以在一台机器上验证，执行、权限和原子写仍要在实际操作系统上验证。

## Core Text Files

Text Files 管理文本编码、BOM、换行与有界读取，写入以原字节和显式编码为准，不能把无法严格解码的文件静默当 UTF-8。近期优化了 UTF-8 检测，改变扫描或写入策略时应覆盖编码边界、原文件内容与写入失败后的状态。见 [Text Files 不变量](../../packages/core/src/text-files/spec/invariants.md)。

## Core Path Rules

Path Rules 集中处理 glob 与 gitignore 匹配，让目录遍历、查询和筛选共享规则。匹配结果只参与选取候选，实际授权和真实路径校验由领域处理。扩展路径规则时先验证分隔符、忽略规则优先级和目录剪枝。见 [Path Rules 不变量](../../packages/core/src/path-rules/spec/invariants.md)。

## Memory

自动约定仅允许本地 project 作用域。按主题和技术栈确定稳定 ID。例如 Bun 与 pnpm 竞争 JS 包管理器，uv 属于 Python，端到端测试与单元测试独立，来源摘要和原版本在条目锁内持久化。新增和更正都在锁内复核来源、预留和正文版本。只允许替换仍归自动流程所有的同主题约定，保存上版摘要。每次预留绑定来源、正文版本、原句摘要和唯一尝试号。预留期间旧值停止召回。助手放弃为 `skipped`，用户取消或撤权为 `cancelled`，模型解析、协议、请求失败或超时为 `failed`。只有失败允许同来源重新提交，无后台自动重放。中断后超过 30 秒的预留按失败读取。任何未采用的更正均不恢复旧值。独立原句明确撤回时在锁内核对已保存值或提议值的摘要，手工编辑、删除及后续提交优先。自动值自保存起 180 天过期。显式召回和主题预取都过滤停用条目，管理接口提供状态。显式编辑优先，删除留下时间和来源摘要，阻止迟到的旧任务和同来源重放。删除后新的独立声明可重新预留。按主题和技术栈预取最多探查八个键，交付至多两个有效条目并带上版本，不扫描记忆目录。远端个人记忆继续通过显式操作按供应商回执报告结果。

Memory 按实际调用授权的 scope 管理长期记忆，Runtime 决定是否装配以及如何把它投影给模型。文件适配器原子发布记录，近来的作用域摘要优化减少重复处理。共享磁盘目录不扩大一个会话可见的范围。验证见 [Memory 不变量](../../packages/velaros/memory/spec/invariants.md) 和 [自管理空间](act-system-space.md)。

继续优化时用冷启动、跨进程重读、竞争写入和授权回收验证持久化行为。大范围读取的效果用真实条目规模测量。
