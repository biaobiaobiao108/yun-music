import * as fs from 'fs'
import * as path from 'path'
import { getApiStatus, initUserApis } from '../../userApi'
import { sanitizeSourceError } from '../../services/customSources/catalog'
import { appLog } from '@/utils/log4js'
import type { CustomSourceEntry } from '../../services/customSources/types'
import type { HttpContext } from '../../core'
import { toUserMessage } from '../../core/context'
import { verifyAdminAuth } from '../../auth'
import { assertSafePathSegment } from '@/utils/pathSecurity'
import {
  getSourceDir,
  readOptionalText,
  removeSourceFromOrder,
  restoreFile,
  withSourceMutationLock,
  withSourceMutationLocks,
  writeJsonFileAtomic,
} from '../../services/customSourceStore'
import { getRequestedOwner, readBody, requireAdmin, sanitizeSourceForClient } from './shared'

export async function handleList(ctx: HttpContext, username: string): Promise<Response> {
  const openSources: CustomSourceEntry[] = []
  const userSources: CustomSourceEntry[] = []

  // 1. 读取 Open 源
  const openSourcesDir = getSourceDir('open') // -> .../_open
  const openMetaPath = path.join(openSourcesDir, 'sources.json')

  if (fs.existsSync(openMetaPath)) {
    try {
      const parsedOpenSources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
      parsedOpenSources.forEach((s: CustomSourceEntry) => {
        s.owner = 'open'
        s.isPublic = true
        openSources.push(s)
      })
    } catch (error) {
      appLog.warn('[CustomSource] 读取公开源元数据失败:', error)
    }
  }

  // 2. 读取 User 源 (如果有)
  if (username && username !== 'default') {
    const userSourcesDir = getSourceDir(username)
    const userMetaPath = path.join(userSourcesDir, 'sources.json')

    if (fs.existsSync(userMetaPath)) {
      try {
        const parsedUserSources = JSON.parse(fs.readFileSync(userMetaPath, 'utf-8'))
        parsedUserSources.forEach((s: CustomSourceEntry) => {
          s.owner = username
          s.isPublic = false
          userSources.push(s)
        })
      } catch (error) {
        appLog.warn(`[CustomSource] 读取用户 ${username} 的源元数据失败:`, error)
      }
    }
  }

  // 合并列表：如果公开源和用户源存在相同ID，则排除公开源
  const allSources: CustomSourceEntry[] = []
  const userSourceIds = new Set(userSources.map(s => s.id))

  openSources.forEach((s: CustomSourceEntry) => {
    if (!userSourceIds.has(s.id)) {
      allSources.push(s)
    }
  })

  allSources.push(...userSources)

  // 补充运行时状态
  const allowRemoteUpdate = verifyAdminAuth(ctx.request)
  const enrichedSources = allSources.map((source: CustomSourceEntry) => {
    const safeSource = sanitizeSourceForClient(source, allowRemoteUpdate)
    // 合并运行时状态
    const status = getApiStatus(String(safeSource.owner || ''), String(safeSource.id || ''))
    if (status) {
      safeSource.status = status.status
      const error = sanitizeSourceError(status.error)
      if (error) safeSource.error = error
      else delete safeSource.error
    }
    return safeSource
  })

  // ===== 自定义合并后的排序逻辑 =====
  let targetOwner: string
  try {
    targetOwner = username && username !== 'default' ? assertSafePathSegment(username, 'username') : 'open'
  } catch {
    return ctx.fail(400, '用户名不合法')
  }
  let orderPath = path.join(getSourceDir(targetOwner), 'order.json')
  let order: string[] = []

  if (!fs.existsSync(orderPath) && targetOwner !== 'open') {
    // 未保存私有排序则尝试获取公开排序
    orderPath = path.join(getSourceDir('open'), 'order.json')
  }

  if (fs.existsSync(orderPath)) {
    try {
      order = JSON.parse(fs.readFileSync(orderPath, 'utf-8'))
    } catch (error) {
      appLog.warn('[CustomSource] 读取源排序失败:', error)
    }
  }

  if (order.length > 0) {
    const idToIndex = new Map(order.map((id, index) => [id, index]))
    enrichedSources.sort((a, b) => {
      // 永远保持“已启用”在前的分组逻辑
      if (a.enabled !== b.enabled) {
        return a.enabled ? -1 : 1
      }

      // 同组内根据保存的绝对顺序排序
      const sourceIdA = String(a.id || '')
      const sourceIdB = String(b.id || '')
      const indexA = idToIndex.has(sourceIdA) ? idToIndex.get(sourceIdA)! : 999999
      const indexB = idToIndex.has(sourceIdB) ? idToIndex.get(sourceIdB)! : 999999

      if (indexA !== indexB) {
        return indexA - indexB
      }
      return 0
    })
  } else {
    // 默认让启用的在前，禁用的在后
    enrichedSources.sort((a, b) => {
      if (a.enabled !== b.enabled) {
        return a.enabled ? -1 : 1
      }
      return 0
    })
  }

  return ctx.json(enrichedSources)
}

// 启用/禁用
// 启用/禁用
export async function handleToggle(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { id, sourceId, enabled, username } = JSON.parse(body)
    const targetId = id || sourceId
    assertSafePathSegment(targetId, 'source id')
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new Error('enabled must be a boolean')
    }

    const targetOwner = getRequestedOwner(ctx, username)

    // 检查权限限制
    if (targetOwner === 'open') {
      if (!verifyAdminAuth(ctx.request)) {
        return ctx.json({ success: false, error: '公共源状态切换已受限，仅管理员可操作。' }, 403)
      }
    }

    return await withSourceMutationLocks([targetOwner, 'open'], async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')

      let target: CustomSourceEntry | null = null
      let sources: CustomSourceEntry[] = []

      if (!fs.existsSync(sourcesDir)) {
        fs.mkdirSync(sourcesDir, { recursive: true })
      }

      if (fs.existsSync(metaPath)) {
        sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        target = sources.find((s: CustomSourceEntry) => s.id === targetId) ?? null
      }

      if (!target) {
        throw new Error('源不存在')
      }

      // 公共源和账户专属源都由管理员统一维护，播放器用户不能再通过
      // 历史 states.json 逻辑覆盖公共源的启用状态。
      if (targetOwner === 'open') {
        if (!verifyAdminAuth(ctx.request)) {
          return ctx.json({ success: false, error: '权限不足：管理全局公开自定义源需要验证管理员身份。' }, 403)
        }
      }

      target.enabled = enabled !== undefined ? enabled : !target.enabled

      writeJsonFileAtomic(metaPath, sources)

      await initUserApis(targetOwner)
      return ctx.json({ success: true, enabled: target.enabled })
    })
  } catch (err) {
    appLog.error('[CustomSource] Toggle error:', err)
    return ctx.fail(500, toUserMessage(err, '切换音源状态失败，请稍后重试'))
  }
}

// 拖拽排序，更新 sources.json 中源的顺序
export async function handleReorder(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { username, sourceIds } = JSON.parse(body)

    if (
      !Array.isArray(sourceIds) ||
      sourceIds.length > 500 ||
      sourceIds.some(id => typeof id !== 'string' || id.length > 128)
    ) {
      throw new Error('sourceIds must be an array')
    }
    for (const id of sourceIds) assertSafePathSegment(id, 'source id')

    const targetOwner = getRequestedOwner(ctx, username)

    // 检查权限限制 (公开源排序)
    if (targetOwner === 'open') {
      if (!verifyAdminAuth(ctx.request)) {
        return ctx.json({ success: false, error: '公共源排序已受限，仅管理员可操作。' }, 403)
      }
    }

    return await withSourceMutationLock(targetOwner, async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')
      const orderPath = path.join(sourcesDir, 'order.json')

      if (!fs.existsSync(sourcesDir)) {
        fs.mkdirSync(sourcesDir, { recursive: true })
      }

      // 保存混合列表的绝对顺序到 order.json（用于 handleList 展示排序）
      writeJsonFileAtomic(orderPath, sourceIds)

      if (fs.existsSync(metaPath)) {
        const sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        const currentSourcesMap = new Map<string, CustomSourceEntry>(
          sources.map((s: CustomSourceEntry) => [s.id, s] as const),
        )
        const newSources: CustomSourceEntry[] = []

        for (const id of sourceIds) {
          if (currentSourcesMap.has(id)) {
            const source = currentSourcesMap.get(id)
            if (source) newSources.push(source)
            currentSourcesMap.delete(id)
          }
        }
        for (const source of currentSourcesMap.values()) {
          newSources.push(source)
        }
        writeJsonFileAtomic(metaPath, newSources)
      }

      // 重新加载 API，使新顺序立即生效于解析优先级
      await initUserApis(targetOwner)

      return ctx.json({ success: true })
    })
  } catch (err) {
    appLog.error('[CustomSource] Reorder error:', err)
    return ctx.fail(500, toUserMessage(err, '音源排序保存失败，请稍后重试'))
  }
}

// 删除
export async function handleDelete(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { id, sourceId, username, owner, sourceOwner } = JSON.parse(body)
    const targetId = id || sourceId
    assertSafePathSegment(targetId, 'source id')

    // 列表是公开源与用户源的合并结果，同一个 ID 可能同时存在于两个所有者下。
    // 前端传入列表中的 owner 后必须按该所有者删除，不能仅凭 ID 猜测并误删另一份源。
    const explicitOwner =
      typeof sourceOwner === 'string' && sourceOwner ? sourceOwner : typeof owner === 'string' && owner ? owner : ''
    const requestedOwner = explicitOwner || username
    const hasExplicitOwner = Boolean(explicitOwner)
    let targetOwner = getRequestedOwner(ctx, requestedOwner)

    // 检查权限限制
    if (targetOwner === 'open') {
      if (!verifyAdminAuth(ctx.request)) {
        return ctx.json({ success: false, error: '公共源删除已受限，仅管理员可操作。' }, 403)
      }
    }

    return await withSourceMutationLocks([targetOwner, 'open'], async () => {
      let sourcesDir = getSourceDir(targetOwner)
      let metaPath = path.join(sourcesDir, 'sources.json')

      // 尝试定位源
      let found = false
      let sources = []

      if (fs.existsSync(metaPath)) {
        sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        if (sources.find((s: CustomSourceEntry) => s.id === targetId)) {
          found = true
        }
      }

      if (!found && targetOwner !== 'open' && !hasExplicitOwner) {
        const openSourcesDir = getSourceDir('open')
        const openMetaPath = path.join(openSourcesDir, 'sources.json')

        if (fs.existsSync(openMetaPath)) {
          const openSources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
          if (openSources.find((s: CustomSourceEntry) => s.id === targetId)) {
            targetOwner = 'open'
            sourcesDir = openSourcesDir
            metaPath = openMetaPath
            sources = openSources
            found = true
          }
        }
      }

      if (!found) {
        throw new Error('源不存在')
      }

      // 核心安全逻辑：删除全局公开源必须校验管理员权限
      if (targetOwner === 'open') {
        if (!verifyAdminAuth(ctx.request)) {
          return ctx.json({ success: false, error: '权限不足：删除全局公共源需要验证管理员身份。' }, 403)
        }
      }

      const scriptPath = path.join(sourcesDir, targetId)
      sources = sources.filter((s: CustomSourceEntry) => s.id !== targetId)

      // 先原子提交元数据，再删除脚本；元数据写失败时保留脚本，避免数据丢失。
      writeJsonFileAtomic(metaPath, sources)
      if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath)

      // 同步清理已经删除源的排序和个人状态引用，避免后续列表合并继续携带脏元数据。
      const orderPath = path.join(sourcesDir, 'order.json')
      if (fs.existsSync(orderPath)) {
        try {
          const order = JSON.parse(fs.readFileSync(orderPath, 'utf-8'))
          if (Array.isArray(order)) {
            writeJsonFileAtomic(
              orderPath,
              order.filter(id => id !== targetId),
            )
          }
        } catch (error) {
          appLog.warn('[CustomSource] 清理源排序引用失败:', error instanceof Error ? error.message : error)
        }
      }

      if (targetOwner !== 'open') {
        const statesPath = path.join(sourcesDir, 'states.json')
        if (fs.existsSync(statesPath)) {
          try {
            const states = JSON.parse(fs.readFileSync(statesPath, 'utf-8'))
            if (states && typeof states === 'object' && !Array.isArray(states)) {
              delete states[targetId]
              writeJsonFileAtomic(statesPath, states)
            }
          } catch (error) {
            appLog.warn('[CustomSource] 清理源状态引用失败:', error instanceof Error ? error.message : error)
          }
        }
      }

      // 重新初始化
      await initUserApis(targetOwner)

      return ctx.json({ success: true, id: targetId, owner: targetOwner })
    })
  } catch (err) {
    appLog.error('[CustomSource] Delete error:', err)
    return ctx.fail(500, toUserMessage(err, '删除音源失败，请稍后重试'))
  }
}

/** 将一个音源在管理员指定的两个作用域之间安全转移。 */
export async function handleAssign(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { id, sourceId, fromOwner, toOwner } = JSON.parse(body)
    const targetId = id || sourceId
    assertSafePathSegment(targetId, 'source id')
    const sourceOwner = getRequestedOwner(ctx, fromOwner)
    const destinationOwner = getRequestedOwner(ctx, toOwner)
    if (sourceOwner === destinationOwner) throw new Error('源已经属于该作用域')

    return await withSourceMutationLocks([sourceOwner, destinationOwner], async () => {
      const sourceDir = getSourceDir(sourceOwner)
      const destinationDir = getSourceDir(destinationOwner)
      const sourceMetaPath = path.join(sourceDir, 'sources.json')
      const destinationMetaPath = path.join(destinationDir, 'sources.json')
      const sourceOrderPath = path.join(sourceDir, 'order.json')
      const destinationOrderPath = path.join(destinationDir, 'order.json')
      const sourceStatesPath = path.join(sourceDir, 'states.json')
      const destinationStatesPath = path.join(destinationDir, 'states.json')
      const sourceScriptPath = path.join(sourceDir, targetId)
      const destinationScriptPath = path.join(destinationDir, targetId)

      if (!fs.existsSync(sourceMetaPath) || !fs.existsSync(sourceScriptPath)) throw new Error('源不存在')
      const sourceEntries = JSON.parse(fs.readFileSync(sourceMetaPath, 'utf-8'))
      if (!Array.isArray(sourceEntries)) throw new Error('源元数据格式无效')
      const sourceEntry = sourceEntries.find((entry: CustomSourceEntry) => entry?.id === targetId)
      if (!sourceEntry) throw new Error('源不存在')

      const destinationEntries = fs.existsSync(destinationMetaPath)
        ? JSON.parse(fs.readFileSync(destinationMetaPath, 'utf-8'))
        : []
      if (!Array.isArray(destinationEntries)) throw new Error('目标源元数据格式无效')
      if (
        destinationEntries.some((entry: CustomSourceEntry) => entry?.id === targetId) ||
        fs.existsSync(destinationScriptPath)
      ) {
        throw new Error('目标作用域已存在同名音源')
      }

      fs.mkdirSync(destinationDir, { recursive: true })
      const originals = new Map<string, string | null>([
        [sourceMetaPath, readOptionalText(sourceMetaPath)],
        [destinationMetaPath, readOptionalText(destinationMetaPath)],
        [sourceOrderPath, readOptionalText(sourceOrderPath)],
        [destinationOrderPath, readOptionalText(destinationOrderPath)],
        [sourceStatesPath, readOptionalText(sourceStatesPath)],
        [destinationStatesPath, readOptionalText(destinationStatesPath)],
        [sourceScriptPath, readOptionalText(sourceScriptPath)],
        [destinationScriptPath, readOptionalText(destinationScriptPath)],
      ])

      try {
        fs.copyFileSync(sourceScriptPath, destinationScriptPath)
        writeJsonFileAtomic(destinationMetaPath, [...destinationEntries, { ...sourceEntry }])
        writeJsonFileAtomic(
          sourceMetaPath,
          sourceEntries.filter((entry: CustomSourceEntry) => entry?.id !== targetId),
        )

        const destinationOrder = fs.existsSync(destinationOrderPath)
          ? JSON.parse(fs.readFileSync(destinationOrderPath, 'utf-8'))
          : []
        if (Array.isArray(destinationOrder)) {
          writeJsonFileAtomic(destinationOrderPath, [...destinationOrder.filter(id => id !== targetId), targetId])
        }
        removeSourceFromOrder(sourceOrderPath, targetId)

        for (const statesPath of [sourceStatesPath, destinationStatesPath]) {
          if (!fs.existsSync(statesPath)) continue
          try {
            const states = JSON.parse(fs.readFileSync(statesPath, 'utf-8'))
            if (states && typeof states === 'object' && !Array.isArray(states)) {
              delete states[targetId]
              writeJsonFileAtomic(statesPath, states)
            }
          } catch (error) {
            throw new Error(`清理音源状态失败：${error instanceof Error ? error.message : String(error)}`, {
              cause: error,
            })
          }
        }
        fs.unlinkSync(sourceScriptPath)
      } catch (error) {
        for (const [filePath, original] of originals) restoreFile(filePath, original)
        throw error
      }

      try {
        await Promise.all([initUserApis(sourceOwner), initUserApis(destinationOwner)])
      } catch (error) {
        for (const [filePath, original] of originals) restoreFile(filePath, original)
        await Promise.allSettled([initUserApis(sourceOwner), initUserApis(destinationOwner)])
        throw error
      }
      return ctx.json({ success: true, id: targetId, fromOwner: sourceOwner, toOwner: destinationOwner })
    })
  } catch (err) {
    appLog.error('[CustomSource] Assign error:', err)
    return ctx.fail(500, toUserMessage(err, '转移音源归属失败，请稍后重试'))
  }
}
