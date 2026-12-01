import type { TypeGuards, VelarosTypeGuardName } from '@velaros-ai/core'
import type { VelarosRuntimeTypeGuardNames } from '../contract/constants.js'

export type VelarosRuntimeTypeGuardName = (typeof VelarosRuntimeTypeGuardNames)[number]
export type VelarTypeGuards = typeof TypeGuards

export type BrandedTypeGuardFunction = Function & {
  [VelarosTypeGuardName]?: VelarosRuntimeTypeGuardName
}
