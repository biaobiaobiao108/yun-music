import { sanitizeSourceError } from '../../services/customSources/catalog'
import type { HttpContext } from '../../core'
import { verifyAdminAuth } from '../../auth'
import { verifyUserAuth } from '../auth'
import { assertSafePathSegment } from '@/utils/pathSecurity'

// 读取请求体
export async function readBody(ctx: HttpContext): Promise<string> {
  // Custom-source payloads contain scripts and metadata only. Keep the
  // request envelope bounded as well as the script field itself.
  return ctx.bodyText(6 * 1024 * 1024)
}

export const getRequestedOwner = (ctx: HttpContext, requested?: string): string => {
  const admin = verifyAdminAuth(ctx.request)
  const tokenUser = verifyUserAuth(ctx)
  const value = typeof requested === 'string' ? requested.trim() : ''

  if (value === 'open' || value === '_open') {
    if (!admin) throw new Error('管理员权限不足')
    return 'open'
  }
  if (!value || value === 'default') {
    if (tokenUser) return tokenUser
    if (admin) return 'open'
    throw new Error('请先登录')
  }
  if (admin || tokenUser === value) {
    assertSafePathSegment(value, 'username')
    return value
  }
  throw new Error('无权操作其他用户的自定义源')
}

export const requireAdmin = (ctx: HttpContext): void => {
  if (!verifyAdminAuth(ctx.request)) throw new Error('管理员权限不足')
}

export function sanitizeSourceForClient(
  source: Record<string, unknown>,
  allowRemoteUpdate = false,
): Record<string, unknown> {
  const { sourceUrl: _sourceUrl, ...safeSource } = source
  if (allowRemoteUpdate && typeof _sourceUrl === 'string' && _sourceUrl.trim()) safeSource.canUpdate = true
  else delete safeSource.canUpdate
  const error = sanitizeSourceError(safeSource.error)
  if (error) safeSource.error = error
  else delete safeSource.error
  return safeSource
}
