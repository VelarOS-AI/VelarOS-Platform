# Platform 消费仓升级

正式归档从 GitHub Releases 获取。核对清单中的 tag、sourceSha、版本、大小、SHA-256 与 SHA-512。组合基础和能力的产品在普通依赖中更新同 tag 的两个官方 URL，再刷新锁文件并执行冻结安装。仅依赖基础的产品只更新基础入口。

用真实安装验证包身份和声明解析。组合产品检查能力与宿主共享同一基础实例，并按产品入口验证受影响的恢复、授权、项目或浏览器路径。需要原生 helper 的产品还应核对它实际打包并启动的资产。源码迁移和原生发行由消费仓负责。

安装与发布的当前边界见 [基础与能力发行](../architecture/unified-platform-release.md) 和 [GitHub 发布](local-package-release.md)。
