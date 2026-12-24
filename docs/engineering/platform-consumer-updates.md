# Platform 消费仓升级

正式归档从 GitHub Releases 获取。核对清单中的 tag、sourceSha、版本、大小、SHA-256 与 SHA-512。组合基础和能力的产品在普通依赖中更新同 tag 的两个官方 URL，再刷新锁文件并执行冻结安装。仅依赖基础的产品只更新基础入口。

用真实安装验证包身份和声明解析。组合产品检查能力与宿主共享同一基础实例，并按产品入口验证受影响的恢复、授权、项目或浏览器路径。需要原生 helper 的产品还应核对它实际打包并启动的资产。源码迁移和原生发行由消费仓负责。

安装与发布的当前边界见 [基础与能力发行](../architecture/unified-platform-release.md) 和 [GitHub 发布](local-package-release.md)。

## Desktop 和 ADE 的公共宿主实现

两个产品独立构建。共用的归档、更新和 Agent 运行时实现维护在 [host-resources](../../scripts/release/host-resources)，通过[同步脚本](../../scripts/release/host-resources.mjs)交付。生成器只写明列的宿主文件和资源清单，按目标目录连接各自的类型合同。两个产品不互相导入，也不要求用户同时安装。

| 职责 | 共享范围 | 由产品决定 |
| --- | --- | --- |
| 官方能力归档 | 资源上限、可移植路径、重复项与链接检查、解包 | 发行物来源、清单、权限、安装指针和卸载语义 |
| 更新下载 | 网络类型探测、断点续传、回执、完整性检查 | 版本、渠道、签名要求、用户网络偏好和安装时机 |
| macOS 核心包 | ZIP 区间提取、校验、按范围重建、整包回退 | 应用目录名、完整包和核心包配对、复用前提 |
| 本地发布源 | 已签名元数据长度与摘要、HEAD 与 GET、单范围响应、暂停和关闭、SSE 重连、下载重试 | 凭据、允许访问的产物、元数据选择和界面状态 |
| Windows 更新 | 任务编号、ZIP 下载与暂存、物理 ASAR 访问、就绪回执、退出控制、目录替换和回滚 | 数据目录归属、Node 种子、待打开文件、重启参数、任务占用与备份回收策略 |
| Agent 执行 | Python 环境隔离、执行前复核安装代次、管道撤销、租约释放 | Desktop 受管会话和授权，ADE 项目与安装指针。终端、调试和语言服务独立选择解释器 |
| Agent 会话 | 模型容量试探、脚本状态和输出、交互确认、正文与思考预览、子任务分页与追踪 | IPC 类型、失败正文保留或撤回、整次运行的用量追补 |

从 Platform 仓执行以下命令。写入前检查两个工作区的差异，避免覆盖正在修改的快照。两个环境变量指向各自仓库根目录。

```sh
node scripts/release/host-resources.mjs --write "$DESKTOP_ROOT" "$ADE_ROOT"
node scripts/release/host-resources.mjs --check "$DESKTOP_ROOT" "$ADE_ROOT"
bun run check:release-source
```

`--check` 只读，比较实际宿主与当前 Platform 源码。`check:release-source` 在临时目录测试生成器和差异检测，不要求检出宿主。发布前另在两端执行类型检查、官方归档安装、错误摘要、暂停续传和本地组装回归。宿主提交记录同步所用的 Platform 提交。旧产品仍使用各自已提交的实现。

### 验证与回退

两个宿主的 `resources/host-runtime.json` 记录同一份源文件摘要 `revision` 和每个本地文件的 SHA-256。用 `revision` 核对两端是否使用同一批源文件。路径、类型导入和 Windows 产品标识会随宿主改变，单个产物摘要可以不同。宿主各自的 `HostRuntime.test.ts` 在未检出 Platform 时也能发现本地快照被单独修改，并复测元数据、Range、旧连接取消和 Python 管道授权。清单用于检查源码同步，发布签名仍由产品负责。

Windows 任务的 `jobId` 同时命名辅助目录、工作目录和就绪回执。控制文件和完成回执必须匹配这一任务。仅清理已确认退出的任务，回滚失败保留备份。验证安装、取消、篡改、回滚和重启时保留数据。从较早版本回退开发改动时，使用对应宿主提交中的整套快照、适配代码和清单。已发布的产品不随 Platform 主干变化。
