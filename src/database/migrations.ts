import type { Database } from 'bun:sqlite'
import { importLegacyMusicLibrary, migrateMusicLibraryV10 } from './musicLibrary'

export const DATABASE_VERSION = 11
export const SUPPORTED_DATABASE_VERSIONS: readonly number[] = [3, 4, 5, 6, 7, 8, 9, 10, DATABASE_VERSION]

export const DATABASE_BACKUP_TABLES = [
  'system_info',
  'users',
  'user_settings',
  'play_history_events',
  'player_sessions',
  'user_sessions',
  'admin_sessions',
  'login_failures',
  'cache_index',
  'music_playlists',
  'music_playlist_tracks',
  'music_library_items',
  'play_history_items',
  'play_history_state',
] as const

export const OPTIONAL_DATABASE_BACKUP_TABLES = new Set([
  'admin_sessions',
  'login_failures',
  'play_history_events',
  'music_playlists',
  'music_playlist_tracks',
  'music_library_items',
  'play_history_items',
  'play_history_state',
])

export const BACKUP_MISSING_COLUMNS = new Map<string, Set<string>>([
  [
    'cache_index',
    new Set([
      'audio_size',
      'lyric_size',
      'name_key',
      'singer_key',
      'filename',
      'filename_key',
      'album_key',
      'source_key',
      'mtime_ms',
    ]),
  ],
])

type LegacyUserSetting = { user_name: string; key: string; value: string }

const tableExists = (db: Database, name: string): boolean =>
  Boolean(
    db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  )

export const cacheMetadataKeys = (data: string): [string, string] => {
  try {
    const item = JSON.parse(data) as { name?: unknown; singer?: unknown }
    return [String(item?.name ?? '').toLowerCase(), String(item?.singer ?? '').toLowerCase()]
  } catch {
    return ['', '']
  }
}

export type CacheQueryMetadata = {
  filename: string
  filenameKey: string
  sourceKey: string
  mtimeMs: number
  nameKey: string
  singerKey: string
  albumKey: string
}

export const cacheQueryMetadata = (data: string): CacheQueryMetadata => {
  try {
    const item = JSON.parse(data) as {
      filename?: unknown
      source?: unknown
      mtime?: unknown
      name?: unknown
      singer?: unknown
      albumName?: unknown
    }
    const filename = String(item.filename ?? '')
    const mtime = Number(item.mtime)
    return {
      filename,
      filenameKey: filename.toLowerCase(),
      sourceKey: String(item.source ?? '').toLowerCase(),
      mtimeMs: Number.isFinite(mtime) && mtime > 0 ? Math.trunc(mtime) : 0,
      nameKey: String(item.name ?? '').toLowerCase(),
      singerKey: String(item.singer ?? '').toLowerCase(),
      albumKey: String(item.albumName ?? '').toLowerCase(),
    }
  } catch {
    return {
      filename: '',
      filenameKey: '',
      sourceKey: '',
      mtimeMs: 0,
      nameKey: '',
      singerKey: '',
      albumKey: '',
    }
  }
}

/** Read only the old current value; imported history is intentionally discarded. */
export const readLegacyCurrentSettings = (db: Database): LegacyUserSetting[] => {
  if (!tableExists(db, 'snapshots') || !tableExists(db, 'snapshot_meta')) return []
  const snapshotColumns = db
    .query<{ name: string }, []>('PRAGMA table_info(snapshots)')
    .all()
    .map(column => column.name)
  if (!['id', 'user_name', 'module', 'data', 'created_at'].every(column => snapshotColumns.includes(column))) return []

  const orderTime = snapshotColumns.includes('stored_at')
    ? 'CASE WHEN s.stored_at > 0 THEN s.stored_at ELSE s.created_at END'
    : 's.created_at'
  const latestById = db.query<{ data: string }, [string, string, string]>(
    'SELECT data FROM snapshots WHERE user_name = ? AND module = ? AND id = ?',
  )
  const latestByTime = db.query<{ data: string }, [string, string]>(
    `SELECT data FROM snapshots s WHERE user_name = ? AND module = ? ORDER BY ${orderTime} DESC, s.created_at DESC, s.id DESC LIMIT 1`,
  )
  const settings: LegacyUserSetting[] = []
  for (const row of db
    .query<{ user_name: string; module: string; latest_id: string | null }, []>(
      'SELECT user_name, module, latest_id FROM snapshot_meta',
    )
    .all()) {
    const key = row.module === 'list' ? 'library_lists' : row.module === 'dislike' ? 'dislike_rules' : null
    if (!key) continue
    const snapshot = row.latest_id
      ? latestById.get(row.user_name, row.module, row.latest_id)
      : latestByTime.get(row.user_name, row.module)
    const fallback = snapshot ?? latestByTime.get(row.user_name, row.module)
    if (fallback) settings.push({ user_name: row.user_name, key, value: fallback.data })
  }
  return settings
}

const migrateLegacySnapshots = (db: Database): void => {
  const settings = readLegacyCurrentSettings(db)
  db.transaction(() => {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)',
    )
    try {
      for (const setting of settings) insert.run(setting.user_name, setting.key, setting.value, Date.now())
    } finally {
      insert.finalize()
    }

    db.run('DROP INDEX IF EXISTS idx_snapshots_lookup')
    db.run('DROP INDEX IF EXISTS idx_snapshots_storage_order')
    db.run('DROP TABLE IF EXISTS snapshot_meta')
    db.run('DROP TABLE IF EXISTS snapshots')
    const userColumns = db
      .query<{ name: string }, []>('PRAGMA table_info(users)')
      .all()
      .map(column => column.name)
    if (userColumns.includes('max_snapshot_num')) db.run('ALTER TABLE users DROP COLUMN max_snapshot_num')
  })()
}

/** v3 -> v4: keep frequently aggregated file sizes outside the JSON blob. */
const migrateCacheSizes = (db: Database): void => {
  const columns = db
    .query<{ name: string }, []>('PRAGMA table_info(cache_index)')
    .all()
    .map(column => column.name)
  if (!columns.includes('audio_size'))
    db.run('ALTER TABLE cache_index ADD COLUMN audio_size INTEGER NOT NULL DEFAULT 0')
  if (!columns.includes('lyric_size'))
    db.run('ALTER TABLE cache_index ADD COLUMN lyric_size INTEGER NOT NULL DEFAULT 0')

  const firstPage = db.prepare<{ rowid: number; data: string }, []>(
    'SELECT rowid, data FROM cache_index ORDER BY rowid LIMIT 256',
  )
  const nextPage = db.prepare<{ rowid: number; data: string }, [number]>(
    'SELECT rowid, data FROM cache_index WHERE rowid > ? ORDER BY rowid LIMIT 256',
  )
  const update = db.prepare('UPDATE cache_index SET audio_size = ?, lyric_size = ? WHERE rowid = ?')
  try {
    db.transaction(() => {
      let rows = firstPage.all()
      while (rows.length) {
        for (const row of rows) {
          let audioSize = 0
          let lyricSize = 0
          try {
            const item = JSON.parse(row.data) as { size?: unknown; lyricSize?: unknown }
            const parsedAudioSize = Number(item.size)
            const parsedLyricSize = Number(item.lyricSize)
            audioSize = Number.isFinite(parsedAudioSize) && parsedAudioSize > 0 ? Math.trunc(parsedAudioSize) : 0
            lyricSize = Number.isFinite(parsedLyricSize) && parsedLyricSize > 0 ? Math.trunc(parsedLyricSize) : 0
          } catch {
            // Leave invalid historical rows at zero; reconciliation repairs them from files.
          }
          update.run(audioSize, lyricSize, row.rowid)
        }
        rows = nextPage.all(rows[rows.length - 1]!.rowid)
      }
    })()
  } finally {
    firstPage.finalize()
    nextPage.finalize()
    update.finalize()
  }
}

/** v7 -> v8: add normalized song/artist keys and backfill them from cache JSON. */
const migrateCacheMetadata = (db: Database): void => {
  db.transaction(() => {
    const columns = db
      .query<{ name: string }, []>('PRAGMA table_info(cache_index)')
      .all()
      .map(column => column.name)
    for (const column of ['name_key', 'singer_key']) {
      if (!columns.includes(column)) db.run(`ALTER TABLE cache_index ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
    }
    const page = db.query<{ rowid: number; data: string }, [number]>(
      'SELECT rowid, data FROM cache_index WHERE rowid > ? ORDER BY rowid LIMIT 256',
    )
    const update = db.query('UPDATE cache_index SET name_key = ?, singer_key = ? WHERE rowid = ?')
    try {
      let cursor = 0
      for (let rows = page.all(cursor); rows.length; rows = page.all(cursor)) {
        for (const row of rows) {
          const [name, singer] = cacheMetadataKeys(row.data)
          update.run(name, singer, row.rowid)
          cursor = row.rowid
        }
      }
    } finally {
      page.finalize()
      update.finalize()
    }
  })()
}

const CACHE_QUERY_COLUMNS = [
  ['filename', "TEXT NOT NULL DEFAULT ''"],
  ['filename_key', "TEXT NOT NULL DEFAULT ''"],
  ['album_key', "TEXT NOT NULL DEFAULT ''"],
  ['source_key', "TEXT NOT NULL DEFAULT ''"],
  ['mtime_ms', 'INTEGER NOT NULL DEFAULT 0'],
] as const

export const ensureCacheQueryColumns = (db: Database): boolean => {
  const columns = new Set(
    db
      .query<{ name: string }, []>('PRAGMA table_info(cache_index)')
      .all()
      .map(column => column.name),
  )
  let changed = false
  for (const [column, definition] of CACHE_QUERY_COLUMNS) {
    if (columns.has(column)) continue
    db.run(`ALTER TABLE cache_index ADD COLUMN ${column} ${definition}`)
    changed = true
  }
  return changed
}

/** v10 -> v11: keep list/search/sort fields outside the cache JSON blob. */
export const backfillCacheQueryColumns = (db: Database): void => {
  ensureCacheQueryColumns(db)
  const page = db.query<{ rowid: number; data: string }, [number]>(
    'SELECT rowid, data FROM cache_index WHERE rowid > ? ORDER BY rowid LIMIT 256',
  )
  const update = db.query(
    `UPDATE cache_index
     SET filename = ?, filename_key = ?, album_key = ?, source_key = ?, mtime_ms = ?,
         name_key = ?, singer_key = ?
     WHERE rowid = ?`,
  )
  try {
    db.transaction(() => {
      let cursor = 0
      for (let rows = page.all(cursor); rows.length; rows = page.all(cursor)) {
        for (const row of rows) {
          const metadata = cacheQueryMetadata(row.data)
          update.run(
            metadata.filename,
            metadata.filenameKey,
            metadata.albumKey,
            metadata.sourceKey,
            metadata.mtimeMs,
            metadata.nameKey,
            metadata.singerKey,
            row.rowid,
          )
          cursor = row.rowid
        }
      }
    })()
  } finally {
    page.finalize()
    update.finalize()
  }
}

export const ensureCacheSearchSchema = (db: Database): void => {
  const existingColumns = new Set(
    db
      .query<{ name: string }, []>('PRAGMA table_info(cache_index_fts)')
      .all()
      .map(column => column.name),
  )
  const recreate = existingColumns.size > 0 && !existingColumns.has('album_key')
  db.run('DROP TRIGGER IF EXISTS cache_index_fts_ai')
  db.run('DROP TRIGGER IF EXISTS cache_index_fts_ad')
  db.run('DROP TRIGGER IF EXISTS cache_index_fts_au')
  if (recreate) {
    db.run('DROP TABLE cache_index_fts')
  }
  db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS cache_index_fts USING fts5(
      name_key,
      singer_key,
      album_key,
      filename_key,
      source_key,
      content='cache_index',
      content_rowid='rowid',
      tokenize='trigram'
    );
  `)
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_fts_ai AFTER INSERT ON cache_index BEGIN
      INSERT INTO cache_index_fts(rowid, name_key, singer_key, album_key, filename_key, source_key)
      VALUES (new.rowid, new.name_key, new.singer_key, new.album_key, new.filename_key, new.source_key);
    END;
  `)
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_fts_ad AFTER DELETE ON cache_index BEGIN
      INSERT INTO cache_index_fts(cache_index_fts, rowid, name_key, singer_key, album_key, filename_key, source_key)
      VALUES ('delete', old.rowid, old.name_key, old.singer_key, old.album_key, old.filename_key, old.source_key);
    END;
  `)
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_fts_au AFTER UPDATE ON cache_index
    WHEN old.name_key IS NOT new.name_key
      OR old.singer_key IS NOT new.singer_key
      OR old.album_key IS NOT new.album_key
      OR old.filename_key IS NOT new.filename_key
      OR old.source_key IS NOT new.source_key
    BEGIN
      INSERT INTO cache_index_fts(cache_index_fts, rowid, name_key, singer_key, album_key, filename_key, source_key)
      VALUES ('delete', old.rowid, old.name_key, old.singer_key, old.album_key, old.filename_key, old.source_key);
      INSERT INTO cache_index_fts(rowid, name_key, singer_key, album_key, filename_key, source_key)
      VALUES (new.rowid, new.name_key, new.singer_key, new.album_key, new.filename_key, new.source_key);
    END;
  `)
  if (recreate) db.run("INSERT INTO cache_index_fts(cache_index_fts) VALUES('rebuild')")
}

export const rebuildCacheSearchIndex = (db: Database): void => {
  ensureCacheSearchSchema(db)
  db.run("INSERT INTO cache_index_fts(cache_index_fts) VALUES('rebuild')")
}

export const ensureCacheIndexStats = (db: Database): void => {
  db.run(`
    CREATE TABLE IF NOT EXISTS cache_index_stats (
      user_name TEXT NOT NULL,
      folder TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      audio_size INTEGER NOT NULL DEFAULT 0,
      lyric_size INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_name, folder)
    );
  `)
  const columns = new Set(
    db
      .query<{ name: string }, []>('PRAGMA table_info(cache_index_stats)')
      .all()
      .map(column => column.name),
  )
  if (!columns.has('lyric_size'))
    db.run('ALTER TABLE cache_index_stats ADD COLUMN lyric_size INTEGER NOT NULL DEFAULT 0')
  db.run('DROP TRIGGER IF EXISTS cache_index_stats_ai')
  db.run('DROP TRIGGER IF EXISTS cache_index_stats_ad')
  db.run('DROP TRIGGER IF EXISTS cache_index_stats_au')
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_stats_ai
    AFTER INSERT ON cache_index
    WHEN json_valid(new.data)
    BEGIN
      INSERT INTO cache_index_stats (user_name, folder, file_count, audio_size, lyric_size)
      VALUES (new.user_name, new.folder, 1, new.audio_size, new.lyric_size)
      ON CONFLICT(user_name, folder) DO UPDATE SET
        file_count = file_count + 1,
        audio_size = audio_size + new.audio_size,
        lyric_size = lyric_size + new.lyric_size;
    END;
  `)
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_stats_ad
    AFTER DELETE ON cache_index
    WHEN json_valid(old.data)
    BEGIN
      UPDATE cache_index_stats
      SET file_count = MAX(0, file_count - 1),
          audio_size = MAX(0, audio_size - old.audio_size),
          lyric_size = MAX(0, lyric_size - old.lyric_size)
      WHERE user_name = old.user_name AND folder = old.folder;
      DELETE FROM cache_index_stats
      WHERE user_name = old.user_name AND folder = old.folder AND file_count = 0;
    END;
  `)
  db.run(`
    CREATE TRIGGER IF NOT EXISTS cache_index_stats_au
    AFTER UPDATE ON cache_index
    WHEN old.user_name IS NOT new.user_name
      OR old.folder IS NOT new.folder
      OR old.audio_size IS NOT new.audio_size
      OR old.lyric_size IS NOT new.lyric_size
      OR json_valid(old.data) IS NOT json_valid(new.data)
    BEGIN
      UPDATE cache_index_stats
      SET file_count = MAX(0, file_count - CASE WHEN json_valid(old.data) THEN 1 ELSE 0 END),
          audio_size = MAX(0, audio_size - CASE WHEN json_valid(old.data) THEN old.audio_size ELSE 0 END),
          lyric_size = MAX(0, lyric_size - CASE WHEN json_valid(old.data) THEN old.lyric_size ELSE 0 END)
      WHERE user_name = old.user_name AND folder = old.folder;
      DELETE FROM cache_index_stats
      WHERE user_name = old.user_name AND folder = old.folder AND file_count = 0;
      INSERT INTO cache_index_stats (user_name, folder, file_count, audio_size, lyric_size)
      SELECT new.user_name, new.folder, 1, new.audio_size, new.lyric_size
      WHERE json_valid(new.data)
      ON CONFLICT(user_name, folder) DO UPDATE SET
        file_count = file_count + 1,
        audio_size = audio_size + new.audio_size,
        lyric_size = lyric_size + new.lyric_size;
    END;
  `)
}

export const rebuildCacheIndexStats = (db: Database): void => {
  ensureCacheIndexStats(db)
  db.run('DELETE FROM cache_index_stats')
  db.run(`
    INSERT INTO cache_index_stats (user_name, folder, file_count, audio_size, lyric_size)
    SELECT user_name, folder, COUNT(*), COALESCE(SUM(audio_size), 0), COALESCE(SUM(lyric_size), 0)
    FROM cache_index
    WHERE json_valid(data)
    GROUP BY user_name, folder;
  `)
}

const migrateCacheQueryIndex = (db: Database): void => {
  backfillCacheQueryColumns(db)
  ensureCacheSearchSchema(db)
  rebuildCacheSearchIndex(db)
  rebuildCacheIndexStats(db)
}

export type DatabaseMigration = {
  version: number
  name: string
  run: (db: Database) => void
}

const DATABASE_MIGRATIONS: DatabaseMigration[] = [
  { version: 4, name: 'cache sizes', run: migrateCacheSizes },
  { version: 6, name: 'legacy snapshot history', run: migrateLegacySnapshots },
  { version: 8, name: 'cache metadata keys', run: migrateCacheMetadata },
  { version: 9, name: 'relational music library', run: importLegacyMusicLibrary },
  { version: 10, name: 'typed music library rows', run: migrateMusicLibraryV10 },
  { version: 11, name: 'cache query index', run: migrateCacheQueryIndex },
]

/**
 * Apply ordered schema migrations without changing existing migration SQL.
 * The first install is represented by the current base schema and starts at 0.
 */
export const runDatabaseMigrations = (
  db: Database,
  currentVersion: number,
  migrations: readonly DatabaseMigration[] = DATABASE_MIGRATIONS,
): number => {
  if (currentVersion === 0) {
    db.run(`PRAGMA user_version = ${DATABASE_VERSION}`)
    return DATABASE_VERSION
  }
  let version = currentVersion
  for (const migration of migrations) {
    if (version >= migration.version) continue
    // SQLite stores user_version transactionally. Committing the data changes
    // and the schema version together prevents a crash from leaving a partially
    // migrated database that still advertises the old version.
    db.transaction(() => {
      migration.run(db)
      db.run(`PRAGMA user_version = ${migration.version}`)
    })()
    version = migration.version
  }
  return version
}
