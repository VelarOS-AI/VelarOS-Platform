# @velaros-ai/core/platform

跨平台约定：路径文本怎么比、shell 命令怎么拼、进程怎么查怎么停、文件与应用怎么打开，以及 VelarOS 产品家族共用的数据目录。只算文本、命令规格与路径，不读写磁盘、不起进程；给产品壳与各能力包用，拿到规格自己去执行。

## 用法

```ts
import { spawn } from 'node:child_process'

import { createPlatform, currentPlatform } from '@velaros-ai/core/platform'
import { velarosSharedResources } from '@velaros-ai/core/platform/shared-resources'

// 按当前进程回答：拿到能直接 spawn 的规格，用默认 shell 跑一段命令
const spec = currentPlatform.getShellCommandSpec('git status --short')
spawn(spec.file, spec.args, { windowsVerbatimArguments: spec.windowsVerbatimArguments })

// 按指定的平台与环境变量回答，在一台机器上算出另一个平台的结果
const windows = createPlatform({ platform: 'win32', env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' } })
windows.buildExecutableCandidates('git') // ['git', 'git.EXE', 'git.CMD']
windows.relativePathTextInside('c:\\WORK\\app\\src\\a.ts', 'C:/work/app') // 'src/a.ts'

// 路径包含判断只算字符串，符号链接要先解开再问
createPlatform({ platform: 'linux' }).isPathTextInside('/work/app/../secret', '/work/app') // false

// 产品家族共享目录（只给 Node）：只算路径，不建目录
const resourcesRoot = velarosSharedResources.resourcesRoot()
```

## 入口

| 入口 | 运行环境 | 内容 |
| --- | --- | --- |
| `@velaros-ai/core/platform` | 任何进程 | 兼容层 `currentPlatform`、`createPlatform` 与它的选项 |
| `@velaros-ai/core/platform/contracts` | 任何进程 | 环境变量表 `PlatformEnvironmentVariables`，平台名、shell 种类、命令规格这些数据 |
| `@velaros-ai/core/platform/shared-resources` | Node | 产品家族共享目录 `velarosSharedResources`：数据根、资源目录、账号目录 |

## 约定

- `currentPlatform.describeNativeCommand(spec)` 把文件名和每个 argv 参数分别显示成 JSON 字面量，供审批和日志展示。

- 兼容层只按构造时给的平台与环境变量回答，缺省取当前进程；没有 `process` 的渲染进程里按 `linux`、空环境回答，要准就显式传 `platform`。
- CMD 下带换行、NUL 或 `%` 的参数，`quoteShellArg` 抛 `VALIDATION`，要改用原生 file + argv 执行；本平台没有的命令规格（非 Windows 要 taskkill、未知平台要系统指标）返回 `null`，不猜。
- Windows 的文件/网址关联和应用打开经系统 Windows PowerShell 的隐藏、无 profile 进程调用图形 shell（`ProcessStartInfo.UseShellExecute`），数据以 UTF-16LE/Base64 传输；不经 CMD 解析，保留应用参数的空串、引号、反斜线及目标先于参数的顺序。Windows PowerShell 必须可用且获宿主允许；启动失败直接交给调用方，不绕执行策略或回落 CMD。NUL 不是合法的原生参数，构造规格时拒绝。
- 路径包含判断折叠 `.` 与 `..` 不越过根，win32 认两种分隔符、其他平台只认 `/`，大小写缺省按平台惯例（Windows、macOS 不区分）；不是完整绝对路径一律判不在里面。
- `VELAROS_SHELL_PATH` 和 `VELAROS_GIT_BASH` 决定 Windows 默认 shell。`VELAROS_SHARED_DATA_ROOT` 用目标平台的完整绝对路径覆盖共享数据根，相对路径抛 `VALIDATION`。资源与账号目录按目标平台的路径规则接在根下的 `shared/resources`、`shared/account/v1`。
