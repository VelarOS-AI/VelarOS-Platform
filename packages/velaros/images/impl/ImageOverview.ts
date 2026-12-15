import { ImageLimits } from '../contract/constants.js'
import { UserImageLimits } from '@velaros-ai/kernel'
import { detectMediaType, readImageSize } from '../utils/image.js'

/** 按上传顺序从左至右逐行排图。只读取预览，一次只解码一张，编号不遮盖正文。 */
export interface ImageOverviewApi {
  /** 返回有界 JPEG 的 base64。read 使用从零起的下标，无法安全合成则返回 null。 */
  render(
    count: number,
    read: (index: number) => Promise<string>,
    signal: AbortSignal
  ): Promise<string | null>
}

class ImageOverview implements ImageOverviewApi {
  public async render(
    count: number,
    read: (index: number) => Promise<string>,
    signal: AbortSignal
  ): Promise<string | null> {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(count) || count < 2 || count > UserImageLimits.count) return null
    const { createCanvas, loadImage } = await import('@napi-rs/canvas')
    const columns = Math.ceil(Math.sqrt(count))
    const rows = Math.ceil(count / columns)
    const cell = Math.floor(ImageLimits.edge / columns)
    const header = Math.min(44, Math.floor(cell / 5))
    const gap = Math.max(3, Math.floor(cell / 90))
    const canvas = createCanvas(columns * cell, rows * cell)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#192333'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.font = `bold ${Math.floor(header * 0.72)}px sans-serif`
    ctx.textBaseline = 'middle'
    ctx.imageSmoothingQuality = 'high'
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted()
      const bytes = Buffer.from(await read(index), 'base64')
      const media = detectMediaType(bytes)
      const size = media?.kind === 'image' && readImageSize(bytes, media.mediaType)
      // 拒绝未知格式和异常大的像素缓冲，回退到原本的按预算交付。
      if (!size || size.width * size.height > 16_000_000) return null
      const image = await loadImage(bytes)
      signal.throwIfAborted()
      if (!image.width || !image.height) return null
      const x = (index % columns) * cell + gap
      const y = Math.floor(index / columns) * cell
      const width = cell - gap * 2
      const height = cell - header - gap
      const scale = Math.min(width / image.width, height / image.height)
      const w = Math.max(1, Math.round(image.width * scale))
      const h = Math.max(1, Math.round(image.height * scale))
      ctx.fillStyle = '#ffffff'
      ctx.fillText(`#${index + 1}`, x + gap, y + header / 2)
      ctx.fillRect(x, y + header, width, height)
      ctx.drawImage(
        image,
        x + Math.floor((width - w) / 2),
        y + header + Math.floor((height - h) / 2),
        w,
        h
      )
    }
    for (const quality of [88, 72]) {
      const encoded = await canvas.encode('jpeg', quality)
      signal.throwIfAborted()
      if (encoded.length <= (ImageLimits.base64Bytes * 3) / 4) return encoded.toString('base64')
    }
    return null
  }
}

export const imageOverview: ImageOverviewApi = new ImageOverview()
