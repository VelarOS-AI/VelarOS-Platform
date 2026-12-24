import { createPublicKey, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import {
  isArray,
  isBoolean,
  isEmpty,
  isPlainObject,
  isPresent,
  isString,
  readErrnoCode,
  stableStringify,
} from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { logRuntime } from '@velaros-ai/velaros/core/logger'
import { fetchWithTimeout } from '@velaros-ai/velaros/core/utils/fetchWithTimeout'
import { writeJsonFileAtomically } from '@velaros-ai/velaros/core/utils/FilePersistence'

import type { Nullable } from '../contracts/Common.js'
import {
  resolveVelarOSWebsiteOrigin,
  type VelarOSWebsiteMarket,
} from '../contracts/OfficialWebsite.js'

export type CloudMarket = VelarOSWebsiteMarket

/** 已验签路由的持久化端口，位置由宿主组合根提供。 */
export interface CloudRoutingManifestStoreApi {
  load(): Promise<unknown>
  save(manifest: unknown): Promise<void>
}

export class CloudRoutingManifestStore implements CloudRoutingManifestStoreApi {
  public constructor(private readonly path: string) {}

  public async load(): Promise<unknown> {
    const raw = await readFile(this.path, 'utf8')
    return JSON.parse(raw) as unknown
  }

  public async save(manifest: unknown): Promise<void> {
    await writeJsonFileAtomically(this.path, manifest, {
      mode: 0o600,
      trailingNewline: true,
    })
  }
}

export interface CloudOrigin {
  readonly id: string
  readonly baseUrl: string
  readonly priority: number
  readonly enabled: boolean
  readonly dataSourceId: string
}

export interface CloudRoutingManifestPayload {
  readonly schemaVersion: 1
  readonly revision: number
  readonly market: CloudMarket
  readonly issuedAt: string
  readonly expiresAt: string
  readonly cloudOrigins: readonly CloudOrigin[]
  readonly websiteBaseUrl?: string
}

export interface SignedCloudRoutingManifest extends CloudRoutingManifestPayload {
  readonly attestation: {
    readonly algorithm: 'ed25519'
    readonly keyId: string
    readonly signature: string
  }
}

export const EmbeddedCloudBaseUrl = 'https://8.152.209.233/api'
export const CloudRoutingPublicKeySpki =
  'MCowBQYDK2VwAyEAvv9nJ//GTP8YW+E5A35KZ9RMN1fJigmja7wcCc3gUks='
export const CloudRoutingMinimumRevision = 2

export function cloudRoutingManifestUrls(market: CloudMarket): readonly string[] {
  return market === 'cn'
    ? [
        'https://8.152.209.233/velaros-desktop-routing.cn.json',
        'https://global.velaros.cn/velaros-desktop-routing.cn.json',
      ]
    : [
        'https://global.velaros.cn/velaros-desktop-routing.global.json',
        'https://8.152.209.233/velaros-desktop-routing.global.json',
      ]
}

/** 路由签名只排除清单声明的签名字段，排序由 Core 提供。 */
export function canonicalizeCloudRoutingManifest(manifest: CloudRoutingManifestPayload): string {
  return stableStringify(manifest, { omitKeys: ['attestation'], rejectCircular: true })
}

function routeUrl(value: string, kind: 'api' | 'website') {
  const url = URL.parse(value)
  if (
    !url ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (kind === 'api' ? !['/api', '/api/'].includes(url.pathname) : url.pathname !== '/')
  ) {
    throw new AppError(
      'SECURITY',
      kind === 'api' ? 'Cloud 路由只允许 HTTPS 或本机测试地址。' : 'Cloud 路由包含无效官网地址。'
    )
  }
  return url
}

export function normalizeBaseUrl(value: string): string {
  return routeUrl(value, 'api').origin + '/api'
}

export function normalizeWebsiteOrigin(value: string): string {
  return routeUrl(value, 'website').origin
}

/** 清单顶层结构守卫（源站条目由 isCloudOriginShape 逐条校验，与类型同居单源）。 */
function isSignedCloudRoutingManifestShape(value: unknown): value is SignedCloudRoutingManifest {
  if (!isPlainObject(value)) return false
  return (
    value.schemaVersion === 1 &&
    Number.isSafeInteger(value.revision) &&
    (value.market === 'cn' || value.market === 'global') &&
    isString(value.issuedAt) &&
    isString(value.expiresAt) &&
    (value.websiteBaseUrl === undefined || isString(value.websiteBaseUrl)) &&
    isArray(value.cloudOrigins) &&
    isPlainObject(value.attestation) &&
    value.attestation.algorithm === 'ed25519' &&
    isString(value.attestation.keyId) &&
    isString(value.attestation.signature)
  )
}

/** 校验每个源站的身份、优先级和账户数据源。 */
function isCloudOriginShape(origin: unknown): origin is CloudOrigin {
  return (
    isPlainObject(origin) &&
    isString(origin.id) &&
    isString(origin.baseUrl) &&
    Number.isSafeInteger(origin.priority) &&
    isBoolean(origin.enabled) &&
    isString(origin.dataSourceId) &&
    origin.dataSourceId.trim().length > 0
  )
}

/** 解析来自磁盘或网络的不可信路由清单。 */
function parseManifest(value: unknown): SignedCloudRoutingManifest {
  if (!isSignedCloudRoutingManifestShape(value)) {
    throw new AppError('SECURITY', 'Cloud 路由清单格式无效。')
  }
  for (const origin of value.cloudOrigins) {
    if (!isCloudOriginShape(origin)) {
      throw new AppError('SECURITY', 'Cloud 路由源站格式无效。')
    }
  }
  return value
}

const ManifestRequestTimeoutMs = 3_000
const log = logRuntime.tag('cloud-routing')

export interface CloudEndpointResolverOptions {
  readonly market: CloudMarket
  readonly embeddedBaseUrl: string
  readonly overrideBaseUrl?: string
  readonly manifestUrls: readonly string[]
  readonly routingPublicKeySpki: string
  readonly minimumRevision: number
  readonly manifestStore: CloudRoutingManifestStoreApi
  readonly fetchImpl?: typeof fetch
  readonly now?: () => Date
  readonly refreshIntervalMs?: number
}

/** 维护当前市场的已验签路由、并发缓存读取和网络刷新。 */
export interface CloudEndpointResolverApi {
  currentBaseUrl(): string
  currentWebsiteOrigin(fallback: string, market?: VelarOSWebsiteMarket): string
  candidates(): Promise<readonly string[]>
  markHealthy(baseUrl: string): void
  expectedDataSourceId(baseUrl: string): string | undefined
}

export class CloudEndpointResolver implements CloudEndpointResolverApi {
  readonly #options: CloudEndpointResolverOptions
  readonly #publicKey: ReturnType<typeof createPublicKey>
  readonly #embeddedBaseUrl: string
  readonly #overrideBaseUrl?: string
  #manifest: Nullable<SignedCloudRoutingManifest> = null
  #cacheLoad?: Promise<void>
  #lastRefreshAt: Nullable<number> = null
  #refreshing: Nullable<Promise<void>> = null
  #healthyBaseUrl: Nullable<string> = null

  public constructor(options: CloudEndpointResolverOptions) {
    this.#options = options
    this.#embeddedBaseUrl = normalizeBaseUrl(options.embeddedBaseUrl)
    this.#overrideBaseUrl = options.overrideBaseUrl?.trim()
      ? normalizeBaseUrl(options.overrideBaseUrl)
      : undefined
    this.#publicKey = createPublicKey({
      key: Buffer.from(options.routingPublicKeySpki, 'base64'),
      format: 'der',
      type: 'spki',
    })
  }

  public currentBaseUrl(): string {
    if (this.#overrideBaseUrl) return this.#overrideBaseUrl
    return this.#candidates()[0]!
  }

  public currentWebsiteOrigin(
    fallback: string,
    market: VelarOSWebsiteMarket = this.#options.market
  ): string {
    const manifest = this.#activeManifest()
    const routedOrigin =
      market === this.#options.market && manifest?.websiteBaseUrl
        ? normalizeWebsiteOrigin(manifest.websiteBaseUrl)
        : undefined
    return resolveVelarOSWebsiteOrigin({
      market,
      configuredOrigin: normalizeWebsiteOrigin(fallback),
      routedOrigin,
    })
  }

  public async candidates(): Promise<readonly string[]> {
    if (this.#overrideBaseUrl) return [this.#overrideBaseUrl]
    await this.#loadCacheOnce()
    await this.#refreshIfNeeded()
    return this.#candidates()
  }

  #candidates(): string[] {
    const candidates = [...this.#orderedOrigins(), this.#embeddedBaseUrl]
    const current = this.#healthyBaseUrl
    const ordered =
      current && candidates.includes(current)
        ? [current, ...candidates.filter((candidate) => candidate !== current)]
        : candidates
    return [...new Set(ordered)]
  }

  public markHealthy(baseUrl: string): void {
    const normalized = normalizeBaseUrl(baseUrl)
    const admitted = this.#overrideBaseUrl
      ? normalized === this.#overrideBaseUrl
      : normalized === this.#embeddedBaseUrl || this.#orderedOrigins().includes(normalized)
    if (admitted) this.#healthyBaseUrl = normalized
  }

  public expectedDataSourceId(baseUrl: string): string | undefined {
    const normalized = normalizeBaseUrl(baseUrl)
    return this.#activeManifest()?.cloudOrigins.find(
      (origin) => origin.enabled && normalizeBaseUrl(origin.baseUrl) === normalized
    )?.dataSourceId
  }

  #loadCacheOnce(): Promise<void> {
    this.#cacheLoad ??= this.#loadCache()
    return this.#cacheLoad
  }

  async #loadCache(): Promise<void> {
    try {
      const cached = parseManifest(await this.#options.manifestStore.load())
      this.#acceptManifest(cached)
    } catch (error) {
      if (readErrnoCode(error) !== 'ENOENT') {
        log.warn('忽略无效的 Cloud 路由缓存', error)
      }
    }
  }

  async #refreshIfNeeded(): Promise<void> {
    if (this.#refreshing) return this.#refreshing
    const now = (this.#options.now ?? (() => new Date()))().getTime()
    if (
      isPresent(this.#lastRefreshAt) &&
      now - this.#lastRefreshAt < (this.#options.refreshIntervalMs ?? 15 * 60_000)
    )
      return
    this.#lastRefreshAt = now
    const operation = this.#refresh().finally(() => {
      if (this.#refreshing === operation) this.#refreshing = null
    })
    this.#refreshing = operation
    return operation
  }

  async #refresh(): Promise<void> {
    const fetchImpl = this.#options.fetchImpl ?? fetch
    for (const url of this.#options.manifestUrls) {
      try {
        const manifest = await fetchWithTimeout(
          url,
          {
            headers: { Accept: 'application/json' },
          },
          async (response) => {
            if (!response.ok) {
              await response.body?.cancel()
              return null
            }
            return parseManifest(await response.json())
          },
          {
            fetch: fetchImpl,
            timeoutMs: ManifestRequestTimeoutMs,
          }
        )
        if (!manifest) continue
        this.#acceptManifest(manifest)
        await this.#options.manifestStore.save(manifest)
        return
      } catch (error) {
        log.warn('Cloud 路由发布点暂时不可用', { url, error })
      }
    }
  }

  #acceptManifest(manifest: SignedCloudRoutingManifest): void {
    const now = (this.#options.now ?? (() => new Date()))().getTime()
    const issuedAt = Date.parse(manifest.issuedAt)
    const expiresAt = Date.parse(manifest.expiresAt)
    if (
      manifest.market !== this.#options.market ||
      manifest.revision < this.#options.minimumRevision ||
      !Number.isFinite(issuedAt) ||
      !Number.isFinite(expiresAt) ||
      issuedAt > now + 5 * 60_000 ||
      expiresAt <= now ||
      expiresAt <= issuedAt ||
      (this.#manifest && manifest.revision < this.#manifest.revision)
    ) {
      throw new AppError('SECURITY', 'Cloud 路由清单市场、时间或版本无效。')
    }
    const { attestation: _attestation, ...payload } = manifest
    const signature = Buffer.from(manifest.attestation.signature, 'base64url')
    if (
      signature.byteLength !== 64 ||
      !verify(
        null,
        Buffer.from(canonicalizeCloudRoutingManifest(payload), 'utf8'),
        this.#publicKey,
        signature
      )
    ) {
      throw new AppError('SECURITY', 'Cloud 路由清单签名无效。')
    }
    if (isEmpty(manifest.cloudOrigins.filter((origin) => origin.enabled))) {
      throw new AppError('SECURITY', 'Cloud 路由清单没有可用源站。')
    }
    if (
      new Set(manifest.cloudOrigins.map((origin) => origin.id)).size !==
      manifest.cloudOrigins.length
    ) {
      throw new AppError('SECURITY', 'Cloud 路由清单包含重复源站。')
    }
    if (
      new Set(
        manifest.cloudOrigins
          .filter((origin) => origin.enabled)
          .map((origin) => origin.dataSourceId)
      ).size !== 1
    ) {
      throw new AppError('SECURITY', '同一市场的 Cloud 源站必须属于同一账户数据源。')
    }
    for (const origin of manifest.cloudOrigins) normalizeBaseUrl(origin.baseUrl)
    if (manifest.websiteBaseUrl !== undefined) normalizeWebsiteOrigin(manifest.websiteBaseUrl)
    this.#manifest = manifest
    if (
      this.#healthyBaseUrl &&
      !manifest.cloudOrigins.some(
        (origin) => origin.enabled && normalizeBaseUrl(origin.baseUrl) === this.#healthyBaseUrl
      )
    ) {
      this.#healthyBaseUrl = null
    }
  }

  // 保留已验签的最高版本以拒绝回滚。过期清单不再参与任何一次查询。
  #activeManifest() {
    const now = this.#options.now?.().getTime() ?? Date.now()
    return this.#manifest && Date.parse(this.#manifest.expiresAt) > now ? this.#manifest : null
  }

  #orderedOrigins(): string[] {
    const manifest = this.#activeManifest()
    if (!manifest) return []
    return manifest.cloudOrigins
      .filter((origin) => origin.enabled)
      .sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id))
      .map((origin) => normalizeBaseUrl(origin.baseUrl))
  }
}

/** 组合根创建一份路由解析器并向账号请求注入其公开面。 */
export function createCloudEndpointResolver(
  options: CloudEndpointResolverOptions
): CloudEndpointResolverApi {
  return new CloudEndpointResolver(options)
}
