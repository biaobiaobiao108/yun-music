import { httpFetch } from '../../request'
import { formatPlayTime } from '../../index'
import { formatSingerName } from '../utils'
import { buildQualitys } from './quality'

const LEGACY_SEARCH_URL = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp'

export const searchLegacy = async (
  keyword: any,
  type: 0 | 8 | 9,
  page: any,
  limit: any,
  signal?: AbortSignal,
): Promise<any> => {
  const pageNumber = Math.max(1, Number(page) || 1)
  const pageSize = Math.max(1, Number(limit) || 20)
  const query = new URLSearchParams({
    format: 'json',
    n: String(pageSize),
    p: String(pageNumber),
    w: String(keyword ?? ''),
    cr: '1',
    g_tk: '5381',
    t: String(type),
  })
  const { statusCode, body } = await httpFetch(`${LEGACY_SEARCH_URL}?${query}`, {
    headers: { Referer: 'https://y.qq.com/' },
    signal,
  }).promise
  if (statusCode !== 200 || body?.code !== 0 || !body.data) {
    throw new Error(`QQ 音乐搜索失败 (${body?.code ?? statusCode})`)
  }
  return body.data
}

export default {
  limit: 50,
  handleResult(rawList: any) {
    const list: any[] = []
    rawList.forEach((item: any) => {
      if (!item?.songmid || !item.songname) return

      const file = {
        media_mid: item.media_mid || item.strMediaMid || '',
        size_128mp3: item.size128,
        size_320mp3: item.size320,
        size_flac: item.sizeflac,
        size_hires: item.sizehires,
        size_flac24bit: item.sizehires,
        size_atmos: item.sizeatmos,
        size_dolby: item.sizedolby,
        size_360ra: item.size360ra,
        size_master: item.sizemaster,
        size_ai_master: item.size_ai_master,
      }
      const { types, _types } = buildQualitys(file)
      const albumId = item.albummid || ''
      const albumName = item.albumname || ''
      list.push({
        singer: formatSingerName(item.singer, 'name'),
        artists: (item.singer || []).map((singer: any) => ({ id: singer.mid, name: singer.name })),
        name: item.songname,
        albumName,
        albumId,
        source: 'tx',
        interval: formatPlayTime(Number(item.interval) || 0),
        songId: item.songid,
        albumMid: albumId,
        strMediaMid: file.media_mid,
        songmid: item.songmid,
        img:
          albumId === '' || albumId === '空'
            ? item.singer?.length
              ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg`
              : ''
            : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
        types,
        _types,
        typeUrl: {},
      })
    })
    return list
  },
  async search(str: any, page: any = 1, limit: any, signal?: AbortSignal): Promise<any> {
    const effectiveLimit = limit ?? this.limit
    const data = await searchLegacy(str, 0, page, effectiveLimit, signal)
    const songData = data.song
    if (!songData || !Array.isArray(songData.list)) throw new Error('QQ 音乐搜索返回了无效数据')
    const list = this.handleResult(songData.list)
    const total = Number(songData.totalnum) || list.length
    return {
      list,
      allPage: Math.ceil(total / effectiveLimit),
      limit: effectiveLimit,
      total,
      source: 'tx',
    }
  },
}
