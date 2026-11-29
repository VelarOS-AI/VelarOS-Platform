/** view 的入参核对：入参来自模型的程序，程序只查过语法、不查类型，数值范围、空字符串、错形状都在这里拦。 */

import {
  isArray,
  isBoolean,
  isFiniteNumber,
  isPlainObject,
  isPresent,
  isString,
} from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'

import { ImageLimits } from '../contract/constants.js'
import type { ImageViewItem } from '../types/images.js'

/**
 * 取出一批图：files 要是 1 到 10 项的数组，每项是带 path 的对象，region 给了就得是四个有限数、宽高是正数。
 * 不合法就当场拒绝（`VALIDATION`），一张都不看。
 */
export function viewItems(input: unknown): readonly ImageViewItem[] {
  const files = isPlainObject(input) ? input.files : undefined
  if (!isArray(files))
    throw new AppError('VALIDATION', '缺少 files：view 要 { files: [...] }，每张图一项')
  if (files.length < 1) throw new AppError('VALIDATION', 'files 是空的；至少给一张图')
  if (files.length > ImageLimits.viewFiles)
    throw new AppError(
      'VALIDATION',
      `view 一次最多 ${ImageLimits.viewFiles} 张，这里给了 ${files.length} 张；分几次调用`
    )
  return files.map((file, index) => {
    const path =
      isPlainObject(file) && isString(file.path) && file.path.trim() ? file.path : undefined
    const attachmentId =
      isPlainObject(file) && isString(file.attachmentId) && file.attachmentId.trim()
        ? file.attachmentId
        : undefined
    if (!isPlainObject(file) || Boolean(path) === Boolean(attachmentId))
      throw new AppError('VALIDATION', `files[${index}] 必须指定 path 或 attachmentId 中的一项`)
    if (isPresent(file.original) && (!attachmentId || !isBoolean(file.original)))
      throw new AppError('VALIDATION', `files[${index}].original 仅用于 attachmentId，必须是布尔值`)
    const target = { path, attachmentId, original: file.original === true }
    if (!isPresent(file.region)) return target
    const region = file.region
    const values = isPlainObject(region) ? [region.x, region.y, region.width, region.height] : []
    if (
      values.length !== 4 ||
      !values.every((value) => isFiniteNumber(value)) ||
      (values[2] as number) <= 0 ||
      (values[3] as number) <= 0
    ) {
      throw new AppError(
        'VALIDATION',
        `files[${index}].region 要 { x, y, width, height }，按原图像素算，宽高是正数`
      )
    }
    const [x, y, width, height] = values as number[]
    return { ...target, region: { x: x!, y: y!, width: width!, height: height! } }
  })
}
