import { describe, expect, test } from 'bun:test'
import { SourceResolver, type SongUrlRequest, type SongUrlResult } from '../frontend/player/src/react/source_resolver'
import type { Song } from '../frontend/player/src/react/types'

const song: Song = { source: 'wy', songmid: 'source-resolver-test', name: '测试歌曲' }

function createResolver(
  overrides: {
    request?: SongUrlRequest
    now?: () => number
    getSessionGeneration?: () => number
  } = {},
) {
  let now = 0
  let generation = 0
  const calls: Array<{
    quality: string
    enableAutoSwitchSource: boolean
    priority: string
  }> = []
  const request =
    overrides.request ??
    (async (_song, quality, _signal, enableAutoSwitchSource, priority) => {
      calls.push({ quality, enableAutoSwitchSource, priority })
      return { url: `https://example.test/${quality}/${enableAutoSwitchSource}/${calls.length}` }
    })
  const resolver = new SourceResolver({
    request,
    now: overrides.now ?? (() => now),
    getSessionGeneration: overrides.getSessionGeneration ?? (() => generation),
    ttlMs: 1000,
    maxEntries: 4,
  })
  return {
    resolver,
    calls,
    setNow: (value: number) => {
      now = value
    },
    setGeneration: (value: number) => {
      generation = value
    },
  }
}

describe('playback source resolver', () => {
  test('deduplicates concurrent requests and keeps a second consumer alive after cancellation', async () => {
    let release!: (value: SongUrlResult) => void
    const calls: string[] = []
    const { resolver } = createResolver({
      request: (_song, _quality, signal) => {
        calls.push('request')
        return new Promise<SongUrlResult>((resolve, reject) => {
          release = resolve
          signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), {
            once: true,
          })
        })
      },
    })
    const controller = new AbortController()
    const first = resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true }, controller.signal)
    const second = resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })

    controller.abort()
    await expect(first).rejects.toThrow('aborted')
    release({ url: 'https://example.test/result.flac' })

    expect((await second).url).toBe('https://example.test/result.flac')
    expect(calls).toEqual(['request'])
  })

  test('separates cache entries by automatic source switching policy', async () => {
    const { resolver, calls } = createResolver()

    await Promise.all([
      resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true }),
      resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: false }),
    ])
    await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })

    expect(calls).toEqual([
      { quality: 'flac', enableAutoSwitchSource: true, priority: 'high' },
      { quality: 'flac', enableAutoSwitchSource: false, priority: 'high' },
    ])
  })

  test('drops cached and in-flight results when the session generation changes', async () => {
    const { resolver, calls, setGeneration } = createResolver()

    const first = await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })
    setGeneration(1)
    const second = await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })

    expect(first.url).not.toBe(second.url)
    expect(calls).toHaveLength(2)
  })

  test('expires cached results and supports an explicit refresh', async () => {
    const { resolver, calls, setNow } = createResolver()

    await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })
    setNow(500)
    await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })
    expect(calls).toHaveLength(1)

    setNow(1000)
    await resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })
    await resolver.resolve(song, {
      quality: 'flac',
      enableAutoSwitchSource: true,
      refresh: true,
    })
    expect(calls).toHaveLength(3)
  })

  test('does not cache failed resolutions and forwards low-priority prefetches', async () => {
    let attempts = 0
    const calls: string[] = []
    const { resolver } = createResolver({
      request: async (_song, _quality, _signal, _auto, priority) => {
        calls.push(priority)
        attempts += 1
        if (attempts === 1) throw new Error('temporary failure')
        return { url: 'https://example.test/retry.flac' }
      },
    })

    await expect(resolver.resolve(song, { quality: 'flac', enableAutoSwitchSource: true })).rejects.toThrow(
      'temporary failure',
    )
    const result = await resolver.resolve(song, {
      quality: 'flac',
      enableAutoSwitchSource: true,
      priority: 'low',
    })

    expect(result.url).toBe('https://example.test/retry.flac')
    expect(calls).toEqual(['high', 'low'])
  })

  test('aborted requests cannot backfill the resolver cache after their late response', async () => {
    const releases: Array<(value: SongUrlResult) => void> = []
    const { resolver } = createResolver({
      request: () => {
        return new Promise<SongUrlResult>(resolve => {
          releases.push(resolve)
        })
      },
    })
    const policy = { quality: 'flac', enableAutoSwitchSource: true }
    const controller = new AbortController()
    const first = resolver.resolve(song, policy, controller.signal)
    controller.abort()
    await expect(first).rejects.toThrow('aborted')

    releases[0]!({ url: 'https://example.test/stale-after-abort.flac' })
    await Bun.sleep(0)
    expect(resolver.peek(song, policy)).toBeUndefined()

    const second = resolver.resolve(song, policy)
    expect(releases).toHaveLength(2)
    releases[1]!({ url: 'https://example.test/fresh-after-abort.flac' })
    expect((await second).url).toBe('https://example.test/fresh-after-abort.flac')
  })

  test('invalidated requests cannot backfill the resolver cache after their late response', async () => {
    const releases: Array<(value: SongUrlResult) => void> = []
    const { resolver } = createResolver({
      request: () => {
        return new Promise<SongUrlResult>(resolve => {
          releases.push(resolve)
        })
      },
    })
    const policy = { quality: 'flac', enableAutoSwitchSource: true }
    const first = resolver.resolve(song, policy)
    resolver.invalidate(song, policy)

    releases[0]!({ url: 'https://example.test/stale-after-invalidate.flac' })
    await first
    expect(resolver.peek(song, policy)).toBeUndefined()

    const second = resolver.resolve(song, policy)
    expect(releases).toHaveLength(2)
    releases[1]!({ url: 'https://example.test/fresh-after-invalidate.flac' })
    expect((await second).url).toBe('https://example.test/fresh-after-invalidate.flac')
  })
})
