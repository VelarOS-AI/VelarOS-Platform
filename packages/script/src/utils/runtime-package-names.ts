import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPlainObject } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { NodeDefaultPackages } from '../contract/constants.js'

// 自带资源的宿主可通过根清单缩减预装集合。未声明的依赖留给工作区解析。
export function runtimePackageNames(directory?: string) {
  if (!directory) return NodeDefaultPackages
  const file = join(directory, 'package.json')
  if (!existsSync(file)) return NodeDefaultPackages
  const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isPlainObject(manifest) || manifest.dependencies === undefined) return NodeDefaultPackages
  const dependencies = manifest.dependencies
  if (!isPlainObject(dependencies))
    throw new AppError('VALIDATION', 'Invalid Node runtime dependencies')
  return NodeDefaultPackages.filter((name) => Object.hasOwn(dependencies, name))
}
