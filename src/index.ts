#!/usr/bin/env bun

import crypto from 'node:crypto'
import { getConfig, getDataPath, getLogPath, getUserPath, setConfig, setManagedCredentials } from '@/runtime/appContext'
import fs from 'fs'
import path from 'path'

if (typeof (global as any).navigator === 'undefined') {
  ;(global as any).navigator = { userAgent: 'node.js' }
}

import { initLogger } from '@/utils/log4js'
import defaultConfig from './defaultConfig'
import { ENV_PARAMS, File } from './constants'
import { checkAndCreateDirSync } from './utils'
import { assertSafePathSegment } from './utils/pathSecurity'
import { isValidHttpHeaderName, normalizeTrustedProxyAddresses } from './server/core/context'
import { parseCacheSizeLimitMb, parseConfigFile, parseListenPort } from './utils/configLoader'
import { hashPassword, isPasswordHash } from './utils/passwordHash'
import { revokeSessionsForConfigChange } from './server/auth'
import { beginDataRequest, endDataRequest } from './server/dataOperationLock'

// Declare Env Params Type
type ENV_PARAMS_Type = typeof ENV_PARAMS
type ENV_PARAMS_Value_Type = ENV_PARAMS_Type[number]

let fatalShutdown: (() => Promise<void>) | null = null
let fatalShutdownStarted = false

const formatFatalError = (error: unknown): string => {
  if (error instanceof Error) return error.stack || error.message
  return String(error)
}

const handleFatalProcessError = (kind: string, error: unknown): void => {
  if (fatalShutdownStarted) return
  fatalShutdownStarted = true
  console.error(`[Fatal] ${kind}: ${formatFatalError(error)}`)
  void (async () => {
    try {
      await fatalShutdown?.()
    } catch (shutdownError) {
      console.error(`[Fatal] shutdown failed: ${formatFatalError(shutdownError)}`)
    } finally {
      process.exit(1)
    }
  })()
}

// Continuing after an uncaught exception can leave SQLite, file writes, or
// download queues in a partially-mutated state. Exit after best-effort cleanup
// so Docker/systemd can restart a known-good process.
process.on('uncaughtException', err => handleFatalProcessError('uncaught exception', err))
process.on('unhandledRejection', reason => handleFatalProcessError('unhandled rejection', reason))

const envParams: Partial<Record<Exclude<ENV_PARAMS_Value_Type, 'LX_USER_'>, string>> = {}
const envUsers: LX.User[] = []
const envParamKeys = Object.values(ENV_PARAMS).filter(v => v != 'LX_USER_')

{
  const envLog = [
    ...(
      envParamKeys.map(e => [e, process.env[e]]) as Array<[Exclude<ENV_PARAMS_Value_Type, 'LX_USER_'>, string]>
    ).filter(([k, v]) => {
      if (!v) return false
      envParams[k] = v
      return true
    }),
    ...Object.entries(process.env).filter(([k, v]) => {
      if (k.startsWith('LX_USER_') && !!v) {
        const name = k.replace('LX_USER_', '')
        if (name) {
          envUsers.push({
            name,
            password: v,
          })
          return true
        }
      }
      return false
    }),
  ].map(([e]) => `${e}: [configured]`)
  if (envLog.length) console.log(`Load env: \n  ${envLog.join('\n  ')}`)
}

let lastConfigHash = ''
const getConfigHash = (filePath: string) => {
  try {
    if (!fs.existsSync(filePath)) return ''
    const content = fs.readFileSync(filePath)
    return new Bun.CryptoHasher('md5').update(content).digest('hex')
  } catch {
    return ''
  }
}

const dataPath = envParams.DATA_PATH ?? path.join(__dirname, '../data')
const saveConfigToFile = async () => {
  const configPath = process.env.CONFIG_PATH || path.join(dataPath, 'config.js')
  const configForFile: Record<string, any> = { ...getConfig(), users: [] }
  for (const [plainKey, hashKey] of [
    ['frontend.password', 'frontend.passwordHash'],
    ['player.password', 'player.passwordHash'],
  ] as const) {
    const plainPassword = configForFile[plainKey]
    const existingHash = configForFile[hashKey]
    if (existingHash && !isPasswordHash(existingHash)) {
      throw new Error(`${hashKey} 格式无效`)
    }
    if (!isPasswordHash(existingHash) && typeof plainPassword === 'string' && plainPassword.trim()) {
      configForFile[hashKey] = await hashPassword(plainPassword)
    }
    // Never persist legacy/runtime plaintext credentials.
    delete configForFile[plainKey]
    if (!isPasswordHash(configForFile[hashKey])) delete configForFile[hashKey]
  }
  // Environment-managed secrets must not be copied into the bind-mounted
  // config file. They will be applied again during the next startup.
  if (Object.prototype.hasOwnProperty.call(process.env, 'FRONTEND_PASSWORD'))
    delete configForFile['frontend.passwordHash']
  if (Object.prototype.hasOwnProperty.call(process.env, 'WEBPLAYER_PASSWORD'))
    delete configForFile['player.passwordHash']
  delete configForFile['proxy.all.address']
  delete configForFile['proxy.all.enabled']
  const content = `module.exports = ${JSON.stringify(configForFile, null, 2)}\n`
  try {
    const file = Bun.file(configPath)
    if (await file.exists()) {
      const existing = await file.text()
      if (existing.trim() === content.trim()) {
        try {
          fs.chmodSync(configPath, 0o600)
        } catch {}
        lastConfigHash = new Bun.CryptoHasher('md5').update(content).digest('hex')
        return
      }
    }
    const nextHash = new Bun.CryptoHasher('md5').update(content).digest('hex')
    const tempPath = `${configPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tempPath, configPath)
      try {
        fs.chmodSync(configPath, 0o600)
      } catch {}
      lastConfigHash = nextHash
    } finally {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true })
    }
    // console.log('Current memory config saved to config.js')
  } catch (err) {
    console.error('Failed to save config.js:', err)
    throw err
  }
}

global.lx = {
  logPath: envParams.LOG_PATH ?? path.join(__dirname, '../logs'),
  dataPath,
  userPath: path.join(dataPath, File.userDir),
  config: defaultConfig,
  staticPath: process.env.STATIC_PATH ?? path.join(process.cwd(), 'public'),
  saveConfig: saveConfigToFile,
}

const mergeConfigFileEnv = (config: Partial<Record<ENV_PARAMS_Value_Type, string>>) => {
  const envLog = []
  for (const [k, v] of Object.entries(config).filter(([k]) => k.startsWith('env.'))) {
    const envKey = k.replace('env.', '') as keyof typeof envParams
    const value = String(v)
    if (envParamKeys.includes(envKey)) {
      if (envParams[envKey] == null) {
        envLog.push(`${envKey}: [configured]`)
        envParams[envKey] = value
      }
    } else if (envKey.startsWith('LX_USER_') && value) {
      const name = envKey.slice('LX_USER_'.length)
      if (name) {
        envUsers.push({
          name,
          password: value,
        })
        envLog.push(`${envKey}: [configured]`)
      }
    }
  }
  if (envLog.length) console.log(`Load config file env:\n  ${envLog.join('\n  ')}`)
}

const margeConfig = (p: string, preserveUsers = false) => {
  let config
  try {
    config = parseConfigFile(p)
  } catch (err: any) {
    console.warn('Read config error: ' + (err.message as string))
    return false
  }
  const newConfig = { ...getConfig() }
  for (const key of Object.keys(defaultConfig) as Array<keyof LX.Config>) {
    if (key === 'serverCacheLocation' && config[key] !== 'root' && config[key] !== 'data') continue
    // @ts-expect-error 配置键来自默认配置，运行时按 key 动态读取
    if (config[key] !== undefined && !(preserveUsers && key === 'users')) newConfig[key] = config[key]
  }
  for (const [plainKey, hashKey] of [
    ['frontend.password', 'frontend.passwordHash'],
    ['player.password', 'player.passwordHash'],
  ] as const) {
    if (Object.prototype.hasOwnProperty.call(config, hashKey)) {
      newConfig[hashKey] = config[hashKey]
      delete newConfig[plainKey]
    } else if (Object.prototype.hasOwnProperty.call(config, plainKey)) {
      newConfig[plainKey] = config[plainKey]
      delete newConfig[hashKey]
    }
  }

  console.log('Load config: ' + p)
  if (!preserveUsers && newConfig.users.length) {
    newConfig.users = newConfig.users.map(user => ({ ...user, dataPath: '' }))
  }
  setConfig(newConfig)

  mergeConfigFileEnv(config)
  return true
}

//加载环境变量
const p1 = path.join(__dirname, '../config.js')
const rootConfigLoaded = !fs.existsSync(p1) || margeConfig(p1)
const dataConfigPath = envParams.CONFIG_PATH || path.join(dataPath, 'config.js')
const abortConfigLoad = (filePath: string): never => {
  console.error(`配置文件无法解析，已保留原文件：${filePath}`)
  process.exit(1)
}
if (dataConfigPath === p1 && !rootConfigLoaded) {
  abortConfigLoad(dataConfigPath)
}
if (dataConfigPath !== p1 && fs.existsSync(dataConfigPath) && !margeConfig(dataConfigPath)) {
  abortConfigLoad(dataConfigPath)
}
if (envParams.CONFIG_PATH && envParams.CONFIG_PATH !== dataConfigPath && fs.existsSync(envParams.CONFIG_PATH)) {
  margeConfig(envParams.CONFIG_PATH)
}
const applyEnvironmentConfig = () => {
  setManagedCredentials({
    adminPassword: Boolean(envParams.FRONTEND_PASSWORD),
    playerPassword: Boolean(envParams.WEBPLAYER_PASSWORD),
  })
  if (envParams.PROXY_HEADER) {
    getConfig()['proxy.enabled'] = true
    getConfig()['proxy.header'] = envParams.PROXY_HEADER
  }
  if (envParams.TRUSTED_PROXY_ADDRESSES) {
    getConfig()['proxy.trustedAddresses'] = envParams.TRUSTED_PROXY_ADDRESSES.split(',')
      .map(value => value.trim())
      .filter(Boolean)
  }
  if (envParams.LIST_ADD_MUSIC_LOCATION_TYPE) {
    switch (envParams.LIST_ADD_MUSIC_LOCATION_TYPE) {
      case 'top':
      case 'bottom':
        getConfig()['list.addMusicLocationType'] = envParams.LIST_ADD_MUSIC_LOCATION_TYPE
        break
    }
  }
  if (envParams.FRONTEND_PASSWORD) {
    getConfig()['frontend.password'] = envParams.FRONTEND_PASSWORD
    delete getConfig()['frontend.passwordHash']
  }
  if (envParams.USER_ENABLE_PATH) {
    getConfig()['user.enablePath'] = envParams.USER_ENABLE_PATH === 'true'
  }
  if (envParams.USER_ENABLE_ROOT) {
    getConfig()['user.enableRoot'] = envParams.USER_ENABLE_ROOT === 'true'
  }
  if (envParams.PORT) {
    const port = parseListenPort(envParams.PORT)
    if (port !== undefined) getConfig().port = port
  }
  if (envParams.BIND_IP) {
    getConfig().bindIP = envParams.BIND_IP
  }
  if (envParams.ENABLE_WEBPLAYER_AUTH) {
    getConfig()['player.enableAuth'] = envParams.ENABLE_WEBPLAYER_AUTH === 'true'
  }
  if (envParams.WEBPLAYER_PASSWORD) {
    getConfig()['player.password'] = envParams.WEBPLAYER_PASSWORD
    delete getConfig()['player.passwordHash']
  }
  if (envParams.DISABLE_TELEMETRY) {
    getConfig().disableTelemetry = envParams.DISABLE_TELEMETRY === 'true'
  }
  if (envParams.ENABLE_PUBLIC_USER_RESTRICTION) {
    getConfig()['user.enablePublicRestriction'] = envParams.ENABLE_PUBLIC_USER_RESTRICTION === 'true'
  }
  if (envParams.ENABLE_PUBLIC_NON_ADMIN_LOCAL_MUSIC) {
    getConfig()['user.enablePublicNonAdminLocalMusic'] = envParams.ENABLE_PUBLIC_NON_ADMIN_LOCAL_MUSIC === 'true'
  }
  if (envParams.ENABLE_PUBLIC_FAVORITES) {
    getConfig()['user.enablePublicFavorites'] = envParams.ENABLE_PUBLIC_FAVORITES === 'true'
  }
  if (envParams.ENABLE_PUBLIC_NON_ADMIN_ACCESS) {
    getConfig()['user.enablePublicNonAdminAccess'] = envParams.ENABLE_PUBLIC_NON_ADMIN_ACCESS === 'true'
  }
  if (envParams.ENABLE_LOGIN_USER_CACHE_RESTRICTION) {
    getConfig()['user.enableLoginCacheRestriction'] = envParams.ENABLE_LOGIN_USER_CACHE_RESTRICTION === 'true'
  }
  if (envParams.ENABLE_CACHE_SIZE_LIMIT) {
    getConfig()['user.enableCacheSizeLimit'] = envParams.ENABLE_CACHE_SIZE_LIMIT === 'true'
  }
  if (envParams.CACHE_SIZE_LIMIT) {
    getConfig()['user.cacheSizeLimit'] = parseCacheSizeLimitMb(envParams.CACHE_SIZE_LIMIT, 2000)
  }
  if (envParams.ADMIN_PATH !== undefined) {
    getConfig()['admin.path'] = envParams.ADMIN_PATH
  }
  if (envParams.PLAYER_PATH !== undefined) {
    getConfig()['player.path'] = envParams.PLAYER_PATH
  }
  if (envParams.SINGER_SOURCE_PRIORITY !== undefined) {
    const priority = envParams.SINGER_SOURCE_PRIORITY.split(',').filter(s => s === 'tx' || s === 'wy') as Array<
      'tx' | 'wy'
    >
    if (priority.length > 0) getConfig()['singer.sourcePriority'] = priority
  }
  if (envParams.SERVER_NAME) {
    getConfig().serverName = envParams.SERVER_NAME
  }
}

applyEnvironmentConfig()

if (envUsers.length) {
  const users: LX.Config['users'] = []
  let u
  for (const user of envUsers) {
    let isLikeJSON = true
    try {
      u = JSON.parse(user.password) as Omit<LX.User, 'name'>
    } catch {
      isLikeJSON = false
    }
    if (isLikeJSON && typeof u == 'object') {
      users.push({
        name: user.name,
        ...u,
        dataPath: '',
      })
    } else {
      users.push({
        name: user.name,
        password: user.password,
        dataPath: '',
      })
    }
  }
  getConfig().users = users
}

const exit = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const checkAndCreateDir = (path: string) => {
  try {
    checkAndCreateDirSync(path)
  } catch (e: any) {
    if (e.code !== 'EEXIST') {
      exit(`Could not set up log directory, error was: ${e.message as string}`)
    }
  }
}

const checkUserConfig = (users: LX.Config['users']) => {
  const userNames: string[] = []
  const passwords: string[] = []
  // 允许重复密码的条件：开启了路径模式 且 关闭了根路径模式
  const allowDuplicatePasswords = getConfig()['user.enablePath'] && !getConfig()['user.enableRoot']

  for (const user of users) {
    try {
      assertSafePathSegment(user.name, 'user name')
    } catch {
      exit('User name contains invalid path characters')
    }
    if (user.name === '_open') exit('User name is reserved: _open')
    if (userNames.includes(user.name)) exit('User name duplicate: ' + user.name)
    if (typeof user.password !== 'string' || user.password.trim() === '')
      exit(`User ${user.name} must have a non-empty password`)
    if (user.password.length > 1024) exit(`User ${user.name} password is too long`)
    if (!allowDuplicatePasswords && passwords.includes(user.password))
      exit(`Duplicate password is not allowed for user ${user.name}`)
    userNames.push(user.name)
    passwords.push(user.password)
  }
}

const normalizeConfiguredPassword = async (
  plainKey: 'frontend.password' | 'player.password',
  hashKey: 'frontend.passwordHash' | 'player.passwordHash',
  label: string,
  required: boolean,
): Promise<void> => {
  const config = getConfig() as unknown as Record<string, unknown>
  const configuredHash = config[hashKey]
  if (configuredHash !== undefined && configuredHash !== '' && !isPasswordHash(configuredHash)) {
    throw new Error(`${hashKey} 格式无效`)
  }
  if (isPasswordHash(configuredHash)) {
    delete config[plainKey]
    return
  }

  const password = config[plainKey]
  if (typeof password !== 'string') {
    if (required) throw new Error(`${label}必须配置`)
    delete config[plainKey]
    delete config[hashKey]
    return
  }
  if (password.length > 1024) throw new Error(`${label}长度不能超过 1024 个字符`)
  if (!password.trim()) {
    if (required) throw new Error(`${label}必须配置`)
    delete config[plainKey]
    delete config[hashKey]
    return
  }
  if (password === '123456') throw new Error(`${label}不能使用示例密码`)
  config[hashKey] = await hashPassword(password)
  delete config[plainKey]
}

try {
  getConfig()['proxy.trustedAddresses'] = normalizeTrustedProxyAddresses(getConfig()['proxy.trustedAddresses'])
} catch (error: any) {
  exit(error?.message || 'proxy.trustedAddresses is invalid')
}
if (!isValidHttpHeaderName(getConfig()['proxy.header'])) {
  exit('proxy.header must be a valid HTTP header name')
}

checkAndCreateDir(getLogPath())
checkAndCreateDir(getDataPath())
checkAndCreateDir(getUserPath())

checkUserConfig(getConfig().users)
try {
  await normalizeConfiguredPassword('frontend.password', 'frontend.passwordHash', 'frontend.password', true)
  await normalizeConfiguredPassword(
    'player.password',
    'player.passwordHash',
    'player.password',
    Boolean(getConfig()['player.enableAuth']),
  )
} catch (error) {
  exit(error instanceof Error ? error.message : String(error))
}

console.log(`Users:
${
  getConfig()
    .users.map(user => `  ${user.name}: [PROTECTED]`)
    .join('\n') || '  No User'
}
`)
// Loaded lazily on purpose: '@/user' pulls in the cache layer, which needs the
// runtime config above to be initialized first. `await import` keeps that
// ordering without mixing CommonJS require into this ESM entry.
const { getUserDirname } = await import('@/user')
for (const user of getConfig().users) {
  const dataPath = path.join(getUserPath(), getUserDirname(user.name))
  checkAndCreateDir(dataPath)
  user.dataPath = dataPath
}

initLogger()

/**
 * Get port from environment and store in Express.
 */

// const port = normalizePort(envParams.PORT ?? '9527')
// const bindIP = envParams.BIND_IP ?? '127.0.0.1'

// 初始化全局事件总线
// 初始化 SQLite 原生数据库 (WAL 模式)
const { initDatabase, closeDb } = await import('@/database')
initDatabase()
const { initializeUsersFromDatabase } = await import('@/user/data')
await initializeUsersFromDatabase(getConfig().users)

// 初始化 Web 服务
const { startServer, stopServer } = await import('@/server')
const { shutdownDownloadQueue } = await import('@/server/serverDownloadQueue')
fatalShutdown = async () => {
  try {
    await stopServer()
  } finally {
    closeDb()
  }
}

// [新增] 确保数据目录下的 _open 及 _open/library 目录存在 (用于公共受限资源 & 公开收藏)
const openDir = path.join(getUserPath(), '_open')
const openLibDir = path.join(openDir, 'library')
if (!fs.existsSync(openDir)) {
  fs.mkdirSync(openDir, { recursive: true })
}
if (!fs.existsSync(openLibDir)) {
  fs.mkdirSync(openLibDir, { recursive: true })
}

// 启动前最后保存一次合并后的配置，确保环境变量被固化到 config.js 中
await saveConfigToFile()

await startServer(getConfig().port, getConfig().bindIP)

// 监控 config.js 变动以实现热重载 (由于 nodemon 已忽略该文件)
const rootConfigPath = process.env.CONFIG_PATH || path.join(getDataPath(), 'config.js')
let configWatcher: fs.FSWatcher | null = null
let configDebounceTimer: NodeJS.Timeout | null = null
if (fs.existsSync(rootConfigPath)) {
  lastConfigHash = getConfigHash(rootConfigPath)
  const attachConfigWatcher = () => {
    try {
      configWatcher?.close()
    } catch {}
    configWatcher = null
    if (!fs.existsSync(rootConfigPath)) return
    configWatcher = fs.watch(rootConfigPath, event => {
      if (event !== 'change' && event !== 'rename') return
      // Atomic config replacement produces rename and invalidates the old
      // watcher on some platforms. Reattach after the replacement settles.
      if (event === 'rename') {
        const timer = setTimeout(attachConfigWatcher, 100)
        timer.unref?.()
      }
      if (configDebounceTimer) clearTimeout(configDebounceTimer)
      let configReloadTail: Promise<void> = Promise.resolve()
      const reloadExternalConfig = () => {
        configReloadTail = configReloadTail.then(async () => {
          const currentHash = getConfigHash(rootConfigPath)
          if (!currentHash) return
          // 如果内容未发生实质改变（如内部写配置触发的 fs.watch 事件），跳过热重载
          if (currentHash === lastConfigHash) return
          if (!beginDataRequest()) {
            configDebounceTimer = setTimeout(reloadExternalConfig, 500)
            return
          }
          lastConfigHash = currentHash

          console.log('Detected external config.js change, hot-reloading...')
          const previousConfig = { ...getConfig() }
          try {
            if (!margeConfig(rootConfigPath, true)) return
            applyEnvironmentConfig()
            await normalizeConfiguredPassword('frontend.password', 'frontend.passwordHash', 'frontend.password', true)
            await normalizeConfiguredPassword(
              'player.password',
              'player.passwordHash',
              'player.password',
              Boolean(getConfig()['player.enableAuth']),
            )
            revokeSessionsForConfigChange(previousConfig, getConfig() as unknown as Record<string, unknown>)
            await saveConfigToFile()
          } catch (e) {
            for (const key of Object.keys(getConfig())) {
              if (!(key in previousConfig)) delete (getConfig() as any)[key]
            }
            Object.assign(getConfig(), previousConfig)
            console.error('Hot-reload config.js failed:', e)
          } finally {
            endDataRequest()
          }
        })
      }
      configDebounceTimer = setTimeout(reloadExternalConfig, 500)
    })
  }
  attachConfigWatcher()
}

// 优雅停机处理 (Graceful Shutdown)
let isShuttingDown = false
const gracefulShutdown = async (signal: string) => {
  if (isShuttingDown) return
  isShuttingDown = true
  console.log(`\nReceived ${signal}, shutting down gracefully...`)

  try {
    if (configDebounceTimer) clearTimeout(configDebounceTimer)
    if (configWatcher) {
      configWatcher.close()
      configWatcher = null
    }
  } catch {}

  try {
    await stopServer(true)
  } catch (err) {
    console.error('Error stopping server:', err)
  }

  try {
    await shutdownDownloadQueue()
  } catch (err) {
    console.error('Error persisting download queue:', err)
    process.exitCode = 1
  }

  try {
    closeDb()
  } catch (err) {
    console.error('Error closing database:', err)
  }

  console.log('Server stopped cleanly. Goodbye.')
  process.exit(process.exitCode ?? 0)
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => void gracefulShutdown('SIGINT'))
