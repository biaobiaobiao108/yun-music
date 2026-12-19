import { getConfig, getUserPath } from '@/runtime/appContext'
import fs from 'node:fs'
import path from 'node:path'
import { filterFileName, toMD5 } from '@/utils'
import { getDb } from '@/database'
import { deleteMusicLibraryUserInTransaction, renameMusicLibraryUserInTransaction } from '@/database/musicLibrary'
import { assertSafePathSegment } from '@/utils/pathSecurity'
import { moveUserCacheData } from '@/server/fileCache'
import { moveUserSourceData } from './sourceStorage'
import { hashPassword, isPasswordHash, PASSWORD_HASH_PATTERN, verifyPasswordHash } from '@/utils/passwordHash'

export interface ServerInfo {
  serverId: string
  version: number
}

const RESERVED_USER_ALIASES = new Set(['default', 'open', '_open'])
const isReservedUserAlias = (name: string) => RESERVED_USER_ALIASES.has(userDirectoryKey(name).toLowerCase())
const assertPrivateUserNameNotReserved = (name: string) => {
  if (isReservedUserAlias(name)) throw new Error(`用户名 ${name} 为系统保留名称`)
}

export const userDirectoryKey = (name: string): string =>
  name
    .replace(/[. ]+$/u, '')
    .normalize('NFC')
    .toUpperCase()
    .normalize('NFC')

const assertUniqueUserDirectories = (users: readonly { name: string }[]): void => {
  const namesByDirectory = new Map<string, string>()
  for (const { name } of users) {
    const key = userDirectoryKey(name)
    const previous = namesByDirectory.get(key)
    if (previous !== undefined)
      throw new Error(`用户目录名称冲突：${previous}、${name}。请先在区分大小写的文件系统上处理冲突账户。`)
    namesByDirectory.set(key, name)
  }
}

export const getUserDirname = (userName: string): string => {
  if (userName === '_open') return '_open'
  assertSafePathSegment(userName, 'user name')
  assertPrivateUserNameNotReserved(userName)
  return `${filterFileName(userName)}_${toMD5(userName).substring(0, 6)}`
}

const validateStoredUserRow = (row: { name: string; password_hash: string; add_music_location_type: string }): void => {
  if (isReservedUserAlias(row.name)) throw new Error('SQLite 用户表包含系统保留用户名 default/open/_open')
  try {
    assertSafePathSegment(row.name, 'user name')
  } catch {
    throw new Error('SQLite 用户表包含不合法的用户名')
  }
  if (!isPasswordHash(row.password_hash)) {
    throw new Error('SQLite 用户表包含不合法的密码哈希')
  }
  if (row.add_music_location_type !== 'top' && row.add_music_location_type !== 'bottom') {
    throw new Error('SQLite 用户表包含不合法的歌单配置')
  }
}

/** 使用 Node/Bun 原生 scrypt 保存 Web 用户密码，避免明文进入配置与数据库。 */
export const hashUserPassword = hashPassword
export const verifyUserPassword = verifyPasswordHash

type PreparedUser = {
  user: LX.Config['users'][number]
  passwordHash: string
  addMusicLocationType: LX.AddMusicLocationType
}
type StoredUserPassword = { name: string; password_hash: string }

export const pendingUserCleanupKey = (name: string): string => `account_cleanup:${name}`

export const getPendingUserCleanups = () =>
  getDb()
    .query<{ key: string; value: string }, []>(
      "SELECT key, value FROM system_info WHERE key GLOB 'account_cleanup:*' ORDER BY key",
    )
    .all()
    .map(row => ({ name: row.key.slice('account_cleanup:'.length), deleteData: row.value === '1' }))

type SyncUsersOptions = {
  removeMissing?: boolean
  purgeMissingData?: readonly string[]
  pendingCleanup?: readonly string[]
}

const prepareUsersForDatabase = async (
  users: LX.Config['users'],
): Promise<{
  db: ReturnType<typeof getDb>
  existingRows: StoredUserPassword[]
  preparedUsers: PreparedUser[]
}> => {
  if (!Array.isArray(users)) throw new Error('用户配置格式无效')
  assertUniqueUserDirectories(users)
  const db = getDb()
  const existingRows = db
    .query<{ name: string; password_hash: string }, []>('SELECT name, password_hash FROM users')
    .all()
  for (const row of existingRows) {
    if (isReservedUserAlias(row.name)) throw new Error('SQLite 用户表包含系统保留用户名 default/open/_open')
  }
  const existingHashes = new Map(existingRows.map(row => [row.name, row.password_hash]))
  // Compute credentials before entering the transaction. A failed transaction
  // must not leave the in-memory config with passwords cleared or newly hashed.
  const preparedUsers: PreparedUser[] = []
  for (const user of users) {
    assertPrivateUserNameNotReserved(user.name)
    assertSafePathSegment(user.name, 'user name')
    const addMusicLocationType = user['list.addMusicLocationType'] ?? 'bottom'
    if (addMusicLocationType !== 'top' && addMusicLocationType !== 'bottom') {
      throw new Error(`用户 ${user.name} 的歌单配置无效`)
    }
    const passwordHash =
      user.passwordHash || (user.password ? await hashUserPassword(user.password) : existingHashes.get(user.name))
    if (typeof passwordHash !== 'string' || !PASSWORD_HASH_PATTERN.test(passwordHash)) {
      throw new Error(`用户 ${user.name} 缺少有效密码`)
    }
    preparedUsers.push({ user, passwordHash, addMusicLocationType })
  }
  return { db, existingRows, preparedUsers }
}

const writePreparedUsersToDatabase = (
  db: ReturnType<typeof getDb>,
  existingRows: StoredUserPassword[],
  preparedUsers: PreparedUser[],
  options: SyncUsersOptions,
): void => {
  const now = Date.now()
  const currentNames = new Set(preparedUsers.map(({ user }) => user.name))
  // Names whose structured data must be destroyed together with the account.
  // Everything else (e.g. an entry removed by hand from config.js) keeps its
  // playlists and settings so recreating the same account restores them.
  const purgeNames = new Set(options.purgeMissingData ?? [])
  for (const name of options.pendingCleanup ?? []) {
    db.run('INSERT OR REPLACE INTO system_info (key, value) VALUES (?, ?)', [
      pendingUserCleanupKey(name),
      purgeNames.has(name) ? '1' : '0',
    ])
  }
  if (options.removeMissing) {
    for (const row of existingRows) {
      if (row.name === '_open' || currentNames.has(row.name)) continue
      if (purgeNames.has(row.name)) {
        purgeUserRows(db, row.name)
        continue
      }
      // Sessions and the derived cache index never outlive the account.
      db.run('DELETE FROM user_sessions WHERE user_name = ?', [row.name])
      db.run('DELETE FROM cache_index WHERE user_name = ?', [row.name])
      // The users row must always go: keeping it would resurrect a deleted
      // account (and its password) on the next startup.
      db.run('DELETE FROM users WHERE name = ?', [row.name])
    }
  }
  const stmt = db.prepare(`
      INSERT INTO users (name, password_hash, add_music_location_type, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        password_hash = excluded.password_hash,
        add_music_location_type = excluded.add_music_location_type,
        updated_at = excluded.updated_at
  `)
  try {
    for (const { user, passwordHash, addMusicLocationType } of preparedUsers) {
      stmt.run(user.name, passwordHash, addMusicLocationType, now, now)
    }
  } finally {
    stmt.finalize()
  }
}

const publishPreparedUsers = (preparedUsers: PreparedUser[]): void => {
  // Only publish the normalized runtime representation after the DB commit.
  for (const { user, passwordHash } of preparedUsers) {
    user.passwordHash = passwordHash
    user.password = ''
  }
}

/** 将运行时配置中的 Web 用户同步到 SQLite；只写入密码哈希。 */
export const syncUsersToDatabase = async (users: LX.Config['users'], options: SyncUsersOptions = {}): Promise<void> => {
  const prepared = await prepareUsersForDatabase(users)
  if (prepared.db !== getDb()) throw new Error('数据库在用户同步期间发生变更，请重试')
  prepared.db.transaction(() =>
    writePreparedUsersToDatabase(prepared.db, prepared.existingRows, prepared.preparedUsers, options),
  )()
  publishPreparedUsers(prepared.preparedUsers)
}

/** 启动时以 SQLite 为唯一用户来源；只有全新数据库才使用配置中的初始用户播种。 */
export const initializeUsersFromDatabase = async (bootstrapUsers: LX.Config['users']): Promise<void> => {
  const db = getDb()
  const rows = db
    .query<
      {
        name: string
        password_hash: string
        add_music_location_type: string
      },
      []
    >('SELECT name, password_hash, add_music_location_type FROM users ORDER BY name')
    .all()

  const initialized = db
    .query<{ value: string }, []>("SELECT value FROM system_info WHERE key = 'users_initialized'")
    .get()
  if (rows.length === 0 && !initialized) {
    const prepared = await prepareUsersForDatabase(bootstrapUsers)
    if (prepared.db !== db || prepared.db !== getDb()) throw new Error('数据库在用户初始化期间发生变更，请重试')
    db.transaction(() => {
      writePreparedUsersToDatabase(db, prepared.existingRows, prepared.preparedUsers, {})
      db.run("INSERT OR REPLACE INTO system_info (key, value) VALUES ('users_initialized', '1')")
    })()
    publishPreparedUsers(prepared.preparedUsers)
    return
  }
  if (!initialized) {
    db.run("INSERT OR REPLACE INTO system_info (key, value) VALUES ('users_initialized', '1')")
  }
  applyUsersFromDatabase(rows, bootstrapUsers)
}

const applyUsersFromDatabase = (
  rows: Array<{
    name: string
    password_hash: string
    add_music_location_type: string
  }>,
  configuredUsers: LX.Config['users'],
): void => {
  for (const row of rows) validateStoredUserRow(row)
  assertUniqueUserDirectories(rows)
  const configuredByName = new Map(configuredUsers.map(user => [user.name, user]))
  getConfig().users = rows.map(row => {
    const configured = configuredByName.get(row.name)
    const user: LX.Config['users'][number] = {
      ...configured,
      name: row.name,
      password: '',
      passwordHash: row.password_hash,
      'list.addMusicLocationType': row.add_music_location_type as LX.AddMusicLocationType,
      dataPath: path.join(getUserPath(), getUserDirname(row.name)),
    }
    return user
  })
  for (const user of getConfig().users) {
    if (user.dataPath && !fs.existsSync(user.dataPath)) fs.mkdirSync(user.dataPath, { recursive: true })
  }
}

/** 从 SQLite 刷新运行时用户列表；与启动初始化不同，不会把旧引导用户重新写回空数据库。 */
export const refreshUsersFromDatabase = (): void => {
  const rows = getDb()
    .query<
      {
        name: string
        password_hash: string
        add_music_location_type: string
      },
      []
    >('SELECT name, password_hash, add_music_location_type FROM users ORDER BY name')
    .all()
  if (rows.length === 0) {
    getConfig().users = []
    return
  }
  applyUsersFromDatabase(rows, getConfig().users)
}

/** 在调用方的事务内删除该用户的全部结构化数据（含 users 行）。 */
const purgeUserRows = (db: ReturnType<typeof getDb>, userName: string): void => {
  deleteMusicLibraryUserInTransaction(db, userName)
  db.run('DELETE FROM user_settings WHERE user_name = ?', [userName])
  db.run('DELETE FROM play_history_events WHERE user_name = ?', [userName])
  db.run('DELETE FROM user_sessions WHERE user_name = ?', [userName])
  db.run('DELETE FROM cache_index WHERE user_name = ?', [userName])
  db.run('DELETE FROM users WHERE name = ?', [userName])
}

export function hasStoredUserData(name: string): boolean {
  const db = getDb()
  return Boolean(
    db
      .query<{ present: number }, [string]>(
        `
    SELECT 1 AS present FROM users WHERE name = ?1
    UNION ALL SELECT 1 FROM user_settings WHERE user_name = ?1
    UNION ALL SELECT 1 FROM play_history_events WHERE user_name = ?1
    UNION ALL SELECT 1 FROM play_history_items WHERE user_name = ?1
    UNION ALL SELECT 1 FROM play_history_state WHERE user_name = ?1
    UNION ALL SELECT 1 FROM music_playlists WHERE user_name = ?1
    UNION ALL SELECT 1 FROM music_playlist_tracks WHERE user_name = ?1
    UNION ALL SELECT 1 FROM music_library_items WHERE user_name = ?1
    UNION ALL SELECT 1 FROM cache_index WHERE user_name = ?1
    LIMIT 1
  `,
      )
      .get(name),
  )
}

/** 重命名用户时同步 SQLite 归属和文件夹；不保留旧协议状态。 */
export const migrateUserData = (oldName: string, newName: string): string => {
  const oldDirPath = path.join(getUserPath(), getUserDirname(oldName))
  const newDirPath = path.join(getUserPath(), getUserDirname(newName))
  const shouldMoveDirectory = fs.existsSync(oldDirPath)
  if (fs.existsSync(newDirPath)) {
    throw new Error('目标用户数据目录已存在，无法安全迁移')
  }

  const db = getDb()
  if (hasStoredUserData(newName)) throw new Error('目标用户名已有数据，无法重命名')

  let moved = false
  let movedCache = false
  let movedSource = false
  try {
    if (shouldMoveDirectory) {
      fs.renameSync(oldDirPath, newDirPath)
      moved = true
    }
    movedCache = moveUserCacheData(oldName, newName).movedDirectories > 0
    movedSource = moveUserSourceData(oldName, newName)

    const now = Date.now()
    db.transaction(() => {
      // user_sessions references users without ON UPDATE CASCADE. Sessions
      // for a renamed account are intentionally revoked and must be removed
      // before changing the primary key.
      db.run('DELETE FROM user_sessions WHERE user_name = ?', [oldName])
      db.run('UPDATE users SET name = ?, updated_at = ? WHERE name = ?', [newName, now, oldName])
      renameMusicLibraryUserInTransaction(db, oldName, newName)
      db.run('UPDATE user_settings SET user_name = ? WHERE user_name = ?', [newName, oldName])
      db.run('UPDATE play_history_events SET user_name = ? WHERE user_name = ?', [newName, oldName])
      db.run('UPDATE cache_index SET user_name = ? WHERE user_name = ?', [newName, oldName])
    })()
  } catch (error) {
    if (movedSource) {
      try {
        moveUserSourceData(newName, oldName)
      } catch (rollbackError) {
        console.error('[User] 用户音源迁移回滚失败:', rollbackError)
      }
    }
    if (movedCache) {
      try {
        moveUserCacheData(newName, oldName)
      } catch (rollbackError) {
        console.error('[User] 用户缓存迁移回滚失败:', rollbackError)
      }
    }
    if (moved && fs.existsSync(newDirPath) && !fs.existsSync(oldDirPath)) {
      try {
        fs.renameSync(newDirPath, oldDirPath)
      } catch (rollbackError) {
        console.error('[User] 用户目录迁移回滚失败:', rollbackError)
      }
    }
    throw error
  }
  return newDirPath
}

export class UserDataManage {
  readonly userName: string
  readonly userDir: string

  constructor(userName: string) {
    this.userName = userName
    this.userDir = path.join(getUserPath(), getUserDirname(userName))
  }
}
