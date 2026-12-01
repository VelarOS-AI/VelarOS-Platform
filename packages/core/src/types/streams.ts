export interface ReadBoundedBytesOptions {
  readonly signal?: Optional<AbortSignal>
  readonly limitError?: (receivedBytes: number) => Error
}
