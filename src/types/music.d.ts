declare namespace LX {
  namespace Music {
    interface MusicQualityType {
      // {"type": "128k", size: "3.56M"}
      type: LX.Quality
      size: string | null
    }
    type _MusicQualityType = Partial<
      Record<
        Quality,
        {
          size: string | null
        }
      >
    >

    interface MusicInfoMetaBase {
      songId: string | number // local songs use the file path
      albumName: string
      picUrl?: string | null
    }

    interface MusicInfoMeta_online extends MusicInfoMetaBase {
      qualitys: MusicQualityType[]
      _qualitys: _MusicQualityType
      albumId?: string | number
    }

    interface MusicInfoMeta_local extends MusicInfoMetaBase {
      filePath: string
      ext: string
    }

    interface MusicInfoBase<S = LX.Source> {
      id: string
      name: string
      singer: string
      source: S
      interval: string | null // formatted, e.g. 03:55
      meta: MusicInfoMetaBase
    }

    interface MusicInfoLocal extends MusicInfoBase<'local'> {
      meta: MusicInfoMeta_local
    }

    interface MusicInfo_wy extends MusicInfoBase<'wy'> {
      meta: MusicInfoMeta_online
    }

    interface MusicInfoMeta_tx extends MusicInfoMeta_online {
      strMediaMid: string
      id?: number // songId
      albumMid?: string
    }
    interface MusicInfo_tx extends MusicInfoBase<'tx'> {
      meta: MusicInfoMeta_tx
    }

    type MusicInfoOnline = MusicInfo_wy | MusicInfo_tx
    type MusicInfo = MusicInfoOnline | MusicInfoLocal

    /** 历史列表中仍可能存在的、无法再进入播放流程的旧音源数据。 */
    interface UnsupportedMusicInfo {
      id: string
      name?: string
      singer?: string
      source: string
      interval?: string | null
      meta?: Record<string, unknown>
    }

    type PersistedMusicInfo = MusicInfo | UnsupportedMusicInfo

    interface LyricInfo {
      // lyric: original; tlyric: translation; rlyric: romanization; lxlyric: word-timed.
      lyric: string
      tlyric?: string | null
      rlyric?: string | null
      lxlyric?: string | null
    }

    interface LyricInfoSave {
      id: string
      lyrics: LyricInfo
    }

    interface MusicFileMeta {
      title: string
      artist: string | null
      album: string | null
      APIC: string | null
      lyrics: string | null
    }

    interface MusicUrlInfo {
      id: string
      url: string
    }

    interface MusicInfoOtherSourceSave {
      id: string
      list: MusicInfoOnline[]
    }
  }
}
