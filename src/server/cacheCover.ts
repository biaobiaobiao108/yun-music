import { getDataPath } from '@/runtime/appContext'
import fs from 'fs'
import type { Stats } from 'fs'
import path from 'path'
import crypto from 'crypto'
import { assertSafeRemoteHttpUrl, fetchSafeRemote, type SafeRemoteHttpUrl } from './networkSecurity'
import { CACHE_ROOTS, getCacheLocation, getCacheLocations, indexManager } from './cacheIndex'
import type { CacheFolder, CacheItem } from './cacheIndex'
import { detectImageMime, hasUsableRemoteCover, selectBestPicture } from './cacheMetadata'
import {
  assertCachePathInside,
  getCacheDir,
  getRootPath,
  normalizeCacheUsername,
  resolveCacheRelativePath,
} from './cachePaths'
import { withCachePostProcess } from './cachePostProcess'
import { getMusicTagNative, type MusicTagger } from './musicTagNative'

export const getCoverCacheBaseDirs = (): string[] => {
  const dataPath = getDataPath() || process.env.DATA_PATH || path.join(process.cwd(), 'data')
  return [...new Set([path.resolve(getRootPath(), 'cover_cache'), path.resolve(dataPath, 'cover_cache')])]
}

export const getCoverCacheUserDir = (baseDir: string, username: string, create: boolean): string => {
  const userDirName = normalizeCacheUsername(username)
  const fullPath = path.join(baseDir, userDirName)
  if (create && !fs.existsSync(fullPath)) {
    fs.mkdirSync(fullPath, { recursive: true, mode: 0o700 })
  }
  assertCachePathInside(baseDir, fullPath, 'Cover cache directory escapes allowed root')
  return fullPath
}

export const getCoverCacheDir = (username: string, create = true) => {
  const dataPath = getDataPath() || process.env.DATA_PATH || path.join(process.cwd(), 'data')
  const baseDir =
    getCacheLocation() === CACHE_ROOTS.DATA
      ? path.resolve(dataPath, 'cover_cache')
      : path.resolve(getRootPath(), 'cover_cache')
  return getCoverCacheUserDir(baseDir, username, create)
}

export const getCoverCacheUserDirs = (username: string, create = false): string[] =>
  getCoverCacheBaseDirs().map(baseDir => getCoverCacheUserDir(baseDir, username, create))

export const COVER_CHECK_VERSION = 5
const COVER_MISS_TTL_MS = 15 * 60 * 1000
const COVER_MISS_MAX = 2048
const coverMissCache = new Map<string, number>()

export const getCoverCacheHash = (filename: string, stats?: Stats) => {
  const version = stats ? `${stats.size}:${stats.mtimeMs}` : ''
  return crypto.createHash('md5').update(`${filename}:${version}`).digest('hex')
}

const getCoverCachePaths = (filename: string, username: string, stats?: Stats) => {
  const hash = getCoverCacheHash(filename, stats)
  const coverCacheDir = getCoverCacheDir(username)
  return {
    binPath: path.join(coverCacheDir, `${hash}.bin`),
    mimePath: path.join(coverCacheDir, `${hash}.mime`),
  }
}

const getCoverCacheCandidateDirs = (username: string): string[] => {
  const primaryDir = getCoverCacheDir(username, false)
  return [primaryDir, ...getCoverCacheUserDirs(username, false).filter(dir => dir !== primaryDir)]
}

const coverMissKey = (username: string, folder: CacheFolder, location: string, etag: string) =>
  `${username}\u0000${folder}\u0000${location}\u0000${etag}`

const hasCoverMiss = (key: string): boolean => {
  const expiresAt = coverMissCache.get(key)
  if (!expiresAt) return false
  if (expiresAt > Date.now()) return true
  coverMissCache.delete(key)
  return false
}

const setCoverMiss = (key: string): void => {
  coverMissCache.delete(key)
  coverMissCache.set(key, Date.now() + COVER_MISS_TTL_MS)
  while (coverMissCache.size > COVER_MISS_MAX) {
    const oldest = coverMissCache.keys().next().value
    if (!oldest) break
    coverMissCache.delete(oldest)
  }
}

const clearCoverMisses = (filename: string, username: string, stats?: Stats): void => {
  const normalizedUsername = normalizeCacheUsername(username)
  const prefix = `${normalizedUsername}\u0000`
  const suffix = `\u0000"${getCoverCacheHash(filename, stats)}"`
  for (const key of coverMissCache.keys()) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) coverMissCache.delete(key)
  }
}

export const readCoverCache = (filename: string, username: string, stats?: Stats) => {
  const hash = getCoverCacheHash(filename, stats)
  for (const dir of getCoverCacheCandidateDirs(username)) {
    const candidate = {
      binPath: path.join(dir, `${hash}.bin`),
      mimePath: path.join(dir, `${hash}.mime`),
    }
    try {
      const binStats = fs.statSync(candidate.binPath)
      const mimeStats = fs.statSync(candidate.mimePath)
      if (!binStats.isFile() || binStats.size <= 0 || !mimeStats.isFile() || mimeStats.size <= 0) continue
      const data = fs.readFileSync(candidate.binPath)
      const detectedMime = detectImageMime(data)
      if (!detectedMime) continue
      const storedMime = fs.readFileSync(candidate.mimePath, 'utf8').trim()
      const persistent = getCoverCachePaths(filename, username, stats)
      if (candidate.binPath !== persistent.binPath) {
        fs.copyFileSync(candidate.binPath, persistent.binPath)
        try {
          fs.chmodSync(persistent.binPath, 0o600)
        } catch {
          // 权限收紧尽力而为，内容已写入。
        }
        fs.writeFileSync(persistent.mimePath, detectedMime || storedMime || 'image/jpeg', { mode: 0o600 })
      }
      return { data, mime: detectedMime || storedMime || 'image/jpeg' }
    } catch {
      // 尽力而为：失败不能掩盖主流程结果。
    }
  }
  return null
}

export const hasCachedCover = (filename: string, username: string, stats?: Stats) => {
  const hash = getCoverCacheHash(filename, stats)
  for (const dir of getCoverCacheCandidateDirs(username)) {
    try {
      const binStats = fs.statSync(path.join(dir, `${hash}.bin`))
      const mimeStats = fs.statSync(path.join(dir, `${hash}.mime`))
      if (binStats.isFile() && binStats.size > 0 && mimeStats.isFile() && mimeStats.size > 0) return true
    } catch {
      // 大小只是提示信息，读不到时按 0 处理。
    }
  }
  return false
}

export const writeCoverCache = (
  filename: string,
  username: string,
  data: Buffer | Uint8Array,
  mime: string,
  stats?: Stats,
) => {
  const detectedMime = detectImageMime(data)
  if (!detectedMime) return false
  const { binPath, mimePath } = getCoverCachePaths(filename, username, stats)
  fs.writeFileSync(binPath, data, { mode: 0o600 })
  fs.writeFileSync(mimePath, detectedMime || mime || 'image/jpeg', { mode: 0o600 })
  clearCoverMisses(filename, username, stats)
  return true
}

export const removeCoverCacheFiles = (filename: string, username: string, knownHash = ''): void => {
  const hashes = [...new Set([knownHash, crypto.createHash('md5').update(filename).digest('hex')].filter(Boolean))]
  for (const coverCacheDir of getCoverCacheUserDirs(username, false)) {
    for (const hash of hashes) {
      for (const suffix of ['.bin', '.mime']) {
        try {
          fs.unlinkSync(path.join(coverCacheDir, `${hash}${suffix}`))
        } catch (error: any) {
          if (error?.code !== 'ENOENT') {
            // Cover cleanup is best-effort; stale thumbnails must not block
            // deletion of the audio file and its SQLite index.
          }
        }
      }
    }
  }
}

export const downloadCoverImage = async (
  imageUrl: string,
  signal?: AbortSignal,
  redirects = 0,
): Promise<{ data: Buffer; mime: string } | null> => {
  if (signal?.aborted) return null
  if (!hasUsableRemoteCover(imageUrl) || redirects > 3) return null
  let safeUrl: SafeRemoteHttpUrl
  try {
    safeUrl = await assertSafeRemoteHttpUrl(imageUrl)
  } catch {
    return null
  }

  try {
    const resp = await fetchSafeRemote(safeUrl, {
      signal,
      method: 'GET',
      timeoutMs: 10000,
      maxBytes: 10 * 1024 * 1024,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: safeUrl.origin,
      },
    })

    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const location = resp.headers.get('location')
      if (location) {
        const nextUrl = new URL(location, safeUrl).toString()
        return await downloadCoverImage(nextUrl, signal, redirects + 1)
      }
      return null
    }

    if (!resp.ok) return null

    const data = Buffer.from(await resp.arrayBuffer())
    const mime = detectImageMime(data)
    return mime ? { data, mime } : null
  } catch {
    return null
  }
}

const setIndexCoverState = (
  filename: string,
  username: string,
  coverType: CacheItem['coverType'],
  stats?: Stats,
  location?: string,
  requestedFolder?: CacheFolder,
) => {
  const folders: CacheFolder[] = requestedFolder ? [requestedFolder] : ['cache', 'music']
  for (const folder of folders) {
    const item = indexManager.findByFilename(username, filename, folder, location)
    if (!item) continue
    const hasCover = coverType !== 'none'
    const coverCheckedMtime = stats?.mtimeMs
    const coverCheckedSize = stats?.size
    const etag = `"${getCoverCacheHash(filename, stats)}"`
    const missKey = coverMissKey(username, folder, location || getCacheLocation(), etag)
    if (coverType === 'none') setCoverMiss(missKey)
    else coverMissCache.delete(missKey)
    if (
      item.coverType === coverType &&
      item.hasCover === hasCover &&
      item.coverCheckedVersion === COVER_CHECK_VERSION &&
      item.coverCheckedMtime === coverCheckedMtime &&
      item.coverCheckedSize === coverCheckedSize
    )
      return item
    item.coverType = coverType
    item.hasCover = hasCover
    item.coverCheckedVersion = COVER_CHECK_VERSION
    if (stats) {
      item.coverCheckedMtime = coverCheckedMtime
      item.coverCheckedSize = coverCheckedSize
    }
    indexManager.update(username, item, folder, location, false, false)
    return item
  }
  return null
}

export const getCacheCover = async (
  filename: string,
  username?: string,
  requestedFolder?: CacheFolder,
  requestedLocation?: string,
) => {
  if (requestedFolder && requestedFolder !== 'cache' && requestedFolder !== 'music') return null
  if (requestedLocation && requestedLocation !== CACHE_ROOTS.DATA && requestedLocation !== CACHE_ROOTS.ROOT) return null
  const normalizedUsername = normalizeCacheUsername(username)

  const locations = requestedLocation ? [requestedLocation] : getCacheLocations()
  const roots: Array<CacheFolder> = requestedFolder ? [requestedFolder] : ['cache', 'music']

  for (const loc of locations) {
    for (const folder of roots) {
      const dir = getCacheDir(normalizedUsername, folder === 'music', loc, false)
      const filePath = resolveCacheRelativePath(dir, filename)

      if (filePath && fs.existsSync(filePath)) {
        let stats: Stats
        try {
          stats = fs.statSync(filePath)
        } catch {
          continue
        }
        const etag = `"${getCoverCacheHash(filename, stats)}"`
        try {
          const cachedCover = readCoverCache(filename, normalizedUsername, stats)
          if (cachedCover) {
            setIndexCoverState(filename, normalizedUsername, 'cached', stats, loc, folder)
            return { ...cachedCover, etag }
          }
        } catch (e) {
          console.error(`[Cache] Error reading cover cache for: ${filename}`, e)
        }
        if (hasCoverMiss(coverMissKey(normalizedUsername, folder, loc, etag))) return null

        try {
          const picData = await withCachePostProcess(undefined, 'read cover tags', async () => {
            let tagger: MusicTagger | null = null
            try {
              tagger = new (getMusicTagNative().MusicTagger)()
              await tagger.loadPath(filePath)
              const pic = selectBestPicture(tagger.pictures)
              if (pic?.data) {
                return {
                  mime: pic.mimeType || 'image/jpeg',
                  data: Buffer.from(pic.data),
                }
              }
              return null
            } finally {
              try {
                if (tagger) tagger.dispose()
              } catch {
                // 标签器销毁尽力而为，不影响已保存结果。
              }
            }
          })
          if (picData) {
            const mime = picData.mime
            const data = picData.data
            writeCoverCache(filename, normalizedUsername, data, mime, stats)
            setIndexCoverState(filename, normalizedUsername, 'embedded', stats, loc, folder)
            return { data, mime: detectImageMime(data) || mime, etag }
          }
        } catch {
          // Embedded cover is optional; fall through to remote artwork.
        }

        const item = roots
          .map(folderName => indexManager.findByFilename(normalizedUsername, filename, folderName, loc))
          .find(candidate => candidate !== undefined)
        const remoteImage = typeof item?.img === 'string' ? item.img : ''
        if (hasUsableRemoteCover(remoteImage)) {
          const remoteCover = await downloadCoverImage(remoteImage)
          if (remoteCover && writeCoverCache(filename, normalizedUsername, remoteCover.data, remoteCover.mime, stats)) {
            setIndexCoverState(filename, normalizedUsername, 'cached', stats, loc, folder)
            return { ...remoteCover, etag }
          }
        }

        setIndexCoverState(filename, normalizedUsername, 'none', stats, loc, folder)
      }
    }
  }
  return null
}
