export type VelarOSWebsiteMarket = 'cn' | 'global'
export type VelarOSAccountMarket = 'cn' | 'en'

export const VelarOSWebsiteOrigins: Readonly<Record<VelarOSWebsiteMarket, string>> = {
  cn: 'https://velaros.cn',
  global: 'https://global.velaros.cn',
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function isIpHostname(hostname: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/u.test(hostname) || hostname.includes(':')
}

function isKnownVelarOSWebsiteHostname(hostname: string): boolean {
  return Object.values(VelarOSWebsiteOrigins).some(
    (origin) => new URL(origin).hostname === hostname
  )
}

function normalizeOrigin(value: string): URL {
  const url = new URL(value)
  return new URL(url.origin)
}

/**
 * 官网公开入口的唯一来源。
 *
 * Cloud API 可以继续命中区域源站，但面向用户打开的页面永远使用正式域名。开发用
 * localhost 与受控的自定义域名仍可覆盖；签名路由若误把 API 源站 IP 写进官网字段，
 * 会在这里按市场纠正，而不会把 IP 暴露给浏览器。
 */
export function resolveVelarOSWebsiteOrigin(input: {
  readonly market: VelarOSWebsiteMarket
  readonly configuredOrigin: string
  readonly routedOrigin?: string
}): string {
  const configured = normalizeOrigin(input.configuredOrigin)
  if (isLoopbackHostname(configured.hostname)) return configured.origin
  if (!isKnownVelarOSWebsiteHostname(configured.hostname) && !isIpHostname(configured.hostname))
    return configured.origin

  if (input.routedOrigin) {
    const routed = normalizeOrigin(input.routedOrigin)
    const expected = new URL(VelarOSWebsiteOrigins[input.market])
    if (routed.hostname === expected.hostname) return routed.origin
  }

  return VelarOSWebsiteOrigins[input.market]
}

export function accountMarketToWebsiteMarket(
  market?: VelarOSAccountMarket
): VelarOSWebsiteMarket | undefined {
  switch (market) {
    case 'cn':
      return 'cn'
    case 'en':
      return 'global'
    default:
      return undefined
  }
}

export function resolveVelarOSWebsiteMarket(input: {
  readonly configuredMarket?: string
  readonly locale: string
  readonly timeZone: string
}): VelarOSWebsiteMarket {
  if (input.configuredMarket === 'cn' || input.configuredMarket === 'global')
    return input.configuredMarket
  return input.locale.toLowerCase() === 'zh-cn' || input.timeZone === 'Asia/Shanghai'
    ? 'cn'
    : 'global'
}
