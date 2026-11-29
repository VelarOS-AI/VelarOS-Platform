import { AppError } from '@velaros-ai/core/error'

import type { ImageRaster, ImageResizeRequest, ImageResizeResult } from '../types/space.js'

/** 将宿主解码器接入缩图端口，局部或缩图以无损 PNG 返回。 */
export function resizeImageRaster(
  raster: ImageRaster,
  { region, longEdge }: ImageResizeRequest
): ImageResizeResult {
  let image = raster
  if (image.isEmpty()) throw new AppError('VALIDATION', '宿主无法解码图片原图')
  if (region) image = image.crop(region)
  const size = image.getSize()
  const scale = Math.min(1, longEdge / Math.max(size.width, size.height))
  if (scale < 1)
    image = image.resize({
      width: Math.max(1, Math.round(size.width * scale)),
      height: Math.max(1, Math.round(size.height * scale)),
      quality: 'best',
    })
  return { data: image.toPNG(), mediaType: 'image/png', ...image.getSize() }
}
