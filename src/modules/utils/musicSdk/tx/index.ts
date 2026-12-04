import leaderboard from './leaderboard'
import lyric from './lyric'
import songList from './songList'
import musicSearch from './musicSearch'
import { apis } from '../api-source'
import hotSearch from './hotSearch'
import comment from './comment'
import tipSearch from './tipSearch'
import extendDetail from './extendDetail'
import extendSearch from './extendSearch'

import userPlaylist from './userPlaylist'
import type { MusicSong, MusicPlatform } from '../types'

const tx: MusicPlatform = {
  tipSearch,
  leaderboard,
  songList,
  userPlaylist,
  musicSearch,
  extendSearch,
  extendDetail,
  hotSearch,
  comment,

  getMusicUrl(songInfo: MusicSong, type: string) {
    return apis('tx').getMusicUrl(songInfo, type)
  },
  getLyric(songInfo: MusicSong) {
    return lyric.getLyric(songInfo)
  },
  async getPic(songInfo: MusicSong) {
    return `https://y.gtimg.cn/music/photo_new/T002R500x500M000${songInfo.albumId}.jpg`
  },
  getMusicDetailPageUrl(songInfo: MusicSong) {
    return `https://y.qq.com/n/yqq/song/${songInfo.songmid}.html`
  },
}

export default tx
