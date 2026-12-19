import { getDataPath } from '@/runtime/appContext'
import { Database } from 'bun:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { assertSafePathSegment } from '@/utils/pathSecurity'
import {
  BACKUP_MISSING_COLUMNS,
  DATABASE_BACKUP_TABLES,
  DATABASE_VERSION,
  OPTIONAL_DATABASE_BACKUP_TABLES,
  SUPPORTED_DATABASE_VERSIONS,
  backfillCacheQueryColumns,
  cacheMetadataKeys,
  ensureCacheIndexStats,
  ensureCacheQueryColumns,
  ensureCacheSearchSchema,
  rebuildCacheIndexStats,
  rebuildCacheSearchIndex,
  readLegacyCurrentSettings,
  runDatabaseMigrations,
} from './migrations'
import {
  createMusicLibrarySchema,
  importLegacyMusicLibraryInTransaction,
  importLegacyPlayHistoryInTransaction,
  readV9MediaLibrary,
  readV9MusicLibrary,
  replaceMediaLibraryInTransaction,
  replaceMusicLibraryInTransaction,
  retryLegacyMusicLibraryImport,
} from './musicLibrary'

let dbInstance: Database | null = null
let activeDbPath: string | null = null

export const getDbPath = (): string => {
  const dataPath = getDataPath() ?? path.join(process.cwd(), 'data')
  if (!fs.existsSync(dataPath)) {
    fs.mkdirSync(dataPath, { recursive: true })
  }
  return path.join(dataPath, 'yun-yin.db')
}

/**
 * 测试环境禁止打开仓库内的真实数据库。
 *
 * 单例被 closeDb() 之后，任何无参 getDb() 都会重新走 getDbPath()，即
 * `${getDataPath()}/yun-yin.db`。测试里 dataPath 常被设成 process.cwd()，
 * 于是 `bun test` 会静默写进开发者本地库（曾导致 admin_sessions 增长、
 * 以及 restoreDatabaseBackupCopy 这类全表重写的用例有清库风险）。
 * 这里让污染变成一次响亮的失败，而不是等到数据丢了才发现。
 */
const assertTestDatabasePath = (dbPath: string): void => {
  if (process.env.NODE_ENV !== 'test') return
  if (dbPath === ':memory:' || dbPath === '') return
  const resolved = path.resolve(dbPath)
  const tmpRoot = path.resolve(os.tmpdir())
  const relative = path.relative(tmpRoot, resolved)
  const insideTemp = !relative.startsWith('..') && !path.isAbsolute(relative)
  if (insideTemp) return
  throw new Error(
    `测试环境拒绝打开非内存/非临时目录的数据库：${dbPath}。` +
      `请改用 initDatabase(':memory:')，或使用 os.tmpdir() 下的临时目录。`,
  )
}

export const initDatabase = (customDbPath?: string): Database => {
  if (dbInstance) return dbInstance

  const dbPath = customDbPath ?? getDbPath()
  assertTestDatabasePath(dbPath)
  const db = new Database(dbPath, { create: true })

  const existingTables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map(row => row.name)
  const currentVersion = Number(db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0)
  if (currentVersion !== 0 && !SUPPORTED_DATABASE_VERSIONS.includes(currentVersion)) {
    db.close()
    throw new Error('数据库版本不兼容，请先执行 bun run reset:instance')
  }
  if (currentVersion === 0 && existingTables.length > 0) {
    db.close()
    throw new Error('检测到旧版同步数据库，请先执行 bun run reset:instance')
  }

  db.run('PRAGMA journal_mode = WAL;')
  db.run('PRAGMA synchronous = NORMAL;')
  db.run('PRAGMA busy_timeout = 5000;')
  db.run('PRAGMA foreign_keys = ON;')

  db.run(`
    CREATE TABLE IF NOT EXISTS system_info (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      name TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      add_music_location_type TEXT DEFAULT 'bottom',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_name TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, key)
    );
  `)

  createMusicLibrarySchema(db)

  // Short-lived idempotency keys for playback events; account data can outlive an account.
  db.run(`CREATE TABLE IF NOT EXISTS play_history_events (
    user_name TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_name, event_id)
  )`)
  db.run('CREATE INDEX IF NOT EXISTS idx_play_history_events_time ON play_history_events(user_name, created_at DESC)')

  // Only session ID hashes are stored; this survives restarts.
  db.run(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      session_hash TEXT PRIMARY KEY,
      user_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_name) REFERENCES users(name) ON DELETE CASCADE
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_user_sessions_created_at ON user_sessions(created_at);')
  db.run('CREATE INDEX IF NOT EXISTS idx_user_sessions_user_name ON user_sessions(user_name);')

  // Only session ID hashes are stored.
  db.run(`
    CREATE TABLE IF NOT EXISTS player_sessions (
      session_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_player_sessions_created_at ON player_sessions(created_at);')

  // Only session ID hashes are stored; plaintext IDs never reach disk.
  db.run(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      session_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);')

  // Login failures are rate-limited by IP.
  db.run(`
    CREATE TABLE IF NOT EXISTS login_failures (
      ip TEXT NOT NULL,
      failed_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_login_failures_lookup ON login_failures(ip, failed_at);')
  db.run('CREATE INDEX IF NOT EXISTS idx_login_failures_failed_at ON login_failures(failed_at);')

  db.run(`
    CREATE TABLE IF NOT EXISTS cache_index (
      location TEXT NOT NULL,
      user_name TEXT NOT NULL,
      folder TEXT NOT NULL,
      song_id TEXT NOT NULL,
      quality TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      audio_size INTEGER NOT NULL DEFAULT 0,
      lyric_size INTEGER NOT NULL DEFAULT 0,
      name_key TEXT NOT NULL DEFAULT '',
      singer_key TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL DEFAULT '',
      filename_key TEXT NOT NULL DEFAULT '',
      album_key TEXT NOT NULL DEFAULT '',
      source_key TEXT NOT NULL DEFAULT '',
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (location, user_name, folder, song_id, quality)
    );
  `)
  db.run(`
    CREATE TABLE IF NOT EXISTS cache_index_revision (
      user_name TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0
    );
  `)
  // The primary key already starts with these four columns; a second copy
  // adds write and storage cost without improving the cache lookup prefix.
  db.run('DROP INDEX IF EXISTS idx_cache_query;')
  db.run('DROP INDEX IF EXISTS idx_cache_stats;')
  db.run('DROP INDEX IF EXISTS idx_cache_pending_metadata;')
  db.run('DROP INDEX IF EXISTS idx_cache_sub_path;')

  const queryColumnsAdded = ensureCacheQueryColumns(db)
  runDatabaseMigrations(db, currentVersion)
  if (queryColumnsAdded && currentVersion === DATABASE_VERSION) backfillCacheQueryColumns(db)
  ensureCacheSearchSchema(db)
  ensureCacheIndexStats(db)
  const hasCacheRows = Boolean(db.query<{ present: number }, []>('SELECT 1 AS present FROM cache_index LIMIT 1').get())
  const hasStatsRows = Boolean(
    db.query<{ present: number }, []>('SELECT 1 AS present FROM cache_index_stats LIMIT 1').get(),
  )
  if (hasCacheRows && !hasStatsRows) rebuildCacheIndexStats(db)
  // A v8 -> v9 upgrade can leave individual legacy keys behind when their JSON
  // is malformed or an import fails. Retry in the same startup as well, while
  // preserving every key that was not imported completely.
  retryLegacyMusicLibraryImport(db)
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_metadata_match ON cache_index(location, user_name, quality, name_key, singer_key, folder, song_id)',
  )
  db.run('CREATE INDEX IF NOT EXISTS idx_cache_filename_lookup ON cache_index(user_name, folder, location, filename);')
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_name_page ON cache_index(user_name, folder, location, name_key, song_id, quality);',
  )
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_time_page ON cache_index(user_name, folder, location, mtime_ms, song_id, quality);',
  )
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_default_page ON cache_index(user_name, folder, location, song_id, quality);',
  )
  dbInstance = db
  activeDbPath = dbPath
  return db
}

export const getDb = (): Database => {
  if (!dbInstance) {
    return initDatabase()
  }
  return dbInstance
}

export const closeDb = (): void => {
  if (dbInstance) {
    dbInstance.close()
    dbInstance = null
  }
  activeDbPath = null
}

export interface DatabaseStorageStats {
  pageSize: number
  pageCount: number
  freelistCount: number
  logicalBytes: number
  freeBytes: number
  fileBytes: number
  walBytes: number
  shmBytes: number
  totalBytes: number
}

const readPragmaNumber = (name: string): number => {
  const row = getDb().query<Record<string, number>, []>(`PRAGMA ${name}`).get()
  const value = Number(row?.[name] ?? 0)
  return Number.isFinite(value) ? value : 0
}

const getDatabaseFileBytes = (suffix = ''): number => {
  if (!activeDbPath || activeDbPath === ':memory:') return 0
  try {
    return fs.statSync(`${activeDbPath}${suffix}`).size
  } catch {
    return 0
  }
}

/** Return SQLite page and sidecar-file usage without mutating the database. */
export const getDatabaseStorageStats = (): DatabaseStorageStats => {
  const pageSize = readPragmaNumber('page_size')
  const pageCount = readPragmaNumber('page_count')
  const freelistCount = readPragmaNumber('freelist_count')
  const fileBytes = getDatabaseFileBytes()
  const walBytes = getDatabaseFileBytes('-wal')
  const shmBytes = getDatabaseFileBytes('-shm')
  return {
    pageSize,
    pageCount,
    freelistCount,
    logicalBytes: pageSize * pageCount,
    freeBytes: pageSize * freelistCount,
    fileBytes,
    walBytes,
    shmBytes,
    totalBytes: fileBytes + walBytes + shmBytes,
  }
}

/** Compact the live database during an explicit administrator maintenance action. */
export const vacuumDatabase = (): {
  before: DatabaseStorageStats
  after: DatabaseStorageStats
  reclaimedBytes: number
} => {
  try {
    getDb().run('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    // Checkpoint is best-effort; VACUUM below still runs and each checkpoint is retried after it.
  }
  const before = getDatabaseStorageStats()
  getDb().run('VACUUM')
  try {
    getDb().run('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    // Checkpoint 尽力而为，VACUUM 后还会重试。
  }
  const after = getDatabaseStorageStats()
  return { before, after, reclaimedBytes: Math.max(0, before.totalBytes - after.totalBytes) }
}

/** VACUUM INTO produces a consistent standalone database copy including committed WAL data. */
export const createDatabaseBackupCopy = (destination: string): void => {
  getDb().run('VACUUM INTO ?', [destination])
}

/** Copy known data tables transactionally; never replace an open database or execute backup schema. */
export const restoreDatabaseBackupCopy = (sourcePath: string): void => {
  const source = new Database(sourcePath, { readonly: true })
  const target = getDb()
  const tables: readonly string[] = DATABASE_BACKUP_TABLES
  try {
    source.run('PRAGMA trusted_schema = OFF')
    const check = source.query<{ quick_check: string }, []>('PRAGMA quick_check').get()
    if (check?.quick_check !== 'ok') throw new Error('备份数据库损坏')
    const sourceMusicColumns = (table: string): Set<string> =>
      new Set(
        source
          .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
          .all()
          .map(column => column.name),
      )
    const legacyMusic =
      Boolean(
        source
          .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get('music_playlist_tracks'),
      ) && sourceMusicColumns('music_playlist_tracks').has('data')
    const legacyLists = legacyMusic ? readV9MusicLibrary(source) : new Map<string, LX.List.ListData>()
    const legacyMedia = legacyMusic
      ? readV9MediaLibrary(source)
      : new Map<string, Map<'artist' | 'album', LX.Music.MusicInfo[]>>()
    const schemas = tables
      .map(table => {
        if (legacyMusic && ['music_playlists', 'music_playlist_tracks', 'music_library_items'].includes(table))
          return null
        const definition = source
          .query<{ type: string; sql: string }, [string]>('SELECT type, sql FROM sqlite_master WHERE name = ?')
          .get(table)
        const targetColumns = target
          .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
          .all()
          .map(column => column.name)
        if (!definition) {
          if (OPTIONAL_DATABASE_BACKUP_TABLES.has(table)) return null
          throw new Error('备份数据库结构不兼容')
        }
        if (definition.type !== 'table' || !/^CREATE TABLE\s/i.test(definition.sql))
          throw new Error('备份数据库结构不兼容')
        const backupColumns = source
          .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
          .all()
          .map(column => column.name)
        const missingColumns = targetColumns.filter(column => !backupColumns.includes(column))
        // Columns introduced after a backup may have been produced. They are
        // filled with defaults during the copy, so older backups stay restorable.
        const allowedMissingColumns = BACKUP_MISSING_COLUMNS.get(table) ?? new Set<string>()
        if (missingColumns.some(column => !allowedMissingColumns.has(column))) {
          throw new Error('备份数据库版本不兼容')
        }
        // Ignore columns removed by newer schemas, such as max_snapshot_num.
        return {
          table,
          columns: backupColumns.filter(
            column =>
              targetColumns.includes(column) &&
              (table !== 'cache_index' ||
                !['name_key', 'singer_key', 'filename', 'filename_key', 'album_key', 'source_key', 'mtime_ms'].includes(
                  column,
                )),
          ),
        }
      })
      .filter((schema): schema is { table: string; columns: string[] } => schema !== null)

    const legacySettings = readLegacyCurrentSettings(source)

    // The database is copied into runtime state, so validate values that later
    // become filesystem names or authentication material before mutating the
    // target database. A structurally valid SQLite file can still contain
    // hostile application data.
    for (const row of source
      .query<
        {
          name: string
          password_hash: string
          add_music_location_type: string
        },
        []
      >('SELECT name, password_hash, add_music_location_type FROM users')
      .iterate()) {
      if (row.name === '_open') throw new Error('备份数据库包含保留用户')
      try {
        assertSafePathSegment(row.name, 'user name')
      } catch {
        throw new Error('备份数据库包含不合法的用户名')
      }
      if (typeof row.password_hash !== 'string' || !/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/i.test(row.password_hash)) {
        throw new Error('备份数据库包含不合法的密码哈希')
      }
      if (row.add_music_location_type !== 'top' && row.add_music_location_type !== 'bottom') {
        throw new Error('备份数据库包含不合法的歌单配置')
      }
    }

    target.transaction(() => {
      for (const table of [...tables].reverse()) target.run(`DELETE FROM "${table}"`)
      for (const { table, columns } of schemas) {
        const names = columns.map(column => `"${column}"`).join(', ')
        const cacheIndex = table === 'cache_index'
        const targetColumns = cacheIndex ? `${names}, name_key, singer_key` : names
        const values = columns.map(() => '?').join(', ') + (cacheIndex ? ', ?, ?' : '')
        const insert = target.prepare(`INSERT INTO "${table}" (${targetColumns}) VALUES (${values})`)
        try {
          for (const row of source
            .query<Record<string, string | number | null>, []>(`SELECT ${names} FROM "${table}"`)
            .iterate()) {
            const values = columns.map(column => row[column])
            if (cacheIndex) values.push(...cacheMetadataKeys(String(row.data ?? '')))
            insert.run(...values)
          }
        } finally {
          insert.finalize()
        }
      }
      const insertSetting = target.prepare(
        'INSERT OR IGNORE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)',
      )
      try {
        for (const setting of legacySettings)
          insertSetting.run(setting.user_name, setting.key, setting.value, Date.now())
      } finally {
        insertSetting.finalize()
      }
      if (legacyMusic) {
        for (const [userName, data] of legacyLists) replaceMusicLibraryInTransaction(target, userName, data)
        for (const [userName, byKind] of legacyMedia) {
          for (const kind of ['artist', 'album'] as const) {
            const items = byKind.get(kind)
            if (items?.length) replaceMediaLibraryInTransaction(target, userName, kind, items)
          }
        }
      }
      importLegacyMusicLibraryInTransaction(target)
      importLegacyPlayHistoryInTransaction(target)
      target.run('DELETE FROM cache_index_revision')
      // Sessions from a historical backup must not revive logged-out credentials.
      target.run('DELETE FROM user_sessions')
      target.run('DELETE FROM player_sessions')
      target.run('DELETE FROM admin_sessions')
      target.run('DELETE FROM login_failures')
    })()
    backfillCacheQueryColumns(target)
    rebuildCacheSearchIndex(target)
    rebuildCacheIndexStats(target)
  } finally {
    source.close()
  }
}
