import { pipeline } from 'node:stream/promises'
import { crc32, createInflate } from 'node:zlib'

import { AppError } from '@velaros-ai/core/error'

import { ImageTuning } from './tuning.js'

/** PNG 颜色类型对应的通道数与允许的位深。 */
const ColorTypes = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }],
])

/** Adam7 每一遍的起点与像素步长，顺序与 PNG 像素流一致。 */
const Adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const

/** 读取头部，并确定每遍的像素行长度与行数。 */
function readPasses(data: Buffer) {
  if (
    data.length < 33 ||
    data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    data.readUInt32BE(8) !== 13 ||
    data.toString('latin1', 12, 16) !== 'IHDR'
  )
    throw new AppError('VALIDATION', 'PNG 图像头不完整')
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  const depth = data.readUInt8(24)
  const kind = data.readUInt8(25)
  const color = ColorTypes.get(kind)
  const interlace = data.readUInt8(28)
  if (
    !width ||
    !height ||
    !color?.depths.includes(depth) ||
    data.readUInt8(26) !== 0 ||
    data.readUInt8(27) !== 0 ||
    interlace > 1
  )
    throw new AppError('VALIDATION', 'PNG 图像头的尺寸、位深或编码无效')

  const passes = (interlace ? Adam7 : [[0, 0, 1, 1] as const]).flatMap(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx)
    const rows = Math.ceil((height - y) / dy)
    return columns > 0 && rows > 0
      ? [{ rows, stride: 1 + Math.ceil((columns * color.channels * depth) / 8) }]
      : []
  })
  if (
    passes.reduce((total, pass) => total + pass.rows * pass.stride, 0) >
    ImageTuning.pngRasterCheckBytes
  )
    throw new AppError('VALIDATION', 'PNG 像素数据超过宿主可核验上限')
  return { passes, kind, depth }
}

/** 核对数据块的边界与校验值，并定位连续的 IDAT 像素数据块。 */
function findImageData(data: Buffer, kind: number, depth: number) {
  let start = -1
  let end = -1
  let palette = false
  for (let offset = 8; offset + 12 <= data.length; ) {
    const size = data.readUInt32BE(offset)
    const chunkEnd = offset + 8 + size
    if (chunkEnd + 4 > data.length) throw new AppError('VALIDATION', 'PNG 数据块不完整')
    const type = data.toString('latin1', offset + 4, offset + 8)
    if (crc32(data.subarray(offset + 4, chunkEnd)) !== data.readUInt32BE(chunkEnd))
      throw new AppError('VALIDATION', 'PNG 数据块校验值不匹配')
    switch (type) {
      case 'IHDR':
        if (offset !== 8) throw new AppError('VALIDATION', 'PNG 包含重复图像头')
        break
      case 'PLTE':
        if (
          start >= 0 ||
          palette ||
          size === 0 ||
          size % 3 !== 0 ||
          size > (kind === 3 ? 3 * (1 << depth) : 768) ||
          kind === 0 ||
          kind === 4
        )
          throw new AppError('VALIDATION', 'PNG 调色板无效')
        palette = true
        break
      case 'IDAT':
        if (end >= 0 && offset !== end) throw new AppError('VALIDATION', 'PNG 像素数据块不连续')
        if (start < 0) start = offset
        end = chunkEnd + 4
        break
      case 'IEND':
        if (size !== 0 || start < 0 || (kind === 3 && !palette))
          throw new AppError('VALIDATION', 'PNG 像素数据或结束块不完整')
        return { start, end }
      default:
        if ((data.readUInt8(offset + 4) & 0x20) === 0)
          throw new AppError('VALIDATION', 'PNG 包含无法识别的关键数据块')
    }
    offset = chunkEnd + 4
  }
  throw new AppError('VALIDATION', 'PNG 缺少完整的结束块')
}

/** 依次向同一个 zlib 解码器送入 IDAT，块边界不切分压缩流。 */
function* imageData(data: Buffer, start: number, end: number): Iterable<Buffer> {
  for (let offset = start; offset < end; ) {
    const size = data.readUInt32BE(offset)
    const next = offset + 8 + size
    if (size) yield data.subarray(offset + 8, next)
    offset = next + 4
  }
}

/** 核验 PNG 默认图像的压缩流和每条像素行，不基于像素颜色判断损坏。 */
export async function verifyPngRaster(data: Buffer, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const { passes, kind, depth } = readPasses(data)
  const { start, end } = findImageData(data, kind, depth)
  try {
    await pipeline(
      imageData(data, start, end),
      createInflate(),
      async (source) => {
        let passIndex = 0
        let rows = 0
        let remaining = 0
        for await (const chunk of source) {
          for (let offset = 0; offset < chunk.length; ) {
            const pass = passes[passIndex]
            if (!pass || (!remaining && chunk[offset] > 4))
              throw new AppError('VALIDATION', 'PNG 像素行的长度或滤波类型无效')
            if (!remaining) remaining = pass.stride
            const used = Math.min(remaining, chunk.length - offset)
            offset += used
            remaining -= used
            if (!remaining && ++rows === pass.rows) {
              passIndex += 1
              rows = 0
            }
          }
        }
        if (passIndex !== passes.length) throw new AppError('VALIDATION', 'PNG 像素行不完整')
      },
      { signal }
    )
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof AppError) throw error
    throw new AppError('VALIDATION', 'PNG 像素压缩流无法完整解码', error)
  }
}
