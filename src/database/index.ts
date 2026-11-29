import { Database } from 'bun:sqlite'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { assertSafePathSegment } from '@/utils/pathSecurity'

let dbInstance: Database | null = null
let activeDbPath: string | null = null
const DATABASE_VERSION = 8

type LegacyUserSetting = { user_name: string; key: string; value: string }

const tableExists = (db: Database, name: string): boolean =>
  Boolean(
    db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  )

/** Read only the old current value; imported history is intentionally discarded. */
const readLegacyCurrentSettings = (db: Database): LegacyUserSetting[] => {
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

export const getDbPath = (): string => {
  const dataPath = global.lx?.dataPath ?? path.join(process.cwd(), 'data')
  if (!fs.existsSync(dataPath)) {
    fs.mkdirSync(dataPath, { recursive: true })
  }
  return path.join(dataPath, 'yun-yin.db')
}

/**
 * 测试环境禁止打开仓库内的真实数据库。
 *
 * 单例被 closeDb() 之后，任何无参 getDb() 都会重新走 getDbPath()，即
 * `${global.lx.dataPath}/yun-yin.db`。测试里 dataPath 常被设成 process.cwd()，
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
  if (currentVersion !== 0 && ![3, 4, 5, 6, 7, DATABASE_VERSION].includes(currentVersion)) {
    db.close()
    throw new Error('数据库版本不兼容，请先执行 bun run reset:instance')
  }
  if (currentVersion === 0 && existingTables.length > 0) {
    db.close()
    throw new Error('检测到旧版同步数据库，请先执行 bun run reset:instance')
  }

  // 启用 WAL 模式和外键支持
  db.run('PRAGMA journal_mode = WAL;')
  db.run('PRAGMA synchronous = NORMAL;')
  db.run('PRAGMA busy_timeout = 5000;')
  db.run('PRAGMA foreign_keys = ON;')

  // 1. 系统元信息表
  db.run(`
    CREATE TABLE IF NOT EXISTS system_info (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  // 2. 用户账户表
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      name TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      add_music_location_type TEXT DEFAULT 'bottom',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  // 3. 用户设置与偏好表 (扩展配置、音效、曲库等)
  db.run(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_name TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_name, key)
    );
  `)

  // Short-lived idempotency keys for playback events; account data can outlive an account.
  db.run(`CREATE TABLE IF NOT EXISTS play_history_events (
    user_name TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_name, event_id)
  )`)
  db.run('CREATE INDEX IF NOT EXISTS idx_play_history_events_time ON play_history_events(user_name, created_at DESC)')

  // 4. 用户登录会话：仅保存会话 ID 的哈希，支持服务重启后恢复登录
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

  // 5. 播放器访问会话：仅保存会话 ID 的哈希，支持服务重启后恢复登录
  db.run(`
    CREATE TABLE IF NOT EXISTS player_sessions (
      session_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_player_sessions_created_at ON player_sessions(created_at);')

  // 6. 管理后台会话：持久化哈希后支持多实例/重启恢复，明文会话 ID 不落盘
  db.run(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      session_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);')

  // 7. 登录失败记录：按 IP 共享限流状态，避免多实例各自计数
  db.run(`
    CREATE TABLE IF NOT EXISTS login_failures (
      ip TEXT NOT NULL,
      failed_at INTEGER NOT NULL
    );
  `)
  db.run('CREATE INDEX IF NOT EXISTS idx_login_failures_lookup ON login_failures(ip, failed_at);')
  db.run('CREATE INDEX IF NOT EXISTS idx_login_failures_failed_at ON login_failures(failed_at);')

  // 8. 缓存与下载元数据索引表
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
      PRIMARY KEY (location, user_name, folder, song_id, quality)
    );
  `)
  // The primary key already starts with these four columns; a second copy
  // adds write and storage cost without improving the cache lookup prefix.
  db.run('DROP INDEX IF EXISTS idx_cache_query;')

  // v3 -> v4: keep frequently aggregated file sizes outside the JSON blob.
  // The JSON remains the compatibility source for the complete CacheItem.
  if (currentVersion === 3) {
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
              // Leave invalid historical rows at zero; the background cache
              // reconciliation will repair them from the physical files.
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

  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_stats ON cache_index(user_name, folder, location, audio_size, lyric_size);',
  )
  if (currentVersion < 8) {
    db.transaction(() => {
      const columns = db
        .query<{ name: string }, []>('PRAGMA table_info(cache_index)')
        .all()
        .map(row => row.name)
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
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_cache_metadata_match ON cache_index(location, user_name, quality, name_key, singer_key, folder, song_id)',
  )

  // v3-v5 stored active playlists and dislike rules in snapshot history. Keep
  // each current value in user_settings, then remove the history schema.
  if (currentVersion !== 0 && currentVersion < 6) migrateLegacySnapshots(db)

  db.run(`PRAGMA user_version = ${DATABASE_VERSION}`)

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

const cacheMetadataKeys = (data: string): [string, string] => {
  try {
    const item = JSON.parse(data) as { name?: unknown; singer?: unknown }
    return [String(item?.name ?? '').toLowerCase(), String(item?.singer ?? '').toLowerCase()]
  } catch {
    return ['', '']
  }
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
  } catch {}
  const before = getDatabaseStorageStats()
  getDb().run('VACUUM')
  try {
    getDb().run('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {}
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
  const tables = [
    'system_info',
    'users',
    'user_settings',
    'play_history_events',
    'player_sessions',
    'user_sessions',
    'admin_sessions',
    'login_failures',
    'cache_index',
  ]
  const optionalTables = new Set(['admin_sessions', 'login_failures', 'play_history_events'])
  // Columns introduced after a backup may have been produced. They are filled
  // with defaults during the copy, so older backups stay restorable.
  const missingAllowedByTable = new Map<string, Set<string>>([
    ['cache_index', new Set(['audio_size', 'lyric_size', 'name_key', 'singer_key'])],
  ])
  try {
    source.run('PRAGMA trusted_schema = OFF')
    const check = source.query<{ quick_check: string }, []>('PRAGMA quick_check').get()
    if (check?.quick_check !== 'ok') throw new Error('备份数据库损坏')
    const schemas = tables
      .map(table => {
        const definition = source
          .query<{ type: string; sql: string }, [string]>('SELECT type, sql FROM sqlite_master WHERE name = ?')
          .get(table)
        const targetColumns = target
          .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
          .all()
          .map(column => column.name)
        if (!definition) {
          if (optionalTables.has(table)) return null
          throw new Error('备份数据库结构不兼容')
        }
        if (definition.type !== 'table' || !/^CREATE TABLE\s/i.test(definition.sql))
          throw new Error('备份数据库结构不兼容')
        const backupColumns = source
          .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
          .all()
          .map(column => column.name)
        const missingColumns = targetColumns.filter(column => !backupColumns.includes(column))
        const allowedMissingColumns = missingAllowedByTable.get(table) ?? new Set<string>()
        if (missingColumns.some(column => !allowedMissingColumns.has(column))) {
          throw new Error('备份数据库版本不兼容')
        }
        // Ignore columns removed by newer schemas, such as max_snapshot_num.
        return {
          table,
          columns: backupColumns.filter(
            column =>
              targetColumns.includes(column) &&
              (table !== 'cache_index' || !['name_key', 'singer_key'].includes(column)),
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
          for (const row of source.query<Record<string, any>, []>(`SELECT ${names} FROM "${table}"`).iterate()) {
            const values = columns.map(column => row[column])
            if (cacheIndex) values.push(...cacheMetadataKeys(row.data))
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
      // Sessions from a historical backup must not revive logged-out credentials.
      target.run('DELETE FROM user_sessions')
      target.run('DELETE FROM player_sessions')
      target.run('DELETE FROM admin_sessions')
      target.run('DELETE FROM login_failures')
    })()
  } finally {
    source.close()
  }
}
