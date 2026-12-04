import { getConfig } from '@/runtime/appContext'
import { Router } from '../core'
import { verifyAdminAuth } from '../auth'
import { verifyUserAuth } from './auth'
import * as customSourceHandlers from './customSourceHandlers'

export const createCustomSourceRouter = (): Router => {
  const router = new Router()

  router.post('/api/custom-source/validate', ctx => {
    return customSourceHandlers.handleValidate(ctx)
  })

  // Writes and validation are admin-only; the list read remains available to the player.
  router.use('/api/custom-source/*', async (ctx, next) => {
    // Match the method too, so a future POST to the same path stays admin-only.
    const isPublicList = ctx.method === 'GET' && ctx.pathname === '/api/custom-source/list'
    if (!isPublicList && !verifyAdminAuth(ctx.request)) {
      return ctx.json({ success: false, error: '管理员权限不足：自定义源仅允许管理员管理。' }, 403)
    }
    const config = (getConfig() ?? {}) as any
    if (config['user.enablePublicRestriction']) {
      const isAdmin = verifyAdminAuth(ctx.request)
      const user = verifyUserAuth(ctx)
      if (ctx.pathname === '/api/custom-source/list' && !isAdmin && !user) {
        return ctx.json({ success: false, error: '当前系统已开启访问限制，请登录后重试。' }, 403)
      }
    }
    return await next()
  })

  router.post('/api/custom-source/import', ctx => {
    return customSourceHandlers.handleImport(ctx)
  })

  router.post('/api/custom-source/update', ctx => {
    return customSourceHandlers.handleUpdate(ctx)
  })

  router.post('/api/custom-source/upload', ctx => {
    return customSourceHandlers.handleUpload(ctx)
  })

  router.get('/api/custom-source/list', ctx => {
    const requested = ctx.query.get('username') || ''
    const isAdmin = verifyAdminAuth(ctx.request)
    const currentUser = verifyUserAuth(ctx)
    let username = 'default'
    if (requested === 'open' || requested === '_open') {
      // 管理后台按作用域查询公共源时必须只返回公共源，即使请求同时
      // 携带了播放器用户会话，也不能把账户专属源混入当前作用域。
      username = 'default'
    } else if (requested && requested !== 'default') {
      if (!isAdmin && currentUser !== requested)
        return ctx.json({ success: false, error: '无权查看其他用户的自定义源' }, 403)
      username = requested
    } else if (currentUser) {
      username = currentUser
    }
    return customSourceHandlers.handleList(ctx, username)
  })

  router.post('/api/custom-source/toggle', ctx => {
    return customSourceHandlers.handleToggle(ctx)
  })

  router.post('/api/custom-source/delete', ctx => {
    return customSourceHandlers.handleDelete(ctx)
  })

  router.post('/api/custom-source/reorder', ctx => {
    return customSourceHandlers.handleReorder(ctx)
  })

  router.post('/api/custom-source/assign', ctx => {
    return customSourceHandlers.handleAssign(ctx)
  })

  return router
}
