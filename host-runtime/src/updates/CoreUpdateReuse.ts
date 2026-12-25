import { createHash } from 'node:crypto'
import { z } from 'zod'

export const CoreUpdateBlockSize = 64 * 1024
export const CoreUpdateReuseVersion = 2

export const CoreUpdateMaximumFileSize = 320 * 1024 * 1024
const ReusablePath =
  /^(?:Contents\/Frameworks\/|Contents\/Resources\/app\.asar\.unpacked\/)[^\\:\u0000]+$/u

const Entry = z.strictObject({
  path: z
    .string()
    .max(512)
    .regex(ReusablePath)
    .refine((path) =>
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
    ),
  start: z.number().int().nonnegative(),
  size: z.number().int().positive().max(CoreUpdateMaximumFileSize),
  sourceSize: z.number().int().positive().max(CoreUpdateMaximumFileSize),
  method: z.union([z.literal(0), z.literal(8)]),
  blocks: z
    .array(z.string().regex(/^[a-f0-9]{64}$/u))
    .min(1)
    .max(CoreUpdateMaximumFileSize / CoreUpdateBlockSize),
})

const Recipe = z.strictObject({
  version: z.literal(CoreUpdateReuseVersion),
  entries: z.array(Entry).min(1).max(128),
})

export type CoreUpdateReuseEntry = z.infer<typeof Entry>

/** 位置都属于已准入的目标 ZIP，且不能覆盖其他条目的内容。 */
export function readCoreUpdateReuse(
  value: unknown,
  packageSize: number
): readonly CoreUpdateReuseEntry[] {
  if (!Number.isSafeInteger(packageSize) || packageSize <= 0) return []
  const result = Recipe.safeParse(value)
  if (!result.success) return []
  const entries = result.data.entries.sort((left, right) => left.start - right.start)
  let end = 0
  for (const entry of entries) {
    if (entry.start < end || entry.start > packageSize - entry.size) return []
    if (entry.method === 0 && entry.size !== entry.sourceSize) return []
    if (entry.blocks.length !== Math.ceil(entry.size / CoreUpdateBlockSize)) return []
    end = entry.start + entry.size
  }
  return entries
}

/** 按 ZIP 条目内的压缩偏移分块，流的读取边界不会影响摘要。 */
export async function* hashCoreUpdateBlocks(stream: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let hash = createHash('sha256')
  let filled = 0
  for await (const chunk of stream) {
    let offset = 0
    while (offset < chunk.length) {
      const length = Math.min(chunk.length - offset, CoreUpdateBlockSize - filled)
      hash.update(chunk.subarray(offset, offset + length))
      filled += length
      offset += length
      if (filled === CoreUpdateBlockSize) {
        yield hash.digest('hex')
        hash = createHash('sha256')
        filled = 0
      }
    }
  }
  if (filled > 0) yield hash.digest('hex')
}
