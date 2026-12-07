import fs from 'fs'
import { getDb } from '@/database'
import { NativeLruCache } from '@/utils/nativeLru'
import { memoryCacheBudgets } from './resourceBudget'

export const CACHE_ROOTS = {
  DATA: 'data', // under DATA_PATH
  ROOT: 'root', // under process.cwd()
}

export let currentCacheLocation = CACHE_ROOTS.ROOT

export const getCacheLocations = () => [
  currentCacheLocation,
  currentCacheLocation === CACHE_ROOTS.DATA ? CACHE_ROOTS.ROOT : CACHE_ROOTS.DATA,
]

const CACHE_INDEX_MEMORY_TTL_MS = 1_000
const CACHE_INDEX_MEMORY_MAX = 4_096

export interface CacheItem {
  id: string
  songmid?: string
  name: string
  singer: string
  albumName: string
  albumId?: string
  img?: string
  interval?: string
  source: string
  requestedSource?: string
  downloadSource?: string
  sourceName?: string
  quality: string
  filename: string
  folder: string
  subPath?: string
  mtime: number
  size: number
  /** External lyric file size, kept outside the hot JSON aggregation path. */
  lyricSize?: number
  lyricFilename?: string
  ext: string
  hasCover?: boolean
  coverType?: 'embedded' | 'cached' | 'remote' | 'none'
  hasLyric?: boolean
  hasEmbedLyric?: boolean
  audioContainer?: string
  metadataWritable?: boolean
  metadataError?: string
  metadataCheckedMtime?: number
  metadataCheckedSize?: number
  embedLyricError?: string
  coverCheckedVersion?: number
  coverCheckedMtime?: number
  coverCheckedSize?: number
  bitrate?: number
  sampleRate?: number
  bitDepth?: number
  /** 最近一次真正开始播放的时间；未播放过的旧索引没有此字段。 */
  lastPlayedAt?: number
}

export type CacheFolder = 'cache' | 'music'
export type CacheFolderFilter = CacheFolder | 'all'

export type CachePageRequest = {
  folder: CacheFolderFilter
  page: number
  query: string
  sort: string
  pageSize?: number
}

export type CachePageResult = {
  data: Array<CacheItem & { location: string; username: string; rawUsername: string }>
  page: number
  pageSize: number
  total: number
  filtered: number
  size: number
  counts: { all: number; cache: number; music: number }
  filteredCounts: { all: number; cache: number; music: number }
  revision: number
}

type CacheRemovalTarget = Pick<CacheItem, 'id' | 'quality' | 'filename' | 'size' | 'mtime'> & {
  folder: CacheFolder
  location: string
}

const cacheQuery = (usernames: string[], folder: CacheFolderFilter, text: string) => {
  const folderClause = folder === 'all' ? "folder IN ('cache', 'music')" : 'folder = ?'
  const folderParams = folder === 'all' ? [] : [folder]
  const scope = `${folderClause} AND user_name IN (SELECT value FROM json_each(?))`
  const scopeParams = [...folderParams, JSON.stringify(usernames)]
  const query = text.trim().toLowerCase().slice(0, 256)
  const useFts = [...query].length >= 3
  const source = useFts
    ? 'cache_index JOIN cache_index_fts ON cache_index_fts.rowid = cache_index.rowid'
    : 'cache_index'
  let match = ''
  let queryParams: string[] = []
  if (useFts) {
    match = ' AND cache_index_fts MATCH ?'
    queryParams = [`"${query.replaceAll('"', '""')}"`]
  } else if (query) {
    match =
      ' AND (instr(name_key, ?) OR instr(singer_key, ?) OR instr(album_key, ?) OR instr(filename_key, ?) OR instr(source_key, ?))'
    queryParams = [query, query, query, query, query]
  }
  return { source, scope, scopeParams, where: `${scope} AND json_valid(data)${match}`, queryParams }
}

export interface CacheStatsSummary {
  cache: { totalSize: number; fileCount: number }
  music: { totalSize: number; fileCount: number }
  totalSize: number
  fileCount: number
}

export interface RemoveCacheFileResult {
  deleted: boolean
  folder?: CacheFolder
}

export interface DownloadProvenance {
  requestedSource?: string
  downloadSource?: string
  sourceName?: string
  /** Private queue key so equal songs from separate users/tasks never share live progress. */
  progressKey?: string
}

class CacheIndexManager {
  private readonly itemCache = new NativeLruCache<string, { item: CacheItem | null }>({
    max: CACHE_INDEX_MEMORY_MAX / 2,
    ttl: CACHE_INDEX_MEMORY_TTL_MS,
    maxBytes: Math.floor(memoryCacheBudgets.index / 4),
  })
  private readonly listCache = new NativeLruCache<string, { items: CacheItem[] }>({
    max: CACHE_INDEX_MEMORY_MAX / 2,
    ttl: CACHE_INDEX_MEMORY_TTL_MS,
    maxBytes: Math.floor((memoryCacheBudgets.index * 3) / 4),
  })

  getMemoryStats() {
    return { items: this.itemCache.getStats(), lists: this.listCache.getStats() }
  }

  resetMemory(): void {
    this.invalidateMemoryCache()
    invalidateCacheFileAvailability()
  }

  findByMetadata(
    username: string,
    location: string,
    quality: string,
    name: string,
    singer: string,
    folder?: 'cache' | 'music',
  ) {
    const folderClause = folder ? ' AND folder = ?' : ''
    const params = folder
      ? [location, username, quality, folder, name.toLowerCase(), singer.toLowerCase()]
      : [location, username, quality, name.toLowerCase(), singer.toLowerCase()]
    return getDb()
      .query<{ data: string; lyric_size: number }, string[]>(
        `
      SELECT data, lyric_size FROM cache_index
      WHERE location = ? AND user_name = ? AND quality = ?${folderClause} AND name_key = ? AND singer_key = ?
      ORDER BY folder, song_id
    `,
      )
      .all(...params)
      .map(row => this.parseItem(row.data, row.lyric_size))
      .filter((item): item is CacheItem => item !== null)
  }

  getPage(usernames: string[], request: CachePageRequest): CachePageResult {
    const db = getDb()
    const pageSize = Math.min(200, Math.max(1, Math.trunc(request.pageSize ?? 100)))
    const { source, scope, scopeParams, where, queryParams } = cacheQuery(usernames, request.folder, request.query)
    const countsSql = `
      SELECT folder, COUNT(*) AS count, COALESCE(SUM(audio_size), 0) AS size
      FROM ${source}
      WHERE ${where}
      GROUP BY folder
    `
    const emptyCounts = () => ({ all: 0, cache: 0, music: 0 })
    const toCounts = (rows: Array<{ folder: string; count: number; size: number }>) => {
      const counts = emptyCounts()
      let size = 0
      for (const row of rows) {
        if (row.folder !== 'cache' && row.folder !== 'music') continue
        const count = Number(row.count) || 0
        counts[row.folder] += count
        counts.all += count
        size += Number(row.size) || 0
      }
      return { counts, size }
    }
    const { totals, filtered, page, rows, counts, filteredCounts, revision } = db.transaction(() => {
      const countRows = db
        .query<{ folder: string; count: number; size: number }, Array<string | number>>(
          `SELECT folder, file_count AS count, audio_size AS size
           FROM cache_index_stats
           WHERE ${scope}`,
        )
        .all(...scopeParams)
      const filteredRows = queryParams.length
        ? db
            .query<{ folder: string; count: number; size: number }, Array<string | number>>(countsSql)
            .all(...scopeParams, ...queryParams)
        : countRows
      const { counts, size: totalSize } = toCounts(countRows)
      const { counts: filteredCounts } = toCounts(filteredRows)
      const filtered = filteredCounts.all
      const page = Math.min(request.page, Math.max(0, Math.ceil(filtered / pageSize) - 1))
      const orders = new Map([
        ['name-asc', 'name_key ASC, '],
        ['name-desc', 'name_key DESC, '],
        ['size-desc', 'audio_size DESC, '],
        ['time-desc', 'mtime_ms DESC, '],
      ])
      const stableOrder = 'user_name ASC, folder ASC, location ASC, song_id ASC, quality ASC'
      const order = `${orders.get(request.sort) ?? ''}${stableOrder}`
      const rows = db
        .query<{ data: string; lyric_size: number; location: string; user_name: string }, Array<string | number>>(
          `
          SELECT data, lyric_size, location, user_name
          FROM ${source}
          WHERE ${where}
          ORDER BY ${order}
          LIMIT ? OFFSET ?
          `,
        )
        .all(...scopeParams, ...queryParams, pageSize, page * pageSize)
      const revision = this.getRevision(usernames)
      return {
        totals: { total: counts.all, size: totalSize },
        filtered,
        page,
        rows,
        counts: counts,
        filteredCounts,
        revision,
      }
    })()
    const data = rows.flatMap(row => {
      const item = this.parseItem(row.data, row.lyric_size)
      return item
        ? [
            {
              ...item,
              location: row.location,
              username: row.user_name === '_open' ? '公共曲库' : row.user_name,
              rawUsername: row.user_name,
            },
          ]
        : []
    })
    return {
      data,
      page,
      pageSize,
      filtered,
      total: totals.total,
      size: totals.size,
      counts,
      filteredCounts,
      revision,
    }
  }

  getRemovalTargets(
    username: string,
    folder: CacheFolderFilter,
    query: string,
    exclude: string[],
    revision?: number,
  ): CacheRemovalTarget[] | null {
    const db = getDb()
    const { source, scopeParams, where, queryParams } = cacheQuery([username], folder, query)
    return db.transaction(() => {
      if (revision !== undefined && this.getRevision([username]) !== revision) return null
      return db
        .query<CacheRemovalTarget, string[]>(
          `SELECT song_id AS id, quality, filename, folder, location, mtime_ms AS mtime, audio_size AS size
           FROM ${source}
           WHERE ${where}
             AND user_name || ':' || location || ':' || folder || ':' || filename NOT IN (SELECT value FROM json_each(?))`,
        )
        .all(...scopeParams, ...queryParams, JSON.stringify(exclude))
    })()
  }

  private itemCacheKey(
    username: string,
    folder: 'cache' | 'music',
    songId: string,
    quality: string | undefined,
    exact: boolean,
    location: string,
  ): string {
    return `${location}\u0000${username}\u0000${folder}\u0000${songId}\u0000${quality || ''}\u0000${exact ? '1' : '0'}`
  }

  private listCacheKey(username: string, folder: 'cache' | 'music', location: string): string {
    return `${location}\u0000${username}\u0000${folder}`
  }

  private invalidateMemoryCache(username?: string, folder?: 'cache' | 'music', location?: string): void {
    if (!username && !folder && !location) {
      this.itemCache.clear()
      this.listCache.clear()
      return
    }
    if (username && folder && location) {
      this.listCache.delete(this.listCacheKey(username, folder, location))
    } else {
      for (const key of this.listCache.keys()) {
        const [keyLocation, keyUsername, keyFolder] = key.split('\u0000')
        if (
          (!location || keyLocation === location) &&
          (!username || keyUsername === username) &&
          (!folder || keyFolder === folder)
        ) {
          this.listCache.delete(key)
        }
      }
    }
    for (const key of this.itemCache.keys()) {
      const [keyLocation, keyUsername, keyFolder] = key.split('\u0000')
      if (
        (!location || keyLocation === location) &&
        (!username || keyUsername === username) &&
        (!folder || keyFolder === folder)
      ) {
        this.itemCache.delete(key)
      }
    }
  }

  private cacheItem(
    username: string,
    folder: 'cache' | 'music',
    songId: string,
    quality: string | undefined,
    exact: boolean,
    location: string,
    item: CacheItem | null,
  ): void {
    this.itemCache.set(this.itemCacheKey(username, folder, songId, quality, exact, location), { item })
  }

  private parseItem(data: string, lyricSize = 0): CacheItem | null {
    try {
      const item = JSON.parse(data) as CacheItem
      const normalizedLyricSize = Number(lyricSize)
      if (item.lyricSize === undefined && Number.isFinite(normalizedLyricSize) && normalizedLyricSize > 0) {
        item.lyricSize = Math.trunc(normalizedLyricSize)
      }
      return item
    } catch {
      return null
    }
  }

  getRevision(usernames?: string[]): number {
    try {
      const db = getDb()
      if (!usernames?.length) {
        const row = db
          .query<{ revision: number }, []>('SELECT COALESCE(MAX(revision), 0) AS revision FROM cache_index_revision')
          .get()
        return Number(row?.revision) || 0
      }
      const row = db
        .query<{ revision: number }, [string]>(
          'SELECT COALESCE(MAX(revision), 0) AS revision FROM cache_index_revision WHERE user_name IN (SELECT value FROM json_each(?))',
        )
        .get(JSON.stringify(usernames))
      return Number(row?.revision) || 0
    } catch {
      return 0
    }
  }

  private bumpRevision(username: string): number {
    const db = getDb()
    db.run('INSERT OR IGNORE INTO cache_index_revision (user_name, revision) VALUES (?, 0)', [username])
    db.run('UPDATE cache_index_revision SET revision = revision + 1 WHERE user_name = ?', [username])
    const row = db
      .query<{ revision: number }, [string]>('SELECT revision FROM cache_index_revision WHERE user_name = ?')
      .get(username)
    return Number(row?.revision) || 0
  }

  touchRevision(username: string): number {
    return this.bumpRevision(username)
  }

  findByFilename(
    username: string,
    filename: string,
    folder?: 'cache' | 'music',
    location?: string,
  ): CacheItem | undefined {
    try {
      const db = getDb()
      const clauses = ['user_name = ?', 'filename = ?']
      const params: string[] = [username, filename]
      if (folder) {
        clauses.push('folder = ?')
        params.push(folder)
      }
      if (location) {
        clauses.push('location = ?')
        params.push(location)
      }
      const row = db
        .query<{ data: string; lyric_size: number }, string[]>(
          `SELECT data, lyric_size FROM cache_index WHERE ${clauses.join(' AND ')} LIMIT 1`,
        )
        .get(...params)
      return row ? (this.parseItem(row.data, row.lyric_size) ?? undefined) : undefined
    } catch (error) {
      console.error(`[CacheIndex] Failed to find cache item by filename for ${username}:`, error)
      return undefined
    }
  }

  findAllByFilename(username: string, filename: string, folder: 'cache' | 'music', location: string): CacheItem[] {
    try {
      return getDb()
        .query<{ data: string; lyric_size: number }, [string, string, string, string]>(
          `SELECT data, lyric_size FROM cache_index
           WHERE user_name = ? AND folder = ? AND location = ? AND filename = ?
           ORDER BY song_id, quality`,
        )
        .all(username, folder, location, filename)
        .map(row => this.parseItem(row.data, row.lyric_size))
        .filter((item): item is CacheItem => item !== null)
    } catch (error) {
      console.error(`[CacheIndex] Failed to find cache items by filename for ${username}:`, error)
      return []
    }
  }

  findByNameSinger(
    username: string,
    folder: 'cache' | 'music',
    location: string,
    name: string,
    singer: string,
  ): CacheItem[] {
    try {
      return getDb()
        .query<{ data: string; lyric_size: number }, [string, string, string, string, string]>(
          `SELECT data, lyric_size FROM cache_index
           WHERE user_name = ? AND folder = ? AND location = ? AND name_key = ? AND singer_key = ?
           ORDER BY song_id, quality`,
        )
        .all(username, folder, location, name.toLowerCase(), singer.toLowerCase())
        .map(row => this.parseItem(row.data, row.lyric_size))
        .filter((item): item is CacheItem => item !== null)
    } catch (error) {
      console.error(`[CacheIndex] Failed to find cache items by metadata for ${username}:`, error)
      return []
    }
  }

  findBySongIds(username: string, folder: 'cache' | 'music', location: string, songIds: string[]): CacheItem[] {
    const ids = [...new Set(songIds.filter(Boolean))]
    if (ids.length === 0) return []
    try {
      return getDb()
        .query<{ data: string; lyric_size: number }, [string, string, string, string]>(
          `SELECT data, lyric_size FROM cache_index
           WHERE user_name = ? AND folder = ? AND location = ?
             AND song_id IN (SELECT value FROM json_each(?))
           ORDER BY quality, song_id`,
        )
        .all(username, folder, location, JSON.stringify(ids))
        .map(row => this.parseItem(row.data, row.lyric_size))
        .filter((item): item is CacheItem => item !== null)
    } catch (error) {
      console.error(`[CacheIndex] Failed to find cache items by song IDs for ${username}:`, error)
      return []
    }
  }

  listKeys(username: string, folder: 'cache' | 'music', location: string): Array<{ songId: string; quality: string }> {
    try {
      return getDb()
        .query<{ song_id: string; quality: string }, [string, string, string]>(
          'SELECT song_id, quality FROM cache_index WHERE location = ? AND user_name = ? AND folder = ?',
        )
        .all(location, username, folder)
        .map(row => ({ songId: row.song_id, quality: row.quality }))
    } catch (error) {
      console.error(`[CacheIndex] Failed to list index keys for ${username}:${folder}:`, error)
      return []
    }
  }

  load(username: string, folder: 'cache' | 'music', location?: string): Map<string, CacheItem> {
    const loc = location || currentCacheLocation
    const map = new Map<string, CacheItem>()
    try {
      const db = getDb()
      const rows = db
        .query<{ song_id: string; quality: string; data: string; lyric_size: number }, [string, string, string]>(
          'SELECT song_id, quality, data, lyric_size FROM cache_index WHERE location = ? AND user_name = ? AND folder = ?',
        )
        .all(loc, username, folder)

      for (const row of rows) {
        const item = this.parseItem(row.data, row.lyric_size)
        if (item) map.set(`${row.song_id}_${row.quality}`, item)
      }
    } catch (e) {
      console.error(`[CacheIndex] Failed to load from SQLite for ${username}:${folder}:`, e)
    }
    return map
  }

  save(_username: string, _folder: 'cache' | 'music', _location?: string) {
    // In SQLite mode, update() directly persists records, so save() is a no-op kept for API compatibility.
  }

  get(
    username: string,
    songId: string,
    folder: 'cache' | 'music',
    quality?: string,
    exact: boolean = false,
    location?: string,
  ): CacheItem | undefined {
    const loc = location || currentCacheLocation
    const key = this.itemCacheKey(username, folder, songId, quality, exact, loc)
    const cached = this.itemCache.get(key)
    if (cached) {
      return cached.item || undefined
    }
    this.itemCache.delete(key)
    let result: CacheItem | null = null
    try {
      const db = getDb()

      if (quality) {
        const row = db
          .query<{ data: string; lyric_size: number }, [string, string, string, string, string]>(
            'SELECT data, lyric_size FROM cache_index WHERE location = ? AND user_name = ? AND folder = ? AND song_id = ? AND quality = ?',
          )
          .get(loc, username, folder, songId, quality)
        if (row) {
          result = this.parseItem(row.data, row.lyric_size)
        }
        if (result || exact) {
          this.cacheItem(username, folder, songId, quality, exact, loc, result)
          return result || undefined
        }
      }

      // Non-exact lookup: any quality for the same ID.
      const row = db
        .query<{ data: string; lyric_size: number }, [string, string, string, string]>(
          'SELECT data, lyric_size FROM cache_index WHERE location = ? AND user_name = ? AND folder = ? AND song_id = ? LIMIT 1',
        )
        .get(loc, username, folder, songId)
      if (row) {
        result = this.parseItem(row.data, row.lyric_size)
      }
    } catch (e) {
      console.error(`[CacheIndex] Failed to get cache item for ${username}:${songId}:`, e)
    }
    this.cacheItem(username, folder, songId, quality, exact, loc, result)
    return result || undefined
  }

  update(
    username: string,
    item: CacheItem,
    folder: 'cache' | 'music',
    location?: string,
    throwOnError = false,
    bumpRevision = true,
  ) {
    const loc = location || currentCacheLocation
    this.invalidateMemoryCache(username, folder, loc)
    invalidateCacheFileAvailability()
    const quality = item.quality || 'unknown'
    try {
      const db = getDb()
      const audioSize = Number(item.size)
      const lyricSize = Number(item.lyricSize)
      const filename = String(item.filename ?? '')
      const filenameKey = filename.toLowerCase()
      const albumKey = String(item.albumName ?? '').toLowerCase()
      const sourceKey = String(item.source ?? '').toLowerCase()
      const mtimeValue = Number(item.mtime)
      const mtimeMs = Number.isFinite(mtimeValue) && mtimeValue > 0 ? Math.trunc(mtimeValue) : 0
      const nameKey = String(item.name ?? '').toLowerCase()
      const singerKey = String(item.singer ?? '').toLowerCase()
      db.run(
        `INSERT INTO cache_index (
           location, user_name, folder, song_id, quality, data, updated_at,
           audio_size, lyric_size, name_key, singer_key, filename, filename_key,
           album_key, source_key, mtime_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(location, user_name, folder, song_id, quality) DO UPDATE SET
           data = excluded.data,
           updated_at = excluded.updated_at,
           audio_size = excluded.audio_size,
           lyric_size = excluded.lyric_size,
           name_key = excluded.name_key,
           singer_key = excluded.singer_key,
           filename = excluded.filename,
           filename_key = excluded.filename_key,
           album_key = excluded.album_key,
           source_key = excluded.source_key,
           mtime_ms = excluded.mtime_ms`,
        [
          loc,
          username,
          folder,
          item.id,
          quality,
          JSON.stringify(item),
          Date.now(),
          Number.isFinite(audioSize) && audioSize > 0 ? Math.trunc(audioSize) : 0,
          Number.isFinite(lyricSize) && lyricSize > 0 ? Math.trunc(lyricSize) : 0,
          nameKey,
          singerKey,
          filename,
          filenameKey,
          albumKey,
          sourceKey,
          mtimeMs,
        ],
      )
      if (bumpRevision) this.bumpRevision(username)
    } catch (e) {
      console.error(`[CacheIndex] Failed to update cache item for ${username}:${item.id}:`, e)
      if (throwOnError) throw e
    }
  }

  remove(
    username: string,
    songId: string,
    folder: 'cache' | 'music',
    quality?: string,
    location?: string,
    bumpRevision = true,
  ): boolean {
    const loc = location || currentCacheLocation
    this.invalidateMemoryCache(username, folder, loc)
    invalidateCacheFileAvailability()
    try {
      const db = getDb()
      if (quality) {
        const res = db.run(
          'DELETE FROM cache_index WHERE location = ? AND user_name = ? AND folder = ? AND song_id = ? AND quality = ?',
          [loc, username, folder, songId, quality],
        )
        const changed = (res.changes ?? 0) > 0
        if (changed && bumpRevision) this.bumpRevision(username)
        return changed
      }
      const res = db.run(
        'DELETE FROM cache_index WHERE location = ? AND user_name = ? AND folder = ? AND song_id = ?',
        [loc, username, folder, songId],
      )
      const changed = (res.changes ?? 0) > 0
      if (changed && bumpRevision) this.bumpRevision(username)
      return changed
    } catch (e) {
      console.error(`[CacheIndex] Failed to remove cache item for ${username}:${songId}:`, e)
      return false
    }
  }

  clear(username: string, folder: 'cache' | 'music', location?: string): number {
    const loc = location || currentCacheLocation
    this.invalidateMemoryCache(username, folder, loc)
    invalidateCacheFileAvailability()
    try {
      const db = getDb()
      const result = db.run('DELETE FROM cache_index WHERE location = ? AND user_name = ? AND folder = ?', [
        loc,
        username,
        folder,
      ])
      const changes = result.changes ?? 0
      if (changes > 0) this.bumpRevision(username)
      return changes
    } catch (e) {
      console.error(`[CacheIndex] Failed to clear cache index for ${username}:${folder}:`, e)
      return 0
    }
  }

  getAll(username: string, folder: 'cache' | 'music', location?: string): CacheItem[] {
    const loc = location || currentCacheLocation
    const key = this.listCacheKey(username, folder, loc)
    const cached = this.listCache.get(key)
    if (cached) {
      return cached.items
    }
    this.listCache.delete(key)
    try {
      const db = getDb()
      const rows = db
        .query<{ data: string; lyric_size: number }, [string, string, string]>(
          'SELECT data, lyric_size FROM cache_index WHERE location = ? AND user_name = ? AND folder = ?',
        )
        .all(loc, username, folder)

      const list: CacheItem[] = []
      for (const row of rows) {
        const item = this.parseItem(row.data, row.lyric_size)
        if (item) list.push(item)
      }
      this.listCache.set(key, { items: list })
      return list
    } catch (e) {
      console.error(`[CacheIndex] Failed to getAll cache items for ${username}:${folder}:`, e)
      return []
    }
  }

  discard(_username: string, _folder: 'cache' | 'music', _location?: string) {
    // No-op for SQLite since queries are directly executed against the database
  }

  getStats(username?: string): { stats: CacheStatsSummary; hasRows: boolean } {
    const stats: CacheStatsSummary = {
      cache: { totalSize: 0, fileCount: 0 },
      music: { totalSize: 0, fileCount: 0 },
      totalSize: 0,
      fileCount: 0,
    }
    try {
      const db = getDb()
      const rows = username
        ? db
            .query<{ folder: CacheFolder; total_size: number; file_count: number }, [string]>(
              'SELECT folder, audio_size + lyric_size AS total_size, file_count FROM cache_index_stats WHERE user_name = ?',
            )
            .all(username)
        : db
            .query<{ folder: CacheFolder; total_size: number; file_count: number }, []>(
              'SELECT folder, COALESCE(SUM(audio_size + lyric_size), 0) AS total_size, SUM(file_count) AS file_count FROM cache_index_stats GROUP BY folder',
            )
            .all()

      for (const row of rows) {
        if (row.folder !== 'cache' && row.folder !== 'music') continue
        const totalSize = Math.max(0, Number(row.total_size) || 0)
        const fileCount = Math.max(0, Number(row.file_count) || 0)
        stats[row.folder].totalSize += totalSize
        stats[row.folder].fileCount += fileCount
        stats.totalSize += totalSize
        stats.fileCount += fileCount
      }
      return { stats, hasRows: rows.length > 0 }
    } catch (error) {
      console.error(`[CacheIndex] Failed to aggregate cache stats${username ? ` for ${username}` : ''}:`, error)
      return { stats, hasRows: false }
    }
  }
}

export const indexManager = new CacheIndexManager()

const CACHE_FILE_AVAILABILITY_TTL_MS = 1_000
const CACHE_FILE_AVAILABILITY_MAX = 2_048
const cacheFileAvailability = new Map<string, { usable: boolean; expiresAt: number }>()

export function invalidateCacheFileAvailability(): void {
  cacheFileAvailability.clear()
}

export const isUsableCacheFile = (filePath: string | null) => {
  if (!filePath) return false
  const cached = cacheFileAvailability.get(filePath)
  if (cached && cached.expiresAt > Date.now()) {
    cacheFileAvailability.delete(filePath)
    cacheFileAvailability.set(filePath, cached)
    return cached.usable
  }
  cacheFileAvailability.delete(filePath)
  let usable: boolean
  try {
    const stats = fs.statSync(filePath)
    usable = stats.isFile() && stats.size > 0
  } catch {
    usable = false
  }
  cacheFileAvailability.set(filePath, { usable, expiresAt: Date.now() + CACHE_FILE_AVAILABILITY_TTL_MS })
  while (cacheFileAvailability.size > CACHE_FILE_AVAILABILITY_MAX) {
    const oldest = cacheFileAvailability.keys().next().value
    if (!oldest) break
    cacheFileAvailability.delete(oldest)
  }
  return usable
}

export const setCacheLocation = (location: string) => {
  if (location === CACHE_ROOTS.DATA || location === CACHE_ROOTS.ROOT) {
    currentCacheLocation = location
    console.log(`[FileCache] Base cache location set to: ${location}`)
  }
}

export const getCacheLocation = () => currentCacheLocation
