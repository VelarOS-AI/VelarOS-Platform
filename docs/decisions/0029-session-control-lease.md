# ADR 0029 — 已有会话的存储控制 lease

## 决策

空闲会话的持久笔记、目标和只读追踪通过 `openSessionControl` 访问。控制 lease 只持有存储，复用笔记、目标和追踪实现，接受宿主已核验的执行身份及授权范围。Node 装配的身份可用 `resolveNodeRuntimeBinding` 计算。每次控制核对原绑定，目标操作沿用版本检查；更改目标状态不会启动模型。

不存在的会话返回空页、空目录或 null，读取特定对象时报告不存在。损坏绑定、跨根追踪和授权变化显式拒绝。close 停止接纳并等待已受理操作，之后释放注入连接。活动 Runtime 与空闲控制不共享待关闭的同一连接。

## 取舍与验证

空闲控制无需重新建立模型、执行器或能力实例。产品仍负责成员授权与连接生命周期，恢复真实执行时重新核对完整装配。公开合同、SQLite 生命周期与审计范围见 [Runtime README](../../packages/velaros/act/runtime/README.md) 和 [Runtime 不变量](../../packages/velaros/act/runtime/invariants.md)。
