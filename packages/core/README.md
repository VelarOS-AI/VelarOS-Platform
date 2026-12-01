# @velaros-ai/core

VelarOS 各包与宿主共用的底层原语，包括错误、断言、结果和通用数据操作。

## 用法

```ts
import { isPresent, Result } from '@velaros-ai/core'
import { AppError, createAbortError } from '@velaros-ai/core/error'
import { createKeyedSerialQueue } from '@velaros-ai/core/utils/KeyedSerialQueue'

// 产品代码里的错都从 AppError 造：错误码加一句话，不直接 new Error（check:error-construction 核对）
export function readPort(value: unknown): number {
  const port = Number(value)
  if (!isPresent(value) || !Number.isInteger(port)) throw new AppError('VALIDATION', `端口不合法：${String(value)}`)
  return port
}

// 调用方要读的字段挂在错误顶层：catch 里直接读 error.currentRevision
export function assertRevision(expected: number, current: number): void {
  if (expected !== current)
    throw AppError.withFields('CONFLICT', '设置已被别处改过，重新读取后再改', { currentRevision: current })
}

// catch 到的未知值：已经是 AppError 的原样返回，别的包成这个码，原错误挂在 cause
export async function loadPort(fetchSetting: () => Promise<unknown>): Promise<number> {
  try {
    return readPort(await fetchSetting())
  } catch (error) {
    throw AppError.from(error, 'NETWORK')
  }
}

// 取消的原因用标准 AbortError（error.name === 'AbortError'）
const controller = new AbortController()
export const close = (): void => controller.abort(createAbortError('窗口已关闭'))

// 同一个资源上的操作按到达顺序串行，不同资源互不等待
const writes = createKeyedSerialQueue()

// 跨进程边界用 Result，不让异常穿透；收到后 match 或 unwrap 还原成 AppError
const saved = await Result.wrap(() => writes.run('settings', async () => readPort('8080')))
Result.match(saved, {
  ok: (port) => console.info(`端口已保存：${port}`),
  fail: (error) => console.warn(`${error.code}：${error.message}`),
})
```

## 入口

| 入口 | 运行环境 | 内容 |
| --- | --- | --- |
| `@velaros-ai/core` | 任何进程 | 类型守卫、断言、`AppError`、`Result`，以及数组、字符串、数字、空值、稳定 JSON、行 diff 这些高频小工具 |
| `@velaros-ai/core/assert` | 任何进程 | `assertInvariant`、`assertPresent`、`required` |
| `@velaros-ai/core/error` | 任何进程 | `AppError`、`createAbortError`、`createTimeoutError` |
| `@velaros-ai/core/result` | 任何进程 | `Result` |
| `@velaros-ai/core/utils/ExclusiveSqliteLock` | SQLite 驱动宿主 | 独立 SQLite 连接上的进程互斥 |
| `@velaros-ai/core/utils/FilePersistence` | Node | 原子文件写入与独占创建 |
| `@velaros-ai/core/utils/FileSecretBox` | Node | 本地文件密钥与加密 |
| `@velaros-ai/core/utils/KeyedSerialQueue` | 任何进程 | 按资源键串行执行 |
| `@velaros-ai/core/utils/RealPath` | Node | 文件系统真实路径解析 |
| `@velaros-ai/core/utils/TimerScope` | 任何进程 | 计时任务、取消与超时 |
| `@velaros-ai/core/utils/array` | 任何进程 | 数组原语 |
| `@velaros-ai/core/utils/errors` | 任何进程 | 读取系统错误码 |
| `@velaros-ai/core/utils/fetchWithTimeout` | Fetch 环境 | 含响应读取的请求超时 |
| `@velaros-ai/core/utils/json` | 任何进程 | 稳定与格式化 JSON |
| `@velaros-ai/core/utils/mapDefined` | 任何进程 | 映射已定义的值 |
| `@velaros-ai/core/utils/nullish` | 任何进程 | 统一空值表示 |
| `@velaros-ai/core/utils/number` | 任何进程 | 数值边界 |
| `@velaros-ai/core/utils/optionalWhen` | 任何进程 | 按条件选择值 |
| `@velaros-ai/core/utils/shortReferenceId` | 任何进程 | 短引用分配 |
| `@velaros-ai/core/utils/string` | 任何进程 | 字符串与截断原语 |
| `@velaros-ai/core/utils/textDiff` | 任何进程 | 行差异 |
| `@velaros-ai/core/utils/unknownJsonRecord` | 任何进程 | 读取未知 JSON 字段 |
| [`@velaros-ai/core/logger`](src/logger/README.md) | 任何进程 | 分域日志与输出端，另有 Node 文件日志入口 `/node` |
| [`@velaros-ai/core/platform`](src/platform/README.md) | 任何进程 | 跨平台约定：路径文本、shell 与进程命令规格、应用数据目录；另有 `/contracts`，以及只给 Node 的 `/shared-resources` |
| `@velaros-ai/core/process` | Node | `nodeProcessControl` 提供子进程退出确认、进程树信号与有界短命令 |
| [`@velaros-ai/core/text-files`](src/text-files/README.md) | Node | 磁盘文本的无损读写：认编码、严格解码、按原编码写回、原子替换、有界读与流式读；另有 `/contracts` |
| [`@velaros-ai/core/path-rules`](src/path-rules/README.md) | Node | glob 匹配、.gitignore 判定、遍历时的忽略策略；另有 `/contracts` |

## 约定

- 产品代码不直接构造原生 `Error`：一般错误 `new AppError(code, message)`，要挂字段用 `AppError.withFields(code, message, fields)`，包 catch 到的未知值用 `AppError.from`，取消与超时用 `createAbortError`、`createTimeoutError`；`check:error-construction` 按语法树核对，测试与 spec 不算。
- `code` 是开放字符串：`ErrorCode` 列出通用码（`VALIDATION`、`NOT_FOUND`、`CONFLICT`、`CANCELLED`、`LIMIT` 等），领域码写在各包自己的常量表里；判断失败看 `code`，不看文字。
- 错误过 IPC 只带 `code`、`message`、`context`（`toJSON` / `AppError.fromJSON`，`Result` 就是这么传的）；`withFields` 挂的字段和 `cause` 过不去，要过边界的细节放进 `context`。
- `AppError.from` 按名称把标准 `AbortError`、`TimeoutError` 分别归为 `CANCELLED`、`TIMEOUT`。传给 `Result` 后接收端可按这两个错误码分支。
- `waitWithSignal(work, signal)` 以信号原因为由结束已开始工作的等待，底层资源由调用方管理。`sha256Hex(text)` 在 Web Crypto 环境下返回 UTF-8 文本的完整 SHA-256 小写十六进制摘要。
- `new SystemProxyTransport(getSession)` 使用宿主的系统网络会话发送 HTTP 请求，也能按目标 URL 为子进程准备代理环境。见[系统代理接入与故障记录](../../docs/engineering/system-proxy.md)。
- `writeFileAtomically(path, content, { signal })` 在原子改名前检查取消。已经成功改名的写入照常完成。
- `nodeProcessControl.signalTree` 的成功回执表示信号已发出。`hasExited` 通过退出码或终止信号确认子进程已经退出。
- `nodeProcessControl.probePid` 区分进程存在、不存在、权限不足和其他错误。锁和租约是否可回收由调用方决定。
- `readBoundedBytes(source, maxBytes, options)` 按收到的实际字节数限制 Web 流或异步可迭代来源，超限或取消时发起关闭。
- `fileMetadataToken(stats)` 由文件身份、大小、权限和纳秒时间戳生成内存缓存键，适用于判断何时重新读取文件。
- 只收无领域语义、至少被两个不相邻领域复用的原语，`check:core-semantic-vocabulary` 拦领域词回流；有领域语义的放回拥有它的包。
