import { z } from 'zod'

const MaximumFileBytes = 320 * 1024 * 1024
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
  size: z.number().int().positive().max(MaximumFileBytes),
  sourceSize: z.number().int().positive().max(MaximumFileBytes),
  method: z.union([z.literal(0), z.literal(8)]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})

const Recipe = z.strictObject({
  version: z.literal(1),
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
    end = entry.start + entry.size
  }
  return entries
}
