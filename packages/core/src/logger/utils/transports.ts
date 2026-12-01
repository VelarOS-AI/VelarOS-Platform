import type { LogTransport } from '../contract/requires.js'
import type {
  CallbackTransportOptions,
  LogRecord,
  MemoryTransport,
  MemoryTransportOptions,
} from '../types/logging.js'

import { LoggerTuning } from './tuning.js'

/** 把宿主回调装配为日志输出端。 */
export function createCallbackTransport(options: CallbackTransportOptions): LogTransport {
  return {
    id: options.id ?? 'callback',
    enabled: options.enabled,
    minLevel: options.minLevel,
    accepts: options.accepts,
    write: options.write,
    flush: options.flush,
    dispose: options.dispose,
  }
}

/** 建立保留有限记录的内存日志输出端。 */
export function createMemoryTransport(options: MemoryTransportOptions = {}): MemoryTransport {
  const records: LogRecord[] = []
  const limit = options.limit ?? LoggerTuning.bufferedLogEntries

  return {
    id: options.id ?? 'memory',
    minLevel: options.minLevel,
    accepts: options.accepts,
    get records(): readonly LogRecord[] {
      return records
    },
    clear(): void {
      records.length = 0
    },
    write(record: LogRecord): void {
      records.push(record)
      if (records.length > limit) {
        records.splice(0, records.length - limit)
      }
    },
  }
}
