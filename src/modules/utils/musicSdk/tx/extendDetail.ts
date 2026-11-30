import { httpFetch } from '../../request'
import singer, { filterMusicInfoItem } from './singer'

// 获取专辑内歌曲 (参考 qq-music-api.js 的 getAlbumSongList)
const getAlbumSongsApi = async (albummid: any, signal?: AbortSignal) => {
  return httpFetch(
    `https://i.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg?platform=h5page&albummid=${albummid}&g_tk=938407465&uin=0&format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=h5&needNewCode=1&_=1459961045571`,
    { signal },
  ).promise.then(({ body }: any) => {
    if (body.code !== 0) throw new Error('Get TX album songs failed: ' + body.code)
    return body.data || {}
  })
}

export default {
  /**
   * 获取歌手详情
   * @param {string} id 歌手 MID
   */
  getArtistDetail(id: any, signal?: AbortSignal) {
    return Promise.all([singer.getInfo(id, signal), singer.getDesc(id, signal)]).then(([data, desc]: any) => {
      return {
        source: 'tx',
        id: data.id,
        name: data.info.name || '未知歌手',
        desc: desc || data.info.desc || '',
        avatar: data.info.avatar || `https://y.gtimg.cn/music/photo_new/T001R300x300M000${id}.jpg`,
        musicSize: data.count.music || 0,
        albumSize: data.count.album || 0,
      }
    })
  },

  /**
   * 获取歌手歌曲
   * @param {string} id 歌手 MID
   * @param {number} page
   * @param {number} limit
   * @param {string} order
   */
  getArtistSongs(id: any, page: any = 1, limit: any = 100, order: any = 'hot', signal?: AbortSignal) {
    return singer.getSongList(id, page, limit, order, signal)
  },

  /**
   * 获取歌手专辑列表
   * @param {string} id 歌手 MID
   * @param {number} page
   * @param {number} limit
   * @param {string} order
   */
  getArtistAlbums(id: any, page: any = 1, limit: any = 50, order: any = 'hot', signal?: AbortSignal) {
    return singer.getAlbumList(id, page, limit, order, signal).then((data: any) => {
      // 转换 data.list 以匹配标准格式 { id, name, img, singer, publishTime, total }
      const formattedList = data.list.map((item: any) => ({
        id: item.mid || item.id,
        name: item.info.name,
        img: item.info.img,
        singer: item.info.author,
        publishTime: item.info.publishTime,
        total: item.total || item.count || 0,
        source: 'tx',
      }))

      return {
        source: 'tx',
        list: formattedList,
        total: data.total,
      }
    })
  },

  /**
   * 获取专辑歌曲
   * @param {string} id 专辑 MID
   */
  getAlbumSongs(id: any, signal?: AbortSignal) {
    return getAlbumSongsApi(id, signal).then((data: any) => {
      const list = data.list || []
      const formattedList = list.map((item: any) => {
        // ... (原有映射逻辑保持不变)
        return filterMusicInfoItem({
          id: item?.songid,
          mid: item?.songmid,
          title: item?.songname,
          singer: item?.singer || [],
          album: {
            id: item?.albumid,
            mid: item?.albummid,
            name: item?.albumname,
          },
          interval: item?.interval || 0,
          file: {
            media_mid: item?.strMediaMid,
            size_128mp3: item?.size128 || 0,
            size_320mp3: item?.size320 || 0,
            size_flac: item?.sizeflac || 0,
            size_hires: item?.sizehires || 0,
          },
        })
      })

      return {
        list: formattedList,
        total: formattedList.length,
        name: data.name,
        publishTime: data.aDate,
        source: 'tx',
      }
    })
  },
}
