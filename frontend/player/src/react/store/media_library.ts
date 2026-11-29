import { create } from 'zustand'
import { playerApi } from '../api'
import { invalidateRequestCache, isAbortError } from '../data/request'
import { getSessionGeneration, getSessionScope } from '../session'
import { songEntityId, songEntityName, songSource } from '../song_details'
import { songImage, type Song } from '../types'

let mediaController: AbortController | null = null
let mediaHydrationPromise: Promise<void> | null = null
let mediaRequestId = 0
const mediaToggleRequestIds: Record<'albums' | 'artists', number> = { albums: 0, artists: 0 }
const mediaMutationQueues = new Map<'albums' | 'artists', Promise<void>>()
let mediaMutationGeneration = 0

function normalizeLibraryItems(payload: unknown): Song[] {
  if (Array.isArray(payload)) return payload as Song[]
  if (!payload || typeof payload !== 'object') return []
  const record = payload as Record<string, unknown>
  for (const key of ['list', 'items', 'data', 'result', 'albums', 'artists']) {
    if (Array.isArray(record[key])) return record[key] as Song[]
  }
  return []
}

export type MediaLibraryState = {
  albums: Song[]
  artists: Song[]
  loading: boolean
  refreshing: boolean
  error: string
  loadedAt: number
  hydrate: (options?: { force?: boolean }) => Promise<void>
  toggle: (kind: 'artist' | 'album', item: Song) => Promise<boolean>
  reset: () => void
  invalidate: () => void
}

export function mediaLibraryItemKey(item: Song, kind: 'artist' | 'album'): string {
  const id =
    songEntityId(item, kind, { allowGenericId: true, allowGenericName: true }) ||
    songEntityName(item, kind, { allowGenericName: true })
  return `${songSource(item)}:${kind}:${id}`
}

function normalizeMediaItem(item: Song, kind: 'artist' | 'album'): Song {
  const id = songEntityId(item, kind, { allowGenericId: true, allowGenericName: true })
  const name = songEntityName(item, kind, { allowGenericName: true })
  const source = songSource(item)
  const image = songImage(item)
  if (kind === 'artist') return { ...item, id: id || item.id, source, name, singer: name, picUrl: image ?? item.picUrl }
  return { ...item, id: id || item.id, source, name, albumName: name, picUrl: image ?? item.picUrl }
}

export const useMediaLibraryStore = create<MediaLibraryState>((set, get) => ({
  albums: [],
  artists: [],
  loading: false,
  refreshing: false,
  error: '',
  loadedAt: 0,
  hydrate: (options = {}) => {
    if (mediaHydrationPromise) return mediaHydrationPromise
    const hadController = Boolean(mediaController)
    mediaController?.abort()
    const controller = new AbortController()
    mediaController = controller
    const requestId = ++mediaRequestId
    const force = options.force ?? hadController
    const hasLoadedData = get().loadedAt > 0
    set({ loading: !hasLoadedData, refreshing: hasLoadedData, error: '' })
    let promise!: Promise<void>
    // eslint-disable-next-line prefer-const -- finally 回调需要比较 Promise 自身
    promise = (async () => {
      try {
        const [albums, artists] = await Promise.all([
          playerApi.libraryAlbums(controller.signal, { cacheKey: 'media-library:albums', cacheTtlMs: 60_000, force }),
          playerApi.libraryArtists(controller.signal, { cacheKey: 'media-library:artists', cacheTtlMs: 60_000, force }),
        ])
        if (!controller.signal.aborted && requestId === mediaRequestId)
          set({ albums: normalizeLibraryItems(albums), artists: normalizeLibraryItems(artists), loadedAt: Date.now() })
      } catch (error) {
        if (!controller.signal.aborted && requestId === mediaRequestId && get().loadedAt === 0 && !isAbortError(error))
          set({ error: error instanceof Error ? error.message : '媒体库加载失败' })
      } finally {
        if (mediaController === controller) {
          mediaController = null
          set({ loading: false, refreshing: false })
        }
        if (mediaHydrationPromise === promise) mediaHydrationPromise = null
      }
    })()
    mediaHydrationPromise = promise
    return promise
  },
  toggle: (kind, item) => {
    const key = kind === 'artist' ? 'artists' : 'albums'
    const sessionScope = getSessionScope()
    const sessionGeneration = getSessionGeneration()
    const mutationGeneration = mediaMutationGeneration
    const isCurrent = () =>
      sessionScope === getSessionScope() &&
      sessionGeneration === getSessionGeneration() &&
      mutationGeneration === mediaMutationGeneration
    // Serialize the read/modify/write operation, including optimistic state,
    // so a failed save is rolled back before the next snapshot is constructed.
    const run = async () => {
      if (!isCurrent()) throw new Error('登录账户已变化，请重新操作')
      if (get().loadedAt === 0) {
        await get().hydrate({ force: true })
        if (!isCurrent()) throw new Error('登录账户已变化，请重新操作')
        if (get().loadedAt === 0) throw new Error(get().error || '媒体库尚未加载完成，请稍后重试')
      }
      mediaRequestId += 1
      mediaController?.abort()
      mediaController = null
      const requestId = ++mediaToggleRequestIds[key]
      const current = get()[key]
      const itemKey = mediaLibraryItemKey(item, kind)
      const exists = current.some(candidate => mediaLibraryItemKey(candidate, kind) === itemKey)
      const next = exists
        ? current.filter(candidate => mediaLibraryItemKey(candidate, kind) !== itemKey)
        : [...current, normalizeMediaItem(item, kind)]
      set({ [key]: next, loading: false, refreshing: false } as Pick<
        MediaLibraryState,
        typeof key | 'loading' | 'refreshing'
      >)
      try {
        invalidateRequestCache('media-library:')
        if (kind === 'artist') await playerApi.saveLibraryArtists(next)
        else await playerApi.saveLibraryAlbums(next)
        if (isCurrent() && requestId === mediaToggleRequestIds[key]) set({ loadedAt: Date.now(), error: '' })
        return !exists
      } catch (error) {
        if (isCurrent() && requestId === mediaToggleRequestIds[key] && get()[key] === next) {
          set({ [key]: current, error: error instanceof Error ? error.message : '媒体库操作失败' } as Pick<
            MediaLibraryState,
            typeof key | 'error'
          >)
        }
        throw error
      }
    }
    const operation = (mediaMutationQueues.get(key) ?? Promise.resolve()).then(run)
    const settled = operation.then(
      () => undefined,
      () => undefined,
    )
    mediaMutationQueues.set(key, settled)
    void settled.then(() => {
      if (mediaMutationQueues.get(key) === settled) mediaMutationQueues.delete(key)
    })
    return operation
  },
  reset: () => {
    mediaMutationGeneration += 1
    mediaMutationQueues.clear()
    mediaRequestId += 1
    mediaToggleRequestIds.albums += 1
    mediaToggleRequestIds.artists += 1
    mediaController?.abort()
    mediaController = null
    mediaHydrationPromise = null
    invalidateRequestCache('media-library:')
    set({ albums: [], artists: [], loading: false, refreshing: false, error: '', loadedAt: 0 })
  },
  invalidate: () => {
    mediaRequestId += 1
    mediaController?.abort()
    mediaController = null
    mediaHydrationPromise = null
    invalidateRequestCache('media-library:')
    set({ loadedAt: 0 })
  },
}))

export function normalizeMediaLibraryItems(payload: unknown): Song[] {
  return normalizeLibraryItems(payload)
}
