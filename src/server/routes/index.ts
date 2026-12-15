import {
  Router,
  corsMiddleware,
  securityHeadersMiddleware,
  accessLogMiddleware,
  compressionMiddleware,
  apiNoStoreMiddleware,
  type Middleware,
} from '../core'
import { getConfig } from '@/runtime/appContext'
import { canAccessPlayer } from '../auth'
import { createAuthRouter } from './auth'
import { createSystemRouter } from './system'
import { createUserRouter } from './user'
import { createCustomSourceRouter } from './customSource'
import { createMusicRouter } from './music'
import { createCacheRouter } from './cache'
import { createStaticRouter } from './static'
import { getDb } from '@/database'
import { beginDataRequest, endDataRequest } from '../dataOperationLock'

/** 播放器鉴权豁免：登录态自身的接口必须在未登录时也可访问 */
const PLAYER_AUTH_EXEMPT_PATHS = new Set([
  '/api/music/config',
  '/api/music/auth',
  '/api/music/auth/verify',
  '/api/music/auth/logout',
])

/**
 * 播放器访问密码保护中间件。
 * 仅开启 player.enableAuth 时生效，覆盖整个 /api/music/* 数据接口，
 * 避免出现「页面被密码挡住、接口仍可匿名调用」的情况。
 * 管理员会话 Cookie 始终放行。
 */
const playerApiAuthMiddleware: Middleware = async (ctx, next) => {
  if (PLAYER_AUTH_EXEMPT_PATHS.has(ctx.pathname)) return next()
  if (canAccessPlayer(ctx.request, ctx.cookies)) return next()
  return ctx.fail(401, '播放器登录状态已失效，请重新登录')
}

export const createRootRouter = (): Router => {
  const root = new Router()

  root.get('/healthz', ctx => ctx.json({ status: 'ok', requestId: ctx.requestId }))
  root.get('/readyz', ctx => {
    try {
      getDb().query('SELECT 1').get()
      const config = getConfig()
      const proxyEnabled = Boolean(config?.['proxy.enabled'])
      const proxyTrusted = proxyEnabled && (config?.['proxy.trustedAddresses']?.length ?? 0) > 0
      const forwardedClientIp = proxyEnabled && !ctx.trustedProxy
      return ctx.json({
        status: 'ready',
        requestId: ctx.requestId,
        proxy: {
          enabled: proxyEnabled,
          trustedAddressesConfigured: (config?.['proxy.trustedAddresses']?.length ?? 0) > 0,
          // This socket is not a trusted proxy, so forwarded client IPs are
          // ignored and every caller shares one rate-limit bucket. Expose the
          // state so operators can spot a misconfigured reverse proxy.
          clientIpForwardingActive: proxyTrusted && ctx.trustedProxy,
          sharedRateLimitBucket: forwardedClientIp && !proxyTrusted,
        },
      })
    } catch {
      return ctx.json({ status: 'not_ready', requestId: ctx.requestId }, 503)
    }
  })

  // 已移除协议明确返回 410，避免旧客户端将 SPA fallback 误判为服务仍可用。
  for (const path of ['/hello/*', '/id/*', '/ah/*', '/rest/*', '/api/webdav/*']) {
    root.all(path, ctx => ctx.fail(410, '该外部协议已移除'))
  }

  root.use(securityHeadersMiddleware)
  root.use(corsMiddleware)
  root.use(accessLogMiddleware)
  root.use(compressionMiddleware)
  root.use(apiNoStoreMiddleware)
  root.use('/api', async (ctx, next) => {
    // Restore acquires the pause itself after the upload is parsed.
    if (ctx.pathname === '/api/backup/upload') return next()
    if (!beginDataRequest()) return ctx.fail(503, '正在还原备份，请稍后重试')
    try {
      return await next()
    } finally {
      endDataRequest()
    }
  })

  // 播放器接口鉴权要在业务路由和限流之前执行，避免未授权请求进入昂贵的业务处理。
  root.use('/api/music', playerApiAuthMiddleware)
  root.use('/api/user', playerApiAuthMiddleware)
  root.use('/api/data', playerApiAuthMiddleware)
  root.use('/api/custom-source/list', playerApiAuthMiddleware)

  root.mount('/', createAuthRouter())
  root.mount('/', createSystemRouter())
  root.mount('/', createUserRouter())
  root.mount('/', createCustomSourceRouter())
  root.mount('/', createMusicRouter())
  root.mount('/', createCacheRouter())

  // 静态路由必须最后挂载，作为兜底匹配。
  root.mount('/', createStaticRouter())

  return root
}
