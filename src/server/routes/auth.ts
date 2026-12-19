import { getConfig } from '@/runtime/appContext'
import crypto from 'node:crypto'
import { Router, type HttpContext } from '../core'
import {
  DUMMY_PASSWORD_HASH,
  AdminSessionPersistenceError,
  createAdminSession,
  removeAdminSession,
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL,
  checkPlayerAuthSession,
  createPlayerSession,
  removePlayerSession,
  SESSION_COOKIE_NAME,
  PLAYER_SESSION_TTL,
  USER_SESSION_COOKIE_NAME,
  USER_SESSION_TTL,
  clearLoginFailures,
  reserveLoginAttempt,
  verifyConfiguredPassword,
  getCookieValue,
  trimUserSessionRows,
  type HeaderSource,
  logAuthStoreUnavailable,
} from '../auth'
import { loginLog } from '@/utils/log4js'
import { getDb } from '@/database'
import { verifyUserPassword } from '@/user/data'
import { PasswordHashCapacityError } from '@/utils/passwordHash'

/** Web 用户会话只允许通过 HttpOnly Cookie 使用。 */
export const userSessions = new Map<string, { username: string; createdAt: number }>()
const MAX_USER_SESSIONS = 10_000
const USER_SESSION_PRUNE_INTERVAL_MS = 60 * 1000
let lastUserSessionPruneAt = 0
let lastUserConfigReference: unknown = Symbol('uninitialized')

const hashUserSession = (sessionId: string): string => crypto.createHash('sha256').update(sessionId).digest('hex')

const escapeLogControls = (value: string): string =>
  value.replace(
    // eslint-disable-next-line no-control-regex -- 日志清洗需要匹配控制字符
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
    character => `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`,
  )

const deletePersistedUserSession = (sessionId: string): void => {
  getDb().run('DELETE FROM user_sessions WHERE session_hash = ?', [hashUserSession(sessionId)])
}

const pruneUserSessions = (now = Date.now(), force = false): void => {
  const configuredUsers = getConfig().users
  const configChanged = configuredUsers !== lastUserConfigReference
  if (!force && !configChanged && now - lastUserSessionPruneAt < USER_SESSION_PRUNE_INTERVAL_MS) {
    while (userSessions.size > MAX_USER_SESSIONS) userSessions.delete(userSessions.keys().next().value!)
    return
  }

  lastUserSessionPruneAt = now
  lastUserConfigReference = configuredUsers
  for (const [sessionId, session] of userSessions) {
    if (now - session.createdAt > USER_SESSION_TTL || !isActiveUser(session.username)) {
      userSessions.delete(sessionId)
      deletePersistedUserSession(sessionId)
    }
  }
  getDb().run('DELETE FROM user_sessions WHERE created_at <= ?', [now - USER_SESSION_TTL])
  while (userSessions.size > MAX_USER_SESSIONS) userSessions.delete(userSessions.keys().next().value!)
}

const issueUserSession = (username: string): string => {
  pruneUserSessions(Date.now(), true)
  const sessionId = crypto.randomBytes(32).toString('hex')
  const createdAt = Date.now()
  userSessions.set(sessionId, { username, createdAt })
  getDb().run('INSERT OR REPLACE INTO user_sessions (session_hash, user_name, created_at) VALUES (?, ?, ?)', [
    hashUserSession(sessionId),
    username,
    createdAt,
  ])
  trimUserSessionRows(username)
  return sessionId
}

const isActiveUser = (username: string): boolean => (getConfig().users ?? []).some(user => user.name === username)

/** 撤销某个用户的全部浏览器会话。 */
export const revokeUserAuth = (username: string): void => {
  getDb().run('DELETE FROM user_sessions WHERE user_name = ?', [username])
  for (const [sessionId, session] of userSessions) {
    if (session.username === username) userSessions.delete(sessionId)
  }
}

/** 清空进程内用户会话缓存；恢复数据库或批量迁移后必须同步调用。 */
export const clearUserSessionCache = (): void => {
  userSessions.clear()
  lastUserSessionPruneAt = 0
  lastUserConfigReference = Symbol('reset')
}

export const revokeAllUserSessions = (): void => {
  clearUserSessionCache()
  getDb().run('DELETE FROM user_sessions')
}

/** 验证 Web 用户的 HttpOnly 会话，不再接受密码、Token 或用户名请求头。 */
export const verifyUserAuth = (ctx: HttpContext | HeaderSource): string | null => {
  const sessionId = getCookieValue(ctx, USER_SESSION_COOKIE_NAME)
  if (!sessionId) return null

  try {
    pruneUserSessions()
    const now = Date.now()
    // SQLite is authoritative across workers. Never accept a warm local cache
    // entry without checking that the session still exists in the shared DB.
    const persisted = getDb()
      .query<{ user_name: string; created_at: number }, [string]>(
        'SELECT user_name, created_at FROM user_sessions WHERE session_hash = ?',
      )
      .get(hashUserSession(sessionId))
    if (!persisted || now - persisted.created_at > USER_SESSION_TTL || !isActiveUser(persisted.user_name)) {
      userSessions.delete(sessionId)
      if (persisted) {
        try {
          deletePersistedUserSession(sessionId)
        } catch {
          // 过期记录清理尽力而为，本次请求已按失效处理。
        }
      }
      return null
    }
    userSessions.set(sessionId, { username: persisted.user_name, createdAt: persisted.created_at })
    return persisted.user_name
  } catch {
    // Do not trust process-local state if SQLite cannot confirm the session.
    logAuthStoreUnavailable('用户会话校验')
    userSessions.delete(sessionId)
    return null
  }
}

const cookie = (name: string, value: string, maxAge: number, secure: boolean): string =>
  `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`

const loginRateLimitedResponse = (ctx: HttpContext): Response =>
  ctx.fail(429, '登录失败次数过多，已暂时限制登录，请 15 分钟后再试', {
    retryAfter: 15 * 60,
  })
const passwordCapacityResponse = (ctx: HttpContext): Response => ctx.fail(503, '登录服务繁忙，请稍后重试')

const configuredUsers = (): LX.Config['users'] => getConfig().users ?? []

const handleAdminLogin = async (ctx: HttpContext): Promise<Response> => {
  try {
    const ip = ctx.remoteAddress || 'unknown'
    const { password } = await ctx.bodyJson<{ password?: string }>(64 * 1024)
    if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
      return ctx.fail(400, '密码格式错误')
    }
    if (!reserveLoginAttempt(ip)) return loginRateLimitedResponse(ctx)
    if (
      !(await verifyConfiguredPassword(
        password,
        getConfig()['frontend.passwordHash'],
        getConfig()['frontend.password'],
      ))
    ) {
      loginLog.warn(`Admin login failed from ${ctx.remoteAddress}`)
      return ctx.fail(401, '管理员密码错误')
    }
    clearLoginFailures(ip)
    const sessionId = createAdminSession()
    loginLog.info(`Admin login success from ${ctx.remoteAddress}`)
    return ctx.json({ success: true }, 200, {
      'Set-Cookie': cookie(ADMIN_SESSION_COOKIE_NAME, sessionId, ADMIN_SESSION_TTL / 1000, ctx.isSecure),
    })
  } catch (error) {
    if (error instanceof PasswordHashCapacityError) return passwordCapacityResponse(ctx)
    if (error instanceof AdminSessionPersistenceError) return ctx.fail(503, '登录服务暂时不可用，请稍后重试')
    return ctx.fail(400, '请求格式错误，请刷新页面后重试')
  }
}

/** 注册 Web 播放器、后台和 Web 用户认证路由。 */
export const createAuthRouter = (): Router => {
  const router = new Router()

  router.get('/api/music/config', ctx => {
    const config = getConfig()
    return ctx.json(
      {
        'player.enableAuth': config['player.enableAuth'] || false,
        'user.enablePublicRestriction': config['user.enablePublicRestriction'] || false,
        'user.enablePublicFavorites': config['user.enablePublicFavorites'] || false,
        'user.enablePublicNonAdminAccess': config['user.enablePublicNonAdminAccess'] || false,
        'user.enablePublicNonAdminLocalMusic': config['user.enablePublicNonAdminLocalMusic'] || false,
      },
      200,
      { 'Cache-Control': 'no-cache' },
    )
  })

  router.post('/api/admin/verify', handleAdminLogin)
  router.post('/api/login', handleAdminLogin)

  router.post('/api/logout', ctx => {
    const sessionId = ctx.cookies[ADMIN_SESSION_COOKIE_NAME]
    let logoutError: unknown = null
    if (sessionId) {
      try {
        removeAdminSession(sessionId)
      } catch (error) {
        logoutError = error
        console.error('[Auth] 管理员会话注销失败:', error)
      }
    }
    if (logoutError) {
      return ctx.fail(500, '退出登录失败，请稍后重试')
    }
    return ctx.json({ success: true }, 200, {
      'Set-Cookie': cookie(ADMIN_SESSION_COOKIE_NAME, '', 0, ctx.isSecure),
    })
  })

  router.post('/api/user/login', async ctx => {
    let payload: { username?: string; password?: string }
    try {
      payload = await ctx.bodyJson<{ username?: string; password?: string }>(64 * 1024)
    } catch {
      return ctx.fail(400, '请求格式错误，请刷新页面后重试')
    }
    try {
      const ip = ctx.remoteAddress || 'unknown'
      const { username, password } = payload
      if (
        typeof username !== 'string' ||
        username.length === 0 ||
        username.length > 128 ||
        typeof password !== 'string' ||
        password.length === 0 ||
        password.length > 1024
      ) {
        return ctx.fail(400, '用户名或密码格式错误')
      }
      if (!reserveLoginAttempt(ip, 'user')) return loginRateLimitedResponse(ctx)
      // Hash first, look up second: an unknown username must cost the same as a
      // wrong password, otherwise the response time enumerates accounts.
      const storedRow = getDb()
        .query<{ password_hash: string }, [string]>('SELECT password_hash FROM users WHERE name = ?')
        .get(username)
      const matchedUser = configuredUsers().find(item => item.name === username)
      const passwordOk = await verifyUserPassword(
        storedRow?.password_hash || matchedUser?.passwordHash || DUMMY_PASSWORD_HASH,
        password,
      )
      const user = matchedUser && passwordOk ? matchedUser : undefined
      if (!user) {
        loginLog.warn(`User login failed: ${escapeLogControls(username || '[unknown]')} from ${ctx.remoteAddress}`)
        return ctx.fail(401, '用户名或密码错误')
      }
      clearLoginFailures(ip, 'user')
      const sessionId = issueUserSession(user.name)
      loginLog.info(`User login success: ${escapeLogControls(user.name)} from ${ctx.remoteAddress}`)
      return ctx.json({ success: true, username: user.name }, 200, {
        'Set-Cookie': cookie(USER_SESSION_COOKIE_NAME, sessionId, USER_SESSION_TTL / 1000, ctx.isSecure),
      })
    } catch (error) {
      if (error instanceof PasswordHashCapacityError) return passwordCapacityResponse(ctx)
      return ctx.fail(503, '登录服务暂时不可用，请稍后重试')
    }
  })

  router.post('/api/user/logout', ctx => {
    const sessionId = ctx.cookies[USER_SESSION_COOKIE_NAME]
    let logoutError: unknown = null
    if (sessionId) {
      userSessions.delete(sessionId)
      try {
        deletePersistedUserSession(sessionId)
      } catch (error) {
        logoutError = error
        console.error('[Auth] 用户会话注销失败:', error)
      }
    }
    if (logoutError) return ctx.fail(500, '退出登录失败，请稍后重试')
    return ctx.json({ success: true }, 200, {
      'Set-Cookie': cookie(USER_SESSION_COOKIE_NAME, '', 0, ctx.isSecure),
    })
  })

  router.get('/api/music/auth/verify', ctx => ctx.json({ valid: checkPlayerAuthSession(ctx.cookies) }))

  router.post('/api/music/auth', async ctx => {
    let payload: { password?: string }
    try {
      payload = await ctx.bodyJson<{ password?: string }>(64 * 1024)
    } catch {
      return ctx.fail(400, '请求格式错误，请刷新页面后重试')
    }
    try {
      const ip = ctx.remoteAddress || 'unknown'
      const { password } = payload
      if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
        return ctx.fail(400, '密码格式错误')
      }
      if (!reserveLoginAttempt(ip, 'player')) return loginRateLimitedResponse(ctx)
      if (
        !(await verifyConfiguredPassword(password, getConfig()['player.passwordHash'], getConfig()['player.password']))
      ) {
        loginLog.warn(`Player login failed from ${ctx.remoteAddress}`)
        return ctx.fail(401, '播放器密码错误，请重新输入')
      }
      clearLoginFailures(ip, 'player')
      const sessionId = createPlayerSession()
      loginLog.info(`Player login success from ${ctx.remoteAddress}`)
      return ctx.json({ success: true }, 200, {
        'Set-Cookie': cookie(SESSION_COOKIE_NAME, sessionId, PLAYER_SESSION_TTL / 1000, ctx.isSecure),
      })
    } catch (error) {
      if (error instanceof PasswordHashCapacityError) return passwordCapacityResponse(ctx)
      return ctx.fail(503, '登录服务暂时不可用，请稍后重试')
    }
  })

  router.post('/api/music/auth/logout', ctx => {
    const sessionId = ctx.cookies[SESSION_COOKIE_NAME]
    let logoutError: unknown = null
    if (sessionId) {
      try {
        removePlayerSession(sessionId)
      } catch (error) {
        logoutError = error
        console.error('[Auth] 播放器会话注销失败:', error)
      }
    }
    if (logoutError) return ctx.fail(500, '退出登录失败，请稍后重试')
    return ctx.json({ success: true }, 200, {
      'Set-Cookie': cookie(SESSION_COOKIE_NAME, '', 0, ctx.isSecure),
    })
  })

  router.get('/api/user/auth/verify', ctx => {
    const username = verifyUserAuth(ctx)
    return ctx.json({ valid: Boolean(username), username })
  })

  return router
}
