/** 路径与落盘原语：工作区包含判断、扩展名归一、文件探测、产物写出与临时产物定位。 */

import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'

import { isPlainObject, Log, readErrnoCode } from '@velaros-ai/core'
import { currentPlatform } from '@velaros-ai/core/platform'
import { type ExpectedBytes, textFileIo } from '@velaros-ai/core/text-files'
import { resolveRealPath } from '@velaros-ai/core/utils/RealPath'

import { OfficeErrorCodes } from '../contract/constants.js'
import type { OfficeWordInput, OfficeWritten } from '../types/office.js'
import type { OfficePreparedOutput } from '../types/output.js'

import { officeError, officeOutputExistsError } from './errors.js'

/**
 * 真实路径意义上的「在不在根里」。
 *
 * **按真实路径判，不按字面路径判**（`resolveRealPath`）：工作区里一个指向根外的符号链接，
 * 字面路径怎么看都在根内，写下去却落在根外；目标是已存在的链接文件时 `writeFile` 还会顺着
 * 它覆盖根外的原文件（2026-09-16 实测：根里建 `link → ../outside`，
 * `create_spreadsheet({ outputPath: 'link/escaped.xlsx' })` 成功写到了根外）。两边都要解：
 * 根本身也可能是符号链接（macOS 的 `/tmp` → `/private/tmp`），只解一边会把合法路径判成越界。
 */
export async function isOfficePathInsideProject(
  rootPath: string,
  candidatePath: string
): Promise<boolean> {
  const [realRootPath, realCandidatePath] = await Promise.all([
    resolveRealPath(rootPath),
    resolveRealPath(candidatePath),
  ])
  return currentPlatform.isPathTextInside(realCandidatePath, realRootPath)
}

/**
 * 确认 Office 输入/输出路径位于工作区内。
 *
 * 判据（§5.3b ④安全门）——这是整个 office 能力**唯一**的路径包含门：所有操作的读写路径
 * 都必须先经 `normalizeExtensionPath` / 输入路径解析落到这里。
 * 挡的是 `../` 穿越与绝对路径逃逸——注意入参允许绝对路径（用户经常直接粘），所以不能靠
 * "是否相对路径"判断，必须 **resolve 之后再算相对关系**。
 * 绕过它写盘 = 模型可以往用户主目录任意位置落文件，因此新增写入路径的操作一律走上面两个入口，
 * 不要自己 `resolve` 完就用。
 */
export async function assertOfficePathInsideProject(
  rootPath: string,
  resolvedPath: string,
  originalPath: string
): Promise<void> {
  if (!(await isOfficePathInsideProject(rootPath, resolvedPath))) {
    throw officeError(
      OfficeErrorCodes.pathOutsideProject,
      `路径出了工作区根（按解开符号链接后的真实路径算）：${originalPath}`
    )
  }
}

/** 解析输出路径并强制扩展名，最终保证路径仍在工作区内。 */
export async function normalizeExtensionPath(
  rootPath: string,
  outputPath: string,
  extension: string
): Promise<string> {
  const trimmedPath = outputPath.trim()
  if (!trimmedPath) throw officeError('VALIDATION', '输出路径不能为空。')

  // 相对路径以工作区 root 为基准，绝对路径也必须最终落在 root 内。
  const basePath = isAbsolute(trimmedPath) ? resolve(trimmedPath) : resolve(rootPath, trimmedPath)
  const currentExtension = extname(basePath).toLowerCase()

  // 用户显式给了错误扩展名时直接拒绝，避免生成文件类型和路径不一致。
  if (currentExtension && currentExtension !== extension) {
    throw officeError(
      OfficeErrorCodes.invalidExtension,
      `输出文件的扩展名要是 ${extension}（不写扩展名会自动补上）：${outputPath}`
    )
  }

  const resolvedPath = currentExtension ? basePath : `${basePath}${extension}`
  // 最后统一做工作区包含关系和内部目录保护。
  await assertOfficePathInsideProject(rootPath, resolvedPath, outputPath)

  return resolvedPath
}

/** 准备 Office 输出路径：校验扩展名、覆盖策略并创建父目录。 */
export async function prepareOfficeOutputPath(
  rootPath: string,
  outputPath: string,
  extension: string,
  overwrite?: boolean,
  getProtectedPaths?: OfficePreparedOutput['getProtectedPaths']
): Promise<OfficePreparedOutput> {
  const { location, exists } = await prepareOfficeOutputLocation(
    rootPath,
    outputPath,
    extension,
    getProtectedPaths
  )
  // 覆盖必须显式声明。
  if (exists && !overwrite) throw officeOutputExistsError(outputPath)
  await mkdir(dirname(location.target), { recursive: true })
  return { ...location, created: !exists, overwrite: !!overwrite }
}

/** 准备 Word 输出路径；appendMode 可在已有 docx 后追加内容，此时不要求 overwrite。 */
export async function prepareWordDocumentOutputPath(
  rootPath: string,
  input: Pick<OfficeWordInput, 'outputPath' | 'overwrite' | 'appendMode'>,
  getProtectedPaths?: OfficePreparedOutput['getProtectedPaths']
): Promise<OfficePreparedOutput & { append: boolean }> {
  const { location, exists } = await prepareOfficeOutputLocation(
    rootPath,
    input.outputPath,
    '.docx',
    getProtectedPaths
  )
  const append = exists && !!input.appendMode
  if (exists && !append && !input.overwrite) throw officeOutputExistsError(input.outputPath)
  await mkdir(dirname(location.target), { recursive: true })
  return { ...location, created: !exists, append, overwrite: append || !!input.overwrite }
}

/** 在建目录或读取待追加内容前固定真实写入目标，并核对宿主保护。 */
async function prepareOfficeOutputLocation(
  rootPath: string,
  outputPath: string,
  extension: string,
  getProtectedPaths?: OfficePreparedOutput['getProtectedPaths']
) {
  const path = await normalizeExtensionPath(rootPath, outputPath, extension)
  const target = await resolveRealPath(path)
  await assertOfficePathInsideProject(rootPath, target, outputPath)
  const location = { rootPath, path, target, getProtectedPaths }
  await assertOfficeOutputAllowed(location)
  const existing = await getFileStats(target)
  if (existing && !existing.isFile())
    throw officeError('VALIDATION', `目标路径不是文件：${outputPath}`)
  return { location, exists: !!existing }
}

/** 同时核对原路径和真实目标，让目录保护覆盖子路径、符号链接和大小写别名。 */
async function assertOfficeOutputAllowed(
  location: Pick<OfficePreparedOutput, 'rootPath' | 'path' | 'target' | 'getProtectedPaths'>
): Promise<void> {
  const paths = location.getProtectedPaths?.() ?? []
  for (const entry of paths) {
    const protectedPath = resolve(location.rootPath, entry)
    const options = { caseSensitive: process.platform !== 'darwin' && process.platform !== 'win32' }
    if (
      currentPlatform.isPathTextInside(location.path, protectedPath, options) ||
      currentPlatform.isPathTextInside(
        location.target,
        await resolveRealPath(protectedPath),
        options
      )
    ) {
      throw officeError(
        OfficeErrorCodes.outputProtected,
        `宿主保护此路径，写入未执行。保留原件并报告受保护的目标；只有用户允许另存时才选其他路径。目标：${JSON.stringify(location.path)}`
      )
    }
  }
}

/** 解析输入路径并限制允许的扩展名；最终路径仍必须落在工作区内。 */
export async function resolveInputPathWithExtensions(
  rootPath: string,
  inputPath: string,
  extensions: readonly string[]
): Promise<string> {
  const trimmedPath = inputPath.trim()
  if (!trimmedPath) throw officeError('VALIDATION', '输入路径不能为空。')

  // 输入文件同样必须在工作区内。
  const resolvedPath = isAbsolute(trimmedPath)
    ? resolve(trimmedPath)
    : resolve(rootPath, trimmedPath)
  const currentExtension = extname(resolvedPath).toLowerCase()
  // 多扩展名用于 PDF/Word 等转换场景。
  if (!extensions.includes(currentExtension)) {
    throw officeError(
      OfficeErrorCodes.invalidExtension,
      `输入文件的扩展名要是 ${extensions.join('、')} 之一：${inputPath}`
    )
  }

  await assertOfficePathInsideProject(rootPath, resolvedPath, inputPath)
  const existing = await getFileStats(resolvedPath)

  // 转换/编辑前必须确认输入文件存在。
  if (!existing?.isFile()) {
    throw officeError(OfficeErrorCodes.inputMissing, `输入文件不存在或不是文件：${inputPath}`)
  }

  return resolvedPath
}

/** stat 包装；文件不存在时不抛错，其他错误继续抛出。 */
export async function getFileStats(
  path: string
): Promise<Nullable<Awaited<ReturnType<typeof stat>>>> {
  try {
    return await stat(path)
  } catch (error) {
    if (isPlainObject(error) && error.code === 'ENOENT') return null
    throw error
  }
}

/** 阻止输出路径换目标，以及准备后才被宿主保护的写入。 */
async function assertOfficeOutputCurrent(prepared: OfficePreparedOutput): Promise<void> {
  await assertOfficePathInsideProject(prepared.rootPath, prepared.path, prepared.path)
  if ((await resolveRealPath(prepared.path)) !== prepared.target)
    throw officeError(
      OfficeErrorCodes.pathOutsideProject,
      `输出路径的真实目标已改变：${prepared.path}`
    )
  await assertOfficeOutputAllowed(prepared)
}

/** 完整产物先写同目录临时文件，取消与路径复核通过后再原子发布。 */
async function publishOfficeOutput(
  prepared: OfficePreparedOutput,
  stageContent: (path: string) => Promise<void>,
  signal?: AbortSignal
): Promise<OfficeWritten> {
  signal?.throwIfAborted()
  await assertOfficeOutputCurrent(prepared)
  signal?.throwIfAborted()
  const directory = await mkdtemp(join(dirname(prepared.target), '.velaros-office-'))
  const staged = join(directory, 'output')
  try {
    await stageContent(staged)
    const bytes = (await stat(staged)).size
    const existing = await getFileStats(prepared.target)
    if (existing && !existing.isFile())
      throw officeError('VALIDATION', `目标路径不是文件：${prepared.path}`)
    if (prepared.overwrite && existing) await chmod(staged, Number(existing.mode) & 0o777)
    await assertOfficeOutputCurrent(prepared)
    signal?.throwIfAborted()
    // link 是原子排他发布：准备之后出现同名文件也不能覆盖。rename 只用于明确授权覆盖的输出。
    if (prepared.overwrite) await rename(staged, prepared.target)
    else {
      try {
        await link(staged, prepared.target)
      } catch (error) {
        if (readErrnoCode(error) === 'EEXIST') throw officeOutputExistsError(prepared.path)
        throw error
      }
    }
    // 发布完成后保留真实回执，不再用取消信号或额外 stat 推翻已发生的写入。
    return { path: prepared.path, bytes, created: !prepared.overwrite || !existing }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
      Log.tag('OfficeOutput').warn('temporary output cleanup failed', { error })
    })
  }
}

/** 写入一个文件（二进制或文字）并交回写出的回执。 */
export async function writeOfficeFile(
  prepared: OfficePreparedOutput,
  data: Buffer | Uint8Array | string,
  signal?: AbortSignal,
  expected?: ExpectedBytes
): Promise<OfficeWritten> {
  if (expected) {
    signal?.throwIfAborted()
    await assertOfficeOutputCurrent(prepared)
    const bytes = typeof data === 'string' ? Buffer.from(data) : data
    // 追加是读改写：复用 Core 的两次原字节核对、权限保留与原子替换，不把旧读取覆盖到新内容上。
    await textFileIo.writeBytes(prepared.target, bytes, {
      expected,
      signal,
      beforePublish: prepared.getProtectedPaths
        ? () => assertOfficeOutputCurrent(prepared)
        : undefined,
    })
    return { path: prepared.path, bytes: bytes.byteLength, created: false }
  }
  return publishOfficeOutput(prepared, (path) => writeFile(path, data), signal)
}

/** 复制临时产物到最终输出路径并交回写出的回执。 */
export function copyOfficeOutput(
  prepared: OfficePreparedOutput,
  sourcePath: string,
  signal?: AbortSignal
): Promise<OfficeWritten> {
  return publishOfficeOutput(prepared, (path) => copyFile(sourcePath, path), signal)
}

/** 在临时目录里查找预期 PDF；找不到时回退任意 PDF 文件。 */
export async function findGeneratedPdf(
  tempDir: string,
  expectedName: string
): Promise<Nullable<string>> {
  return findGeneratedOfficeFile(tempDir, expectedName, '.pdf')
}

/** 在临时目录里查找某类 Office 转换产物；找不到预期文件名时回退任意同扩展名文件。 */
export async function findGeneratedOfficeFile(
  tempDir: string,
  expectedName: string,
  extension: string
): Promise<Nullable<string>> {
  const normalizedExtension = extension.startsWith('.') ? extension.toLowerCase() : `.${extension}`
  const expectedPath = join(tempDir, expectedName)
  const expectedStats = await getFileStats(expectedPath)
  if (expectedStats?.isFile()) return expectedPath

  // 有些外部工具会改变输出文件名，兜底找目录里的第一个同类产物。
  const entries = await readdir(tempDir).catch(
    () => [] /* arch-guard:silent-catch-ok 临时目录不可读等价于没有产物，由调用方按 null 处理 */
  )
  const generatedEntry = entries.find(
    (entry) => extname(entry).toLowerCase() === normalizedExtension
  )
  return generatedEntry ? join(tempDir, generatedEntry) : null
}
