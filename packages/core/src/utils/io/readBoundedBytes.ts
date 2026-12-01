import { AppError } from '@velaros-ai/core/error'
import { Log } from '@velaros-ai/core/logger'

import type { ReadBoundedBytesOptions } from '../../types/streams.js'

import { waitWithSignal } from './waitWithSignal.js'

const log = Log.tag('BoundedByteRead')

/** 为 Web 流和异步迭代器提供同一套分块读取与提前关闭操作。 */
function openByteSource(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>) {
  if ('getReader' in source) {
    const reader = source.getReader()
    return {
      read: () => reader.read(),
      async close(completed: boolean, reason: unknown) {
        const cancellation = completed ? undefined : reader.cancel(reason)
        reader.releaseLock()
        await cancellation
      },
    }
  }

  const iterator = source[Symbol.asyncIterator]()
  return {
    read: () => iterator.next(),
    async close(completed: boolean) {
      if (!completed) await iterator.return?.()
    },
  }
}

/** 按实际收到的字节数设上限；超限或取消时关闭来源，并保留原始失败原因。 */
export async function readBoundedBytes(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  maxBytes: number,
  { signal, limitError }: ReadBoundedBytesOptions = {}
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new AppError('VALIDATION', '字节上限必须是非负安全整数。')

  const input = openByteSource(source)
  let bytes = new Uint8Array()
  let size = 0
  let completed = false
  try {
    signal?.throwIfAborted()
    for (;;) {
      const read = input.read()
      const { done, value } = await (signal
        ? waitWithSignal<Awaited<typeof read>>(read, signal)
        : read)
      signal?.throwIfAborted()
      if (done) {
        completed = true
        break
      }
      const received = size + value.byteLength
      if (received > maxBytes)
        throw (
          limitError?.(received) ??
          AppError.withFields('LIMIT', '字节流超过大小限制。', { size: received })
        )
      if (received > bytes.byteLength) {
        const expanded = new Uint8Array(
          Math.min(maxBytes, Math.max(received, bytes.byteLength * 2))
        )
        expanded.set(bytes)
        bytes = expanded
      }
      bytes.set(value, size)
      size = received
    }
  } finally {
    // 来源的取消回调可能继续异步执行；读取的调用方可以及时拿到结果。
    void input.close(completed, signal?.reason).catch((error: unknown) => {
      log.debug('字节流关闭失败', { error })
    })
  }

  return bytes.subarray(0, size)
}
