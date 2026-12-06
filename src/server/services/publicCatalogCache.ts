import { NativeLruCache } from '@/utils/nativeLru'
import { memoryCacheBudgets } from '../resourceBudget'

export type PublicCatalogCachePolicy = 'search' | 'detail' | 'discovery'

type PendingCatalogValue = {
  promise: Promise<unknown>
}

type PublicCatalogRequest<T> = {
  policy: PublicCatalogCachePolicy
  keyParts: readonly unknown[]
  signal?: AbortSignal
  load: (signal: AbortSignal) => Promise<T>
}

const POLICY_CONFIG = {
  search: { ttl: 30_000, budgetShare: 0.4 },
  detail: { ttl: 60_000, budgetShare: 0.4 },
  discovery: { ttl: 5 * 60_000, budgetShare: 0.2 },
} as const

const cacheFor = (policy: PublicCatalogCachePolicy) =>
  new NativeLruCache<string, unknown>({
    max: 512,
    ttl: POLICY_CONFIG[policy].ttl,
    maxBytes: Math.max(1, Math.floor(memoryCacheBudgets.catalog * POLICY_CONFIG[policy].budgetShare)),
  })

const resultCaches = {
  search: cacheFor('search'),
  detail: cacheFor('detail'),
  discovery: cacheFor('discovery'),
}

const pendingCaches = {
  search: new NativeLruCache<string, PendingCatalogValue>({
    max: 256,
    ttl: POLICY_CONFIG.search.ttl,
    maxBytes: Math.max(1, Math.floor(memoryCacheBudgets.catalog / 64)),
    sizeCalculation: () => 128,
  }),
  detail: new NativeLruCache<string, PendingCatalogValue>({
    max: 256,
    ttl: POLICY_CONFIG.detail.ttl,
    maxBytes: Math.max(1, Math.floor(memoryCacheBudgets.catalog / 64)),
    sizeCalculation: () => 128,
  }),
  discovery: new NativeLruCache<string, PendingCatalogValue>({
    max: 128,
    ttl: POLICY_CONFIG.discovery.ttl,
    maxBytes: Math.max(1, Math.floor(memoryCacheBudgets.catalog / 128)),
    sizeCalculation: () => 128,
  }),
}

const normalizeKeyPart = (value: unknown): unknown => {
  if (typeof value === 'string') return value.trim().replace(/\s+/g, ' ').toLowerCase()
  if (Array.isArray(value)) return value.map(normalizeKeyPart)
  return value
}

const cacheKey = (policy: PublicCatalogCachePolicy, keyParts: readonly unknown[]): string =>
  `v1\0${policy}\0${JSON.stringify(keyParts.map(normalizeKeyPart))}`

/**
 * Short-lived shared cache for public source metadata. Non-cancellable
 * concurrent misses are coalesced before they reach an upstream adapter.
 */
export const cachedPublicCatalog = async <T>(request: PublicCatalogRequest<T>): Promise<T> => {
  const key = cacheKey(request.policy, request.keyParts)
  const resultCache = resultCaches[request.policy]
  const cached = resultCache.get(key)
  if (cached !== undefined) return structuredClone(cached) as T

  // Callers with their own AbortSignal must see that exact signal in the
  // upstream adapter. Sharing that request would let one cancelled tab cancel
  // another tab's search, so only non-cancellable loads are coalesced.
  if (request.signal) {
    const value = await request.load(request.signal)
    const snapshot = structuredClone(value)
    resultCache.set(key, snapshot)
    return structuredClone(snapshot) as T
  }

  const pendingCache = pendingCaches[request.policy]
  const existing = pendingCache.get(key)
  if (existing) {
    return structuredClone(await existing.promise) as T
  }

  const controller = new AbortController()
  const trackedPromise: Promise<unknown> = request
    .load(controller.signal)
    .then(value => {
      const snapshot = structuredClone(value)
      if (pendingCache.get(key)?.promise === trackedPromise) resultCache.set(key, snapshot)
      return snapshot
    })
    .finally(() => {
      if (pendingCache.get(key)?.promise === trackedPromise) pendingCache.delete(key)
    })

  const pending: PendingCatalogValue = { promise: trackedPromise }
  pendingCache.set(key, pending)
  return structuredClone(await trackedPromise) as T
}

export const getPublicCatalogCacheStats = () => ({
  search: resultCaches.search.getStats(),
  detail: resultCaches.detail.getStats(),
  discovery: resultCaches.discovery.getStats(),
  pending: {
    search: pendingCaches.search.getStats(),
    detail: pendingCaches.detail.getStats(),
    discovery: pendingCaches.discovery.getStats(),
  },
})

export const clearPublicCatalogCache = (): void => {
  for (const cache of Object.values(resultCaches)) cache.clear()
  for (const cache of Object.values(pendingCaches)) cache.clear()
}
