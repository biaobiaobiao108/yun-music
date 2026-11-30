import type { Database } from 'bun:sqlite'
import { importLegacyMusicLibrary, migrateMusicLibraryV10 } from './musicLibrary'

export const DATABASE_VERSION = 10
export const SUPPORTED_DATABASE_VERSIONS: readonly number[] = [3, 4, 5, 6, 7, 8, 9, DATABASE_VERSION]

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
  ['cache_index', new Set(['audio_size', 'lyric_size', 'name_key', 'singer_key'])],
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
