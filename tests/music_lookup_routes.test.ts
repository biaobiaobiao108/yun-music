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
      const request = () => router.handle(new Request('http://localhost/api/music/search?name=test&source=wy&limit=20'))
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

  test('requests the source pages for one web search concurrently without reordering songs', async () => {
    const router = createMusicLookupRouter()
    const pending = new Map<number, (value: { list: Array<Record<string, unknown>> }) => void>()
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      musicSearch: {
        search: (_name: string, page: number) =>
          new Promise<{ list: Array<Record<string, unknown>> }>(resolve => {
            pending.set(page, resolve)
          }),
      },
    } as any)
    try {
      const response = router.handle(new Request('http://localhost/api/music/search?name=test&source=wy&limit=40'))
      expect([...pending.keys()]).toEqual([1, 2])

      const page = (value: number) =>
        Array.from({ length: 20 }, (_, index) => ({
          source: 'wy',
          id: value * 100 + index,
          name: `Song ${value}-${index}`,
          singer: 'Singer',
        }))
      pending.get(2)?.({ list: page(2) })
      pending.get(1)?.({ list: page(1) })

      const songs = (await (await response).json()) as Array<{ name: string }>
      expect(songs).toHaveLength(40)
      expect(songs[0]?.name).toBe('Song 1-0')
      expect(songs[19]?.name).toBe('Song 1-19')
      expect(songs[20]?.name).toBe('Song 2-0')
      expect(songs[39]?.name).toBe('Song 2-19')
    } finally {
      source.mockRestore()
    }
  })

  test('fills a large search page when its offset spans six upstream pages', async () => {
    const router = createMusicLookupRouter()
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      musicSearch: {
        search: async (_name: string, page: number, limit: number) => ({
          list: Array.from({ length: limit }, (_, index) => ({ id: (page - 1) * limit + index })),
        }),
      },
    } as any)
    try {
      const response = await router.handle(new Request('http://localhost/api/music/search?name=test&limit=99&page=2'))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(Array.from({ length: 99 }, (_, index) => ({ id: 99 + index })))
    } finally {
      source.mockRestore()
    }
  })

  test('ignores an unneeded follow-up page failure when the first source page is short', async () => {
    const router = createMusicLookupRouter()
    const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
      musicSearch: {
        search: async (_name: string, page: number) => {
          if (page === 2) throw new Error('unneeded page failed')
          return {
            list: Array.from({ length: 5 }, (_, index) => ({
              source: 'wy',
              songmid: String(index),
              name: `Song ${index}`,
              singer: 'Singer',
            })),
          }
        },
      },
    } as any)
    try {
      const response = await router.handle(
        new Request('http://localhost/api/music/search?name=test&source=wy&limit=40'),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toHaveLength(5)
    } finally {
      source.mockRestore()
    }
  })
})
