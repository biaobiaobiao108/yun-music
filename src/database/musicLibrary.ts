import type { Database } from 'bun:sqlite'
import { LIST_IDS } from '@/constants'
import { assertListData } from '@/modules/list/listDataValidation'
import {
  TRACK_COLUMN_SQL,
  decodeTrack,
  encodeTrack,
  trackColumnValues,
  trackInsertSql,
  trackUpsertSql,
} from './musicTrackRows'

export type MediaLibraryKind = 'artist' | 'album'

export type PlayHistoryData = {
  items: Record<string, unknown>[]
  revision: number
}

const LEGACY_KEYS = ['library_lists', 'library_artists', 'library_albums'] as const
const PLAY_HISTORY_KEY = 'play_history'
const MAX_PLAY_HISTORY_ITEMS = 50

const emptyListData = (): LX.List.ListData => ({ defaultList: [], loveList: [], userList: [] })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const parseJsonRecord = (value: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

const tableExists = (db: Database, table: string): boolean =>
  Boolean(
    db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  )

const tableColumns = (db: Database, table: string): Set<string> =>
  new Set(
    db
      .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
      .all()
      .map(column => column.name),
  )

/** Create the current music-library shape. Safe to call for every database version. */
export const createMusicLibrarySchema = (db: Database): void => {
  db.run(`
    CREATE TABLE IF NOT EXISTS music_playlists (
      user_name TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT,
      source_list_id TEXT,
      icon TEXT,
      location_update_time INTEGER,
      location_update_time_present INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL,
      img TEXT,
      extra TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, id)
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_music_playlists_order ON music_playlists(user_name, position, id);')
  db.run(`
    CREATE TABLE IF NOT EXISTS music_playlist_tracks (
      user_name TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      ${TRACK_COLUMN_SQL},
      added_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, playlist_id, position)
    );
  `)
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_music_playlist_tracks_song ON music_playlist_tracks(user_name, playlist_id, track_id);',
  )
  db.run(`
    CREATE TABLE IF NOT EXISTS music_library_items (
      user_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      position INTEGER NOT NULL,
      item_key TEXT NOT NULL,
      ${TRACK_COLUMN_SQL},
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, kind, position)
    );
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS play_history_items (
      user_name TEXT NOT NULL,
      position INTEGER NOT NULL,
      ${TRACK_COLUMN_SQL},
      played_at INTEGER NOT NULL,
      quality TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, position)
    );
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS play_history_state (
      user_name TEXT PRIMARY KEY,
      revision INTEGER NOT NULL
    );
  `)
}

const readTracks = (db: Database, userName: string): Map<string, LX.Music.MusicInfo[]> => {
  const tracks = new Map<string, LX.Music.MusicInfo[]>()
  const rows = db
    .query<Record<string, unknown>, [string]>(
      'SELECT playlist_id, * FROM music_playlist_tracks WHERE user_name = ? ORDER BY playlist_id, position',
    )
    .all(userName)
  for (const row of rows) {
    const playlistId = String(row.playlist_id ?? '')
    const list = tracks.get(playlistId) ?? []
    list.push(decodeTrack(row))
    tracks.set(playlistId, list)
  }
  return tracks
}

export const readMusicLibrary = (db: Database, userName: string): LX.List.ListData => {
  const rows = db
    .query<
      {
        id: string
        name: string
        source: string | null
        source_list_id: string | null
        icon: string | null
        location_update_time: number | null
        location_update_time_present: number
        img: string | null
        extra: string
      },
      [string]
    >(
      `SELECT id, name, source, source_list_id, icon, location_update_time, location_update_time_present, img, extra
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
      const extra = parseJsonRecord(row.extra)
      return {
        ...extra,
        id: row.id,
        name: row.name,
        ...(row.source ? { source: row.source as LX.OnlineSource } : {}),
        ...(row.source_list_id ? { sourceListId: row.source_list_id } : {}),
        ...(row.icon ? { icon: row.icon } : {}),
        ...(Number(row.location_update_time_present) === 1 ? { locationUpdateTime: row.location_update_time } : {}),
        ...(row.img ? { img: row.img } : {}),
        list: tracks.get(row.id) ?? [],
      } as unknown as LX.List.UserListInfoFull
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
      user_name, id, name, source, source_list_id, icon, location_update_time, location_update_time_present,
      position, img, extra, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_name, id) DO UPDATE SET
      name = excluded.name,
      source = excluded.source,
      source_list_id = excluded.source_list_id,
      icon = excluded.icon,
      location_update_time = excluded.location_update_time,
      location_update_time_present = excluded.location_update_time_present,
      position = excluded.position,
      img = excluded.img,
      extra = excluded.extra,
      updated_at = excluded.updated_at
  `)
  const deleteTail = db.prepare(
    'DELETE FROM music_playlist_tracks WHERE user_name = ? AND playlist_id = ? AND position >= ?',
  )
  const upsertTrack = db.prepare(
    trackUpsertSql(
      'music_playlist_tracks',
      ['user_name', 'playlist_id', 'position'],
      ['user_name', 'playlist_id', 'position', 'added_at'],
    ),
  )

  try {
    for (const id of previousUserLists.keys()) {
      if (nextUserLists.has(id)) continue
      deleteTracks.run(userName, id)
      deletePlaylist.run(userName, id)
    }

    next.userList.forEach((list, position) => {
      const { list: _songs, id, name, source, sourceListId, icon, locationUpdateTime, img, ...metadata } = list
      upsertPlaylist.run(
        userName,
        id,
        name,
        source ?? null,
        sourceListId ?? null,
        icon ?? null,
        locationUpdateTime ?? null,
        Object.hasOwn(list, 'locationUpdateTime') ? 1 : 0,
        position,
        img ?? null,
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
        const encoded = encodeTrack(track)
        upsertTrack.run(userName, playlistId, position, now, ...trackColumnValues(encoded))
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
  applyMusicLibraryDiff(db, userName, emptyListData(), structuredClone(next))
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

export const readMediaLibraryItems = (db: Database, userName: string, kind: MediaLibraryKind): LX.Music.MusicInfo[] =>
  db
    .query<Record<string, unknown>, [string, string]>(
      'SELECT * FROM music_library_items WHERE user_name = ? AND kind = ? ORDER BY position',
    )
    .all(userName, kind)
    .map(decodeTrack)

const applyMediaLibraryDiff = (
  db: Database,
  userName: string,
  kind: MediaLibraryKind,
  items: LX.Music.MusicInfo[],
): void => {
  const now = Date.now()
  const existingRows = db
    .query<Record<string, unknown>, [string, string]>(
      'SELECT * FROM music_library_items WHERE user_name = ? AND kind = ? ORDER BY position',
    )
    .all(userName, kind)
  const existingByPosition = new Map(existingRows.map(row => [Number(row.position), row]))
  const deleteTail = db.prepare('DELETE FROM music_library_items WHERE user_name = ? AND kind = ? AND position >= ?')
  const upsert = db.prepare(
    trackUpsertSql(
      'music_library_items',
      ['user_name', 'kind', 'position'],
      ['user_name', 'kind', 'position', 'item_key', 'updated_at'],
      ['item_key', 'updated_at'],
    ),
  )
  try {
    deleteTail.run(userName, kind, items.length)
    items.forEach((item, position) => {
      const itemKey = mediaItemKey(item, kind)
      const existing = existingByPosition.get(position)
      if (existing?.item_key === itemKey && JSON.stringify(decodeTrack(existing)) === JSON.stringify(item)) return
      upsert.run(userName, kind, position, itemKey, now, ...trackColumnValues(encodeTrack(item)))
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
): boolean =>
  db.transaction(() => {
    const current = readMediaLibraryItems(db, userName, kind).map(item =>
      JSON.stringify(trackColumnValues(encodeTrack(item))),
    )
    const wanted = expected.map(item => JSON.stringify(trackColumnValues(encodeTrack(item))))
    if (JSON.stringify(current) !== JSON.stringify(wanted)) return false
    applyMediaLibraryDiff(db, userName, kind, next)
    return true
  })()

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

const hasPlayHistoryRows = (db: Database, userName: string): boolean =>
  Boolean(
    db
      .query<{ present: number }, [string]>('SELECT 1 AS present FROM play_history_items WHERE user_name = ? LIMIT 1')
      .get(userName),
  )

export const readPlayHistory = (db: Database, userName: string): PlayHistoryData => {
  const state = db
    .query<{ revision: number }, [string]>('SELECT revision FROM play_history_state WHERE user_name = ?')
    .get(userName)
  const items = db
    .query<Record<string, unknown>, [string]>('SELECT * FROM play_history_items WHERE user_name = ? ORDER BY position')
    .all(userName)
    .map(row => {
      const item: Record<string, unknown> = { ...decodeTrack(row), playedAt: Number(row.played_at ?? 0) }
      if (row.quality !== null && row.quality !== undefined) item.quality = String(row.quality)
      return item
    })
  return { items, revision: Number(state?.revision ?? 0) }
}

export const replacePlayHistoryInTransaction = (
  db: Database,
  userName: string,
  items: Record<string, unknown>[],
  revision: number,
): void => {
  const now = Date.now()
  db.run('DELETE FROM play_history_items WHERE user_name = ?', [userName])
  const insert = db.prepare(
    trackInsertSql('play_history_items', ['user_name', 'position', 'played_at', 'quality', 'updated_at']),
  )
  try {
    items.slice(0, MAX_PLAY_HISTORY_ITEMS).forEach((item, position) => {
      const { playedAt, quality, ...track } = item
      const played = Number(playedAt)
      insert.run(
        userName,
        position,
        Number.isFinite(played) && played >= 0 ? played : 0,
        quality === undefined || quality === null ? null : String(quality),
        now,
        ...trackColumnValues(encodeTrack(track)),
      )
    })
  } finally {
    insert.finalize()
  }
  db.run(
    `INSERT INTO play_history_state (user_name, revision) VALUES (?, ?)
     ON CONFLICT(user_name) DO UPDATE SET revision = excluded.revision`,
    [userName, revision],
  )
}

export const importLegacyPlayHistoryInTransaction = (db: Database): void => {
  const rows = db
    .query<{ user_name: string; value: string; updated_at: number }, [string]>(
      'SELECT user_name, value, updated_at FROM user_settings WHERE key = ?',
    )
    .all(PLAY_HISTORY_KEY)
  for (const row of rows) {
    if (hasPlayHistoryRows(db, row.user_name)) continue
    try {
      const parsed: unknown = JSON.parse(row.value)
      if (!Array.isArray(parsed)) throw new Error('播放历史数据格式错误')
      const items = parsed.filter(isRecord).slice(0, MAX_PLAY_HISTORY_ITEMS)
      replacePlayHistoryInTransaction(db, row.user_name, items, Number(row.updated_at) || 0)
      deleteLegacyKey(db, row.user_name, PLAY_HISTORY_KEY)
    } catch (error) {
      console.warn(`[MusicLibrary] Failed to import legacy play history for ${row.user_name}:`, error)
    }
  }
}

/**
 * Read the v9 music tables (playlist metadata and song JSON blobs) without
 * mutating them. The same reader is used for upgrades and old backup restores.
 */
export const readV9MusicLibrary = (db: Database): Map<string, LX.List.ListData> => {
  const result = new Map<string, LX.List.ListData>()
  if (!tableExists(db, 'music_playlists') || !tableExists(db, 'music_playlist_tracks')) return result
  const tracks = new Map<string, LX.Music.MusicInfo[]>()
  for (const row of db
    .query<{ user_name: string; playlist_id: string; data: string }, []>(
      'SELECT user_name, playlist_id, data FROM music_playlist_tracks ORDER BY user_name, playlist_id, position',
    )
    .all()) {
    try {
      const track: unknown = JSON.parse(row.data)
      if (!isRecord(track)) continue
      const key = `${row.user_name}\u0000${row.playlist_id}`
      const list = tracks.get(key) ?? []
      list.push(track as unknown as LX.Music.MusicInfo)
      tracks.set(key, list)
    } catch {
      // Ignore a malformed legacy track; the rest of the library can still migrate.
    }
  }
  for (const row of db
    .query<
      {
        user_name: string
        id: string
        name: string
        source: string | null
        source_list_id: string | null
        icon: string | null
        location_update_time: number | null
        metadata: string
      },
      []
    >(
      `SELECT user_name, id, name, source, source_list_id, icon, location_update_time, metadata
       FROM music_playlists ORDER BY user_name, position, id`,
    )
    .all()) {
    const data = result.get(row.user_name) ?? emptyListData()
    const metadata = parseJsonRecord(row.metadata)
    delete metadata.list
    data.userList.push({
      ...metadata,
      id: row.id,
      name: row.name,
      ...(row.source ? { source: row.source as LX.OnlineSource } : {}),
      ...(row.source_list_id ? { sourceListId: row.source_list_id } : {}),
      ...(row.icon ? { icon: row.icon } : {}),
      ...(Object.hasOwn(metadata, 'locationUpdateTime') || row.location_update_time !== null
        ? { locationUpdateTime: row.location_update_time }
        : {}),
      list: tracks.get(`${row.user_name}\u0000${row.id}`) ?? [],
    } as LX.List.UserListInfoFull)
    result.set(row.user_name, data)
  }
  for (const [key, list] of tracks) {
    const [userName, playlistId] = key.split('\u0000')
    if (playlistId !== LIST_IDS.DEFAULT && playlistId !== LIST_IDS.LOVE) continue
    const data = result.get(userName) ?? emptyListData()
    if (playlistId === LIST_IDS.DEFAULT) data.defaultList = list
    else data.loveList = list
    result.set(userName, data)
  }
  return result
}

export const readV9MediaLibrary = (db: Database): Map<string, Map<MediaLibraryKind, LX.Music.MusicInfo[]>> => {
  const result = new Map<string, Map<MediaLibraryKind, LX.Music.MusicInfo[]>>()
  if (!tableExists(db, 'music_library_items')) return result
  for (const row of db
    .query<{ user_name: string; kind: string; data: string }, []>(
      'SELECT user_name, kind, data FROM music_library_items ORDER BY user_name, kind, position',
    )
    .all()) {
    if (row.kind !== 'artist' && row.kind !== 'album') continue
    try {
      const item: unknown = JSON.parse(row.data)
      if (!isRecord(item)) continue
      const byKind = result.get(row.user_name) ?? new Map<MediaLibraryKind, LX.Music.MusicInfo[]>()
      const list = byKind.get(row.kind) ?? []
      list.push(item as unknown as LX.Music.MusicInfo)
      byKind.set(row.kind, list)
      result.set(row.user_name, byKind)
    } catch {
      // Preserve the remaining valid media items.
    }
  }
  return result
}

const dropV9Indexes = (db: Database): void => {
  db.run('DROP INDEX IF EXISTS idx_music_playlists_order')
  db.run('DROP INDEX IF EXISTS idx_music_playlist_tracks_song')
}

/** v9 -> v10: replace song JSON blobs with typed columns and move play history into tables. */
export const migrateMusicLibraryV10 = (db: Database): void => {
  const legacy = tableExists(db, 'music_playlist_tracks') && tableColumns(db, 'music_playlist_tracks').has('data')
  const lists = legacy ? readV9MusicLibrary(db) : new Map<string, LX.List.ListData>()
  const media = legacy ? readV9MediaLibrary(db) : new Map<string, Map<MediaLibraryKind, LX.Music.MusicInfo[]>>()

  if (legacy) {
    dropV9Indexes(db)
    if (tableExists(db, 'music_playlist_tracks'))
      db.run('ALTER TABLE music_playlist_tracks RENAME TO _v9_music_playlist_tracks')
    if (tableExists(db, 'music_library_items'))
      db.run('ALTER TABLE music_library_items RENAME TO _v9_music_library_items')
    if (tableExists(db, 'music_playlists')) db.run('ALTER TABLE music_playlists RENAME TO _v9_music_playlists')
  }

  createMusicLibrarySchema(db)

  if (legacy) {
    for (const [userName, data] of lists) replaceMusicLibraryInTransaction(db, userName, data)
    for (const [userName, byKind] of media) {
      for (const kind of ['artist', 'album'] as const) {
        const items = byKind.get(kind)
        if (items?.length) replaceMediaLibraryInTransaction(db, userName, kind, items)
      }
    }
    db.run('DROP TABLE IF EXISTS _v9_music_playlist_tracks')
    db.run('DROP TABLE IF EXISTS _v9_music_library_items')
    db.run('DROP TABLE IF EXISTS _v9_music_playlists')
  }

  importLegacyMusicLibraryInTransaction(db)
  importLegacyPlayHistoryInTransaction(db)
}

export const deleteMusicLibraryUserInTransaction = (db: Database, userName: string): void => {
  db.run('DELETE FROM music_playlist_tracks WHERE user_name = ?', [userName])
  db.run('DELETE FROM music_playlists WHERE user_name = ?', [userName])
  db.run('DELETE FROM music_library_items WHERE user_name = ?', [userName])
  db.run('DELETE FROM play_history_items WHERE user_name = ?', [userName])
  db.run('DELETE FROM play_history_state WHERE user_name = ?', [userName])
}

export const renameMusicLibraryUserInTransaction = (db: Database, oldName: string, newName: string): void => {
  deleteMusicLibraryUserInTransaction(db, newName)
  db.run('UPDATE music_playlists SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE music_playlist_tracks SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE music_library_items SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE play_history_items SET user_name = ? WHERE user_name = ?', [newName, oldName])
  db.run('UPDATE play_history_state SET user_name = ? WHERE user_name = ?', [newName, oldName])
}
