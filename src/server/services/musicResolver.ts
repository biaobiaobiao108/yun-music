import { isRetiredOnlineSource, UnsupportedSourceError } from '@/common/musicSources'
import { getBuiltinSource } from '@/modules/utils/musicSdk'
import { isSourceSupported, callUserApiGetMusicUrl } from '../userApi'
import { getDownloadQualityCandidates } from '../downloadQuality'
import * as fileCache from '../fileCache'
import { NativeLruCache } from '@/utils/nativeLru'
import { memoryCacheBudgets } from '../resourceBudget'

export interface ServerSongResolveResult {
  url: string
  quality: string
  songInfo: any
  requestedSource?: string
  downloadSource?: string
  sourceName?: string
}

import { normalizeSongInfo } from './songInfo'

export { normalizeSongInfo }

const AUTO_SOURCE_ORDER = ['wy', 'tx'] as const
const SOURCE_MATCH_CACHE_TTL = 60_000
const sourceMatchCache = new NativeLruCache<string, any[]>({
  max: 512,
  ttl: SOURCE_MATCH_CACHE_TTL,
  maxBytes: memoryCacheBudgets.sourceMatch - Math.floor(memoryCacheBudgets.sourceMatch / 32),
})
interface PendingSourceMatch {
  promise: Promise<any[]>
  controller: AbortController
  waiters: number
}
const sourceMatchPending = new NativeLruCache<string, PendingSourceMatch>({
  max: 512,
  ttl: SOURCE_MATCH_CACHE_TTL,
  maxBytes: Math.floor(memoryCacheBudgets.sourceMatch / 32),
  sizeCalculation: () => 128,
})

const createAbortError = () => new DOMException('Aborted', 'AbortError')

const awaitAbortable = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise
  if (signal.aborted) throw createAbortError()
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export const getSourceMatchCacheStats = () => ({
  results: sourceMatchCache.getStats(),
  pending: sourceMatchPending.getStats(),
})

export const clearServerSourceMatchCache = (username?: string) => {
  if (!username) {
    sourceMatchCache.clear()
    sourceMatchPending.clear()
    return
  }
  for (const key of sourceMatchCache.keys()) {
    if (key.startsWith(`${username}:`)) sourceMatchCache.delete(key)
  }
  for (const key of sourceMatchPending.keys()) {
    if (key.startsWith(`${username}:`)) sourceMatchPending.delete(key)
  }
}

export const normalizeSongMatchText = (value: unknown) =>
  String(value || '')
    .toLowerCase()
    .replace(/[[（(].*?[）)\]]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '')

export const normalizeSongNameText = (value: unknown) =>
  String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')

export const splitSingerNames = (value: unknown) =>
  String(value || '')
    .toLowerCase()
    .split(/[、，,&；;|/+]/)
    .map(normalizeSongMatchText)
    .filter(Boolean)

export const isSingerMatch = (candidateSinger: unknown, targetSinger: unknown) => {
  const candidateText = normalizeSongMatchText(candidateSinger)
  const targetText = normalizeSongMatchText(targetSinger)
  if (!targetText) return true
  if (!candidateText) return false
  if (candidateText.includes(targetText) || targetText.includes(candidateText)) return true

  const candidateParts = splitSingerNames(candidateSinger)
  const targetParts = splitSingerNames(targetSinger)
  return candidateParts.some(candidatePart =>
    targetParts.some(targetPart => candidatePart.includes(targetPart) || targetPart.includes(candidatePart)),
  )
}

export const getSongDurationSeconds = (value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 10000 ? Math.round(value / 1000) : Math.round(value)
  }

  const text = String(value || '').trim()
  if (!text) return 0
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const parsed = Number(text)
    return parsed > 10000 ? Math.round(parsed / 1000) : Math.round(parsed)
  }

  const parts = text.split(':').map(Number)
  if (parts.some(part => !Number.isFinite(part))) return 0
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1])
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2])
  return 0
}

export const getSongMatchScore = (candidate: any, target: any) => {
  const candidateName = normalizeSongNameText(candidate?.name)
  const targetName = normalizeSongNameText(target?.name)
  if (!candidateName || !targetName) return -1
  if (!candidateName.includes(targetName) && !targetName.includes(candidateName)) return -1
  if (!isSingerMatch(candidate?.singer, target?.singer)) return -1

  const candidateDuration = getSongDurationSeconds(candidate?.interval)
  const targetDuration = getSongDurationSeconds(target?.interval)
  let durationScore = 0
  if (candidateDuration > 0 && targetDuration > 0) {
    const durationDiff = Math.abs(candidateDuration - targetDuration)
    if (durationDiff > 8) return -1
    durationScore = 8 - durationDiff
  }

  const nameScore = candidateName === targetName ? 20 : 10
  const candidateAlbum = normalizeSongMatchText(candidate?.albumName)
  const targetAlbum = normalizeSongMatchText(target?.albumName)
  const albumScore = candidateAlbum && targetAlbum && candidateAlbum === targetAlbum ? 3 : 0
  return nameScore + durationScore + albumScore
}

export const findServerSourceMatches = async (songInfo: any, username: string, signal?: AbortSignal) => {
  if (signal?.aborted) throw createAbortError()
  if (!songInfo?.name || !songInfo?.singer) return []

  // Search uses the original title/singer and ranking also considers the album.
  // Keep those inputs in the key so a cached ordering cannot leak across
  // versions, albums, or distinct source queries that normalize alike.
  const cacheKey = `${username}:${JSON.stringify([
    songInfo.source,
    String(songInfo.name),
    String(songInfo.singer),
    getSongDurationSeconds(songInfo.interval),
    String(songInfo.albumName || ''),
  ])}`
  const cached = sourceMatchCache.get(cacheKey)
  if (cached) return cached
  const existingPending = sourceMatchPending.get(cacheKey)
  if (existingPending) {
    existingPending.waiters++
    try {
      return await awaitAbortable(existingPending.promise, signal)
    } finally {
      existingPending.waiters--
      if (signal?.aborted && existingPending.waiters <= 0 && sourceMatchPending.get(cacheKey) === existingPending) {
        sourceMatchPending.delete(cacheKey)
        existingPending.controller.abort()
      }
    }
  }

  const searchSources = AUTO_SOURCE_ORDER.filter(
    source =>
      source !== songInfo.source &&
      isSourceSupported(source, username) &&
      getBuiltinSource(source)?.musicSearch?.search,
  )
  const query = `${songInfo.name} ${songInfo.singer}`
  const controller = new AbortController()
  const promise = Promise.all(
    searchSources.map(async source => {
      try {
        const sourceApi = getBuiltinSource(source)
        if (!sourceApi?.musicSearch?.search) return []
        const searchData = await sourceApi.musicSearch.search(query, 1, 20, controller.signal)
        const list = Array.isArray(searchData?.list) ? searchData.list : []
        return list.map((item: any) => ({ ...item, source }))
      } catch (err: any) {
        if (controller.signal.aborted) throw err
        console.warn(`[ServerAutoSource] Search failed for ${source}: ${err?.message || err}`)
        return []
      }
    }),
  ).then(resultGroups =>
    resultGroups
      .flat()
      .map(candidate => ({ candidate, score: getSongMatchScore(candidate, songInfo) }))
      .filter(item => item.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map(item => item.candidate),
  )
  const trackedPromise = promise
    .then(result => {
      // Invalidated or evicted searches may finish, but cannot refill the cache.
      if (sourceMatchPending.get(cacheKey)?.promise === trackedPromise) sourceMatchCache.set(cacheKey, result)
      return result
    })
    .finally(() => {
      if (sourceMatchPending.get(cacheKey)?.promise === trackedPromise) sourceMatchPending.delete(cacheKey)
    })

  const pending: PendingSourceMatch = { promise: trackedPromise, controller, waiters: 1 }
  sourceMatchPending.set(cacheKey, pending)
  try {
    return await awaitAbortable(trackedPromise, signal)
  } finally {
    pending.waiters--
    if (signal?.aborted && pending.waiters <= 0 && sourceMatchPending.get(cacheKey) === pending) {
      sourceMatchPending.delete(cacheKey)
      controller.abort()
    }
  }
}

/**
 * 服务端全能音乐解析：支持自定义源解析、官方源降级、音质阶梯降级与跨源搜索补全
 */
export const resolveServerSong = async (
  rawSongInfo: any,
  requestedQuality: string,
  username: string,
  allowQualityFallback: boolean,
  signal?: AbortSignal,
): Promise<ServerSongResolveResult> => {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const originalSong = normalizeSongInfo({ ...rawSongInfo })
  if (!originalSong?.source) throw new Error('Missing song source')
  if (isRetiredOnlineSource(originalSong.source)) {
    throw new UnsupportedSourceError(originalSong.source)
  }

  const qualities = allowQualityFallback ? getDownloadQualityCandidates(requestedQuality) : [requestedQuality]
  const errors: string[] = []

  const tryCandidates = async (quality: string, rawCandidates: any[]) => {
    for (const rawCandidate of rawCandidates) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const candidate = normalizeSongInfo({ ...rawCandidate })
      const source = candidate?.source
      if (!source || !isSourceSupported(source, username)) continue

      try {
        const result = await callUserApiGetMusicUrl(source, candidate, quality, username, undefined, true, signal)
        if (!result?.url) throw new Error('audio source returned no URL')
        return {
          url: result.url,
          quality: result.type || quality,
          songInfo: candidate,
          requestedSource: originalSong.source,
          downloadSource: fileCache.detectDownloadSource(result.url, source),
          sourceName: result.sourceName,
        }
      } catch (err: any) {
        if (signal?.aborted || err?.name === 'AbortError') throw err
        errors.push(`${source}/${quality}: ${err?.message || 'resolve failed'}`)
      }
    }
    return null
  }

  const originalResult = await tryCandidates(requestedQuality, [originalSong])
  if (originalResult) return originalResult

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const matches = await findServerSourceMatches(originalSong, username, signal)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const switchedResult = await tryCandidates(requestedQuality, matches)
  if (switchedResult) return switchedResult

  for (const quality of qualities.slice(1)) {
    const fallbackResult = await tryCandidates(quality, [originalSong, ...matches])
    if (fallbackResult) return fallbackResult
  }

  throw new Error(`No downloadable source found (${errors.join('; ')})`)
}
