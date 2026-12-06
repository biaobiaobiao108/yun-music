import fs from 'fs'
import path from 'path'
import { formatPlayTime } from '../utils/common'
import { getMusicTagNative, type MusicTagger } from './musicTagNative'
import { walkCacheFilesAsync } from './cacheFileWalker'
import {
  CACHE_AUDIO_EXTENSIONS,
  detectAudioContainer,
  detectQualityFromBitrate,
  getMetadataUnsupportedMessage,
  hasUsableRemoteCover,
  hasValidEmbeddedCover,
  resolveInspectedQuality,
} from './cacheMetadata'
import { COVER_CHECK_VERSION, hasCachedCover } from './cacheCover'
import { normalizeSongIdValue } from './cacheNaming'
import { getCacheDir, normalizeCacheUsername, resolveCacheRelativePath } from './cachePaths'
import { CACHE_LIST_SYNC_TTL, cacheListSyncState, notifyCacheChanges } from './cacheEvents'
import { withCachePostProcess } from './cachePostProcess'
import { currentCacheLocation, getCacheLocations, indexManager } from './cacheIndex'
import type { CacheItem } from './cacheIndex'
import { beginDataRequest, endDataRequest } from './dataOperationLock'
import { isMissingPathError } from '@/utils/pathSecurity'

const pendingCacheIndexSyncs = new Map<string, Promise<void>>()
let cacheIndexSyncChain: Promise<void> = Promise.resolve()
export type CacheSyncStatus = {
  state: 'idle' | 'scanning' | 'done' | 'error'
  startedAt?: number
  finishedAt?: number
  scannedFiles?: number
  changedFiles?: number
  deletedFiles?: number
  error?: string
}
const cacheSyncStatus = new Map<string, CacheSyncStatus>()

export const getCacheSyncStatus = (username?: string): CacheSyncStatus => {
  const normalizedUsername = normalizeCacheUsername(username)
  return cacheSyncStatus.get(normalizedUsername) ?? { state: 'idle' }
}

const runCacheIndexSync = async (username?: string, roots: Array<'cache' | 'music'> = ['cache', 'music']) => {
  const normalizedUsername = normalizeCacheUsername(username)
  let changed = false
  let scannedFiles = 0
  let changedFiles = 0
  let deletedFiles = 0
  const reportProgress = (force = false) => {
    if (!force && scannedFiles % 250 !== 0) return
    const current = cacheSyncStatus.get(normalizedUsername)
    if (current?.state !== 'scanning') return
    cacheSyncStatus.set(normalizedUsername, {
      ...current,
      scannedFiles,
      changedFiles,
      deletedFiles,
    })
  }
  for (const location of getCacheLocations()) {
    for (const folder of roots) {
      const index = indexManager.load(normalizedUsername, folder, location)

      const existingKeysInIndex = new Set(index.keys())

      // Pre-build a filename to Item map within this folder for fast lookup
      const filenameToItemMap = new Map<string, { key: string; item: CacheItem }>()
      for (const [key, item] of index.entries()) {
        filenameToItemMap.set(item.filename, { key, item })
      }
      const dir = getCacheDir(normalizedUsername, folder === 'music', location, false)
      const lyricNamesByDirectory = new Map<string, Promise<Map<string, string>>>()
      const getLyricNames = (relativeDirectory: string) => {
        let pending = lyricNamesByDirectory.get(relativeDirectory)
        if (!pending) {
          const directoryPath = resolveCacheRelativePath(dir, relativeDirectory)
          pending = directoryPath
            ? fs.promises
                .readdir(directoryPath, { withFileTypes: true })
                .then(entries => {
                  const names = new Map<string, string>()
                  for (const entry of entries) {
                    if (
                      entry.isFile() &&
                      path.extname(entry.name).toLowerCase() === '.lrc' &&
                      !names.has(entry.name.toLowerCase())
                    ) {
                      names.set(entry.name.toLowerCase(), entry.name)
                    }
                  }
                  return names
                })
                .catch(() => new Map<string, string>())
            : Promise.resolve(new Map<string, string>())
          lyricNamesByDirectory.set(relativeDirectory, pending)
        }
        return pending
      }
      for await (const discoveredPath of walkCacheFilesAsync(dir)) {
        scannedFiles++
        reportProgress()
        const file = path.relative(dir, discoveredPath).replace(/\\/g, '/')
        if (file === 'cache_index.json' || file === 'music_index.json') continue
        const fileExtension = path.extname(file)
        const ext = fileExtension.toLowerCase()
        if (!CACHE_AUDIO_EXTENSIONS.has(ext)) continue

        const filePath = resolveCacheRelativePath(dir, file)
        if (!filePath) continue
        let stats: fs.Stats
        try {
          stats = await fs.promises.lstat(filePath)
        } catch (error) {
          // A concurrent move or delete can remove a file after the directory walk sees it.
          if (isMissingPathError(error)) continue
          throw error
        }
        if (stats.isSymbolicLink() || !stats.isFile()) continue

        // Try to find if this file is already known in index by its filename
        const existingEntry = filenameToItemMap.get(file)
        let existing = existingEntry?.item
        const oldKey = existingEntry?.key
        const originalItemId = existing?.id
        const originalItemQuality = existing?.quality
        let itemChanged = false

        let songId = existing?.id || ''
        let songName = existing?.name || ''
        let singer = existing?.singer || ''
        let source = existing?.source || ''
        let quality = existing?.quality || ''
        let albumName = existing?.albumName || ''
        let hasCover = existing?.hasCover || false

        const subPath = path.dirname(file) === '.' ? '' : path.dirname(file).replace(/\\/g, '/')
        const fileNameOnly = path.basename(file)
        const nameWithoutExt = path.basename(fileNameOnly, fileExtension)

        const segmentsShort = nameWithoutExt.split(' - ')
        if (!existing) {
          // Not found by filename, parse the persisted naming patterns.
          const segments = nameWithoutExt.split('_-_')
          if (segments.length >= 5) {
            songName = segments[0]
            singer = segments[1]
            source = segments[2]
            songId = segments[3]
            quality = segments[4]
          } else {
            // Keep existing IDs for saved songs; newly discovered files have their own path-based ID.
            songId = `local:${file}`
            if (segmentsShort.length >= 2) {
              songName = segmentsShort[0]
              singer = segmentsShort[1]
              quality = segmentsShort[2] || 'unknown'
              albumName = segmentsShort.slice(3).join(' - ')
            } else {
              source = 'unknown'
              quality = 'unknown'
            }
          }
        }

        if (!songId) continue
        let normalizedId = songId.startsWith('local:') ? songId : normalizeSongIdValue(songId, source || 'unknown')

        // Read each audio directory once per sync. This keeps legacy extension
        // casing support without synchronously rescanning it for every song.
        const parentRelativePath = path.dirname(file) === '.' ? '' : path.dirname(file).replace(/\\/g, '/')
        const expectedLyricName = `${path.basename(file, path.extname(file))}.lrc`
        const lyricName = (await getLyricNames(parentRelativePath)).get(expectedLyricName.toLowerCase())
        const lyricRelativePath = lyricName
          ? path.posix.join(parentRelativePath || '.', lyricName).replace(/^\.\//, '')
          : null
        const lyricPath = lyricRelativePath ? resolveCacheRelativePath(dir, lyricRelativePath) : null
        const companionLyric = lyricPath && lyricRelativePath ? { filename: lyricRelativePath, path: lyricPath } : null
        const lrcFile = companionLyric?.filename
        const hasLyricOnDisk = !!companionLyric
        let lyricSize = 0
        if (companionLyric) {
          try {
            const lyricStats = await fs.promises.stat(companionLyric.path)
            if (lyricStats.isFile()) lyricSize = lyricStats.size
          } catch {}
        }

        let finalQuality = quality || 'unknown'

        const needsCoverCheck =
          !existing ||
          existing.id !== normalizedId ||
          existing.coverCheckedVersion !== COVER_CHECK_VERSION ||
          existing.coverCheckedMtime !== stats.mtimeMs ||
          existing.coverCheckedSize !== stats.size ||
          existing.hasCover === undefined ||
          (existing.coverType === 'cached' && !hasCachedCover(file, normalizedUsername, stats))
        const metadataNeedsInspection =
          !!existing && (existing.metadataCheckedSize !== stats.size || existing.metadataCheckedMtime !== stats.mtimeMs)
        const audioContainer =
          existing?.audioContainer && !metadataNeedsInspection
            ? existing.audioContainer
            : detectAudioContainer(filePath)

        if (
          !existing ||
          existing.size !== stats.size ||
          existing.hasLyric !== hasLyricOnDisk ||
          existing.lyricFilename !== lrcFile ||
          existing.lyricSize !== lyricSize ||
          existing.subPath !== subPath ||
          needsCoverCheck ||
          metadataNeedsInspection
        ) {
          itemChanged = true
          if (existing) {
            existing.id = normalizedId
            existing.size = stats.size
            existing.mtime = stats.mtimeMs
            existing.hasLyric = hasLyricOnDisk
            existing.lyricFilename = lrcFile
            existing.lyricSize = lyricSize

            if (existing.subPath !== subPath) existing.subPath = subPath

            let hasEmbeddedCover = false
            if (needsCoverCheck || metadataNeedsInspection) {
              const item = existing
              await withCachePostProcess(undefined, 'index metadata scan', async () => {
                let tagger: MusicTagger | null = null
                try {
                  tagger = new (getMusicTagNative().MusicTagger)()
                  await tagger.loadPath(filePath)
                  if (needsCoverCheck) hasEmbeddedCover = hasValidEmbeddedCover(tagger.pictures)
                  if (metadataNeedsInspection) {
                    const duration = tagger.duration
                    item.interval = duration ? formatPlayTime(duration / 1000) : ''
                    item.bitrate = tagger.bitRate ?? undefined
                    item.sampleRate = tagger.sampleRate ?? undefined
                    item.bitDepth = tagger.bitDepth ?? undefined
                    if (item.source === 'unknown') {
                      item.name = tagger.title || segmentsShort[0] || nameWithoutExt
                      item.singer = tagger.artist || segmentsShort[1] || 'Unknown'
                      item.albumName = tagger.album || segmentsShort.slice(3).join(' - ')
                    }
                    const detectedQuality = detectQualityFromBitrate(item.bitrate, ext, tagger)
                    item.quality = resolveInspectedQuality(
                      item.source === 'unknown' ? undefined : item.quality,
                      detectedQuality,
                      audioContainer,
                      tagger,
                    )
                    item.hasEmbedLyric = !!(tagger.lyrics && tagger.lyrics.trim().length > 10)
                    item.metadataWritable = true
                    item.metadataError = undefined
                  }
                } catch {
                  if (metadataNeedsInspection) {
                    item.interval = ''
                    item.bitrate = undefined
                    item.sampleRate = undefined
                    item.bitDepth = undefined
                    item.hasEmbedLyric = false
                    item.metadataWritable = false
                    item.metadataError = getMetadataUnsupportedMessage(audioContainer, tagger?.tagType)
                  }
                } finally {
                  tagger?.dispose()
                }
              })
              if (metadataNeedsInspection) {
                existing.audioContainer = audioContainer
                existing.metadataCheckedMtime = stats.mtimeMs
                existing.metadataCheckedSize = stats.size
              }
            }
            if (needsCoverCheck) {
              const hasExternalCover = !hasEmbeddedCover && hasCachedCover(file, normalizedUsername, stats)
              existing.coverType = hasEmbeddedCover
                ? 'embedded'
                : hasExternalCover
                  ? 'cached'
                  : hasUsableRemoteCover(existing.img)
                    ? 'remote'
                    : 'none'
              existing.hasCover = existing.coverType !== 'none'
              existing.coverCheckedVersion = COVER_CHECK_VERSION
              existing.coverCheckedMtime = stats.mtimeMs
              existing.coverCheckedSize = stats.size
            }
            finalQuality = existing.quality
          } else {
            let interval = ''
            let bitrate: number | undefined
            let sampleRate: number | undefined
            let bitDepth: number | undefined
            let hasEmbedLyric = false
            let metadataWritable = false
            let metadataError: string | undefined
            await withCachePostProcess(undefined, 'index metadata scan', async () => {
              let tagger: MusicTagger | null = null
              try {
                tagger = new (getMusicTagNative().MusicTagger)()
                await tagger.loadPath(filePath)
                if (tagger.title && !songName) songName = tagger.title
                if (tagger.artist && !singer) singer = tagger.artist
                if (tagger.album && !albumName) albumName = tagger.album
                if (hasValidEmbeddedCover(tagger.pictures)) hasCover = true

                const dur = tagger.duration
                interval = dur ? formatPlayTime(dur / 1000) : ''
                bitrate = tagger.bitRate ?? undefined
                sampleRate = tagger.sampleRate ?? undefined
                bitDepth = tagger.bitDepth ?? undefined
                finalQuality = detectQualityFromBitrate(tagger.bitRate ?? undefined, ext, tagger)
                const lyricsInTag = tagger.lyrics
                hasEmbedLyric = !!(lyricsInTag && lyricsInTag.trim().length > 10)
                metadataWritable = true
              } catch {
                metadataError = getMetadataUnsupportedMessage(audioContainer, tagger?.tagType)
              } finally {
                try {
                  tagger?.dispose()
                } catch {}
              }
            })
            const hasExternalCover = !hasCover && hasCachedCover(file, normalizedUsername, stats)
            if (hasExternalCover) hasCover = true
            const coverType: CacheItem['coverType'] =
              hasCover && !hasExternalCover ? 'embedded' : hasExternalCover ? 'cached' : 'none'
            hasCover = coverType !== 'none'

            existing = {
              id: normalizedId,
              songmid: normalizedId,
              name: songName || nameWithoutExt || 'Unknown',
              singer: singer || 'Unknown',
              albumName: albumName || '',
              albumId: '',
              img: '',
              interval,
              source: source || 'unknown',
              quality: finalQuality as any,
              filename: file,
              folder: folder as any,
              subPath,
              mtime: stats.mtimeMs,
              size: stats.size,
              lyricFilename: lrcFile,
              lyricSize,
              ext: ext.replace('.', ''),
              hasCover,
              coverType,
              hasLyric: hasLyricOnDisk,
              hasEmbedLyric,
              audioContainer,
              metadataWritable,
              metadataError,
              metadataCheckedMtime: stats.mtimeMs,
              metadataCheckedSize: stats.size,
              coverCheckedVersion: COVER_CHECK_VERSION,
              coverCheckedMtime: stats.mtimeMs,
              coverCheckedSize: stats.size,
              bitrate,
              sampleRate,
              bitDepth,
            }
          }
        }

        let compositeKey = `${normalizedId}_${finalQuality || 'unknown'}`
        const owner = index.get(compositeKey)
        if (existing && owner && owner.filename !== file) {
          // Preserve the original row even when two files share a provider ID and quality.
          normalizedId = `local:${file}`
          compositeKey = `${normalizedId}_${finalQuality || 'unknown'}`
          existing.id = normalizedId
          if (existing.source === 'unknown') existing.songmid = normalizedId
          itemChanged = true
        }
        if (oldKey) existingKeysInIndex.delete(oldKey)

        if (oldKey && oldKey !== compositeKey) {
          index.delete(oldKey)
          index.set(compositeKey, existing!)
        } else if (!oldKey) {
          index.set(compositeKey, existing!)
        }

        // The SQLite-backed index does not persist the in-memory Map from
        // `load()`. Write each changed item explicitly so disk discovery
        // repairs lyric/cover flags in the actual database.
        if (itemChanged && existing && fs.existsSync(filePath)) {
          indexManager.update(normalizedUsername, existing, folder, location, true, false)
          if (oldKey && oldKey !== compositeKey && originalItemId && originalItemQuality) {
            indexManager.remove(normalizedUsername, originalItemId, folder, originalItemQuality, location, false)
          }
          changed = true
          changedFiles++
        }

        if (scannedFiles % 100 === 0) await new Promise(resolve => setImmediate(resolve))
      }

      for (const key of existingKeysInIndex) {
        const staleItem = index.get(key)
        if (staleItem) {
          // A download can install this key after the disk walk took its
          // snapshot. Re-read the index and keep the new row when its file is
          // already present; otherwise this stale pass can erase a fresh item.
          const latestItem = indexManager.get(
            normalizedUsername,
            staleItem.id,
            folder,
            staleItem.quality,
            true,
            location,
          )
          const latestPath = latestItem ? resolveCacheRelativePath(dir, latestItem.filename) : null
          let latestFileExists = false
          if (latestPath) {
            try {
              const latestStats = await fs.promises.stat(latestPath)
              latestFileExists = latestStats.isFile() && latestStats.size > 0
            } catch {
              latestFileExists = false
            }
          }
          if (latestItem && latestFileExists) {
            index.set(key, latestItem)
            continue
          }
          const staleId = latestItem?.id ?? staleItem.id
          const staleQuality = latestItem?.quality ?? staleItem.quality
          if (indexManager.remove(normalizedUsername, staleId, folder, staleQuality, location, false)) {
            changed = true
            deletedFiles++
          }
        }
        index.delete(key)
      }
    }

    const syncKey = `${location}:${normalizedUsername}`
    const syncState = cacheListSyncState.get(syncKey) || { lastSync: 0 }
    syncState.lastSync = Date.now()
    cacheListSyncState.set(syncKey, syncState)
  }
  reportProgress(true)
  if (changed) {
    indexManager.touchRevision(normalizedUsername)
    notifyCacheChanges(normalizedUsername)
  }
}

export const syncCacheIndex = async (username?: string, roots: Array<'cache' | 'music'> = ['cache', 'music']) => {
  const normalizedUsername = normalizeCacheUsername(username)
  const syncKey = `${normalizedUsername}:${roots.toSorted().join(',')}`
  const pending = pendingCacheIndexSyncs.get(syncKey)
  if (pending) return pending

  const startedAt = Date.now()
  cacheSyncStatus.set(normalizedUsername, { state: 'scanning', startedAt })
  const sync = cacheIndexSyncChain.then(async () => {
    if (!beginDataRequest()) {
      cacheSyncStatus.set(normalizedUsername, { state: 'idle' })
      return
    }
    try {
      await runCacheIndexSync(normalizedUsername, roots)
      cacheSyncStatus.set(normalizedUsername, {
        ...(cacheSyncStatus.get(normalizedUsername) ?? {}),
        state: 'done',
        startedAt,
        finishedAt: Date.now(),
      })
    } catch (error) {
      cacheSyncStatus.set(normalizedUsername, {
        ...(cacheSyncStatus.get(normalizedUsername) ?? {}),
        state: 'error',
        startedAt,
        finishedAt: Date.now(),
        error: error instanceof Error ? error.message : '扫描失败',
      })
      throw error
    } finally {
      endDataRequest()
    }
  })
  cacheIndexSyncChain = sync.catch(() => {})
  pendingCacheIndexSyncs.set(syncKey, sync)
  try {
    await sync
  } finally {
    if (pendingCacheIndexSyncs.get(syncKey) === sync) pendingCacheIndexSyncs.delete(syncKey)
  }
}

export const scheduleCacheIndexSync = (username?: string): Promise<void> | undefined => {
  const normalizedUsername = normalizeCacheUsername(username)
  const syncKey = `${currentCacheLocation}:${normalizedUsername}`
  const syncState = cacheListSyncState.get(syncKey) || { lastSync: 0 }
  if (syncState.pending) return syncState.pending
  if (Date.now() - syncState.lastSync <= CACHE_LIST_SYNC_TTL) return

  const pending = syncCacheIndex(normalizedUsername)
  syncState.pending = pending
  cacheListSyncState.set(syncKey, syncState)
  void pending
    .catch(error => {
      console.error(`[fileCache] background index sync failed for ${normalizedUsername}:`, error)
    })
    .finally(() => {
      if (cacheListSyncState.get(syncKey) !== syncState) return
      syncState.pending = undefined
      cacheListSyncState.set(syncKey, syncState)
    })
  return pending
}
