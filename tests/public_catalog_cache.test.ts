import { expect, test } from 'bun:test'
import {
  cachedPublicCatalog,
  clearPublicCatalogCache,
  getPublicCatalogCacheStats,
  normalizeCatalogSearchKey,
} from '@/server/services/publicCatalogCache'

test('public catalog cache reuses results without sharing mutable objects', async () => {
  let calls = 0
  const load = async () => {
    calls++
    return { list: [{ id: 'song-1' }] }
  }
  clearPublicCatalogCache()
  try {
    const first = await cachedPublicCatalog({
      policy: 'search',
      keyParts: ['search', 'cached'],
      load,
    })
    first.list[0]!.id = 'mutated'
    const second = await cachedPublicCatalog({
      policy: 'search',
      keyParts: ['search', normalizeCatalogSearchKey('  CACHED  ')],
      load,
    })

    expect(calls).toBe(1)
    expect(second.list[0]!.id).toBe('song-1')
    expect(getPublicCatalogCacheStats().search.entries).toBe(1)
  } finally {
    clearPublicCatalogCache()
  }
})

test('public catalog cache keeps case-sensitive provider IDs distinct', async () => {
  clearPublicCatalogCache()
  try {
    const loadAlbum = (id: string) =>
      cachedPublicCatalog({ policy: 'detail', keyParts: ['album', 'tx', id], load: async () => ({ id }) })
    expect(await loadAlbum('AlbumAbC')).toEqual({ id: 'AlbumAbC' })
    expect(await loadAlbum('AlbumaBc')).toEqual({ id: 'AlbumaBc' })
  } finally {
    clearPublicCatalogCache()
  }
})

test('public catalog cache coalesces concurrent misses', async () => {
  let calls = 0
  let finish!: (value: { list: string[] }) => void
  const load = () => {
    calls++
    return new Promise<{ list: string[] }>(resolve => {
      finish = resolve
    })
  }
  clearPublicCatalogCache()
  try {
    const first = cachedPublicCatalog({
      policy: 'detail',
      keyParts: ['detail', 'pending'],
      load,
    })
    const second = cachedPublicCatalog({
      policy: 'detail',
      keyParts: ['detail', 'pending'],
      load,
    })
    expect(calls).toBe(1)
    expect(getPublicCatalogCacheStats().pending.detail.entries).toBe(1)

    finish({ list: ['value'] })
    await expect(Promise.all([first, second])).resolves.toEqual([{ list: ['value'] }, { list: ['value'] }])
    expect(getPublicCatalogCacheStats().detail.entries).toBe(1)
    expect(getPublicCatalogCacheStats().pending.detail.entries).toBe(0)
  } finally {
    clearPublicCatalogCache()
  }
})

test('public catalog cache forwards caller cancellation without retaining rejected results', async () => {
  let calls = 0
  const controller = new AbortController()
  clearPublicCatalogCache()
  try {
    const pending = cachedPublicCatalog({
      policy: 'detail',
      keyParts: ['detail', 'cancel'],
      signal: controller.signal,
      load: signal => {
        calls++
        expect(signal).toBe(controller.signal)
        return new Promise<unknown>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          })
        })
      },
    })

    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(1)
    expect(getPublicCatalogCacheStats().detail.entries).toBe(0)
  } finally {
    clearPublicCatalogCache()
  }
})

test('public catalog cache skips values larger than its retained-byte budget', async () => {
  let calls = 0
  const oversized = 'x'.repeat(getPublicCatalogCacheStats().detail.maxBytes + 1)
  const load = async () => {
    calls++
    return { oversized }
  }
  clearPublicCatalogCache()
  try {
    await cachedPublicCatalog({ policy: 'detail', keyParts: ['large'], load })
    await cachedPublicCatalog({ policy: 'detail', keyParts: ['large'], load })
    expect(calls).toBe(2)
    expect(getPublicCatalogCacheStats().detail.entries).toBe(0)
  } finally {
    clearPublicCatalogCache()
  }
})
