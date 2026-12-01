import { AppError } from '@velaros-ai/core/error'

/** 让宿主 HTTP 与能使用代理环境变量的子进程复用同一系统会话。 */
export interface SystemProxyTransportApi {
  /** 通过宿主的 HTTP 会话发送请求。 */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
  /** 按子进程实际访问的目标 URL 生成独立的代理环境。 */
  environmentFor(
    url: string | URL,
    environment: Record<string, string | undefined>
  ): Promise<Record<string, string | undefined>>
}

export class SystemProxyTransport implements SystemProxyTransportApi {
  private static readonly ProxySchemes: Readonly<Record<string, string>> = {
    PROXY: 'http',
    HTTPS: 'https',
    SOCKS4: 'socks4',
    SOCKS5: 'socks5h',
    SOCKS: 'socks4',
  }

  public constructor(
    private readonly getSession: () => {
      fetch(
        input: string | Request,
        init: RequestInit & { bypassCustomProtocolHandlers: true }
      ): Promise<Response>
      resolveProxy(url: string): Promise<string>
    },
    private readonly unsupportedProtocolError = (): Error =>
      new AppError('VALIDATION', '宿主请求只支持 HTTP 和 HTTPS。')
  ) {}

  public readonly fetch: SystemProxyTransportApi['fetch'] = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw this.unsupportedProtocolError()

    return this.getSession().fetch(input instanceof URL ? url.href : input, {
      ...init,
      bypassCustomProtocolHandlers: true,
    })
  }

  public readonly environmentFor: SystemProxyTransportApi['environmentFor'] = async (
    input,
    environment
  ) => {
    const url = URL.canParse(input) ? new URL(input) : null
    if (url?.protocol !== 'http:' && url?.protocol !== 'https:') return { ...environment }

    const variable = url.protocol === 'https:' ? 'https_proxy' : 'http_proxy'
    const hasExplicitProxy = Object.entries(environment).some(([key, value]) => {
      const name = key.toLowerCase()
      return value !== undefined && (name === variable || name === 'all_proxy')
    })
    if (hasExplicitProxy) return { ...environment }

    // 代理解析不需要 URL 中的登录凭据。
    url.username = ''
    url.password = ''
    const route = await this.getSession().resolveProxy(url.href)
    for (const candidate of route.split(';')) {
      const [kind, authority] = candidate.trim().split(/\s+/u)
      if (kind === 'DIRECT') return { ...environment }
      const schemes = SystemProxyTransport.ProxySchemes
      const scheme = kind && Object.hasOwn(schemes, kind) ? schemes[kind] : undefined
      if (scheme && authority) return { ...environment, [variable]: `${scheme}://${authority}` }
    }
    throw new AppError('UNAVAILABLE', '系统未返回可用的 HTTP 代理路由。')
  }
}
