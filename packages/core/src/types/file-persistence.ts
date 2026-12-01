export interface AtomicTextFileWriteOptions {
  encoding?: BufferEncoding
  mode?: number
}

export interface AtomicFileWriteOptions extends AtomicTextFileWriteOptions {
  /** 已取消则拒绝发布，已经成功改名的写入照常完成。 */
  signal?: Optional<AbortSignal>
}

export interface AtomicJsonFileWriteOptions extends AtomicTextFileWriteOptions {
  space?: number
  trailingNewline?: boolean
}

export type AtomicFileWriteContent = string | Uint8Array
