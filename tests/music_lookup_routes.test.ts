import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as sdk from '@/modules/utils/musicSdk'
import { createMusicLookupRouter } from '@/server/routes/musicLookupRoutes'
import { clearPublicCatalogCache } from '@/server/services/publicCatalogCache'

beforeEach(() => clearPublicCatalogCache())

describe('music lookup route validation', () => {
  test('rejects unsupported sources and search types with 400', async () => {
    const router = createMusicLookupRouter()
    for (const query of ['source=kw&name=test', 'source=wy&name=test&type=unknown']) {
      const response = await router.handle(new Request(`http://localhost/api/music/search?${query}`))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 400, success: false })
    }
  })

  test('rejects unsupported sources on detail endpoints with 400', async () => {
    const router = createMusicLookupRouter()
    for (const path of [
      '/api/music/artistDetail?id=1&source=kw',
      '/api/music/artistAlbums?id=1&source=kw',
      '/api/music/artistSongs?id=1&source=kw',
      '/api/music/albumSongs?id=1&source=kw',
    ]) {
      const response = await router.handle(new Request(`http://localhost${path}`))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 400, success: false })
    }
  })

  test('forwards the browser abort signal to every lookup adapter', async () => {
    const router = createMusicLookupRouter()
    const controller = new AbortController()
    const received: Array<AbortSignal | undefined> = []
    const capture = async <T>(signal: AbortSignal | undefined, result: T) => {
      received.push(signal)
      return result
    }
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      tipSearch: {
        search: (_name: string, signal?: AbortSignal) => capture(signal, []),
      },
      extendDetail: {
        getArtistDetail: (id: string, signal?: AbortSignal) => capture(signal, { id }),
        getArtistAlbums: (id: string, _page: number, _limit: number, signal?: AbortSignal) =>
          capture(signal, { id, list: [], total: 0 }),
        getArtistSongs: (id: string, page: number, limit: number, _order: string, signal?: AbortSignal) =>
          capture(signal, { list: [], total: 0, page, limit }),
        getAlbumSongs: (id: string, signal?: AbortSignal) => capture(signal, { id, list: [], total: 0 }),
      },
    } as any)
    try {
      for (const path of [
        '/api/music/tipSearch?name=test&source=wy',
        '/api/music/artistDetail?id=1&source=wy',
        '/api/music/artistAlbums?id=1&source=wy',
        '/api/music/artistSongs?id=1&source=wy&page=1',
        '/api/music/albumSongs?id=1&source=wy',
      ]) {
        const response = await router.handle(
          new Request(`http://localhost${path}`, {
            signal: controller.signal,
          }),
        )
        expect(response.status).toBe(200)
      }
      expect(received).toHaveLength(5)
      expect(received.every(signal => signal === controller.signal)).toBe(true)
    } finally {
      source.mockRestore()
    }
  })

  test('returns 499 when an upstream lookup rejects after the client aborts', async () => {
    const router = createMusicLookupRouter()
    const controller = new AbortController()
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      tipSearch: {
        search: (_name: string, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            })
          }),
      },
    } as any)
    try {
      const pending = router.handle(
        new Request('http://localhost/api/music/tipSearch?name=test&source=wy', {
          signal: controller.signal,
        }),
      )
      controller.abort()
      expect((await pending).status).toBe(499)
    } finally {
      source.mockRestore()
    }
  })

  test('reuses source search results for identical requests', async () => {
    const router = createMusicLookupRouter()
    let calls = 0
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      musicSearch: {
        search: async () => {
          calls++
          return { list: [{ source: 'wy', songmid: '1', name: 'Song', singer: 'Singer' }] }
        },
      },
    } as any)
    try {
      const request = () => router.handle(new Request('http://localhost/api/music/search?name=test&source=wy'))
      const first = await request()
      const second = await request()

      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(await second.json()).toEqual([{ source: 'wy', songmid: '1', name: 'Song', singer: 'Singer' }])
      expect(calls).toBe(1)
    } finally {
      source.mockRestore()
    }
  })
})
