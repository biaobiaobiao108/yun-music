import * as fs from 'fs'
import * as path from 'path'
import { extractMetadata, initUserApis, loadUserApi, type UserApiInfo } from '../../userApi'
import { sanitizeSourceError } from '../../services/customSources/catalog'
import { appLog } from '@/utils/log4js'
import type { CustomSourceEntry } from '../../services/customSources/types'
import type { HttpContext } from '../../core'
import { toUserMessage } from '../../core/context'
import { assertSafePathSegment } from '@/utils/pathSecurity'
import { assertSafeRemoteHttpUrl, fetchSafeRemote } from '../../networkSecurity'
import {
  generateId,
  getSourceDir,
  withSourceMutationLock,
  writeJsonFileAtomic,
  writeTextFileAtomic,
} from '../../services/customSourceStore'
import { getRequestedOwner, readBody, requireAdmin } from './shared'

const temporaryApiInfo = (id: string, script: string, metadata: Partial<UserApiInfo>): UserApiInfo => ({
  id,
  script,
  enabled: false,
  name: metadata.name ?? '',
  description: metadata.description ?? '',
  version: metadata.version ?? '',
  author: metadata.author ?? '',
  homepage: metadata.homepage ?? '',
  sources: {},
  owner: 'temp',
  persist: false,
})

export async function handleValidate(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { script } = JSON.parse(body)

    if (!script || typeof script !== 'string') {
      throw new Error('Invalid script content')
    }

    const metadata = extractMetadata(script)

    // 尝试加载验证
    const result = await loadUserApi(temporaryApiInfo('temp_validation', script, metadata))

    try {
      if (result.success) {
        // 检查是否注册了任何源
        const api = result.apiInstance
        const sources = api?.info?.sources || {}
        const sourcesCount = Object.keys(sources).length

        if (sourcesCount === 0) {
          throw new Error('脚本没有注册任何音源。请确保脚本正确调用了 lx.send("inited", { sources: {...} })')
        }

        return ctx.json({
          valid: true,
          metadata,
          sources: Object.keys(sources),
          sourcesCount,
        })
      } else {
        return ctx.json({
          valid: false,
          error: result.error,
          metadata, // 即使验证失败也返回元数据，方便前端展示
        })
      }
    } finally {
      if (result.success) await result.apiInstance?.dispose?.()
    }
  } catch (err) {
    return ctx.json({ valid: false, error: err instanceof Error ? err.message : String(err) }, 400)
  }
}

// 辅助函数：获取脚本信息（元数据和支持的源）
async function getScriptInfo(scriptContent: string) {
  const metadata = extractMetadata(scriptContent)

  // 试运行脚本以获取支持的源
  let supportedSources: string[] = []
  try {
    const result = await loadUserApi(temporaryApiInfo(`temp_analysis_${Date.now()}`, scriptContent, metadata))

    try {
      if (result.success && result.apiInstance?.info?.sources) {
        supportedSources = Object.keys(result.apiInstance.info.sources)
      }
    } finally {
      if (result.success) await result.apiInstance?.dispose?.()
    }
  } catch (error) {
    appLog.warn('[CustomSource] 分析脚本支持源失败:', error instanceof Error ? error.message : error)
  }

  return { metadata, supportedSources }
}

// 上传脚本
export async function handleUpload(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { filename, content, username } = JSON.parse(body)

    // 确定 owner 用于后续标识
    const targetOwner = getRequestedOwner(ctx, username)

    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 5 * 1024 * 1024) {
      throw new Error('Script content is missing or too large')
    }

    // 获取脚本信息
    const { metadata, supportedSources } = await getScriptInfo(content)

    let id = ''
    await withSourceMutationLock(targetOwner, async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')
      if (!fs.existsSync(sourcesDir)) fs.mkdirSync(sourcesDir, { recursive: true })

      // 生成唯一ID（可读的文件名）
      id = generateId(metadata.name, filename)
      assertSafePathSegment(id, 'source filename')
      const scriptPath = path.join(sourcesDir, id)

      let sources: CustomSourceEntry[] = []
      if (fs.existsSync(metaPath)) sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      if (sources.find(s => s.id === id)) {
        throw new Error(`源 "${metadata.name || filename}" 已存在于 [${targetOwner}]`)
      }

      writeTextFileAtomic(scriptPath, content)
      try {
        sources.push({
          id,
          name: metadata.name || filename,
          version: String(metadata.version || '1.0.0'),
          author: metadata.author || '未知',
          description: metadata.description || '',
          homepage: metadata.homepage || '',
          size: Buffer.byteLength(content, 'utf-8'),
          supportedSources,
          enabled: false,
          uploadTime: new Date().toISOString(),
        })
        writeJsonFileAtomic(metaPath, sources)
      } catch (error) {
        try {
          fs.unlinkSync(scriptPath)
        } catch (cleanupError) {
          appLog.warn('[CustomSource] 清理上传失败的脚本文件失败:', cleanupError)
        }
        throw error
      }

      await initUserApis(targetOwner)
    })

    return ctx.json({ success: true, id, metadata, supportedSources, owner: targetOwner })
  } catch (err) {
    appLog.error('[CustomSource] Upload error:', err)
    return ctx.json({ success: false, error: toUserMessage(err, '上传音源失败，请稍后重试') }, 500)
  }
}

async function downloadRemoteCustomSource(rawUrl: string): Promise<string> {
  const url = rawUrl.trim()
  if (!url || url.length > 2048) throw new Error('Invalid remote URL')

  const download = async (targetUrl: string, depth = 0): Promise<string> => {
    if (depth > 5) throw new Error('Too many redirects')
    const safeUrl = await assertSafeRemoteHttpUrl(targetUrl)

    let response: Response
    try {
      response = await fetchSafeRemote(safeUrl, {
        method: 'GET',
        timeoutMs: 10000,
        maxBytes: 5 * 1024 * 1024,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'Remote response is too large') {
        throw new Error('Remote script is too large', { cause: error })
      }
      throw error
    }

    // 手动处理重定向，确保逐跳经过 assertSafeRemoteHttpUrl 校验防止 SSRF 绕过
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location) {
        const redirectUrl = new URL(location, safeUrl).toString()
        return download(redirectUrl, depth + 1)
      }
    }

    if (!response.ok) throw new Error(`Failed to download: status code ${response.status}`)
    const content = await response.text()
    if (!content) throw new Error('Empty response')
    if (Buffer.byteLength(content, 'utf8') > 5 * 1024 * 1024) throw new Error('Remote script is too large')
    return content
  }

  return download(url)
}

// 从远程URL导入脚本
export async function handleImport(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { url, filename, username } = JSON.parse(body)

    if (typeof url !== 'string' || !url.trim()) throw new Error('Missing URL')

    // 前置身份与权限校验，防止无权限用户滥用服务器带宽发起外部请求
    const targetOwner = getRequestedOwner(ctx, username)

    const sourceUrl = url.trim()
    const content = await downloadRemoteCustomSource(sourceUrl)
    const { metadata, supportedSources } = await getScriptInfo(content)

    // 生成唯一ID（可读的文件名）
    const displayName = metadata.name || filename || 'unknown_source'
    let id = ''
    await withSourceMutationLock(targetOwner, async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')
      if (!fs.existsSync(sourcesDir)) fs.mkdirSync(sourcesDir, { recursive: true })

      id = generateId(metadata.name, filename || 'unknown_source')
      assertSafePathSegment(id, 'source filename')
      const scriptPath = path.join(sourcesDir, id)

      let sources: CustomSourceEntry[] = []
      if (fs.existsSync(metaPath)) sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      if (sources.find(s => s.id === id)) {
        throw new Error(`源 "${displayName}" 已存在于 [${targetOwner}]`)
      }

      writeTextFileAtomic(scriptPath, content)
      try {
        sources.push({
          id,
          name: metadata.name || filename,
          version: String(metadata.version || '1.0.0'),
          author: metadata.author || '未知',
          description: metadata.description || '',
          homepage: metadata.homepage || '',
          size: Buffer.byteLength(content, 'utf-8'),
          supportedSources,
          enabled: false,
          sourceUrl,
          uploadTime: new Date().toISOString(),
        })
        writeJsonFileAtomic(metaPath, sources)
      } catch (error) {
        try {
          fs.unlinkSync(scriptPath)
        } catch (cleanupError) {
          appLog.warn('[CustomSource] 清理导入失败的脚本文件失败:', cleanupError)
        }
        throw error
      }

      await initUserApis(targetOwner)
    })

    return ctx.json({ success: true, filename: displayName, id, metadata, supportedSources, owner: targetOwner })
  } catch (err) {
    const message = sanitizeSourceError(err instanceof Error ? err.message : err) || '远程音源导入失败'
    appLog.error('[CustomSource] Import error:', message)
    return ctx.json({ success: false, error: message }, 500)
  }
}

// 更新远程 URL 音源。保留原 ID、启用状态和列表顺序。
export async function handleUpdate(ctx: HttpContext): Promise<Response> {
  try {
    requireAdmin(ctx)
    const body = await readBody(ctx)
    const { id, sourceId, username, sourceOwner, url: requestedUrl } = JSON.parse(body)
    const targetId = id || sourceId
    assertSafePathSegment(targetId, 'source id')
    const targetOwner = getRequestedOwner(ctx, sourceOwner || username)
    if (requestedUrl !== undefined && (typeof requestedUrl !== 'string' || requestedUrl.length > 2048)) {
      throw new Error('Invalid remote URL')
    }
    const overrideUrl = typeof requestedUrl === 'string' ? requestedUrl.trim() : ''

    const snapshot = await withSourceMutationLock(targetOwner, async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')
      if (!fs.existsSync(metaPath)) throw new Error('源不存在')
      const sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      const source = sources.find((entry: CustomSourceEntry) => entry.id === targetId)
      if (!source) throw new Error('源不存在')
      const storedUrl = typeof source.sourceUrl === 'string' ? source.sourceUrl.trim() : ''
      const sourceUrl = overrideUrl || storedUrl
      if (!sourceUrl) throw new Error('该音源没有保存来源 URL，请输入要更新的脚本地址')
      return {
        sourceUrl,
        storedUrl,
        uploadTime: source.uploadTime,
      }
    })

    const content = await downloadRemoteCustomSource(snapshot.sourceUrl)
    const { metadata, supportedSources } = await getScriptInfo(content)

    return await withSourceMutationLock(targetOwner, async () => {
      const sourcesDir = getSourceDir(targetOwner)
      const metaPath = path.join(sourcesDir, 'sources.json')
      if (!fs.existsSync(metaPath)) throw new Error('源不存在')
      const sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      const sourceIndex = sources.findIndex((entry: CustomSourceEntry) => entry.id === targetId)
      if (sourceIndex < 0) throw new Error('源不存在')
      const source = sources[sourceIndex]
      const currentStoredUrl = typeof source.sourceUrl === 'string' ? source.sourceUrl.trim() : ''
      if (currentStoredUrl !== snapshot.storedUrl || source.uploadTime !== snapshot.uploadTime) {
        throw new Error('音源已在另一请求中更新，请刷新列表后重试')
      }

      const scriptPath = path.join(sourcesDir, targetId)
      if (!fs.existsSync(scriptPath)) throw new Error('音源脚本文件不存在')
      const previousScript = fs.readFileSync(scriptPath, 'utf-8')
      const updatedSource = {
        ...source,
        name: metadata.name || source.name || targetId,
        version: metadata.version || source.version || '1.0.0',
        author: metadata.author || source.author || '未知',
        description: metadata.description || '',
        homepage: metadata.homepage || '',
        size: Buffer.byteLength(content, 'utf-8'),
        supportedSources,
        sourceUrl: snapshot.sourceUrl,
        uploadTime: new Date().toISOString(),
      }

      sources[sourceIndex] = updatedSource
      writeTextFileAtomic(scriptPath, content)
      try {
        writeJsonFileAtomic(metaPath, sources)
        await initUserApis(targetOwner)
      } catch (error) {
        writeTextFileAtomic(scriptPath, previousScript)
        sources[sourceIndex] = source
        writeJsonFileAtomic(metaPath, sources)
        await Promise.allSettled([initUserApis(targetOwner)])
        throw error
      }

      return ctx.json({ success: true, id: targetId, name: updatedSource.name, owner: targetOwner })
    })
  } catch (err) {
    const message = sanitizeSourceError(err instanceof Error ? err.message : err) || '远程音源更新失败'
    appLog.error('[CustomSource] Update error:', message)
    return ctx.json({ success: false, error: message }, 500)
  }
}

// 获取列表
// 如果提供了 username，返回 open + username 的源
// 如果没提供，只返回 open 的源
