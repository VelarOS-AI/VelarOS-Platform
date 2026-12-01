import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { AppError } from './AppError.js'
import { CoreErrorMessages } from '../contract/constants.js'

import { writeFileOnceSync } from '../utils/io/FilePersistence.js'

/** 宿主决定密钥位置与密文版本标记。 */
export interface FileSecretBoxOptions {
  /** 返回当前密钥文件路径。 */
  keyPath(): string
  /** 标识密文格式的固定前缀。 */
  readonly prefix: Uint8Array
}

/**
 * 基于本地文件密钥的 AES-256-GCM 文本加密；构造时不触碰磁盘。
 * 格式错误返回 SECURITY AppError，context.reason 为 key-format 或 payload-format；
 * 文件访问和认证失败保留原始错误，由宿主决定呈现方式。
 */
export interface FileSecretBoxApi {
  /** 读取或一次性创建密钥；损坏密钥直接报错。 */
  prepare(): void
  /** 加密正文并返回完整密文。 */
  encrypt(value: string): Buffer
  /** 核对密文格式和认证信息后解密。 */
  decrypt(payload: Uint8Array): string
}

class FileSecretBox implements FileSecretBoxApi {
  private static readonly KeyBytes = 32
  private static readonly IvBytes = 12
  private static readonly TagBytes = 16

  private key?: Buffer
  private readonly prefix: Buffer

  public constructor(private readonly options: FileSecretBoxOptions) {
    if (options.prefix.byteLength === 0)
      throw new AppError('VALIDATION', CoreErrorMessages.secretPrefixRequired)
    this.prefix = Buffer.from(options.prefix)
  }

  public prepare(): void {
    this.loadKey()
  }

  public encrypt(value: string): Buffer {
    const iv = randomBytes(FileSecretBox.IvBytes)
    const cipher = createCipheriv('aes-256-gcm', this.loadKey(), iv)
    cipher.setAAD(this.prefix)
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([this.prefix, iv, cipher.getAuthTag(), encrypted])
  }

  public decrypt(payload: Uint8Array): string {
    const buffer = Buffer.from(payload)
    const offset = this.prefix.length
    if (
      buffer.length < offset + FileSecretBox.IvBytes + FileSecretBox.TagBytes ||
      !buffer.subarray(0, offset).equals(this.prefix)
    )
      throw new AppError('SECURITY', CoreErrorMessages.invalidSecretPayload, undefined, {
        reason: 'payload-format',
      })
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.loadKey(),
      buffer.subarray(offset, offset + FileSecretBox.IvBytes)
    )
    decipher.setAAD(this.prefix)
    decipher.setAuthTag(
      buffer.subarray(
        offset + FileSecretBox.IvBytes,
        offset + FileSecretBox.IvBytes + FileSecretBox.TagBytes
      )
    )
    return Buffer.concat([
      decipher.update(buffer.subarray(offset + FileSecretBox.IvBytes + FileSecretBox.TagBytes)),
      decipher.final(),
    ]).toString('utf8')
  }

  private loadKey(): Buffer {
    if (this.key) return this.key
    const path = this.options.keyPath()
    let key: Buffer
    try {
      key = readFileSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      writeFileOnceSync(path, randomBytes(FileSecretBox.KeyBytes), { mode: 0o600 })
      // 竞争创建时读取实际发布者的完整密钥，不缓存本次落选的随机值。
      key = readFileSync(path)
    }
    if (key.length !== FileSecretBox.KeyBytes)
      throw new AppError('SECURITY', CoreErrorMessages.invalidSecretKey, undefined, {
        reason: 'key-format',
      })
    this.key = key
    return key
  }
}

/** 创建共享加密机制；产品选择密钥归属、密文标记和错误呈现。 */
export function createFileSecretBox(options: FileSecretBoxOptions): FileSecretBoxApi {
  return new FileSecretBox(options)
}
