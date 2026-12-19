import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import dns from 'node:dns/promises'
import { httpFetch } from '@/modules/utils/request'

const originalFetch = globalThis.fetch
let lookupSpy: ReturnType<typeof spyOn<typeof dns, 'lookup'>>

beforeEach(() => {
  lookupSpy = spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never)
})

afterEach(() => {
  lookupSpy.mockRestore()
  globalThis.fetch = originalFetch
})

const stubFetch = (handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect })
}

describe('Upstream request wrapper', () => {
  test('HEAD metadata does not consume the resource body budget', async () => {
    stubFetch(async () =>
      Promise.resolve(
        new Response(null, {
          headers: { 'content-length': String(100 * 1024 * 1024) },
        }),
      ),
    )
    const response = await httpFetch('https://u.y.qq.com/audio', { method: 'HEAD' }).promise
    expect(response.raw.byteLength).toBe(0)
    expect(response.headers['content-length']).toBe(String(100 * 1024 * 1024))
  })
  test('rejects the public promise when an upstream request fails', async () => {
    stubFetch(async () => {
      throw new Error('upstream failed')
    })
    await expect(httpFetch('https://u.y.qq.com/failure').promise).rejects.toThrow('upstream failed')
  })

  test('bounds upstream response bodies before retaining them in memory', async () => {
    stubFetch(async () => Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 })))
    await expect(httpFetch('https://u.y.qq.com/large', { maxBytes: 4 }).promise).rejects.toThrow(
      'Remote response is too large',
    )
  })

  test('refuses non-allowlisted hosts without fetching', async () => {
    let calls = 0
    stubFetch(async () => {
      calls++
      return new Response('x')
    })
    await expect(httpFetch('https://example.com/audio').promise).rejects.toThrow(
      'Only built-in music source hosts are permitted',
    )
    await expect(httpFetch('https://127.0.0.1/audio').promise).rejects.toThrow(
      'Only built-in music source hosts are permitted',
    )
    expect(calls).toBe(0)
  })

  test('refuses private DNS answers for allowlisted hosts', async () => {
    lookupSpy.mockResolvedValue([{ address: '192.168.1.10', family: 4 }] as never)
    stubFetch(async () => new Response('x'))
    await expect(httpFetch('https://u.y.qq.com/audio').promise).rejects.toThrow('Private network URL is not allowed')
  })

  test('re-validates redirect hops and refuses private targets', async () => {
    let calls = 0
    stubFetch(async () => {
      calls++
      return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/internal' } })
    })
    await expect(httpFetch('https://u.y.qq.com/audio').promise).rejects.toThrow(
      'Only built-in music source hosts are permitted',
    )
    expect(calls).toBe(1)
  })
})
