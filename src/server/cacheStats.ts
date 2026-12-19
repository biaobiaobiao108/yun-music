import { getConfig, getDataPath } from '@/runtime/appContext'
import fs from 'fs'
import path from 'path'
import { CACHE_ROOTS, getCacheLocations, indexManager } from './cacheIndex'
import type { CacheStatsSummary } from './cacheIndex'
import { scheduleCacheIndexSync } from './cacheIndexSync'
import { getCacheDir, getRootPath, normalizeCacheUsername } from './cachePaths'
import { CACHE_AUDIO_EXTENSIONS } from './cacheMetadata'

const scanCacheStats = (username?: string): CacheStatsSummary => {
  const roots = ['cache', 'music']
  const result: any = {
    cache: { totalSize: 0, fileCount: 0 },
    music: { totalSize: 0, fileCount: 0 },
    totalSize: 0,
    fileCount: 0,
  }
  const normalizedUsername = normalizeCacheUsername(username)
  const extensions = CACHE_SIZE_EXTENSIONS
  const seenPaths = new Set<string>()
  for (const location of getCacheLocations()) {
    for (const folder of roots) {
      const dir = getCacheDir(normalizedUsername, folder === 'music', location, false)
      if (!fs.existsSync(dir)) continue
      const files = getCacheFilesRecursively(dir)
      for (const filePath of files) {
        const resolvedPath = path.resolve(filePath)
        if (seenPaths.has(resolvedPath)) continue
        seenPaths.add(resolvedPath)
        const ext = path.extname(filePath).toLowerCase()
        if (extensions.has(ext)) {
          try {
            const stats = fs.statSync(filePath)
            result[folder].totalSize += stats.size
            result.totalSize += stats.size
            if (ext !== '.lrc') {
              result[folder].fileCount++
              result.fileCount++
            }
          } catch (e) {
            // 尽力而为：失败不能掩盖主流程结果。
          }
        }
      }
    }
  }
  return result
}

let lastGlobalStats: CacheStatsSummary | null = null
let lastGlobalStatsTime = 0
const GLOBAL_STATS_TTL = 10 * 1000

export const invalidateGlobalCacheStats = () => {
  lastGlobalStatsTime = 0
}

const scanGlobalCacheStats = (): CacheStatsSummary => {
  const now = Date.now()
  if (lastGlobalStats && now - lastGlobalStatsTime < GLOBAL_STATS_TTL) {
    return lastGlobalStats
  }

  const roots: Array<'cache' | 'music'> = ['cache', 'music']
  const result = {
    cache: { totalSize: 0, fileCount: 0 },
    music: { totalSize: 0, fileCount: 0 },
    totalSize: 0,
    fileCount: 0,
  }
  const extensions = CACHE_SIZE_EXTENSIONS
  const seenPaths = new Set<string>()

  for (const location of getCacheLocations()) {
    for (const folder of roots) {
      let baseDir: string
      if (location === CACHE_ROOTS.DATA) {
        const dataPath = getDataPath() || process.env.DATA_PATH || path.join(process.cwd(), 'data')
        baseDir = path.join(dataPath, folder)
      } else {
        baseDir = path.join(getRootPath(), folder)
      }
      if (!fs.existsSync(baseDir)) continue

      let userEntries: fs.Dirent[]
      try {
        userEntries = fs.readdirSync(baseDir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const userEntry of userEntries) {
        if (userEntry.isSymbolicLink()) continue
        const userPath = path.join(baseDir, userEntry.name)
        if (userEntry.isDirectory()) {
          const files = getCacheFilesRecursively(userPath)
          for (const filePath of files) {
            const resolved = path.resolve(filePath)
            if (seenPaths.has(resolved)) continue
            seenPaths.add(resolved)

            const ext = path.extname(filePath).toLowerCase()
            if (extensions.has(ext)) {
              try {
                const stats = fs.statSync(filePath)
                result[folder].totalSize += stats.size
                result.totalSize += stats.size
                if (ext !== '.lrc') {
                  result[folder].fileCount++
                  result.fileCount++
                }
              } catch {
                // 尽力而为：失败不能掩盖主流程结果。
              }
            }
          }
        } else if (userEntry.isFile()) {
          const resolved = path.resolve(userPath)
          if (seenPaths.has(resolved)) continue
          seenPaths.add(resolved)
          const ext = path.extname(userPath).toLowerCase()
          if (extensions.has(ext)) {
            try {
              const stats = fs.statSync(userPath)
              result[folder].totalSize += stats.size
              result.totalSize += stats.size
              if (ext !== '.lrc') {
                result[folder].fileCount++
                result.fileCount++
              }
            } catch {
              // 尽力而为：失败不能掩盖主流程结果。
            }
          }
        }
      }
    }
  }

  lastGlobalStats = result
  lastGlobalStatsTime = now
  return result
}

/**
 * Read user cache statistics from both physical roots. The index is scoped to
 * one location and can lag behind files created before indexing, so limits
 * must include an on-disk scan rather than trust a partial SQLite aggregate.
 */
export const getCacheStats = (username?: string): CacheStatsSummary => {
  const normalizedUsername = normalizeCacheUsername(username)
  scheduleCacheIndexSync(normalizedUsername)
  // The index is location scoped and may be partially populated while old
  // files remain in the other storage root. Count physical files from both
  // roots so cache limits cannot be bypassed by a partial/stale index.
  return scanCacheStats(normalizedUsername)
}

export const getGlobalCacheStats = (): CacheStatsSummary => {
  const now = Date.now()
  if (lastGlobalStats && now - lastGlobalStatsTime < GLOBAL_STATS_TTL) return lastGlobalStats

  const configuredUsers = getConfig().users || []
  scheduleCacheIndexSync('_open')
  for (const user of configuredUsers) {
    if (user?.name) scheduleCacheIndexSync(user.name)
  }

  const result = scanGlobalCacheStats()
  lastGlobalStats = result
  lastGlobalStatsTime = now
  return result
}

export const CACHE_SIZE_EXTENSIONS = new Set([...CACHE_AUDIO_EXTENSIONS, '.lrc'])

/** Display-only stats come from indexed file sizes; quota checks use the exact scan. */
export const getCachedCacheStats = (username?: string): CacheStatsSummary => {
  const normalizedUsername = normalizeCacheUsername(username)
  return indexManager.getStats(normalizedUsername).stats
}

/** Display-only global stats; the SQLite aggregate avoids a cold disk scan. */
export const getCachedGlobalCacheStats = (): CacheStatsSummary => {
  return indexManager.getStats().stats
}

export const getCacheFilesRecursively = (root: string): string[] => {
  const files: string[] = []
  const visit = (dir: string) => {
    if (!fs.existsSync(dir)) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const filePath = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(filePath)
      else if (entry.isFile()) files.push(filePath)
    }
  }
  visit(root)
  return files
}
