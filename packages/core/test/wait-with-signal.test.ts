import { expect, test } from 'bun:test'

import { AppError, createAbortError } from '../src/error.js'
import { waitWithSignal } from '../src/index.js'

test('work settles normally while the signal is active', async () => {
  const { signal } = new AbortController()
  const failure = new AppError('UNAVAILABLE', 'host failed')
  await expect(waitWithSignal(Promise.resolve(7), signal)).resolves.toBe(7)
  await expect(waitWithSignal(Promise.reject(failure), signal)).rejects.toBe(failure)
})

test('an already-aborted signal wins over settled work', async () => {
  const reason = createAbortError('stopped')
  const signal = AbortSignal.abort(reason)
  await expect(waitWithSignal(Promise.resolve(7), signal)).rejects.toBe(reason)
  await expect(waitWithSignal(Promise.reject('host failed'), signal)).rejects.toBe(reason)
})

test('a late rejection is observed after the caller stops waiting', async () => {
  const controller = new AbortController()
  const reason = createAbortError('stopped')
  const work = Promise.withResolvers<string>()
  const waiting = waitWithSignal(work.promise, controller.signal)
  controller.abort(reason)
  await expect(waiting).rejects.toBe(reason)
  work.reject(new AppError('UNAVAILABLE', 'late host failure'))
  await new Promise((resolve) => setTimeout(resolve, 0))
})
