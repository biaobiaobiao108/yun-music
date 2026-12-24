import { Router } from '../core'
import { toUserMessage } from '../core/context'
import { normalizeSongInfo } from '../services/musicResolver'
import { getBuiltinSource } from '@/modules/utils/musicSdk'
import { boundedInt, normalizeSongListId, MAX_MUSIC_JSON_BODY_BYTES } from './musicRouteShared'
import { cachedPublicCatalog, normalizeCatalogSearchKey } from '../services/publicCatalogCache'

export const createMusicCatalogRouter = (): Router => {
  const router = new Router()

  router.get('/api/music/hotSearch', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.hotSearch) {
        return ctx.json({ error: '该音源不支持热搜功能' }, 404)
      }
      const result = await cachedPublicCatalog({
        policy: 'discovery',
        keyParts: ['hot-search', source],
        signal: ctx.request.signal,
        load: signal => sourceApi.hotSearch!.getList(signal),
      })
      return ctx.json(result, 200, { 'Cache-Control': 'private, max-age=300' })
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      console.error('[HotSearch] Error:', err.message)
      return ctx.json([])
    }
  })

  router.get('/api/music/songList/tags', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.songList?.getTags) {
        throw new Error(`Source ${source} does not support songList`)
      }
      const sortList = sourceApi.songList.sortList
      const result = await cachedPublicCatalog({
        policy: 'discovery',
        keyParts: ['song-list-tags', source],
        signal: ctx.request.signal,
        load: async signal => ({ ...(await sourceApi.songList!.getTags!(signal)), sortList }),
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取歌单标签失败'))
    }
  })

  router.get('/api/music/songList/list', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    const tagId = ctx.query.get('tagId') || ''
    const sortId = ctx.query.get('sortId') || 'hot'
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.songList?.getList) {
        throw new Error(`Source ${source} does not support songList`)
      }
      const result = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['song-list', source, tagId, sortId, page],
        signal: ctx.request.signal,
        load: signal => sourceApi.songList!.getList!(sortId, tagId, page, signal),
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取歌单列表失败'))
    }
  })

  router.get('/api/music/songList/detail', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    const rawId = ctx.query.get('id')
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    const limit = boundedInt(ctx.query.get('limit'), 50, 1, 100)
    if (!rawId) return ctx.fail(400, '缺少必要参数：id')
    const id = normalizeSongListId(source, rawId)
    if (!id) return ctx.fail(400, '歌单 ID 或官方歌单链接不合法')
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.songList?.getListDetail) {
        throw new Error(`Source ${source} does not support songList`)
      }
      const result = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['song-list-detail', source, id, page, limit],
        signal: ctx.request.signal,
        load: async signal => {
          const data = await sourceApi.songList!.getListDetail!(id, page, limit, signal)
          if (data && data.list) data.list = data.list.map(normalizeSongInfo)
          return data
        },
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取歌单详情失败'))
    }
  })

  router.get('/api/music/songList/search', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    const text = ctx.query.get('text')
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    const limit = boundedInt(ctx.query.get('limit'), 40, 1, 100)
    if (!text) return ctx.fail(400, '缺少必要参数：text')
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.songList?.search) {
        throw new Error(`Source ${source} does not support songList`)
      }
      const result = await cachedPublicCatalog({
        policy: 'search',
        keyParts: ['song-list-search', source, normalizeCatalogSearchKey(text), page, limit],
        signal: ctx.request.signal,
        load: signal => sourceApi.songList!.search!(text, page, limit, signal),
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '搜索歌单失败'))
    }
  })

  router.get('/api/music/songList/userPlaylist', async ctx => {
    const source = ctx.query.get('source') || 'tx'
    const uid = ctx.query.get('uid')
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    if (!uid) return ctx.fail(400, '缺少必要参数：uid')
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.userPlaylist) {
        throw new Error(`Source ${source} does not support userPlaylist`)
      }
      const result = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['user-playlist', source, uid, page],
        signal: ctx.request.signal,
        load: signal => sourceApi.userPlaylist!.getList(uid, page, signal),
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取用户歌单失败'))
    }
  })

  router.get('/api/music/leaderboard/boards', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    try {
      const sourceApi = getBuiltinSource(source)
      const leaderboard = sourceApi?.leaderboard
      if (!leaderboard?.getBoards) {
        throw new Error(`Source ${source} does not support leaderboard`)
      }
      const result = await cachedPublicCatalog({
        policy: 'discovery',
        keyParts: ['leaderboard-boards', source],
        signal: ctx.request.signal,
        load: signal => leaderboard.getBoards!(signal),
      })
      return ctx.json(result, 200, { 'Cache-Control': 'private, max-age=600' })
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取排行榜列表失败'))
    }
  })

  router.get('/api/music/leaderboard/list', async ctx => {
    const source = ctx.query.get('source') || 'wy'
    const bangid = ctx.query.get('bangid')
    const page = boundedInt(ctx.query.get('page'), 1, 1, 1000)
    const limit = boundedInt(ctx.query.get('limit'), 40, 1, 100)
    if (!bangid) return ctx.fail(400, '缺少必要参数：bangid')
    try {
      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.leaderboard?.getList) {
        throw new Error(`Source ${source} does not support leaderboard`)
      }
      const result = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: ['leaderboard-list', source, bangid, page, limit],
        signal: ctx.request.signal,
        load: async signal => {
          const data = await sourceApi.leaderboard!.getList!(bangid, page, signal)
          const allSongs = Array.isArray(data?.list) ? data.list.map(normalizeSongInfo) : []
          const total = Number(data?.total) > 0 ? Number(data.total) : allSongs.length
          // Built-in leaderboard adapters may return the complete board. Normalize
          // the response at the route boundary so the web player only receives one
          // small page and can append the next page on demand.
          const list = allSongs.length > limit ? allSongs.slice((page - 1) * limit, page * limit) : allSongs
          return { ...data, list, total, page, limit }
        },
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '获取排行榜歌曲失败'))
    }
  })

  router.post('/api/music/comment', async ctx => {
    try {
      const request = await ctx.bodyJson<{
        songInfo?: any
        type?: string
        page?: number
        limit?: number
      }>(MAX_MUSIC_JSON_BODY_BYTES)
      let { songInfo, page, limit } = request
      const { type } = request
      page = boundedInt(String(page ?? ''), 1, 1, 1000)
      limit = boundedInt(String(limit ?? ''), 20, 1, 100)
      songInfo = normalizeSongInfo(songInfo)
      if (!songInfo || !songInfo.source) throw new Error('Invalid songInfo')
      const source = songInfo.source

      const sourceApi = getBuiltinSource(source)
      if (!sourceApi?.comment) {
        throw new Error(`Source ${source} not supported for comments`)
      }

      const comment = sourceApi.comment
      const commentMethod = type === 'hot' ? comment.getHotComment : comment.getComment
      if (!commentMethod) throw new Error(`Comment method not supported for source ${source}`)

      const result = await cachedPublicCatalog({
        policy: 'detail',
        keyParts: [
          'comments',
          source,
          songInfo.songmid ?? songInfo.id ?? songInfo.name ?? '',
          type ?? 'new',
          page,
          limit,
        ],
        signal: ctx.request.signal,
        load: signal =>
          type === 'hot'
            ? comment.getHotComment!(songInfo, page, limit, signal)
            : comment.getComment!(songInfo, page, limit, signal),
      })
      return ctx.json(result)
    } catch (err: any) {
      if (ctx.request.signal.aborted) return new Response(null, { status: 499 })
      return ctx.fail(500, toUserMessage(err, '服务器内部错误，请稍后重试'))
    }
  })

  return router
}
