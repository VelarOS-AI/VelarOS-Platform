import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rmdir, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isNull,
  Log,
  readErrnoCode,
  toNullable,
  isPlainObject,
  isString,
} from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'
import { createFileSecretBox } from '@velaros-ai/velaros/core/utils/FileSecretBox'
import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'
import type { Nullable } from './ConversationContracts.js'

interface SecureStorageApi {
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

function accountStorage(root: string): SecureStorageApi {
  const box = createFileSecretBox({
    keyPath: () => join(root, 'credential-storage.key'),
    prefix: Buffer.from('VELAROS-LOCAL-CREDENTIAL-V1\0', 'utf8'),
  })
  return {
    encryptString: (value) => box.encrypt(value),
    decryptString: (value) => box.decrypt(value),
  }
}
const RegistryFileName = 'account-sessions.local-v1.bin'
const MutationLockDirectoryName = '.account-sessions.lock'
const MutationLockTimeoutMs = 10_000
const MutationLockStaleMs = 2 * 60_000

export interface CloudPasswordSession {
  readonly account: { id: string; displayName: string; email: string; market?: 'cn' | 'en' }
  readonly sessionFamilyId: string
  readonly accessToken: string
  readonly accessExpiresAt: string
  readonly refreshToken: string
  readonly refreshExpiresAt: string
}

export interface SharedCloudAccountRegistry {
  readonly schemaVersion: 1
  readonly deviceId: string
  readonly sessions: Readonly<Record<string, CloudPasswordSession>>
  readonly productBindings: Readonly<Record<string, Nullable<string>>>
  readonly lastUsedAccountId: Nullable<string>
  readonly updatedAt: string
}

const execFileAsync = promisify(execFile)

/** 读取操作系统级机器标识；拿不到时返回 null（回退随机 UUID）。 */
export async function readMachineIdentifier(): Promise<Nullable<string>> {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync(
        '/usr/sbin/ioreg',
        ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { timeout: 5_000 }
      )
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(stdout)
      return match?.[1]?.trim() || null
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'reg',
        ['query', String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`, '/v', 'MachineGuid'],
        { timeout: 5_000 }
      )
      const match = /MachineGuid\s+REG_SZ\s+(\S+)/u.exec(stdout)
      return match?.[1]?.trim() || null
    }
    for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const value = (await readFile(path, 'utf8')).trim()
        if (value) return value
      } catch {
        // arch-guard:silent-catch-ok 逐个候选路径尝试，单个缺失属于正常情况。
      }
    }
    return null
  } catch (error) {
    Log.tag('cloud-account').warn('读取机器标识失败，设备身份将回退随机 UUID', error)
    return null
  }
}

/** 对机器身份做产品命名空间哈希，形成稳定的设备 UUID。 */
export function deriveCloudDeviceId(machineId: Nullable<string>): Nullable<string> {
  if (!machineId) return null
  const bytes = createHash('sha256')
    .update(`velaros-device-identity:${machineId.toLowerCase()}`)
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 校验持久化会话的基础字段。 */
function isCloudPasswordSession(value: unknown): value is CloudPasswordSession {
  if (!isPlainObject(value)) return false
  const account = value.account
  if (!isPlainObject(account)) return false
  return (
    isString(account.id) &&
    isString(account.displayName) &&
    isString(account.email) &&
    isString(value.accessToken) &&
    isString(value.accessExpiresAt) &&
    isString(value.refreshToken) &&
    isString(value.refreshExpiresAt)
  )
}

/** 解析同机共享账号池，字典只包含状态文件中的自有键。 */
export function parseSharedCloudAccountRegistry(value: unknown): SharedCloudAccountRegistry {
  if (!isPlainObject(value) || value.schemaVersion !== 1 || !isString(value.deviceId)) {
    throw new AppError('SECURITY', 'VelarOS 共享账号状态格式无效。')
  }
  const sessions: Record<string, CloudPasswordSession> = Object.create(null)
  if (isPlainObject(value.sessions)) {
    for (const [accountId, session] of Object.entries(value.sessions)) {
      if (
        isCloudPasswordSession(session) &&
        isString(session.sessionFamilyId) &&
        session.account.id === accountId
      )
        sessions[accountId] = session
    }
  }
  const productBindings: Record<string, Nullable<string>> = Object.create(null)
  if (isPlainObject(value.productBindings)) {
    for (const [productId, accountId] of Object.entries(value.productBindings)) {
      if (isNull(accountId) || isString(accountId)) productBindings[productId] = accountId
    }
  }
  return {
    schemaVersion: 1,
    deviceId: value.deviceId,
    sessions,
    productBindings,
    lastUsedAccountId:
      isString(value.lastUsedAccountId) && sessions[value.lastUsedAccountId]
        ? value.lastUsedAccountId
        : null,
    updatedAt: isString(value.updatedAt) ? value.updatedAt : new Date(0).toISOString(),
  }
}

interface AccountOptions {
  readonly productId: string
  readonly rootDir: string
  readonly secureStorage?: SecureStorageApi
  readonly createDeviceId?: () => Promise<string>
  readonly busyMessage?: () => string
  readonly unreadableMessage?: () => string
}

// 原子创建目录与放置唯一持有者标记之间不运行用户代码。只删除自己的标记，
// 如果目录已被接替，rmdir 也无法删除新持有者的非空目录。
async function releaseLock(path: string, owner?: string): Promise<void> {
  try {
    if (owner) await rmdir(join(path, owner))
    await rmdir(path)
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(readErrnoCode(error) ?? '')) throw error
  }
}

async function recoverAbandonedLock(path: string): Promise<void> {
  try {
    const info = await lstat(path)
    if (!info.isDirectory()) throw new AppError('STORAGE', 'Invalid account lock directory')
    if (Date.now() - info.mtimeMs <= MutationLockStaleMs) return
    const entries = await readdir(path)
    if (!entries.length) {
      const current = await lstat(path)
      if (current.ino === info.ino && current.mtimeMs === info.mtimeMs) await releaseLock(path)
      return
    }
    const owner = entries[0]!
    const match = /^owner-(\d+)-[a-f0-9-]{36}$/u.exec(owner)
    if (entries.length !== 1 || !match) throw new AppError('STORAGE', 'Invalid account lock owner')
    try {
      process.kill(Number(match[1]), 0)
    } catch (error) {
      if (readErrnoCode(error) === 'ESRCH') await releaseLock(path, owner)
      else if (readErrnoCode(error) !== 'EPERM') throw error
    }
  } catch (error) {
    if (readErrnoCode(error) !== 'ENOENT') throw error
  }
}

export class SharedAccountStore {
  readonly #productId: string
  readonly #registryPath: string
  readonly #lockPath: string
  readonly #secureStorage: SecureStorageApi

  public constructor(private readonly options: AccountOptions) {
    this.#productId = options.productId
    this.#registryPath = join(options.rootDir, RegistryFileName)
    this.#lockPath = join(options.rootDir, MutationLockDirectoryName)
    this.#secureStorage = options.secureStorage ?? accountStorage(options.rootDir)
  }

  public async getDeviceId(): Promise<string> {
    const current = await this.#readRegistry()
    if (current) return current.deviceId
    return this.#mutate((registry) => ({ registry, value: registry.deviceId }))
  }

  public async load(): Promise<Nullable<CloudPasswordSession>> {
    return this.#mutate((registry) => {
      const binding = registry.productBindings[this.#productId]
      if (isNull(binding)) return { registry, value: null }
      if (binding && registry.sessions[binding])
        return { registry, value: registry.sessions[binding] }

      const fallbackAccountId = toNullable(
        registry.lastUsedAccountId && registry.sessions[registry.lastUsedAccountId]
          ? registry.lastUsedAccountId
          : Object.keys(registry.sessions)[0]
      )
      if (!fallbackAccountId) return { registry, value: null }
      return {
        registry: this.#withBinding(registry, fallbackAccountId),
        value: toNullable(registry.sessions[fallbackAccountId]),
      }
    })
  }

  public async save(session: CloudPasswordSession, signal?: AbortSignal): Promise<void> {
    await this.#mutate((registry) => {
      signal?.throwIfAborted()
      return {
        registry: {
          ...this.#withBinding(registry, session.account.id),
          sessions: { ...registry.sessions, [session.account.id]: session },
        },
        value: undefined,
      }
    })
  }

  public async saveIfCurrent(
    session: CloudPasswordSession,
    expectedRefreshToken: string
  ): Promise<boolean> {
    return this.#mutate((registry) =>
      this.#replace(registry, session.account.id, expectedRefreshToken, session)
    )
  }

  public async replaceSession(
    previous: CloudPasswordSession,
    next: CloudPasswordSession
  ): Promise<Nullable<CloudPasswordSession>> {
    return this.#mutate((registry) => {
      const result = this.#replace(registry, previous.account.id, previous.refreshToken, next)
      const current = this.#bound(result.registry)
      return {
        registry: result.registry,
        value: current?.account.id === previous.account.id ? current : null,
      }
    })
  }

  #bound(registry: SharedCloudAccountRegistry) {
    const id = registry.productBindings[this.#productId]
    return id ? (registry.sessions[id] ?? null) : null
  }

  #replace(
    registry: SharedCloudAccountRegistry,
    accountId: string,
    token: string,
    next: CloudPasswordSession
  ) {
    const current = this.#bound(registry)
    if (!current || current.account.id !== accountId || current.refreshToken !== token)
      return { registry, value: false }
    if (next.account.id !== accountId)
      throw new AppError('SECURITY', 'Refreshed account identity changed')
    return {
      registry: {
        ...registry,
        sessions: { ...registry.sessions, [accountId]: next },
        updatedAt: new Date().toISOString(),
      },
      value: true,
    }
  }

  public async clear(expected?: CloudPasswordSession): Promise<Nullable<boolean>> {
    return this.#mutate<Nullable<boolean>>((registry) => {
      if (expected && !this.#matches(registry, expected)) return { registry, value: null }
      return this.#disconnectProductBinding(registry)
    })
  }

  #matches(registry: SharedCloudAccountRegistry, expected: CloudPasswordSession) {
    const current = this.#bound(registry)
    return (
      current &&
      current.account.id === expected.account.id &&
      current.sessionFamilyId === expected.sessionFamilyId &&
      current.accessToken === expected.accessToken &&
      current.refreshToken === expected.refreshToken
    )
  }

  /** 显式注销在共享事务中校验调用者许可；true 表示同机已无其他产品绑定该会话。 */
  public async disconnect(assertCurrent?: () => void): Promise<boolean> {
    return this.#mutate((registry) => {
      assertCurrent?.()
      return this.#disconnectProductBinding(registry)
    })
  }

  /** 过期判断只清理同一份凭据；在锁内交回已替换它的当前绑定。 */
  public async disconnectExpiredSession(
    expected: CloudPasswordSession,
    assertCurrent: () => void
  ): Promise<CloudPasswordSession | null> {
    return this.#mutate((registry) => {
      assertCurrent()
      const current = this.#bound(registry)
      if (
        !current ||
        !this.#matches(registry, expected) ||
        current.accessExpiresAt !== expected.accessExpiresAt ||
        current.refreshExpiresAt !== expected.refreshExpiresAt ||
        !(Date.parse(current.refreshExpiresAt) <= Date.now())
      )
        return { registry, value: current }
      return { registry: this.#disconnectProductBinding(registry).registry, value: null }
    })
  }

  #disconnectProductBinding(registry: SharedCloudAccountRegistry): {
    registry: SharedCloudAccountRegistry
    value: boolean
  } {
    const accountId = registry.productBindings[this.#productId]
    const productBindings = { ...registry.productBindings, [this.#productId]: null }
    if (!accountId)
      return {
        registry: { ...registry, productBindings, updatedAt: new Date().toISOString() },
        value: false,
      }
    const sharedElsewhere = Object.entries(productBindings).some(
      ([productId, binding]) => productId !== this.#productId && binding === accountId
    )
    const sessions = { ...registry.sessions }
    if (!sharedElsewhere) delete sessions[accountId]
    return {
      registry: {
        ...registry,
        sessions,
        productBindings,
        lastUsedAccountId:
          registry.lastUsedAccountId === accountId && !sharedElsewhere
            ? (Object.keys(sessions)[0] ?? null)
            : registry.lastUsedAccountId,
        updatedAt: new Date().toISOString(),
      },
      value: !sharedElsewhere,
    }
  }

  async #mutate<T>(
    operation: (registry: SharedCloudAccountRegistry) => {
      readonly registry: SharedCloudAccountRegistry
      readonly value: T
    }
  ): Promise<T> {
    return this.#withLock(async () => {
      const existing = await this.#readRegistry()
      const registry: SharedCloudAccountRegistry = existing ?? {
        schemaVersion: 1,
        deviceId: this.options.createDeviceId
          ? await this.options.createDeviceId()
          : (deriveCloudDeviceId(await readMachineIdentifier()) ?? randomUUID()),
        sessions: Object.create(null),
        productBindings: Object.create(null),
        lastUsedAccountId: null,
        updatedAt: new Date().toISOString(),
      }
      const result = operation(registry)
      if (!existing || result.registry !== registry) await this.#writeRegistry(result.registry)
      return result.value
    })
  }

  #withBinding(
    registry: SharedCloudAccountRegistry,
    accountId: string
  ): SharedCloudAccountRegistry {
    return {
      ...registry,
      productBindings: { ...registry.productBindings, [this.#productId]: accountId },
      lastUsedAccountId: accountId,
      updatedAt: new Date().toISOString(),
    }
  }

  async #readRegistry(): Promise<Nullable<SharedCloudAccountRegistry>> {
    let encrypted: Buffer
    try {
      encrypted = await readFile(this.#registryPath)
    } catch (error) {
      if (readErrnoCode(error) === 'ENOENT') return null
      throw this.#storageError(error)
    }
    try {
      return parseSharedCloudAccountRegistry(
        JSON.parse(this.#secureStorage.decryptString(encrypted))
      )
    } catch (error) {
      throw this.#storageError(error)
    }
  }

  #storageError(error: unknown) {
    return new AppError(
      'STORAGE',
      this.options.unreadableMessage?.() ?? '读取 VelarOS 共享账号状态失败。',
      error
    )
  }

  async #writeRegistry(registry: SharedCloudAccountRegistry): Promise<void> {
    const encrypted = this.#secureStorage.encryptString(JSON.stringify(registry))
    await writeFileAtomically(this.#registryPath, encrypted, { mode: 0o600 })
  }

  async #withLock<T>(operation: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + MutationLockTimeoutMs
    const owner = `owner-${process.pid}-${randomUUID()}`
    await mkdir(this.options.rootDir, { recursive: true, mode: 0o700 })
    for (;;) {
      if (Date.now() >= deadline)
        throw new AppError(
          'STORAGE',
          this.options.busyMessage?.() ?? 'VelarOS 共享账号状态正由另一个产品更新，请稍后重试。'
        )
      try {
        await mkdir(this.#lockPath, { mode: 0o700 })
      } catch (error) {
        if (readErrnoCode(error) !== 'EEXIST') throw error
        await recoverAbandonedLock(this.#lockPath)
        await TimerScope.sleep(40, { label: 'shared-account-lock' })
        continue
      }
      try {
        await mkdir(join(this.#lockPath, owner), { mode: 0o700 })
      } catch (error) {
        await releaseLock(this.#lockPath)
        throw error
      }
      break
    }
    try {
      return await operation()
    } finally {
      await releaseLock(this.#lockPath, owner).catch((error: unknown) =>
        Log.tag('shared-cloud-account').warn('释放共享账号写入锁失败', error)
      )
    }
  }
}
