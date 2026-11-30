import type { Database } from 'bun:sqlite'
import { LIST_IDS } from '@/constants'
import { assertListData, musicInfoId } from '@/modules/list/listDataValidation'

export type MediaLibraryKind = 'artist' | 'album'

type PlaylistRow = {
  id: string
  name: string
  source: string | null
  source_list_id: string | null
  icon: string | null
  location_update_time: number | null
  metadata: string
}

type TrackRow = {
  playlist_id: string
  data: string
}

type LibraryItemRow = {
  position: number
  item_key: string
  data: string
}

const LEGACY_KEYS = ['library_lists', 'library_artists', 'library_albums'] as const

const emptyListData = (): LX.List.ListData => ({ defaultList: [], loveList: [], userList: [] })

const cloneListData = (data: LX.List.ListData): LX.List.ListData => structuredClone(data)

const parseTrack = (row: TrackRow): LX.Music.MusicInfo | null => {
  try {
    const value: unknown = JSON.parse(row.data)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as LX.Music.MusicInfo) : null
  } catch (error) {
    console.warn(`[MusicLibrary] Ignoring malformed track in playlist ${row.playlist_id}:`, error)
    return null
  }
}

const parseLibraryItem = (row: LibraryItemRow): LX.Music.MusicInfo | null => {
  try {
    const value: unknown = JSON.parse(row.data)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as LX.Music.MusicInfo) : null
  } catch (error) {
    console.warn('[MusicLibrary] Ignoring malformed media library item:', error)
    return null
  }
}

const readTracks = (db: Database, userName: string): Map<string, LX.Music.MusicInfo[]> => {
  const tracks = new Map<string, LX.Music.MusicInfo[]>()
  const rows = db
    .query<TrackRow, [string]>(
      'SELECT playlist_id, data FROM music_playlist_tracks WHERE user_name = ? ORDER BY playlist_id, position',
    )
    .all(userName)
  for (const row of rows) {
    const track = parseTrack(row)
    if (!track) continue
    const list = tracks.get(row.playlist_id) ?? []
    list.push(track)
    tracks.set(row.playlist_id, list)
  }
  return tracks
}

const parsePlaylistMetadata = (row: PlaylistRow): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(row.metadata)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const { list: _list, ...metadata } = value as Record<string, unknown>
    return metadata
  } catch (error) {
    console.warn(`[MusicLibrary] Ignoring malformed playlist metadata for ${row.id}:`, error)
    return {}
  }
}

export const readMusicLibrary = (db: Database, userName: string): LX.List.ListData => {
  const rows = db
    .query<PlaylistRow, [string]>(
      `SELECT id, name, source, source_list_id, icon, location_update_time, metadata
       FROM music_playlists
       WHERE user_name = ?
       ORDER BY position, id`,
    )
    .all(userName)
  const tracks = readTracks(db, userName)
  return {
    defaultList: tracks.get(LIST_IDS.DEFAULT) ?? [],
    loveList: tracks.get(LIST_IDS.LOVE) ?? [],
    userList: rows.map(row => {
      const metadata = parsePlaylistMetadata(row)
      return {
        ...metadata,
        id: row.id,
        name: row.name,
        ...(row.source ? { source: row.source as LX.OnlineSource } : {}),
        ...(row.source_list_id ? { sourceListId: row.source_list_id } : {}),
        ...(row.icon ? { icon: row.icon } : {}),
        ...(row.location_update_time !== null ? { locationUpdateTime: row.location_update_time } : {}),
        list: tracks.get(row.id) ?? [],
      } as LX.List.UserListInfoFull
    }),
  }
}

const trackChanged = (
  previous: LX.Music.MusicInfo | undefined,
  next: LX.Music.MusicInfo,
  hasPreviousPosition: boolean,
): boolean => {
  if (!hasPreviousPosition) return true
  return !previous || JSON.stringify(previous) !== JSON.stringify(next)
}

const applyMusicLibraryDiff = (
  db: Database,
  userName: string,
  previous: LX.List.ListData,
  next: LX.List.ListData,
): void => {
  const now = Date.now()
  const previousLists = new Map<string, LX.Music.MusicInfo[]>([
    [LIST_IDS.DEFAULT, previous.defaultList],
    [LIST_IDS.LOVE, previous.loveList],
    ...previous.userList.map(list => [list.id, list.list] as const),
  ])
  const nextLists = new Map<string, LX.Music.MusicInfo[]>([
    [LIST_IDS.DEFAULT, next.defaultList],
    [LIST_IDS.LOVE, next.loveList],
    ...next.userList.map(list => [list.id, list.list] as const),
  ])
  const previousUserLists = new Map(previous.userList.map(list => [list.id, list]))
  const nextUserLists = new Map(next.userList.map(list => [list.id, list]))

  const deletePlaylist = db.prepare('DELETE FROM music_playlists WHERE user_name = ? AND id = ?')
  const deleteTracks = db.prepare('DELETE FROM music_playlist_tracks WHERE user_name = ? AND playlist_id = ?')
  const upsertPlaylist = db.prepare(`
    INSERT INTO music_playlists (
      user_name, id, name, source, source_list_id, icon, location_update_time, position, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_name, id) DO UPDATE SET
      name = excluded.name,
      source = excluded.source,
      source_list_id = excluded.source_list_id,
      icon = excluded.icon,
      location_update_time = excluded.location_update_time,
      position = excluded.position,
      metadata = excluded.metadata,
      updated_at = excluded.updated_at
  `)
  const deleteTail = db.prepare(
    'DELETE FROM music_playlist_tracks WHERE user_name = ? AND playlist_id = ? AND position >= ?',
  )
  const upsertTrack = db.prepare(`
    INSERT INTO music_playlist_tracks (user_name, playlist_id, position, track_id, data, added_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_name, playlist_id, position) DO UPDATE SET
      track_id = excluded.track_id,
      data = excluded.data,
      added_at = excluded.added_at
  `)

  try {
    for (const id of previousUserLists.keys()) {
      if (nextUserLists.has(id)) continue
      deleteTracks.run(userName, id)
      deletePlaylist.run(userName, id)
    }

    next.userList.forEach((list, position) => {
      const { list: _songs, ...metadata } = list
      upsertPlaylist.run(
        userName,
        list.id,
        list.name,
        list.source ?? null,
        list.sourceListId ?? null,
        list.icon ?? null,
        list.locationUpdateTime ?? null,
        position,
        JSON.stringify(metadata),
        now,
        now,
      )
    })

    for (const [playlistId, nextTracks] of nextLists) {
      const previousTracks = previousLists.get(playlistId) ?? []
      if (previousTracks === nextTracks) continue
      if (previousTracks.length > nextTracks.length) deleteTail.run(userName, playlistId, nextTracks.length)
      nextTracks.forEach((track, position) => {
        if (!trackChanged(previousTracks[position], track, position < previousTracks.length)) return
        upsertTrack.run(userName, playlistId, position, musicInfoId(track), JSON.stringify(track), now)
      })
    }
  } finally {
    deletePlaylist.finalize()
    deleteTracks.finalize()
    upsertPlaylist.finalize()
    deleteTail.finalize()
    upsertTrack.finalize()
  }
}

export const replaceMusicLibraryInTransaction = (db: Database, userName: string, next: LX.List.ListData): void => {
  assertListData(next)
  applyMusicLibraryDiff(db, userName, emptyListData(), cloneListData(next))
}

export const saveMusicLibrary = (
  db: Database,
  userName: string,
  previous: LX.List.ListData,
  next: LX.List.ListData,
): void => {
  assertListData(next)
  db.transaction(() => applyMusicLibraryDiff(db, userName, previous, next))()
}

const mediaItemKey = (item: LX.Music.MusicInfo, kind: MediaLibraryKind): string => {
  const record = item as unknown as Record<string, unknown>
  const meta = record.meta && typeof record.meta === 'object' ? (record.meta as Record<string, unknown>) : {}
  const source = String(record.source ?? record.platform ?? record.sourceName ?? 'wy')
  const fields =
    kind === 'artist'
      ? [
          record.artistId,
          record.artistMid,
          record.singerId,
          record.singerMid,
          meta.artistId,
          meta.artistMid,
          meta.singerId,
          meta.singerMid,
          record.id,
          record.mid,
          record.uid,
        ]
      : [record.albumId, record.albumMid, meta.albumId, meta.albumMid, record.id, record.mid]
  const id = fields.find(value => value !== undefined && value !== null && String(value).trim()) ?? ''
  return `${source}:${kind}:${String(id).trim() || String(record.name ?? record.albumName ?? record.singer ?? '')}`
}

export const readMediaLibraryItems = (db: Database, userName: string, kind: MediaLibraryKind): LX.Music.MusicInfo[] => {
  return db
    .query<LibraryItemRow, [string, string]>(
      'SELECT position, item_key, data FROM music_library_items WHERE user_name = ? AND kind = ? ORDER BY position',
    )
    .all(userName, kind)
    .map(parseLibraryItem)
    .filter((item): item is LX.Music.MusicInfo => item !== null)
}

const applyMediaLibraryDiff = (
  db: Database,
  userName: string,
  kind: MediaLibraryKind,
  items: LX.Music.MusicInfo[],
): void => {
  const now = Date.now()
  const existingRows = db
    .query<LibraryItemRow, [string, string]>(
      'SELECT position, item_key, data FROM music_library_items WHERE user_name = ? AND kind = ? ORDER BY position',
    )
    .all(userName, kind)
  const existingByPosition = new Map(existingRows.map(row => [row.position, row]))
  const deleteTail = db.prepare('DELETE FROM music_library_items WHERE user_name = ? AND kind = ? AND position >= ?')
  const upsert = db.prepare(`
    INSERT INTO music_library_items (user_name, kind, position, item_key, data, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_name, kind, position) DO UPDATE SET
      item_key = excluded.item_key,
      data = excluded.data,
      updated_at = excluded.updated_at
  `)
  try {
    deleteTail.run(userName, kind, items.length)
    items.forEach((item, position) => {
      const itemKey = mediaItemKey(item, kind)
      const data = JSON.stringify(item)
      const existing = existingByPosition.get(position)
      if (existing?.item_key === itemKey && existing.data === data) return
      upsert.run(userName, kind, position, itemKey, data, now)
    })
  } finally {
    deleteTail.finalize()
    upsert.finalize()
  }
}

export const replaceMediaLibraryInTransaction = (
  db: Database,
  userName: string,
  kind: MediaLibraryKind,
  items: LX.Music.MusicInfo[],
): void => {
  applyMediaLibraryDiff(db, userName, kind, items)
}

export const saveMediaLibraryItems = (
  db: Database,
  userName: string,
  kind: MediaLibraryKind,
  items: LX.Music.MusicInfo[],
): void => {
  db.transaction(() => applyMediaLibraryDiff(db, userName, kind, items))()
}

export const compareAndSwapMediaLibraryItems = (
  db: Database,
  userName: string,
  kind: MediaLibraryKind,
  expected: LX.Music.MusicInfo[],
  next: LX.Music.MusicInfo[],
): boolean => {
  return db.transaction(() => {
    if (JSON.stringify(readMediaLibraryItems(db, userName, kind)) !== JSON.stringify(expected)) return false
    applyMediaLibraryDiff(db, userName, kind, next)
    return true
  })()
}

const hasPlaylistRows = (db: Database, userName: string): boolean =>
  Boolean(
    db
      .query<{ present: number }, [string, string]>(
        'SELECT 1 AS present FROM music_playlist_tracks WHERE user_name = ? UNION ALL SELECT 1 FROM music_playlists WHERE user_name = ? LIMIT 1',
      )
      .get(userName, userName),
  )

const hasMediaRows = (db: Database, userName: string, kind: MediaLibraryKind): boolean =>
  Boolean(
    db
      .query<{ present: number }, [string, string]>(
        'SELECT 1 AS present FROM music_library_items WHERE user_name = ? AND kind = ? LIMIT 1',
      )
      .get(userName, kind),
  )

const deleteLegacyKey = (db: Database, userName: string, key: string): void => {
  const remove = db.prepare('DELETE FROM user_settings WHERE user_name = ? AND key = ?')
  try {
    remove.run(userName, key)
  } finally {
    remove.finalize()
  }
}

const importLegacyLists = (db: Database, userName: string, raw: string): void => {
  const parsed: unknown = JSON.parse(raw)
  assertListData(parsed)

  if (hasPlaylistRows(db, userName)) {
    if (Bun.deepEquals(readMusicLibrary(db, userName), parsed)) {
      deleteLegacyKey(db, userName, 'library_lists')
      return
    }
    // Rows can come from a user's own writes after an earlier failed import.
    // Presence alone is not proof that this JSON snapshot was imported, so keep
    // the only remaining copy instead of deleting it.
    console.warn(`[MusicLibrary] 保留 ${userName} 的旧歌单 JSON：关系表已有不同数据，未覆盖或删除旧数据`)
    return
  }

  db.transaction(() => {
    replaceMusicLibraryInTransaction(db, userName, parsed)
    deleteLegacyKey(db, userName, 'library_lists')
  })()
}

const importLegacyMedia = (db: Database, userName: string, kind: MediaLibraryKind, raw: string): void => {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error('媒体库数据格式无效')
  const items = parsed as LX.Music.MusicInfo[]

  if (hasMediaRows(db, userName, kind)) {
    if (Bun.deepEquals(readMediaLibraryItems(db, userName, kind), items)) {
      deleteLegacyKey(db, userName, `library_${kind}s`)
      return
    }
    console.warn(
      `[MusicLibrary] 保留 ${userName} 的旧${kind === 'artist' ? '歌手' : '专辑'} JSON：关系表已有不同数据，未覆盖或删除旧数据`,
    )
    return
  }

  db.transaction(() => {
    replaceMediaLibraryInTransaction(db, userName, kind, items)
    deleteLegacyKey(db, userName, `library_${kind}s`)
  })()
}

/** Import the v8 JSON blobs exactly once; callers may run this inside a transaction. */
export const importLegacyMusicLibraryInTransaction = (db: Database): void => {
  const rows = db
    .query<{ user_name: string; key: string; value: string }, [string, string, string]>(
      `SELECT user_name, key, value FROM user_settings WHERE key IN (${LEGACY_KEYS.map(() => '?').join(', ')})`,
    )
    .all(...LEGACY_KEYS)
  const byUser = new Map<string, Map<string, string>>()
  for (const row of rows) {
    const settings = byUser.get(row.user_name) ?? new Map<string, string>()
    settings.set(row.key, row.value)
    byUser.set(row.user_name, settings)
  }

  for (const [userName, settings] of byUser) {
    const legacyLists = settings.get('library_lists')
    if (legacyLists !== undefined) {
      try {
        importLegacyLists(db, userName, legacyLists)
      } catch (error) {
        console.warn(`[MusicLibrary] Failed to import legacy lists for ${userName}:`, error)
      }
    }

    for (const kind of ['artist', 'album'] as const) {
      const key = `library_${kind}s`
      const raw = settings.get(key)
      if (raw === undefined) continue
      try {
        importLegacyMedia(db, userName, kind, raw)
      } catch (error) {
        console.warn(`[MusicLibrary] Failed to import legacy ${kind} library for ${userName}:`, error)
      }
    }
  }
}

export const importLegacyMusicLibrary = (db: Database): void => {
  db.transaction(() => importLegacyMusicLibraryInTransaction(db))()
}

export const findRemainingLegacyMusicLibraryKeys = (db: Database): Array<{ userName: string; key: string }> =>
  db
    .query<{ user_name: string; key: string }, [string, string, string]>(
      `SELECT user_name, key FROM user_settings
       WHERE key IN (${LEGACY_KEYS.map(() => '?').join(', ')})
       ORDER BY user_name, key`,
    )
    .all(...LEGACY_KEYS)
    .map(row => ({ userName: row.user_name, key: row.key }))

/** Retry legacy imports left behind by an earlier failed migration or restore. */
export const retryLegacyMusicLibraryImport = (db: Database): void => {
  if (findRemainingLegacyMusicLibraryKeys(db).length === 0) return
  importLegacyMusicLibrary(db)
  const remaining = findRemainingLegacyMusicLibraryKeys(db)
  if (remaining.length === 0) return
  console.warn(
    `[MusicLibrary] 旧曲库仍有 ${remaining.length} 项未导入，原始数据已保留：${remaining
      .map(item => `${item.userName}/${item.key}`)
      .join(', ')}`,
  )
}

export const deleteMusicLibraryUserInTransaction = (db: Database, userName: string): void => {
  db.run('DELETE FROM music_playlist_tracks WHERE user_name = ?', [userName])
  db.run('DELETE FROM music_playlists WHERE user_name = ?', [userName])
  db.run('DELETE FROM music_library_items WHERE user_name = ?', [userName])
}

export const renameMusicLibraryUserInTransaction = (db: Database, oldName: string, newName: string): void => {
  deleteMusicLibraryUserInTransaction(db, newName)
  db.run('UPDATE music_playlists SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE music_playlist_tracks SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE music_library_items SET user_name = ? WHERE user_name = ?', [newName, oldName])
}
