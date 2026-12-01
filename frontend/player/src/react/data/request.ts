import { resolveApiError } from '../../../../shared/src/http'
import { getSessionGeneration } from '../session'

export type RequestPolicy = {
  cacheKey?: string
  cacheTtlMs?: number
  force?: boolean
}

export type RequestPriority = 'high' | 'low' | 'auto'

export type PlayerRequestInit = RequestInit &
  RequestPolicy & {
    fetcher?: typeof fetch
    /** Progressive enhancement; unsupported browsers ignore the extra option. */
    priority?: RequestPriority
  }

export class ApiRequestError extends Error {
  readonly status: number
  readonly endpoint: string
  readonly body: string

  constructor(message: string, status: number, endpoint: string, body = '') {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.endpoint = endpoint
    this.body = body
  }
}

type CacheEntry = { value: unknown; expiresAt: number }

const responseCache = new Map<string, CacheEntry>()
const MAX_CACHE_ENTRIES = 128

function pruneExpiredCache(): void {
  const now = Date.now()
  for (const [key, entry] of responseCache) {
    if (entry.expiresAt <= now) responseCache.delete(key)
  }
}
type PendingRequest = { promise: Promise<unknown>; controller: AbortController; consumers: number; settled: boolean }
const inFlight = new Map<string, PendingRequest>()

type UnauthorizedHandler = (pathname: string) => void
let unauthorizedHandler: UnauthorizedHandler | null = null

/** Registered by the auth store so an expired session can close the gate. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler
}

const requestPathname = (input: RequestInfo | URL): string => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  try {
    return new URL(raw, typeof window === 'undefined' ? 'http://localhost' : window.location.origin).pathname
  } catch {
    return raw
  }
}

function notifyUnauthorized(input: RequestInfo | URL): void {
  if (!unauthorizedHandler) return
  try {
    unauthorizedHandler(requestPathname(input))
  } catch {
    // An auth-state hook must never mask the original API error.
  }
}

import { isAbortError } from '../../../../shared/src/http'

export { isAbortError }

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

function joinPending<T>(entry: PendingRequest, signal?: AbortSignal): Promise<T> {
  entry.consumers += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    entry.consumers -= 1
    if (!entry.settled && entry.consumers <= 0) entry.controller.abort()
  }
  return withAbort(entry.promise as Promise<T>, signal).finally(release)
}

function cacheValue<T>(key: string, value: T, ttl: number): void {
  if (ttl <= 0) return
  pruneExpiredCache()
  responseCache.delete(key)
  while (responseCache.size >= MAX_CACHE_ENTRIES) {
    responseCache.delete(responseCache.keys().next().value as string)
  }
  responseCache.set(key, { value, expiresAt: Date.now() + ttl })
}

function readCached<T>(key: string): T | undefined {
  pruneExpiredCache()
  const entry = responseCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(key)
    return undefined
  }
  // Recently used entries stay at the end of the bounded LRU cache.
  responseCache.delete(key)
  responseCache.set(key, entry)
  return entry.value as T
}

/**
 * One request boundary for the React player.
 *
 * It provides the same JSON/error semantics for every API call, de-duplicates
 * concurrent reads with the same key, supports caller cancellation, and keeps
 * the cache deliberately memory-only so auth/session data never leaks into a
 * persistent browser store.
 */
export async function requestJson<T>(input: RequestInfo | URL, init: PlayerRequestInit = {}): Promise<T> {
  const { cacheKey, cacheTtlMs = 0, force = false, fetcher = fetch, priority, ...requestInit } = init
  const sessionGeneration = getSessionGeneration()
  const requestCacheKey = cacheKey ? `${cacheKey}@${getSessionGeneration()}` : undefined
  if (requestInit.signal?.aborted) throw abortError()
  const cached = !force && requestCacheKey ? readCached<T>(requestCacheKey) : undefined
  if (cached !== undefined) return cached

  if (!force && requestCacheKey) {
    const pending = inFlight.get(requestCacheKey)
    if (pending && !pending.controller.signal.aborted) return joinPending<T>(pending, requestInit.signal ?? undefined)
  }

  const requestController = requestCacheKey ? new AbortController() : null
  const request = (async () => {
    const headers = new Headers(requestInit.headers)
    if (requestInit.body && !headers.has('Content-Type') && !(requestInit.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json')
    }
    const response = await fetcher(input, {
      ...requestInit,
      credentials: requestInit.credentials ?? 'same-origin',
      headers,
      ...(priority ? { priority } : {}),
      ...(requestController ? { signal: requestController.signal } : {}),
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      if (response.status === 401 && sessionGeneration === getSessionGeneration()) notifyUnauthorized(input)
      throw new ApiRequestError(resolveApiError(response.status, body), response.status, String(input), body)
    }
    if (response.status === 204) return undefined as T
    const text = await response.text()
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ApiRequestError('服务器返回了非 JSON 响应，请检查网络或代理配置', response.status, String(input), text)
    }
  })()

  if (requestCacheKey) {
    const previousPending = inFlight.get(requestCacheKey)
    if (previousPending && !previousPending.controller.signal.aborted) {
      previousPending.controller.abort()
    }
    const pending: PendingRequest = {
      promise: request,
      controller: requestController as AbortController,
      consumers: 0,
      settled: false,
    }
    inFlight.set(requestCacheKey, pending)
    void request
      .then(
        value => {
          // Invalidated or superseded requests may finish even if fetch ignores abort.
          if (inFlight.get(requestCacheKey) === pending && !pending.controller.signal.aborted) {
            cacheValue(requestCacheKey, value, cacheTtlMs)
          }
        },
        () => undefined,
      )
      .finally(() => {
        pending.settled = true
        if (inFlight.get(requestCacheKey) === pending) inFlight.delete(requestCacheKey)
      })
    return joinPending<T>(pending, requestInit.signal ?? undefined)
  }
  return withAbort(request, requestInit.signal ?? undefined)
}

export function invalidateRequestCache(keyOrPrefix?: string): void {
  if (!keyOrPrefix) {
    responseCache.clear()
    for (const [key, pending] of inFlight) {
      inFlight.delete(key)
      pending.controller.abort()
    }
    return
  }
  for (const key of responseCache.keys()) {
    if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) responseCache.delete(key)
  }
  for (const [key, pending] of inFlight) {
    if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
      inFlight.delete(key)
      pending.controller.abort()
    }
  }
}

export function clearRequestCache(): void {
  invalidateRequestCache()
}

export function requestCacheKeys(): string[] {
  pruneExpiredCache()
  return [...responseCache.keys()]
}

export function createRequestController(): { controller: AbortController; cancel: () => void } {
  const controller = new AbortController()
  return { controller, cancel: () => controller.abort() }
}
