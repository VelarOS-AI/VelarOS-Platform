import { isBlank, isEmpty, Log, toNullable, toOptional } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import { TimerScope } from '@velaros-ai/core/utils/TimerScope'

import type {
  CreateModelRuntimeCompositionOptions,
  ProviderModelCatalogAttribution,
} from '../../contract/requires'
import type {
  ChatProviderId,
  ListProviderModelsRequest,
  ModelProviderPreset,
  ModelProviderValidationKind,
  ProviderModelCatalog,
  ProviderModelCatalogEntry,
  ValidateProviderRuntimeRequest,
} from '../../types/model'
import type { RemoteProviderModelEntry } from '../../types/providers'
import type { ProviderScriptRegistryPort } from '../../types/scripts'
import { resolveProviderModelContextWindow } from '../../utils/catalog/context-windows'
import { filterModelsForPurpose } from '../../utils/catalog/embedding'
import { isOpenAiMediaProvider, openAiMediaKind } from '../../utils/catalog/model-selection'
import {
  canListRemoteProviderModels,
  createEmptyRemoteCatalog,
  createProviderModelListRequest,
  createProviderValidationRequest,
  labelGatewayModelSources,
  normalizeProviderErrorMessage,
  readRemoteModelEntries,
} from '../../utils/catalog-http'
import { ModelTuning } from '../../utils/tuning'
import { readProviderErrorBody } from '../../utils/wire/fetch-shims'

import type { ModelProviderCollectionApi } from './ModelProviderCollection'
import { ProviderModelCatalogCache } from './ProviderModelCatalogCache'

/** 建目录服务要什么：provider 集合必给，其余按宿主能力注入。 */
export interface ProviderModelCatalogServiceOptions {
  /** 本装配的 provider 集合。 */
  readonly providerCollection: ModelProviderCollectionApi
  /** 只有暴露 provider script 的装配才要传。 */
  readonly providerScriptRegistry?: ProviderScriptRegistryPort
  /** 宿主注入的 transport，让测试与非浏览器运行时都显式。 */
  readonly fetch?: typeof globalThis.fetch
  /** 内置远端目录可按供应商使用专用传输。 */
  readonly fetchForProvider?: CreateModelRuntimeCompositionOptions['fetchForProvider']
  /** 一次目录或凭据探测的硬超时，毫秒，包含响应正文读取。 */
  readonly timeoutMs?: number
  /** OpenRouter 的请求归属信息。 */
  readonly attribution?: ProviderModelCatalogAttribution
}

/**
 * provider 无关的动态模型发现。
 *
 * provider 的端点形状、鉴权头与响应解析属于 model 域；
 * 什么时候发现、凭据存哪、目录怎么投影到 IPC 与界面，是产品的事。
 * 一个装配只有一份，缓存、归属与失效都跟着这一份走。
 */
export interface ProviderModelCatalogApi {
  /** 按远端协议或供应商脚本验证凭据；缺密钥不请求网络，专用运行时返回不支持直接探测。 */
  validateProviderRuntime(
    request: ValidateProviderRuntimeRequest,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; message: Nullable<string> }>
  /** 列出这个鉴权作用域下的模型；每次调用都强制刷新一次快照。 */
  listProviderModels(
    request: ListProviderModelsRequest,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalog>
  /** 取某个具体模型的能力；命中未过期的快照就不再发请求。 */
  resolveModelCapabilities(
    request: ListProviderModelsRequest & { model: string },
    signal?: AbortSignal
  ): Promise<ProviderModelCatalogEntry | undefined>
  /** 宿主更新目录来源后显式失效；不给请求就整张表清掉。 */
  invalidateProviderModels(request?: ListProviderModelsRequest): void
  /** 设置请求归属信息；不改变模型或鉴权作用域。 */
  setAttribution(attribution: ProviderModelCatalogAttribution): void
}

export class ProviderModelCatalogService implements ProviderModelCatalogApi {
  private static readonly MediaCatalogTimeoutMs = 3500
  private readonly log = Log.tag('ProviderModelCatalogService')
  private readonly providerCollection: ModelProviderCollectionApi
  private readonly providerScriptRegistry?: ProviderScriptRegistryPort
  private readonly fetchForProvider: (provider: ChatProviderId) => typeof globalThis.fetch
  private readonly timeoutMs: number
  private attribution: ProviderModelCatalogAttribution
  private readonly snapshots = new ProviderModelCatalogCache()
  private readonly scriptVersions = new WeakMap<object, number>()
  private nextScriptVersion = 1

  public constructor(options: ProviderModelCatalogServiceOptions) {
    this.providerCollection = options.providerCollection
    this.providerScriptRegistry = options.providerScriptRegistry
    const defaultFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
    const resolveProviderFetch = options.fetchForProvider
    this.fetchForProvider = (provider) => resolveProviderFetch?.(provider) ?? defaultFetch
    this.timeoutMs = Math.max(1, options.timeoutMs ?? ModelTuning.catalog.requestTimeoutMs)
    this.attribution = options.attribution ?? {}
  }

  public async validateProviderRuntime(
    request: ValidateProviderRuntimeRequest,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; message: Nullable<string> }> {
    signal?.throwIfAborted()
    const preset = this.getProviderPreset(request.provider)
    if (
      !canListRemoteProviderModels(preset.validationKind) &&
      preset.validationKind !== 'provider-script'
    )
      return { ok: false, message: `${preset.label} 由专用运行时管理，请通过对应服务验证连接。` }
    const resolvedRequest = { ...request, apiKey: this.providerCollection.resolveApiKey(request) }
    if (isBlank(resolvedRequest.apiKey) && !preset.apiKeyOptional)
      return { ok: false, message: null }
    const baseURL = this.providerCollection.resolveBaseURL(request)
    const timers = new TimerScope({ name: 'ProviderRuntimeValidation' })
    try {
      return await timers.withTimeout(
        this.timeoutMs,
        async (operationSignal) => {
          if (preset.validationKind === 'provider-script') {
            if (!this.providerScriptRegistry)
              return { ok: false, message: `${preset.label} provider script 未注入。` }
            return this.providerScriptRegistry.validateProviderRuntime(
              { ...resolvedRequest, baseURL },
              operationSignal
            )
          }
          const probe = createProviderValidationRequest(
            resolvedRequest,
            baseURL,
            preset.validationKind,
            this.attribution
          )
          const response = await this.fetchForProvider(request.provider)(probe.url, {
            method: 'GET',
            headers: [...probe.headers],
            signal: operationSignal,
          })
          if (response.ok) {
            await response.body?.cancel()
            return { ok: true, message: null }
          }
          return {
            ok: false,
            message: normalizeProviderErrorMessage(
              preset.label,
              response.status,
              await readProviderErrorBody(response, operationSignal)
            ),
          }
        },
        { label: `model.provider.validate:${request.provider}`, signal }
      )
    } catch (error) {
      signal?.throwIfAborted()
      if (
        error instanceof DOMException &&
        (error.name === 'AbortError' || error.name === 'TimeoutError')
      )
        return { ok: false, message: `${preset.label} 校验请求超时` }
      throw error
    } finally {
      timers.dispose()
    }
  }

  public async listProviderModels(
    request: ListProviderModelsRequest,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalog> {
    return this.loadCatalogSnapshot(request, true, signal)
  }

  /** 运行时与设置页复用同一份鉴权作用域目录，首次读取和过期后查询均可取消。 */
  public async resolveModelCapabilities(
    request: ListProviderModelsRequest & { model: string },
    signal?: AbortSignal
  ): Promise<ProviderModelCatalogEntry | undefined> {
    const catalog = await this.loadCatalogSnapshot(request, false, signal)
    return catalog.models.find((entry) => entry.id === request.model)
  }

  public invalidateProviderModels(request?: ListProviderModelsRequest): void {
    this.snapshots.invalidate(request ? this.createSnapshotKey(request) : undefined)
  }

  public setAttribution(attribution: ProviderModelCatalogAttribution): void {
    this.attribution = { ...attribution }
  }

  private createSnapshotKey(request: ListProviderModelsRequest): string {
    const script = this.providerScriptRegistry?.getProviderScript(request.provider)
    if (script && !this.scriptVersions.has(script)) {
      this.scriptVersions.set(script, this.nextScriptVersion++)
    }
    // 密钥参与精确隔离；私有缓存既不序列化也不输出这个键，避免弱 hash 碰撞串用能力。
    return JSON.stringify([
      request.provider,
      this.providerCollection.resolveBaseURL(request),
      this.providerCollection.resolveApiKey(request),
      toNullable(request.adapter),
      request.purpose ?? 'chat',
      request.defaultModel ?? '',
      script ? this.scriptVersions.get(script) : 0,
    ])
  }

  private loadCatalogSnapshot(
    request: ListProviderModelsRequest,
    refresh: boolean,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalog> {
    return this.snapshots.load(
      this.createSnapshotKey(request),
      async (operationSignal) => {
        const timers = new TimerScope({ name: 'ProviderModelCatalogSnapshot' })
        try {
          return await timers.withTimeout(
            this.timeoutMs,
            (timeoutSignal) => this.fetchProviderModels(request, timeoutSignal),
            { signal: operationSignal }
          )
        } catch (error) {
          operationSignal.throwIfAborted()
          return createEmptyRemoteCatalog(request.provider, Date.now(), AppError.getMessage(error))
        } finally {
          timers.dispose()
        }
      },
      { refresh, signal }
    )
  }

  private async fetchProviderModels(
    request: ListProviderModelsRequest,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalog> {
    const fetchedAt = Date.now()
    const preset = this.getProviderPreset(request.provider)
    const resolvedRequest = {
      ...request,
      apiKey: this.providerCollection.resolveApiKey(request),
    }

    if (preset.validationKind === 'provider-script')
      return this.listProviderScriptModels(resolvedRequest, preset, fetchedAt, signal)

    if (!canListRemoteProviderModels(preset.validationKind))
      return createEmptyRemoteCatalog(
        request.provider,
        fetchedAt,
        `${preset.label} 未提供动态模型目录，请由宿主提供目录或手动指定模型。`
      )

    if (
      isBlank(resolvedRequest.apiKey) &&
      !preset.apiKeyOptional &&
      preset.validationKind !== 'openrouter-key'
    )
      return createEmptyRemoteCatalog(
        request.provider,
        fetchedAt,
        `${preset.label} API Key 未配置。`
      )

    const baseURL = this.providerCollection.resolveBaseURL({
      provider: request.provider,
      baseURL: request.baseURL,
    })

    try {
      const remoteModels = await this.listRemoteProviderModels(
        resolvedRequest,
        baseURL,
        preset,
        signal
      )
      return {
        provider: request.provider,
        source: 'remote',
        models: filterModelsForPurpose(request.purpose, remoteModels),
        fetchedAt,
      }
    } catch (error) {
      return createEmptyRemoteCatalog(request.provider, fetchedAt, AppError.getMessage(error))
    }
  }

  private getProviderPreset(provider: ChatProviderId): ModelProviderPreset {
    const preset = this.providerCollection
      .listPresets()
      .find((candidate) => candidate.id === provider)
    if (preset) return preset

    this.providerCollection.requireOperationalManifest(provider)
    throw new AppError('VALIDATION', `未知模型 provider：${provider}`)
  }

  private async listProviderScriptModels(
    request: ListProviderModelsRequest,
    preset: ModelProviderPreset,
    fetchedAt: number,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalog> {
    if (!this.providerScriptRegistry?.supportsProvider(request.provider))
      return createEmptyRemoteCatalog(
        request.provider,
        fetchedAt,
        `${preset.label} provider script 未注入。`
      )

    try {
      const models = await this.providerScriptRegistry.listProviderModels(
        { ...request, baseURL: this.providerCollection.resolveBaseURL(request) },
        signal
      )
      return {
        provider: request.provider,
        source: 'remote',
        models: filterModelsForPurpose(
          request.purpose,
          this.normalizeModels(request.provider, models)
        ),
        fetchedAt,
      }
    } catch (error) {
      signal?.throwIfAborted()
      return createEmptyRemoteCatalog(request.provider, fetchedAt, AppError.getMessage(error))
    }
  }

  private async listRemoteProviderModels(
    request: ListProviderModelsRequest,
    baseURL: string,
    preset: ModelProviderPreset,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalogEntry[]> {
    const listRequest = createProviderModelListRequest(
      request,
      baseURL,
      preset.validationKind,
      this.attribution
    )
    const headers = new Headers()
    for (const [name, value] of listRequest.headers) headers.append(name, value)
    // 外层目录请求拥有完整期限，响应头与正文读取共用同一取消信号。
    const fetch = this.fetchForProvider(request.provider)
    const response = await fetch(listRequest.url, { method: 'GET', headers, signal })
    if (!response.ok) {
      throw new AppError(
        'NETWORK',
        normalizeProviderErrorMessage(
          preset.label,
          response.status,
          await readProviderErrorBody(response, signal)
        )
      )
    }

    const models = this.parseRemoteProviderModels(
      request.provider,
      preset.validationKind,
      await response.json()
    )
    if (request.purpose === 'embedding') return models
    if (isOpenAiMediaProvider(request.provider))
      return models.map((model) => ({ ...model, mediaGeneration: openAiMediaKind(model.id) }))
    if (request.provider !== 'openrouter' || new URL(baseURL).origin !== 'https://openrouter.ai')
      return models
    const mediaModels = await this.listOpenRouterMediaModels(fetch, baseURL, headers, signal)
    const entries = new Map(models.map((model) => [model.id, model]))
    for (const model of mediaModels) entries.set(model.id, { ...entries.get(model.id), ...model })
    return [...entries.values()]
  }

  private async listOpenRouterMediaModels(
    fetch: typeof globalThis.fetch,
    baseURL: string,
    headers: Headers,
    signal?: AbortSignal
  ): Promise<ProviderModelCatalogEntry[]> {
    const deadline = AbortSignal.timeout(ProviderModelCatalogService.MediaCatalogTimeoutMs)
    const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline
    const catalogs = [
      ['image', 'images/models'],
      ['video', 'videos/models'],
      ['audio', 'models?output_modalities=speech'],
    ] as const
    const results = await Promise.allSettled(
      catalogs.map(async ([mediaGeneration, path]) => {
        const response = await fetch(`${baseURL.replace(/\/+$/u, '')}/${path}`, {
          headers,
          signal: requestSignal,
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new AppError('UNAVAILABLE', `媒体目录请求失败：HTTP ${response.status}`)
        }
        return readRemoteModelEntries('openrouter-key', await response.json())
          .map((entry) => ({
            ...entry,
            label: entry.label ?? entry.id,
            mediaGeneration,
          }))
          .filter((entry) => mediaGeneration !== 'audio' || entry.speechVoice)
      })
    )
    signal?.throwIfAborted()
    return results.flatMap((result) => {
      if (result.status === 'fulfilled') return result.value
      this.log.debug('媒体模型目录不可用', { error: AppError.getMessage(result.reason) })
      return []
    })
  }

  private parseRemoteProviderModels(
    provider: ChatProviderId,
    validationKind: ModelProviderValidationKind,
    payload: unknown
  ): ProviderModelCatalogEntry[] {
    const entries = readRemoteModelEntries(validationKind, payload)
    return this.normalizeModels(
      provider,
      this.getProviderPreset(provider).baseURLConfigurable
        ? labelGatewayModelSources(entries)
        : entries
    )
  }

  private normalizeModels(
    provider: ChatProviderId,
    values: ReadonlyArray<RemoteProviderModelEntry | ProviderModelCatalogEntry>
  ): ProviderModelCatalogEntry[] {
    const seen = new Set<string>()
    const models: ProviderModelCatalogEntry[] = []
    // preset 取一次就够：`getProviderPreset` 每次都重建全部 provider 预设与目录，
    // 放在循环里时 OpenRouter 的几百条 `/models` 会把它重建几百遍。
    const presetModels = this.getProviderPreset(provider).providerScript?.models

    for (const value of values) {
      const id = value.id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const presetModel = presetModels?.find((candidate) => candidate.id === id)
      models.push({
        id,
        label: value.label?.trim() || presetModel?.label || id,
        contextWindow: toOptional(
          value.contextWindow ??
            presetModel?.contextWindow ??
            resolveProviderModelContextWindow(provider, id)
        ),
        inputModalities: [value.inputModalities, presetModel?.inputModalities].find(
          (modalities) => !isEmpty(modalities ?? [])
        ),
      })
    }

    return models
  }
}
