# Platform 消费仓升级

正式归档从 GitHub Releases 获取。核对清单中的 tag、sourceSha、版本、大小、SHA-256 与 SHA-512。组合基础和能力的产品在普通依赖中更新同 tag 的两个官方 URL，再刷新锁文件并执行冻结安装。仅依赖基础的产品只更新基础入口。

用真实安装验证包身份和声明解析。组合产品检查能力与宿主共享同一基础实例，并按产品入口验证受影响的恢复、授权、项目或浏览器路径。需要原生 helper 的产品还应核对它实际打包并启动的资产。源码迁移和原生发行由消费仓负责。

安装与发布的当前边界见 [基础与能力发行](../architecture/unified-platform-release.md) 和 [GitHub 发布](local-package-release.md)。

## Desktop 和 ADE 的公共宿主实现

两个产品独立构建。共用的归档和更新实现维护在 [host-resources](../../scripts/release/host-resources)，通过[同步脚本](../../scripts/release/host-resources.mjs)交付。它只生成七个带来源标记的宿主文件，按目标目录改写相对导入。两个产品不互相导入，也不要求用户同时安装。

| 职责 | 共享范围 | 由产品决定 |
| --- | --- | --- |
| 官方能力归档 | 资源上限、可移植路径、重复项与链接检查、解包 | 发行物来源、清单、权限、安装指针和卸载语义 |
| 更新下载 | 网络类型探测、断点续传、回执、完整性检查 | 版本、渠道、签名要求、用户网络偏好和安装时机 |
| macOS 核心包 | ZIP 区间提取、校验、按范围重建、整包回退 | 应用目录名、完整包和核心包配对、复用前提 |

从 Platform 仓执行以下命令。写入前检查两个工作区的差异，避免覆盖正在修改的快照。两个环境变量指向各自仓库根目录。

```sh
node scripts/release/host-resources.mjs --write "$DESKTOP_ROOT" "$ADE_ROOT"
node scripts/release/host-resources.mjs --check "$DESKTOP_ROOT" "$ADE_ROOT"
bun run check:release-source
```

`--check` 只读，比较实际宿主与当前 Platform 源码。`check:release-source` 在临时目录测试生成器和差异检测，不要求检出宿主。发布前另在两端执行类型检查、官方归档安装、错误摘要、暂停续传和本地组装回归。宿主提交记录同步所用的 Platform 提交。旧产品仍使用各自已提交的实现。

### 后续合并顺序

1. 从两端的 `ReleaseFeedServer` 和 `ReleaseUpdateEvents` 提取已验证元数据的 HTTP 响应、单范围请求和事件流重连。先共用 HEAD 与 GET 长度一致、错误范围、切换渠道和关闭时取消在途请求的测试。保留产品自己的介质选择回调。
2. Windows 更新助手先统一任务和回执的数据格式及状态转换。在两端分别验证保留数据目录、安装失败回滚、更新期间打开文件、延迟重启。安装目录所有权、启动参数、签名和卸载规则保留在产品适配层。
3. 运行时只下沉跨产品行为。优先整理安装代次、撤销、解释器解析和错误回执。Desktop 的受管会话与 ADE 的项目工作区保留各自的授权逻辑。终端、调试和语言服务可以使用项目配置的 Python，不能因移除 Agent 的解释器而被禁用。

若两个宿主需要独立升级这组实现，将源码和构建脚本一起交付为可固定版本的宿主包。先验证两个宿主的原生依赖、打包路径和回滚，再删除快照与生成器。不要把 Electron 或更新器依赖带入服务端和模型执行包。
