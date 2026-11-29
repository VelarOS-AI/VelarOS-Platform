import { ModelImageLimits } from '@velaros-ai/kernel'

import type { ImageUploadPrepared } from '../types/images.js'
import { encodeImageBlob } from '../utils/encoding.js'
import { ImageUploadTuning } from '../utils/tuning.js'

/** 在渲染进程准备上传原图和模型预览。 */
export interface ImageUploadApi {
  /** 按较小数据量传递预览，同时保留文件原始字节供按需核对。 */
  prepare(file: Blob): Promise<ImageUploadPrepared>
}

class ImageUpload implements ImageUploadApi {
  public async prepare(file: Blob): Promise<ImageUploadPrepared> {
    const data = await encodeImageBlob(file)
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function')
      return { data }
    const image = await createImageBitmap(file)
    try {
      const edge = Math.max(image.width, image.height)
      const scale = Math.min(1, ImageUploadTuning.edge / edge)
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(image.width * scale)),
        Math.max(1, Math.round(image.height * scale))
      )
      const context = canvas.getContext('2d')
      if (!context) return { data }
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const preview = await canvas.convertToBlob({
        type: 'image/webp',
        quality: ImageUploadTuning.quality,
      })
      if (scale === 1 && preview.size >= file.size && data.length <= ModelImageLimits.imageBytes)
        return { data }
      return { data, preview: { data: await encodeImageBlob(preview), mediaType: preview.type } }
    } finally {
      image.close()
    }
  }
}

export const imageUpload: ImageUploadApi = new ImageUpload()
