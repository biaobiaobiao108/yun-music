import { playerApi } from './api'
import type { RequestPriority } from './data/request'
import { markPlayerPerformance, measurePlayerPerformance } from './performance'
import { getSessionGeneration } from './session'
import { songKey, type Song } from './types'

export type SongUrlResult = Awaited<ReturnType<typeof playerApi.songUrl>>

export type SourceResolverPolicy = {
  quality: string
  enableAutoSwitchSource: boolean
  priority?: RequestPriority
  refresh?: boolean
}

type CachedSongUrl = { result: SongUrlResult; expiresAt: number }
type PendingSongUrlRequest = {
  promise: Promise<SongUrlResult>
  controller: AbortController
  consumers: number
  settled: boolean
}

export type SongUrlRequest = (
  song: Song,
  quality: string,
  signal: AbortSignal,
  enableAutoSwitchSource: boolean,
  priority: RequestPriority,
) => Promise<SongUrlResult>

export type SourceResolverOptions = {
  request?: SongUrlRequest
  now?: () => number
  getSessionGeneration?: () => number
  ttlMs?: number
  maxEntries?: number
}

const DEFAULT_TTL_MS = 5 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 16

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function joinSongUrlRequest(entry: PendingSongUrlRequest, signal?: AbortSignal): Promise<SongUrlResult> {
  entry.consumers += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    entry.consumers -= 1
    if (!entry.settled && entry.consumers <= 0) entry.controller.abort()
  }
  return withAbort(entry.promise, signal).finally(release)
}

function performanceName(key: string): string {
  return `yun-music:url:${encodeURIComponent(key).slice(0, 160)}`
}

export class SourceResolver {
  private readonly request: SongUrlRequest
  private readonly now: () => number
  private readonly readSessionGeneration: () => number
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly cache = new Map<string, CachedSongUrl>()
  private readonly pending = new Map<string, PendingSongUrlRequest>()
  private generation: number

  constructor(options: SourceResolverOptions = {}) {
    this.request =
      options.request ??
      ((song, quality, signal, enableAutoSwitchSource, priority) =>
        playerApi.songUrl(song, quality, signal, enableAutoSwitchSource, priority))
    this.now = options.now ?? Date.now
    this.readSessionGeneration = options.getSessionGeneration ?? getSessionGeneration
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.generation = this.readSessionGeneration()
  }

  private ensureSessionGeneration(): void {
    const generation = this.readSessionGeneration()
    if (generation === this.generation) return
    this.generation = generation
    this.clearCache()
    for (const entry of this.pending.values()) entry.controller.abort()
    this.pending.clear()
  }

  private cacheKey(song: Song, quality: string, enableAutoSwitchSource: boolean): string {
    this.ensureSessionGeneration()
    return `${this.generation}:${songKey(song)}:${quality}:${enableAutoSwitchSource ? 'auto' : 'fixed'}`
  }

  private pruneExpired(): void {
    const now = this.now()
    for (const [key, cached] of this.cache) {
      if (cached.expiresAt <= now) this.cache.delete(key)
    }
  }

  /** Read a resolved URL without starting work; expired entries are ignored. */
  peek(
    song: Song,
    policy: Pick<SourceResolverPolicy, 'quality' | 'enableAutoSwitchSource'>,
  ): { result: SongUrlResult; expiresAt: number } | undefined {
    const key = this.cacheKey(song, policy.quality, policy.enableAutoSwitchSource)
    const cached = this.cache.get(key)
    if (!cached) return undefined
    if (cached.expiresAt <= this.now()) {
      this.cache.delete(key)
      return undefined
    }
    this.cache.delete(key)
    this.cache.set(key, cached)
    return cached
  }

  invalidate(song: Song, policy: Pick<SourceResolverPolicy, 'quality' | 'enableAutoSwitchSource'>): void {
    const key = this.cacheKey(song, policy.quality, policy.enableAutoSwitchSource)
    this.cache.delete(key)
    const pending = this.pending.get(key)
    if (!pending) return
    this.pending.delete(key)
    pending.controller.abort()
  }

  clear(): void {
    this.clearCache()
    for (const entry of this.pending.values()) entry.controller.abort()
    this.pending.clear()
  }

  private clearCache(): void {
    this.cache.clear()
  }

  resolve(song: Song, policy: SourceResolverPolicy, signal?: AbortSignal): Promise<SongUrlResult> {
    const key = this.cacheKey(song, policy.quality, policy.enableAutoSwitchSource)
    if (signal?.aborted) return Promise.reject(abortError())
    if (policy.refresh) this.cache.delete(key)

    const cached = this.cache.get(key)
    if (cached && cached.expiresAt > this.now()) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return Promise.resolve(cached.result)
    }
    if (cached) this.cache.delete(key)

    const pending = this.pending.get(key)
    if (pending && !pending.controller.signal.aborted) return joinSongUrlRequest(pending, signal)

    const traceName = performanceName(key)
    markPlayerPerformance(`${traceName}:start`)
    const controller = new AbortController()
    const entry: PendingSongUrlRequest = {
      promise: this.request(
        song,
        policy.quality,
        controller.signal,
        policy.enableAutoSwitchSource,
        policy.priority ?? 'high',
      ).then(
        result => {
          markPlayerPerformance(`${traceName}:end`)
          measurePlayerPerformance(traceName, `${traceName}:start`, `${traceName}:end`)
          // Cancelled, invalidated or superseded requests may still settle if
          // the underlying transport ignores AbortSignal. Their stale URL must
          // never refill the resolver cache.
          if (result.url && this.pending.get(key) === entry && !controller.signal.aborted) {
            this.pruneExpired()
            this.cache.delete(key)
            this.cache.set(key, { result, expiresAt: this.now() + this.ttlMs })
            while (this.cache.size > this.maxEntries) {
              const oldestKey = this.cache.keys().next().value
              if (oldestKey === undefined) break
              this.cache.delete(oldestKey)
            }
          }
          return result
        },
        error => {
          markPlayerPerformance(`${traceName}:end`)
          measurePlayerPerformance(traceName, `${traceName}:start`, `${traceName}:end`)
          throw error
        },
      ),
      controller,
      consumers: 0,
      settled: false,
    }
    entry.promise = entry.promise.finally(() => {
      entry.settled = true
      if (this.pending.get(key) === entry) this.pending.delete(key)
    })
    this.pending.set(key, entry)
    return joinSongUrlRequest(entry, signal)
  }
}

export const playbackSourceResolver = new SourceResolver()
