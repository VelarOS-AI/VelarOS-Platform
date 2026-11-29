import { ImageUploadTuning } from './tuning.js'

/** 用有界片段把二进制写入 Base64，避免大图超过函数实参数量。 */
export async function encodeImageBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += ImageUploadTuning.encodeChunk)
    parts.push(String.fromCharCode(...bytes.subarray(start, start + ImageUploadTuning.encodeChunk)))
  return btoa(parts.join(''))
}
