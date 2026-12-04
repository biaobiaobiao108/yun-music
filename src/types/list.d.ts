declare namespace LX {
  namespace List {
    interface UserListInfo {
      id: string
      name: string
      source?: LX.OnlineSource
      sourceListId?: string
      icon?: string
      img?: string
      locationUpdateTime: number | null
    }

    interface UserListInfoFull extends UserListInfo {
      list: LX.Music.MusicInfo[]
    }

    interface ListData {
      defaultList: LX.Music.MusicInfo[]
      loveList: LX.Music.MusicInfo[]
      userList: UserListInfoFull[]
    }

    interface ListDataFull extends ListData {
      tempList: LX.Music.MusicInfo[]
    }

    type ListActionMusicUpdate = Array<{
      id: string
      musicInfo: LX.Music.MusicInfo
    }>
  }
}
