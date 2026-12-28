import { cp, lstat, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'

import { isString, readErrnoCode, stringifyPretty } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { scriptContractCompiler } from '@velaros-ai/script'

import type { SkillManifest, SkillReceipt } from '../types/skills.js'
import {
  parseSkillManifest,
  skillInstructionsManifest,
  withFeatureCategory,
} from '../utils/manifest.js'
import {
  containedSkillPath,
  readSkillText,
  skillInventory,
  validateSkillSource,
} from '../utils/package-io.js'

/** 安装文件和内容收据的唯一读取者，所有路径均限制在所属包内。 */
export interface SkillPackageFilesApi {
  /** 将来源的发布文件复制到新目录，隔离现有依赖和版本库。 */
  copy(source: string, destination: string, signal?: AbortSignal): Promise<void>
  /** 读取标准清单或适配纯说明目录，并核验资源入口。 */
  manifest(directory: string, materialize?: boolean): Promise<SkillManifest>
  /** 为安装后的全部文件生成内容散列。 */
  receipt(directory: string, manifest: SkillManifest, signal?: AbortSignal): Promise<SkillReceipt>
  /** 当前内容必须逐项匹配安装收据。 */
  verify(directory: string, receipt: SkillReceipt): Promise<void>
  /** 按 Node 的依赖目录查找公开包并核对安装范围。 */
  packagePath(
    directory: string,
    name: string,
    contained?: boolean
  ): Promise<{ directory: string; version: string }>
}

/** 暂存、校验和散列处理共享同一条真实路径边界。 */
export class SkillPackageFiles implements SkillPackageFilesApi {
  public async copy(source: string, destination: string, signal?: AbortSignal): Promise<void> {
    const root = await realpath(source)
    if (!(await lstat(root)).isDirectory()) throw new AppError('VALIDATION', 'Skill 来源必须是目录')
    const target = resolve(destination)
    if (target === root || target.startsWith(root + sep))
      throw new AppError('VALIDATION', 'Skill 暂存目录不能位于来源目录内')
    await validateSkillSource(root, signal)
    await cp(root, target, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
      filter: (path) => {
        signal?.throwIfAborted()
        return !relative(root, path)
          .split(sep)
          .some((part) => ['node_modules', '.git'].includes(part))
      },
    })
  }

  public async manifest(directory: string, materialize = false): Promise<SkillManifest> {
    let value: unknown
    try {
      value = JSON.parse(await readSkillText(join(directory, 'package.json')))
    } catch (error) {
      if (readErrnoCode(error) !== 'ENOENT') throw error
      value = skillInstructionsManifest(await readSkillText(join(directory, 'SKILL.md')))
      if (materialize)
        await writeFile(join(directory, 'package.json'), stringifyPretty(value), {
          mode: 0o600,
          flag: 'wx',
        })
    }
    const manifest = parseSkillManifest(value)
    const files = [
      manifest.contribution.instructions,
      ...manifest.contribution.capabilities.flatMap((item) => [item.entry, item.contract]),
    ].filter(isString)
    for (const file of files) {
      const path = await containedSkillPath(directory, join(directory, file))
      if (!(await lstat(path)).isFile())
        throw new AppError('VALIDATION', `Skill 资源必须是文件：${file}`)
    }
    for (const capability of manifest.contribution.capabilities)
      scriptContractCompiler.compile(
        await readSkillText(join(directory, capability.contract)),
        capability.module
      )
    // 展示文件由 Feature 层严格校验。纯 Skill 注册只采纳有效的分类提示。
    try {
      const header = await readSkillText(join(directory, 'feature.json'))
      return withFeatureCategory(manifest, JSON.parse(header))
    } catch (error) {
      if (readErrnoCode(error) === 'ENOENT' || error instanceof SyntaxError) return manifest
      throw error
    }
  }

  public async receipt(
    directory: string,
    manifest: SkillManifest,
    signal?: AbortSignal
  ): Promise<SkillReceipt> {
    return { manifest, files: await skillInventory(directory, false, signal) }
  }

  public async verify(directory: string, receipt: SkillReceipt): Promise<void> {
    const actual = await this.receipt(directory, receipt.manifest)
    if (JSON.stringify(actual.files) !== JSON.stringify(receipt.files))
      throw new AppError('CONFLICT', `Skill 文件与安装收据不符：${receipt.manifest.name}`)
  }

  public async packagePath(
    directory: string,
    name: string,
    contained = true
  ): Promise<{ directory: string; version: string }> {
    const own = JSON.parse(await readSkillText(join(directory, 'package.json')))
    const paths =
      own.name === name
        ? [directory]
        : (createRequire(join(directory, 'package.json')).resolve.paths(name) ?? []).map((path) =>
            join(path, name)
          )
    for (const path of paths) {
      let content: string
      try {
        content = await readSkillText(join(path, 'package.json'))
      } catch (error) {
        if (readErrnoCode(error) === 'ENOENT') continue
        throw error
      }
      const pkg = JSON.parse(content)
      if (pkg.name !== name || !isString(pkg.version))
        throw new AppError('VALIDATION', `依赖身份无效：${name}`)
      return {
        directory: contained ? await containedSkillPath(directory, path) : await realpath(path),
        version: pkg.version,
      }
    }
    throw new AppError('NOT_FOUND', `Skill 缺少依赖：${name}`)
  }
}
