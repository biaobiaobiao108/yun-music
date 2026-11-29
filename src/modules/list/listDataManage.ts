import { arrPush, arrUnshift } from '@/utils/common'
import { LIST_IDS } from '@/constants'
import { getDb } from '@/database'
import { type UserDataManage } from '@/user/data'
import { assertListData } from './listDataValidation'

export type PlaylistMutation =
  | { action: 'create'; playlist: LX.List.UserListInfo & { list: LX.Music.MusicInfo[]; img?: string } }
  | { action: 'toggle'; playlist: LX.List.UserListInfo & { list: LX.Music.MusicInfo[]; img?: string } }
  | { action: 'rename'; id: string; name: string }
  | { action: 'delete'; id: string }

export class PlaylistIdConflictError extends Error {
  constructor() {
    super('歌单 ID 已存在')
    this.name = 'PlaylistIdConflictError'
  }
}

function musicInfoId(musicInfo: LX.Music.MusicInfo): string {
  const record = musicInfo as unknown as Record<string, unknown>
  const meta = record.meta && typeof record.meta === 'object' ? (record.meta as Record<string, unknown>) : {}
  return String(record.id ?? record.songmid ?? record.hash ?? meta.songId ?? meta.songmid ?? '').trim()
}

export class ListDataManage {
  userDataManage: UserDataManage
  userLists: LX.List.UserListInfo[] = []
  allMusicList = new Map<string, LX.Music.MusicInfo[]>()
  private initPromise: Promise<void> | null = null

  constructor(userDataManage: UserDataManage) {
    this.userDataManage = userDataManage
  }

  private ensureInitialized = (): Promise<void> => {
    if (!this.initPromise) {
      this.initPromise = Promise.resolve()
        .then(() => {
          const row = getDb()
            .query<{ value: string }, [string, string]>(
              'SELECT value FROM user_settings WHERE user_name = ? AND key = ?',
            )
            .get(this.userDataManage.userName, 'library_lists')
          let listData: LX.List.ListData = { defaultList: [], loveList: [], userList: [] }
          if (row) {
            try {
              const parsed: unknown = JSON.parse(row.value)
              assertListData(parsed)
              listData = parsed
            } catch {
              // Match the previous persisted-data loader: malformed data opens
              // as an empty library instead of blocking all user routes.
            }
          }
          this.allMusicList.clear()
          this.userLists.length = 0
          this.allMusicList.set(LIST_IDS.DEFAULT, listData.defaultList)
          this.allMusicList.set(LIST_IDS.LOVE, listData.loveList)
          this.userLists.push(
            ...listData.userList.map(({ list, ...l }) => {
              this.allMusicList.set(l.id, list)
              return l
            }),
          )
        })
        .catch(error => {
          this.initPromise = null
          throw error
        })
    }
    return this.initPromise
  }
  restore = async (listData: LX.List.ListData) => {
    assertListData(listData)
    // Wait for the initial database read before publishing a replacement.
    await this.ensureInitialized()
    const nextMusicList = new Map<string, LX.Music.MusicInfo[]>([
      [LIST_IDS.DEFAULT, listData.defaultList],
      [LIST_IDS.LOVE, listData.loveList],
    ])
    const nextUserLists = listData.userList.map(({ list, ...l }) => {
      nextMusicList.set(l.id, list)
      return l
    })
    this.allMusicList = nextMusicList
    this.userLists = nextUserLists
  }
  getListData = async (): Promise<LX.List.ListData> => {
    await this.ensureInitialized()
    return {
      defaultList: this.allMusicList.get(LIST_IDS.DEFAULT) ?? [],
      loveList: this.allMusicList.get(LIST_IDS.LOVE) ?? [],
      userList: this.userLists.map(l => ({ ...l, list: this.allMusicList.get(l.id) ?? [] })),
    }
  }

  save = async (): Promise<void> => {
    const value = JSON.stringify(await this.getListData())
    getDb().run(
      `INSERT INTO user_settings (user_name, key, value, updated_at)
       VALUES (?, 'library_lists', ?, ?)
       ON CONFLICT(user_name, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [this.userDataManage.userName, value, Date.now()],
    )
  }

  /** Apply one intent to the current state, without replacing unrelated lists
   * or favorites with a browser's potentially stale full playlist payload. */
  mutatePlaylist = async (mutation: PlaylistMutation): Promise<{ added: boolean } | null> => {
    await this.ensureInitialized()
    if (mutation.action === 'create' || mutation.action === 'toggle') {
      const { list, ...info } = mutation.playlist
      const existing = this.userLists.find(item =>
        mutation.action === 'toggle'
          ? item.source === info.source && String(item.sourceListId) === String(info.sourceListId)
          : item.id === info.id,
      )
      if (existing) {
        if (mutation.action === 'create') return { added: false }
        this.removeUserList(existing.id)
        this.removeMusicList(existing.id)
        return { added: false }
      }
      if (mutation.action === 'toggle' && this.userLists.some(item => item.id === info.id)) {
        throw new PlaylistIdConflictError()
      }
      this.userLists.push(info)
      this.setMusicList(info.id, list)
      return { added: true }
    }
    const existing = this.userLists.find(item => item.id === mutation.id)
    if (!existing) return null
    if (mutation.action === 'rename') existing.name = mutation.name
    else {
      this.removeUserList(mutation.id)
      this.removeMusicList(mutation.id)
    }
    return { added: false }
  }

  private readonly setUserLists = (lists: LX.List.UserListInfo[]) => {
    this.userLists.splice(0, this.userLists.length, ...lists)
    return this.userLists
  }

  private readonly setMusicList = (listId: string, musicList: LX.Music.MusicInfo[]): LX.Music.MusicInfo[] => {
    this.allMusicList.set(listId, musicList)
    return musicList
  }

  private readonly removeMusicList = (id: string) => {
    this.allMusicList.delete(id)
  }

  private readonly createUserList = (
    { name, id, source, sourceListId, icon, locationUpdateTime }: LX.List.UserListInfo,
    position: number,
  ) => {
    if (position < 0 || position >= this.userLists.length) {
      this.userLists.push({
        name,
        id,
        source,
        sourceListId,
        icon,
        locationUpdateTime,
      })
    } else {
      this.userLists.splice(position, 0, {
        name,
        id,
        source,
        sourceListId,
        icon,
        locationUpdateTime,
      })
    }
  }

  private readonly updateList = ({
    name,
    id,
    source,
    sourceListId,
    icon,
    // meta,
    locationUpdateTime,
  }: LX.List.UserListInfo & { meta?: { id?: string } }) => {
    let targetList
    switch (id) {
      case LIST_IDS.DEFAULT:
      case LIST_IDS.LOVE:
        break
      case LIST_IDS.TEMP:
      //   tempList.meta = meta ?? {}
      // break
      // falls through
      default:
        targetList = this.userLists.find(l => l.id == id)
        if (!targetList) return
        targetList.name = name
        targetList.source = source
        targetList.sourceListId = sourceListId
        if (icon !== undefined) targetList.icon = icon
        targetList.locationUpdateTime = locationUpdateTime
        break
    }
  }

  private readonly removeUserList = (id: string) => {
    const index = this.userLists.findIndex(l => l.id == id)
    if (index < 0) return
    this.userLists.splice(index, 1)
    // removeMusicList(id)
  }

  private readonly overwriteUserList = (lists: LX.List.UserListInfo[]) => {
    this.userLists.splice(0, this.userLists.length, ...lists)
  }

  // const sendMyListUpdateEvent = (ids: string[]) => {
  //   window.app_event.myListUpdate(ids)
  // }

  listDataOverwrite = async ({
    defaultList,
    loveList,
    userList,
    tempList,
  }: MakeOptional<LX.List.ListDataFull, 'tempList'>): Promise<string[]> => {
    await this.ensureInitialized()
    const updatedListIds: string[] = []
    const newUserIds: string[] = []
    const newUserListInfos = userList.map(({ list, ...listInfo }) => {
      if (this.allMusicList.has(listInfo.id)) updatedListIds.push(listInfo.id)
      newUserIds.push(listInfo.id)
      this.setMusicList(listInfo.id, list)
      return listInfo
    })
    for (const list of this.userLists) {
      if (!this.allMusicList.has(list.id) || newUserIds.includes(list.id)) continue
      this.removeMusicList(list.id)
      updatedListIds.push(list.id)
    }
    this.overwriteUserList(newUserListInfos)

    if (this.allMusicList.has(LIST_IDS.DEFAULT)) updatedListIds.push(LIST_IDS.DEFAULT)
    this.setMusicList(LIST_IDS.DEFAULT, defaultList)
    this.setMusicList(LIST_IDS.LOVE, loveList)
    updatedListIds.push(LIST_IDS.LOVE)

    if (tempList && this.allMusicList.has(LIST_IDS.TEMP)) {
      this.setMusicList(LIST_IDS.TEMP, tempList)
      updatedListIds.push(LIST_IDS.TEMP)
    }
    const newIds = [LIST_IDS.DEFAULT, LIST_IDS.LOVE, ...userList.map(l => l.id)]
    if (tempList) newIds.push(LIST_IDS.TEMP)
    // void overwriteListPosition(newIds)
    // void overwriteListUpdateInfo(newIds)
    return updatedListIds
  }

  userListCreate = async ({
    name,
    id,
    source,
    sourceListId,
    icon,
    position,
    locationUpdateTime,
  }: {
    name: string
    id: string
    source?: LX.OnlineSource
    sourceListId?: string
    icon?: string
    position: number
    locationUpdateTime: number | null
  }) => {
    await this.ensureInitialized()
    if (this.userLists.some(item => item.id == id)) return
    const newList: LX.List.UserListInfo = {
      name,
      id,
      source,
      sourceListId,
      icon,
      locationUpdateTime,
    }
    this.createUserList(newList, position)
  }

  userListsRemove = async (ids: string[]) => {
    await this.ensureInitialized()
    if (ids.some(id => [LIST_IDS.DEFAULT, LIST_IDS.LOVE, LIST_IDS.TEMP, LIST_IDS.DOWNLOAD].includes(id as any))) {
      throw new Error('不能删除内置歌单')
    }
    const changedIds = []
    for (const id of ids) {
      this.removeUserList(id)
      // removeListPosition(id)
      // removeListUpdateInfo(id)
      if (!this.allMusicList.has(id)) continue
      this.removeMusicList(id)
      changedIds.push(id)
    }

    return changedIds
  }

  userListsUpdate = async (listInfos: LX.List.UserListInfo[]) => {
    await this.ensureInitialized()
    for (const info of listInfos) {
      this.updateList(info)
    }
  }

  userListsUpdatePosition = async (position: number, ids: string[]) => {
    await this.ensureInitialized()
    const newUserLists = [...this.userLists]

    // console.log(position, ids)

    const updateLists: LX.List.UserListInfo[] = []

    // const targetItem = list[position]
    const map = new Map<string, LX.List.UserListInfo>()
    for (const item of newUserLists) map.set(item.id, item)
    for (const id of ids) {
      const listInfo = map.get(id) as LX.List.UserListInfo
      listInfo.locationUpdateTime = Date.now()
      updateLists.push(listInfo)
      map.delete(id)
    }
    newUserLists.splice(0, newUserLists.length, ...newUserLists.filter(mInfo => map.has(mInfo.id)))
    newUserLists.splice(Math.min(position, newUserLists.length), 0, ...updateLists)

    this.setUserLists(newUserLists)
  }

  /**
   * 获取列表内的歌曲
   * @param listId
   */
  getListMusics = async (listId: string): Promise<LX.Music.MusicInfo[]> => {
    await this.ensureInitialized()
    if (!listId || !this.allMusicList.has(listId)) return []
    return this.allMusicList.get(listId) as LX.Music.MusicInfo[]
  }

  listMusicOverwrite = async (listId: string, musicInfos: LX.Music.MusicInfo[]): Promise<string[]> => {
    await this.ensureInitialized()
    this.setMusicList(listId, musicInfos)
    return [listId]
  }

  listMusicAdd = async (
    id: string,
    musicInfos: LX.Music.MusicInfo[],
    addMusicLocationType: LX.AddMusicLocationType,
  ): Promise<string[]> => {
    const targetList = await this.getListMusics(id)

    const listSet = new Set<string>()
    for (const item of targetList) {
      const id = musicInfoId(item)
      if (id) listSet.add(id)
    }
    musicInfos = musicInfos.filter(item => {
      const id = musicInfoId(item)
      if (!id) return true
      if (listSet.has(id)) return false
      listSet.add(id)
      return true
    })
    switch (addMusicLocationType) {
      case 'top':
        arrUnshift(targetList, musicInfos)
        break
      case 'bottom':
      default:
        arrPush(targetList, musicInfos)
        break
    }

    this.setMusicList(id, targetList)

    return [id]
  }

  listMusicRemove = async (listId: string, ids: string[]): Promise<string[]> => {
    const targetList = await this.getListMusics(listId)

    const removeIds = new Set(ids.map(id => String(id)))
    const newList = targetList.filter(mInfo => !removeIds.has(musicInfoId(mInfo)))
    targetList.splice(0, targetList.length)
    arrPush(targetList, newList)

    return [listId]
  }

  listMusicUpdateInfo = async (musicInfos: LX.List.ListActionMusicUpdate): Promise<string[]> => {
    await this.ensureInitialized()
    const updateListIds = new Set<string>()
    for (const { id, musicInfo } of musicInfos) {
      const targetList = await this.getListMusics(id)
      if (!targetList.length) continue
      const index = targetList.findIndex(l => l.id == musicInfo.id)
      if (index < 0) continue
      const info: LX.Music.MusicInfo = { ...targetList[index] }
      // console.log(musicInfo)
      Object.assign(info, {
        name: musicInfo.name,
        singer: musicInfo.singer,
        source: musicInfo.source,
        interval: musicInfo.interval,
        meta: musicInfo.meta,
      })
      targetList.splice(index, 1, info)
      updateListIds.add(id)
    }
    return Array.from(updateListIds)
  }

  listMusicClear = async (ids: string[]): Promise<string[]> => {
    await this.ensureInitialized()
    const changedIds: string[] = []
    for (const id of ids) {
      const list = await this.getListMusics(id)
      if (!list.length) continue
      this.setMusicList(id, [])
      changedIds.push(id)
    }
    return changedIds
  }
}
