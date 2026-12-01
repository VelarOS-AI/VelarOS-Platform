import { expect, test } from 'bun:test'

import { AppError } from '../src/error.js'
import { readBoundedBytes } from '../src/index.js'

test('reads through the exact limit and releases the reader after EOF', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2))
      controller.enqueue(Uint8Array.of(3))
      controller.close()
    },
  })

  expect(await readBoundedBytes(stream, 3)).toEqual(Uint8Array.of(1, 2, 3))
  expect(stream.locked).toBe(false)
})

test('INV-4 reports the first actual overflow even if cancellation rejects', async () => {
  const failure = new AppError('VALIDATION', 'too many bytes')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2))
      controller.enqueue(Uint8Array.of(3, 4))
    },
    cancel() {
      return Promise.reject('failed to cancel')
    },
  })

  await expect(
    readBoundedBytes(stream, 3, {
      limitError(receivedBytes) {
        expect(receivedBytes).toBe(4)
        return failure
      },
    })
  ).rejects.toBe(failure)
  expect(stream.locked).toBe(false)
})

test('INV-4 aborts a pending read even if the source stays busy cancelling', async () => {
  const pulled = Promise.withResolvers<void>()
  const canceled = Promise.withResolvers<unknown>()
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      pulled.resolve()
    },
    cancel(reason: unknown) {
      canceled.resolve(reason)
      return new Promise<void>(() => {})
    },
  })
  const controller = new AbortController()
  const pending = readBoundedBytes(stream, 4, { signal: controller.signal })
  await pulled.promise
  const reason = new AppError('CANCELLED', 'stop reading')
  controller.abort(reason)

  await expect(pending).rejects.toBe(reason)
  expect(await canceled.promise).toBe(reason)
  expect(stream.locked).toBe(false)
})

test('closes an async iterable at the byte limit', async () => {
  let closed = false
  const source = (async function* () {
    try {
      yield Uint8Array.of(1, 2)
      yield Uint8Array.of(3)
    } finally {
      closed = true
    }
  })()

  await expect(readBoundedBytes(source, 1)).rejects.toMatchObject({ code: 'LIMIT', size: 2 })
  expect(closed).toBe(true)
})

test('preserves bytes when a producer reuses its buffer for the next chunk', async () => {
  const source = (async function* () {
    const chunk = Uint8Array.of(1, 2)
    yield chunk
    chunk.set([3, 4])
    yield chunk
  })()

  expect(await readBoundedBytes(source, 5)).toEqual(Uint8Array.of(1, 2, 3, 4))
})
