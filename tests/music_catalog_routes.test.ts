import { beforeEach, expect, spyOn, test } from 'bun:test'
import * as sdk from '@/modules/utils/musicSdk'
import { createMusicCatalogRouter } from '@/server/routes/musicCatalogRoutes'
import { clearPublicCatalogCache } from '@/server/services/publicCatalogCache'

beforeEach(() => clearPublicCatalogCache())

test('catalog routes forward the browser abort signal to built-in SDK adapters', async () => {
  const router = createMusicCatalogRouter()
  const controller = new AbortController()
  const received: Array<AbortSignal | undefined> = []
  const capture = async <T>(signal: AbortSignal | undefined, result: T) => {
    received.push(signal)
    return result
  }
  const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
    hotSearch: {
      getList: (signal?: AbortSignal) => capture(signal, { list: [], source: 'wy' }),
    },
    songList: {
      sortList: [],
      getTags: (signal?: AbortSignal) => capture(signal, { tags: [], hotTag: [] }),
      getList: (_sortId: string, _tagId: string, page: number, signal?: AbortSignal) =>
        capture(signal, { list: [], total: 0, page }),
      getListDetail: (_id: string, page: number, limit: number, signal?: AbortSignal) =>
        capture(signal, { list: [], total: 0, page, limit }),
    },
    userPlaylist: {
      getList: (_uid: string, _page: number, signal?: AbortSignal) => capture(signal, { list: [], source: 'tx' }),
    },
    leaderboard: {
      boards: ['board-1'],
      getBoards(signal?: AbortSignal) {
        return capture(signal, { list: this.boards, source: 'wy' })
      },
      getList: (_id: string, page: number, signal?: AbortSignal) => capture(signal, { list: [], total: 0, page }),
    },
    comment: {
      getComment: (_songInfo: unknown, page: number, limit: number, signal?: AbortSignal) =>
        capture(signal, { comments: [], total: 0, page, limit }),
    },
  } as any)

  try {
    for (const path of [
      '/api/music/hotSearch?source=wy',
      '/api/music/songList/tags?source=wy',
      '/api/music/songList/list?source=wy',
      '/api/music/songList/detail?source=wy&id=1',
      '/api/music/songList/userPlaylist?source=tx&uid=1',
      '/api/music/leaderboard/boards?source=wy',
      '/api/music/leaderboard/list?source=wy&bangid=1',
    ]) {
      const response = await router.handle(
        new Request(`http://localhost${path}`, {
          signal: controller.signal,
        }),
      )
      expect(response.status).toBe(200)
    }

    const comment = await router.handle(
      new Request('http://localhost/api/music/comment', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          songInfo: { source: 'wy', songmid: '1', name: 'Song', singer: 'Singer' },
        }),
        signal: controller.signal,
      }),
    )
    expect(comment.status).toBe(200)
    expect(received).toHaveLength(8)
    expect(received.every(signal => signal === controller.signal)).toBe(true)
  } finally {
    source.mockRestore()
  }
})

test('catalog routes return 499 instead of an empty success response after client abort', async () => {
  const router = createMusicCatalogRouter()
  const controller = new AbortController()
  const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
    hotSearch: {
      getList: (signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        }),
    },
  } as any)
  try {
    const pending = router.handle(
      new Request('http://localhost/api/music/hotSearch?source=wy', {
        signal: controller.signal,
      }),
    )
    controller.abort()
    expect((await pending).status).toBe(499)
  } finally {
    source.mockRestore()
  }
})

test('catalog responses stay out of shared caches', async () => {
  const router = createMusicCatalogRouter()
  const source = spyOn(sdk, 'getBuiltinSource').mockReturnValue({
    hotSearch: {
      getList: async () => ({ list: [], source: 'wy' }),
    },
    leaderboard: {
      boards: [],
      getBoards: async () => ({ list: [], source: 'wy' }),
    },
  } as any)
  try {
    const hot = await router.handle(new Request('http://localhost/api/music/hotSearch?source=wy'))
    expect(hot.status).toBe(200)
    expect(hot.headers.get('cache-control')).toBe('private, max-age=300')

    const leaderboard = await router.handle(new Request('http://localhost/api/music/leaderboard/boards?source=wy'))
    expect(leaderboard.status).toBe(200)
    expect(leaderboard.headers.get('cache-control')).toBe('private, max-age=600')
  } finally {
    source.mockRestore()
  }
})
