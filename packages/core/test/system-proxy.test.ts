import { describe, expect, test } from 'bun:test'

import { SystemProxyTransport } from '../src/index.js'

describe('system proxy', () => {
  test('sends HTTP requests through the host session with the original request and signal', async () => {
    const request = new Request('https://example.com/', { method: 'POST', body: 'payload' })
    const { signal } = new AbortController()
    const response = new Response('received')
    const transport = new SystemProxyTransport(() => ({
      async fetch(input, init) {
        expect(input).toBe(request)
        expect(init.signal).toBe(signal)
        expect(init.bypassCustomProtocolHandlers).toBe(true)
        return response
      },
      resolveProxy: async () => 'DIRECT',
    }))

    expect(await transport.fetch(request, { signal })).toBe(response)
    await expect(transport.fetch('file:///tmp/document')).rejects.toThrow('只支持 HTTP 和 HTTPS')
  })

  test('resolves the actual target on each call and removes URL credentials', async () => {
    const targets: string[] = []
    let route = 'PROXY 127.0.0.1:7897; DIRECT'
    const transport = new SystemProxyTransport(() => ({
      fetch: async () => new Response(),
      async resolveProxy(url) {
        targets.push(url)
        return route
      },
    }))
    const original = { PATH: '/usr/bin', NO_PROXY: 'localhost' }

    expect(
      await transport.environmentFor('https://user:secret@example.com/project', original)
    ).toEqual({ ...original, https_proxy: 'http://127.0.0.1:7897' })
    route = 'SOCKS5 [::1]:1080'
    expect(await transport.environmentFor('http://example.com/', original)).toEqual({
      ...original,
      http_proxy: 'socks5h://[::1]:1080',
    })
    expect(targets).toEqual(['https://example.com/project', 'http://example.com/'])
    expect(original).toEqual({ PATH: '/usr/bin', NO_PROXY: 'localhost' })
  })

  test('honors DIRECT, explicit proxy environment and non-HTTP targets', async () => {
    let resolutions = 0
    const transport = new SystemProxyTransport(() => ({
      fetch: async () => new Response(),
      async resolveProxy() {
        resolutions += 1
        return 'DIRECT; PROXY proxy.example:8080'
      },
    }))
    const direct = { PATH: '/usr/bin' }
    const explicit = { ...direct, HTTPS_PROXY: 'http://explicit.example:8080' }
    const generic = { ...direct, all_proxy: 'http://explicit.example:8080' }

    expect(await transport.environmentFor('https://example.com', direct)).toEqual(direct)
    expect(await transport.environmentFor('https://example.com', explicit)).toEqual(explicit)
    expect(await transport.environmentFor('https://example.com', generic)).toEqual(generic)
    expect(await transport.environmentFor('git@example.com:project/repo', direct)).toEqual(direct)
    expect(resolutions).toBe(1)
  })

  test('surfaces a failed system resolution instead of launching a direct request', async () => {
    const transport = new SystemProxyTransport(() => ({
      fetch: async () => new Response(),
      resolveProxy: async () => 'UNKNOWN proxy.example:8080',
    }))

    await expect(transport.environmentFor('https://example.com', {})).rejects.toThrow(
      '系统未返回可用的 HTTP 代理路由'
    )
  })
})
