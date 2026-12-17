import { searchLegacy } from './musicSearch'

export default {
  async searchSinger(str: any, page: any = 1, limit: any = 20, signal?: AbortSignal) {
    const data = await searchLegacy(str, 9, page, limit, signal)
    const singerData = data.singer
    if (!singerData || !Array.isArray(singerData.list)) throw new Error('QQ 音乐搜索返回了无效数据')
    const rawList = singerData.list
    const list = this.handleSingerResult(rawList)
    const total = Number(singerData.totalnum) || list.length
    return {
      list,
      total,
      allPage: Math.ceil(total / limit),
      limit,
      source: 'tx',
    }
  },

  async searchAlbum(str: any, page: any = 1, limit: any = 20, signal?: AbortSignal) {
    const data = await searchLegacy(str, 8, page, limit, signal)
    const albumData = data.album
    if (!albumData || !Array.isArray(albumData.list)) throw new Error('QQ 音乐搜索返回了无效数据')
    const rawList = albumData.list
    const list = this.handleAlbumResult(rawList)
    const total = Number(albumData.totalnum) || list.length
    return {
      list,
      total,
      allPage: Math.ceil(total / limit),
      limit,
      source: 'tx',
    }
  },

  handleSingerResult(rawList: any) {
    if (!rawList || !rawList.length) return []
    return rawList.map((item: any) => {
      const mid = item.singerMID || item.mid || ''
      return {
        id: mid,
        mid,
        name: item.singerName || item.name || '',
        picUrl: mid ? `https://y.gtimg.cn/music/photo_new/T001R300x300M000${mid}.jpg` : '',
        albumSize: item.albumNum || 0,
        source: 'tx',
      }
    })
  },

  handleAlbumResult(rawList: any) {
    if (!rawList || !rawList.length) return []
    return rawList.map((item: any) => {
      const mid = item.albumMID || item.mid || ''
      const singerName = item.singerName || (item.singer && item.singer[0] && item.singer[0].name) || ''
      const singerId = item.singerMID || item.singer_list?.[0]?.mid || item.singer?.[0]?.mid || ''
      return {
        id: mid,
        mid,
        name: item.albumName || item.name || '',
        picUrl: mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg` : '',
        artistName: singerName,
        artistId: singerId,
        size: item.song_count || item.songNum || 0,
        publishTime: item.publicTime || item.pubTime || '',
        source: 'tx',
      }
    })
  },
}
