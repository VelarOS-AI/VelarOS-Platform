# 项目、进程与演练

Project 管理受版本约束的工作区变更，Execution 管理真实进程和终态，Sandbox 负责隔离演练。宿主按产品资源范围装配。

## Execution

Execution 将前台、后台和终端请求归到真实进程 owner，保留输出、退出状态和清理事实。常规前台等待可以在期限内交回 `unknown`，后台继续跟踪同一个 owner。严格前台 `waitForClose` 等到真实排空才允许调用方回收临时资源。迟到 close 更新当前事实，原回执保持原样。命令审批与操作系统约束各自拥有独立证据。[Execution 不变量](../../packages/velaros/execution/spec/invariants.md) · [前台排空测试](../../packages/velaros/execution/test/local/foreground-drain.test.ts) · [运行保障](runtime-assurance.md)

输出捕获按有界缓冲和流解码交付。优化时同时比较长输出、分块编码和取消后的最后一段输出。Windows 的进程树回收需要验证真实原生 helper，POSIX 域的进程组测试不能覆盖 Windows 的行为。

宿主 npm 客户端按调用方策略安装和恢复依赖。普通工作区默认允许版本提示，Skill 开启 engineStrict，避免发布不兼容的依赖树。锁文件、工作区边界和生命周期脚本授权沿用原有约束。

## Sandbox

Sandbox 为演练准备隔离镜像并生成可比较的结果，预演成功仅说明演练环境中的效果。镜像预览可以复用未变化的文件版本，正式写入仍需重新核对项目授权和基线。[Sandbox 不变量](../../packages/velaros/sandbox/spec/invariants.md)

Linux 和 macOS 的演练分别使用 bubblewrap 和 Seatbelt。Windows 由 Execution 提供 AppContainer 后端，按实际镜像根绑定 AppContainer 配置，由原生进程宿主的 Job 跟踪进程树。可写范围为镜像与其临时目录，网络单独选择。准备或受管启动失败时拒绝执行，关闭先等待进程收束，再撤销约束资源。

Windows 后端随包发布 x64 和 ARM64 原生宿主。演练默认使用 CMD，可将 Node 和 npm 准备在隔离临时区。Windows 的 AppContainer 会继续检查链接目标的访问权限。构建依赖位于忽略目录时，用 `ignored: 'copy'` 将依赖复制进镜像。验收用项目的 npm 构建检查子进程、镜像内写入、镜像外写入拒绝、显式应用和清理。[Sandbox 的实际后端测试](../../packages/velaros/sandbox/spec/acceptance.test.ts)

## Project

Project 在当前工作区身份和版本内提供路径读写、全文及语义查询和文件事务。文本或语义选区绑定到原始字节和真实位置。批量变更先核对授权、资料完整性、位置和版本，再按文件应用。冲突、阻止提交、已应用与未知效果必须保留各自状态。事务回执和恢复路径允许提交后查询及撤回。[Project 不变量](../../packages/velaros/project/spec/invariants.md) · [事务恢复](../../packages/velaros/project/impl/transactions/TransactionRecovery.ts)

语言服务用文件元数据发现变化，再按实际版本刷新。事务状态减少重复序列化，查询和证据读取复用本轮已取结果。下一步优先验证大量选区、外部并发写入、崩溃重开，以及只读文件导致的回滚失败。Windows 文件权限恢复由宿主和文件系统共同决定。
