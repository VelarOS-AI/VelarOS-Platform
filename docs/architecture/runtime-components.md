# Runtime 的组成模块

从 [运行主链](platform-runtime.md) 查看一次运行的装配与交接。以下章节对应各组件各自持有的状态和验收。

## Agent

Agent 管理输入接纳、回合、持久运行、交互、预算与子任务调度。模型协议、上下文准备和执行通过注入端口进入。这样同一个运行循环可以接受两种 ScriptAct 传输，重启时按持久事实处理终态和未完成工作。运行与子记录查找优先使用索引，避免从首条历史开始扫描。修改事件或状态迁移时，先核对 [Agent 验收](../../packages/agent/spec/invariants.md)。测试仍需覆盖驱动中断与用户输入同时到达、部分回执与请求结算的顺序。

## Model

Model 编译最终出线的请求，并在驱动内适配供应商流、原生工具、推理和缓存。服务商元数据描述协议与参考能力。可用型号由 [ProviderModelCatalogService](../../packages/model/src/impl/providers/ProviderModelCatalogService.ts) 在当前服务商、端点与凭据下查询，也允许宿主保留用户明确输入的型号。查询切换与失败需要交给调用方，静态参考规格不能作为账户可用清单。缓存按鉴权范围隔离，配置与运行态属于各 Runtime 实例。错误正文有独立读取上限，超限或无法确认的诊断保持未知，取消继续传播到读取。

[Model 验收](../../packages/model/spec/invariants.md)覆盖明确型号选择、动态目录、请求实际用量与流终端。模型适配器按协议启用自动缓存并规范出线字段。对明确拒绝自动缓存字段的兼容服务，当前连接去掉该字段重试；消息、工具与用量合同按本次实际请求核对。参见 [Workbench 缓存命中回退](../engineering/model-cache-regression-20261202.md)。

## Kernel

宿主显式提供模块定义。进程内部使用 `createKernel()` 注册模块，可选本机守护进程通过 `bootKernelDaemon({ modules })` 装配。守护进程和客户端使用同一版 wire 协议，v3 提供能力发现、会话、调用和事件。通过 [ADR 0030](../decisions/0030-retire-mod-distribution.md) 查看协议升级与旧安装数据的处理。

Kernel 将注册的模块绑定、参数、操作模式和授权统一为可追踪调用。宿主拥有实际资源与策略。每次调用以当前真实绑定为准，inspect 用于读取装配事实。本机 RPC 接收方增量收集跨块帧，收到分隔符后才组装完整消息；单帧预算同时约束半帧与完整帧。未知副作用保持未知，调用方依据回执与领域事实恢复。入口与边界见[运行保障](runtime-assurance.md)，验证见 [Kernel 不变量](../../packages/kernel/spec/invariants.md)。新 schema 或协议语义应放在可回放的兼容检查中，跨进程事务由领域自己的锁和版本提供。

## Context

Context 保存输入、证据对象、任务与状态投影，并把 SQLite 作为可注入存储的本地实现。正文对象按会话和内容标识保存，SQLite 适配器将正文分块、压缩和去重，按原位置重组并核对完整性。单块读取直接返回解压结果，避免再拼接一份。SQLite 追加会话事件时，签发引用、保存正文和推进记录目录版本共用一次事务。其他适配器可以实现相同的可选入口，基础存储操作仍适用于分开写入的适配器。[存储适配规范](storage.md) · [Context 不变量](../../packages/context/spec/invariants.md)

任务与领域效果保持各自的所有权。上下文投影、调用日志和外部系统缺少跨库原子边界，恢复以真实版本和回执为准。继续优化存储时，分别测完整正文读取、分块共享和重启后的召回兼容性。见[存储适配规范](storage.md)。

## Script

Script 拥有程序验证、版本发布、模块声明切片和受管执行。Runtime 接纳一条程序后，Script 固定提交身份、源码及授权，以便重试时区分已有回执和新的执行。标准 Node 环境可运行普通库，注入的能力仍须通过绑定的 Kernel 桥。脚本增量修改按版本原子发布。[增量修改](script-incremental-edit.md) · [Script 不变量](../../packages/script/spec/invariants.md)

本地传输、进程树控制和资源授权依赖实际宿主。新增宿主后端时要分别验证进程终态、命名管道或 Unix socket 清理，以及请求取消后的权限和实际效果。

## Act Agents

Act Agents 将业务子任务与模型请求的交互挂到父任务。业务子任务继承父会话的有效权限和推理深度，再按实际授权投影，宿主装配任务所需的资源。计量、取消和关闭沿父子所有权传播。验收见 [Act Agents 不变量](../../packages/velaros/act/agents/spec/invariants.md)。后续扩展子任务种类时，重点验证同类并发任务的会话归属、父取消和迟到资源释放。

## Act Bridge

Act Bridge 把外部模型驱动接到 ScriptAct。请求有独立租约，网关信封校验身份、大小和形状；供应商完整结束后才受理原文，取消后的迟到回复不得复用。驱动统一编码历史与附件顺序，再向宿主交付。[接入链路](browser-scriptact-bridge.md) · [Act Bridge 不变量](../../packages/velaros/act/bridge/spec/invariants.md)

外部宿主持有实际接口和取消资源。下一步性能验证应覆盖含图长历史、顺序保持和取消竞态，按真实请求与回执核对。
