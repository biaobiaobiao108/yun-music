import { httpFetch } from '../../request'
import { formatPlayTime } from '../../index'
import { formatSingerName } from '../utils'
import { buildQualitys } from './quality'

export default {
  limit: 50,
  successCode: 0,
  musicSearch(str: any, page: any, limit: any, retryNum: any = 0, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    if (retryNum > 5) return Promise.reject(new Error('搜索失败'))
    const searchRequest = httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'post',
      headers: {
        'User-Agent': 'QQMusic 14090508(android 12)',
      },
      body: {
        comm: {
          ct: '11',
          cv: '14090508',
          v: '14090508',
          tmeAppID: 'qqmusic',
          phonetype: 'EBG-AN10',
          deviceScore: '553.47',
          devicelevel: '50',
          newdevicelevel: '20',
          rom: 'HuaWei/EMOTION/EmotionUI_14.2.0',
          os_ver: '12',
          OpenUDID: '0',
          OpenUDID2: '0',
          QIMEI36: '0',
          udid: '0',
          chid: '0',
          aid: '0',
          oaid: '0',
          taid: '0',
          tid: '0',
          wid: '0',
          uid: '0',
          sid: '0',
          modeSwitch: '6',
          teenMode: '0',
          ui_mode: '2',
          nettype: '1020',
          v4ip: '',
        },
        req: {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicMobile',
          param: {
            search_type: 0,
            query: str,
            page_num: page,
            num_per_page: limit,
            highlight: 0,
            nqc_flag: 0,
            multi_zhida: 0,
            cat: 2,
            grp: 1,
            sin: 0,
            sem: 0,
          },
        },
      },
      signal,
    })
    return searchRequest.promise.then(({ body }: any) => {
      if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
      if (!body || body.code != this.successCode || !body.req || body.req.code != this.successCode) {
        return this.musicSearch(str, page, limit, ++retryNum, signal)
      }
      return body.req.data
    })
  },
  handleResult(rawList: any) {
    const list: any[] = []
    rawList.forEach((item: any) => {
      if (!item.file?.media_mid) return

      const file = item.file
      const { types, _types } = buildQualitys(file)
      let albumId = ''
      let albumName = ''
      if (item.album) {
        albumName = item.album.name
        albumId = item.album.mid
      }
      list.push({
        singer: formatSingerName(item.singer, 'name'),
        artists: (item.singer || []).map((singer: any) => ({ id: singer.mid, name: singer.name })),
        name: item.name + (item.title_extra ?? ''),
        albumName,
        albumId,
        source: 'tx',
        interval: formatPlayTime(item.interval),
        songId: item.id,
        albumMid: item.album?.mid ?? '',
        strMediaMid: item.file.media_mid,
        songmid: item.mid,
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
  search(str: any, page: any = 1, limit: any, signal?: AbortSignal): Promise<any> {
    const effectiveLimit = limit ?? this.limit
    return this.musicSearch(str, page, effectiveLimit, 0, signal).then(({ body, meta }: any) => {
      const list = this.handleResult(body?.item_song || [])

      const total = meta?.estimate_sum || 0
      const allPage = Math.ceil(total / effectiveLimit)

      return Promise.resolve({
        list,
        allPage,
        limit: effectiveLimit,
        total,
        source: 'tx',
      })
    })
  },
}
