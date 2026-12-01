export interface AtomicTextFileWriteOptions {
  encoding?: BufferEncoding
  mode?: number
}

export interface AtomicJsonFileWriteOptions extends AtomicTextFileWriteOptions {
  space?: number
  trailingNewline?: boolean
}

export type AtomicFileWriteContent = string | Uint8Array
