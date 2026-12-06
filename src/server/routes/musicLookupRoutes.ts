import { getConfig } from '@/runtime/appContext'
import { Router } from '../core'
import { toUserMessage } from '../core/context'
import { getBuiltinSource } from '@/modules/utils/musicSdk'
import { boundedInt } from './musicRouteShared'
import { cachedPublicCatalog } from '../services/publicCatalogCache'

const SEARCH_TYPES = new Set(['song', 'singer', 'album', 'playlist'])

export const createMusicLookupRouter = (): Router => {
  const router = new Router()

  router.get('/api/music/search', async ctx => {
    const name = ctx.query.get('name') || ''
    const source = ctx.query.get('source') || 'wy'
    const type = ctx.query.get('type') || 'song'
    const limit = boundedInt(ctx.query.get('limit'), 40, 1, 100)
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    const fetchPages = boundedInt(ctx.query.get('pages'), 1, 1, 5)

    if (!name) return ctx.fail(400, '缺少必要参数：name')
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi) return ctx.fail(400, '不支持的音源')
    if (!SEARCH_TYPES.has(type)) return ctx.fail(400, '不支持的搜索类型')
    if (type === 'singer' && !sourceApi.extendSearch?.searchSinger) return ctx.fail(400, '该音源不支持歌手搜索')
    if (type === 'album' && !sourceApi.extendSearch?.searchAlbum) return ctx.fail(400, '该音源不支持专辑搜索')
    if (type === 'playlist' && !sourceApi.extendSearch?.searchPlaylist) return ctx.fail(400, '该音源不支持歌单搜索')

    try {
      const result = await cachedPublicCatalog({
        policy: 'search',
        keyParts: ['music-search', source, type, page, limit, fetchPages, name],
        signal: ctx.request.signal,
        load: async signal => {
          if (type === 'song') {
            // Some upstream search endpoints cap one request at 20 items even
            // when a larger limit is supplied. Compose the web-player page from
            // stable 20-item upstream pages so page boundaries stay contiguous.
            const UPSTREAM_PAGE_SIZE = 20
            const startIndex = (page - 1) * limit
            const firstUpstreamPage = Math.floor(startIndex / UPSTREAM_PAGE_SIZE) + 1
            const offsetInFirstPage = startIndex % UPSTREAM_PAGE_SIZE
            const pagesNeeded = Math.ceil((offsetInFirstPage + limit) / UPSTREAM_PAGE_SIZE)
            const maxPages = Math.max(fetchPages, pagesNeeded)
            let allSongs: any[] = []

            const firstSearch = await sourceApi.musicSearch!.search(name, firstUpstreamPage, UPSTREAM_PAGE_SIZE, signal)
            const firstList: any[] = firstSearch.list || []
            allSongs = allSongs.concat(firstList)
            if (firstList.length >= UPSTREAM_PAGE_SIZE && allSongs.length < offsetInFirstPage + limit) {
              const remainingPages = Math.min(maxPages - 1, pagesNeeded - 1, 4)
              const pageResults = await Promise.all(
                Array.from({ length: remainingPages }, (_, offset) =>
                  sourceApi.musicSearch!.search(name, firstUpstreamPage + offset + 1, UPSTREAM_PAGE_SIZE, signal),
                ),
              )
              for (const searchData of pageResults) {
                const pageList: any[] = searchData.list || []
                allSongs = allSongs.concat(pageList)
                if (pageList.length < UPSTREAM_PAGE_SIZE || allSongs.length >= offsetInFirstPage + limit) break
              }
            }
            return allSongs.slice(offsetInFirstPage, offsetInFirstPage + limit)
          }

          if (type === 'singer') {
            const searchData = await sourceApi.extendSearch!.searchSinger!(name, page, limit, signal)
            return searchData.list || []
          }
          if (type === 'album') {
            const searchData = await sourceApi.extendSearch!.searchAlbum!(name, page, limit, signal)
            return searchData.list || []
          }
          const searchData = await sourceApi.extendSearch!.searchPlaylist!(name, page, limit, signal)
          return searchData.list || []
        },
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      console.error(err)
      return ctx.fail(500, toUserMessage(err, '服务器内部错误，请稍后重试'))
    }
  })

  router.get('/api/music/tipSearch', async ctx => {
    const name = ctx.query.get('name') || ''
    const source = ctx.query.get('source') || 'wy'
    if (!name) return ctx.json([])
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi?.tipSearch) return ctx.json([])
    try {
      const tips = await cachedPublicCatalog({
        policy: 'search',
        keyParts: ['tip-search', source, name],
        signal: ctx.request.signal,
        load: async signal => (await sourceApi.tipSearch!.search(name, signal)) || [],
      })
      return ctx.json(tips)
    } catch {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.json([])
    }
  })

  router.get('/api/music/artistDetail', async ctx => {
    const id = ctx.query.get('id')
    const source = ctx.query.get('source') || 'wy'
    if (!id) return ctx.fail(400, '缺少必要参数：id')
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi) return ctx.fail(400, '不支持的音源')
    if (!sourceApi.extendDetail?.getArtistDetail) return ctx.fail(400, '该音源不支持歌手详情')
    try {
      const data = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['artist-detail', source, id],
        signal: ctx.request.signal,
        load: signal => sourceApi.extendDetail!.getArtistDetail!(id, signal),
      })
      return ctx.json(data)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取数据失败，请稍后重试'))
    }
  })

  router.get('/api/music/artistAlbums', async ctx => {
    const id = ctx.query.get('id')
    const source = ctx.query.get('source') || 'wy'
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    const limit = boundedInt(ctx.query.get('limit'), 40, 1, 100)
    if (!id) return ctx.fail(400, '缺少必要参数：id')
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi) return ctx.fail(400, '不支持的音源')
    if (!sourceApi.extendDetail?.getArtistAlbums) return ctx.fail(400, '该音源不支持歌手专辑列表')
    try {
      const data = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['artist-albums', source, id, page, limit],
        signal: ctx.request.signal,
        load: signal => sourceApi.extendDetail!.getArtistAlbums!(id, page, limit, signal),
      })
      return ctx.json(data)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取数据失败，请稍后重试'))
    }
  })

  router.get('/api/music/artistSongs', async ctx => {
    const id = ctx.query.get('id')
    const source = ctx.query.get('source') || 'wy'
    const order = ctx.query.get('order') || 'hot'
    const requestedPage = ctx.query.get('page')
    const requestedLimit = ctx.query.get('limit')
    if (!id) return ctx.fail(400, '缺少必要参数：id')
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi) return ctx.fail(400, '不支持的音源')
    if (!sourceApi.extendDetail?.getArtistSongs) return ctx.fail(400, '该音源不支持歌手歌曲列表')
    try {
      // Web Player 按页读取，避免进入高产歌手详情时串行抓取并传输上千首歌曲。
      // 未传分页参数时仍保留旧的全量数组响应，兼容现有 API 调用方。
      if (requestedPage !== null || requestedLimit !== null) {
        const page = boundedInt(requestedPage, 1, 1, 1000)
        const limit = boundedInt(requestedLimit, 40, 1, 100)
        const data = await cachedPublicCatalog({
          policy: 'detail',
          keyParts: ['artist-songs', source, id, order, page, limit],
          signal: ctx.request.signal,
          load: async signal => {
            const sourceData = await sourceApi.extendDetail!.getArtistSongs!(id, page, limit, order, signal)
            const list = Array.isArray(sourceData?.list) ? sourceData.list : []
            return {
              list,
              total: Math.max(Number(sourceData?.total) || 0, list.length),
              page,
              limit,
            }
          },
        })
        return ctx.json(data)
      }

      const PAGE_SIZE = 100
      const configuredMaxPages = Number((getConfig() as any)?.['artist.maxFetchPages'])
      const MAX_PAGES =
        Number.isFinite(configuredMaxPages) && configuredMaxPages > 0
          ? Math.min(Math.floor(configuredMaxPages), 100)
          : 20
      const allSongs = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['artist-songs', source, id, order, 'all', MAX_PAGES],
        signal: ctx.request.signal,
        load: async signal => {
          let songs: any[] = []
          for (let p = 1; p <= MAX_PAGES; p++) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
            const data = await sourceApi.extendDetail!.getArtistSongs!(id, p, PAGE_SIZE, order, signal)
            const pageList: any[] = data.list || []
            songs = songs.concat(pageList)
            const total = Number(data.total) || 0
            if (pageList.length < PAGE_SIZE || (total > 0 && songs.length >= total)) break
          }
          return songs
        },
      })
      return ctx.json(allSongs)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取数据失败，请稍后重试'))
    }
  })

  router.get('/api/music/albumSongs', async ctx => {
    const id = ctx.query.get('id')
    const source = ctx.query.get('source') || 'wy'
    if (!id) return ctx.fail(400, '缺少必要参数：id')
    const sourceApi = getBuiltinSource(source)
    if (!sourceApi) return ctx.fail(400, '不支持的音源')
    if (!sourceApi.extendDetail?.getAlbumSongs) return ctx.fail(400, '该音源不支持专辑歌曲列表')
    try {
      const data = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['album-songs', source, id],
        signal: ctx.request.signal,
        load: signal => sourceApi.extendDetail!.getAlbumSongs!(id, signal),
      })
      return ctx.json(data)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取数据失败，请稍后重试'))
    }
  })

  return router
}
