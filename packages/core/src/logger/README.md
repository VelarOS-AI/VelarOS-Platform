# @velaros-ai/core/logger

面向 VelarOS 宿主和各包的共享日志。支持分域记录、输出端配置和 Node 文件日志。

## 用法

```ts
import { createMemoryTransport, Log } from '@velaros-ai/core/logger'

const transport = createMemoryTransport({ id: 'settings' })
Log.addTransport(transport)
Log.tag('Settings').info('设置已保存')
await Log.flush()
Log.removeTransport(transport.id)
```

## 入口

| 入口 | 运行环境 | 内容 |
| --- | --- | --- |
| `@velaros-ai/core/logger` | 任何进程 | 分域日志、日志运行时、回调与内存输出端 |
| `@velaros-ai/core/logger/node` | Node | 按记录日期写入的有序 JSONL 文件输出端 |

## 约定

- 日常日志隔离各输出端的同步和异步故障。显式刷新或关闭会等待已接受的写入，并汇报输出端失败。
- 日志错误继承 Core 的 `AppError`，保留错误码与原因。
