import type { SerializedError } from './error.js'

export type ResultData<T> = { ok: true; data: T } | { ok: false; error: SerializedError }
