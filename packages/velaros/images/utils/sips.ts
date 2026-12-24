/** 图片：macOS 上用系统自带的 sips 裁图、缩图，本机看图端口（`LocalImagePort`）的缩图口子用它。不碰实例状态。 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { AppError } from '@velaros-ai/core/error'

import type { ImageResizeRequest, ImageResizeResult } from '../types/space.js'

import { detectMediaType, readImageSize } from './image.js'
import { verifyPngRaster } from './png-integrity.js'
import { ImageTuning } from './tuning.js'

/** 跑一次 sips，返回 stdout；超时、退出码非零都报 PLATFORM 错误。 */
async function runSips(
  operation: '读取尺寸' | '裁切' | '缩放' | '转换',
  args: string[]
): Promise<{ stdout: string }> {
  try {
    return await promisify(execFile)('sips', args, {
      env: process.env,
      maxBuffer: ImageTuning.sips.outputBytes,
      timeout: ImageTuning.sips.timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
    })
  } catch (error) {
    const exitCode = error instanceof Error && 'code' in error ? error.code : undefined
    const detail = typeof exitCode === 'number' ? `（退出码 ${exitCode}）` : ''
    throw new AppError('PLATFORM', `macOS sips ${operation}失败${detail}`, error)
  }
}

/** macOS 自带 sips 认的输出格式：PNG 与 JPEG 原样保留，GIF、WebP 一律转成 PNG（只取第一帧，与 API 的处理一致）。 */
function sipsOutputOf(mediaType: string): {
  format: 'png' | 'jpeg'
  extension: string
  mediaType: string
} {
  return mediaType === 'image/jpeg'
    ? { format: 'jpeg', extension: 'jpg', mediaType: 'image/jpeg' }
    : { format: 'png', extension: 'png', mediaType: 'image/png' }
}

/** 让 sips 报一张图的像素尺寸（`-g pixelWidth -g pixelHeight`）；读不出来就报错。 */
async function sipsPixelSize(path: string): Promise<{ width: number; height: number }> {
  const { stdout } = await runSips('读取尺寸', ['-g', 'pixelWidth', '-g', 'pixelHeight', path])
  const width = Number(/pixelWidth:\s*(\d+)/u.exec(stdout)?.[1])
  const height = Number(/pixelHeight:\s*(\d+)/u.exec(stdout)?.[1])
  if (!width || !height) throw new AppError('PLATFORM', 'macOS sips 读不出原图尺寸')
  return { width, height }
}

/** 从 sips 生成的文件读取实际尺寸，回执和交付使用同一份图片。 */
async function readSipsImage(path: string, mediaType: string): Promise<ImageResizeResult> {
  const data = await readFile(path).catch((error) => {
    throw new AppError('PLATFORM', 'macOS sips 输出的图片无法读取', error)
  })
  const size = detectMediaType(data)?.mediaType === mediaType && readImageSize(data, mediaType)
  if (!size) throw new AppError('PLATFORM', 'macOS sips 输出的图片尺寸无法核验')
  if (mediaType === 'image/png')
    await verifyPngRaster(data).catch((error: unknown) => {
      throw new AppError(
        'PLATFORM',
        `macOS sips 输出图片核验失败（${AppError.from(error).message}）`,
        error
      )
    })
  return { data, mediaType, ...size }
}

/** CLI 的双零偏移会居中裁切。先做原生格式转换，再用 sips 的画布指定像素原点。 */
async function cropFromOrigin(
  source: string,
  target: string,
  { width, height }: NonNullable<ImageResizeRequest['region']>,
  format: string
): Promise<void> {
  const directory = dirname(target)
  const decoded = join(directory, 'decoded.png')
  const script = join(directory, 'crop.js')
  await runSips('裁切', ['-s', 'format', 'png', source, '--out', decoded])
  await writeFile(
    script,
    `const [width, height] = ${JSON.stringify([width, height])};
const context = new Canvas(width, height).getContext('2d');
context.drawImage(sips.images[0], 0, 0, width, height, 0, 0, width, height);
new Output(context, ${JSON.stringify(basename(target))}, ${JSON.stringify(format)}).addToQueue();`
  )
  await runSips('裁切', ['-j', script, decoded, '--out', directory])
}

/**
 * 用 macOS 自带的 sips 裁图、缩图。
 *
 * **裁与缩必须分两次调**：sips 不管参数怎么排都先缩后裁（实测：`-c 80 100 --cropOffset 10 250 -Z 50`
 * 出来是 12×10，它先把整张缩小再去裁，裁到图外面去了）。
 * `-Z` 只在真超了长边时才给：它会把小图放大，放大了既费 token 又不会更清楚。
 * 中间文件放在自己建的临时目录里，用完连目录一起删——删的只是这里 mkdtemp 出来的那一个。
 */
export async function resizeImageWithSips(request: ImageResizeRequest): Promise<ImageResizeResult> {
  if (request.mediaType === 'image/png') await verifyPngRaster(request.data)
  const output = sipsOutputOf(request.mediaType)
  const directory = await mkdtemp(join(tmpdir(), 'velaros-image-'))
  try {
    let current = join(directory, 'source')
    await writeFile(current, request.data)
    const size = request.region ?? (await sipsPixelSize(current))
    const oversized = Math.max(size.width, size.height) > request.longEdge

    if (request.region) {
      const cropped = join(directory, `cropped.${output.extension}`)
      const { x, y, width, height } = request.region
      if (x === 0 && y === 0) await cropFromOrigin(current, cropped, request.region, output.format)
      else
        await runSips('裁切', [
          '-s',
          'format',
          output.format,
          '-c',
          String(height),
          String(width),
          '--cropOffset',
          String(y),
          String(x),
          current,
          '--out',
          cropped,
        ])
      const image = await readSipsImage(cropped, output.mediaType)
      if (image.width !== width || image.height !== height)
        throw new AppError(
          'PLATFORM',
          `macOS sips 裁切输出 ${image.width}×${image.height}，预期 ${width}×${height}`
        )
      if (!oversized) return image
      current = cropped
    }
    const resized = join(directory, `resized.${output.extension}`)
    await runSips(oversized ? '缩放' : '转换', [
      '-s',
      'format',
      output.format,
      ...(oversized ? ['-Z', String(request.longEdge)] : []),
      current,
      '--out',
      resized,
    ])
    return await readSipsImage(resized, output.mediaType)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
