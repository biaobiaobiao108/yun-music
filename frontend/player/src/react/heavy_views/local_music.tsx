import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { playerApi, type CacheItem } from '../api'
import { Button, Icon, Loading, Modal, SafeImage, SelectMenu, SelectionDock } from '../components'
import { useAuthStore, usePlaybackStore, usePlayerUiStore } from '../store'
import {
  songAlbum,
  songArtist,
  songDurationValue,
  songFormatValue,
  songImage,
  songSizeBytes,
  songSizeValue,
  songTitle,
  type Song,
} from '../types'
import { formatBytes, formatDuration } from '../../../../shared/src/runtime'
import { ViewFrame } from '../view_frame'
import { useCacheEvents } from '../data/use_cache_events'
import { useRealtimePoll } from '../data/use_realtime_poll'
import { LOCAL_MUSIC_PAGE_SIZE } from './parsers'

function localCacheItemKey(item: CacheItem, fallbackUsername?: string | null): string {
  return `${String(item.rawUsername || fallbackUsername || '_open')}:${String(item.location || '')}:${String(item.folder)}:${String(item.filename)}`
}

function sameCacheItems(current: CacheItem[], next: CacheItem[]): boolean {
  if (current.length !== next.length) return false
  const fields: Array<keyof CacheItem> = [
    'rawUsername',
    'location',
    'folder',
    'filename',
    'mtime',
    'size',
    'quality',
    'hasLyric',
    'hasCover',
  ]
  return current.every((item, index) => fields.every(field => item[field] === next[index]?.[field]))
}

export function LocalMusicView() {
  const userName = useAuthStore(state => state.userName)
  const [cacheItems, setCacheItems] = useState<CacheItem[]>([])
  const [cacheDataScope, setCacheDataScope] = useState<string | null>(null)
  const [cacheLoading, setCacheLoading] = useState(false)
  const [cacheError, setCacheError] = useState('')
  const [cacheErrorScope, setCacheErrorScope] = useState<string | null>(null)
  const [cacheFilter, setCacheFilter] = useState<'all' | 'cache' | 'music'>('all')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batchMode, setBatchMode] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const cacheController = useRef<AbortController | null>(null)
  const cacheUserScope = useRef(userName || '')
  const playSong = usePlaybackStore(state => state.playSong)
  const notify = usePlayerUiStore(state => state.notify)
  const loadCache = useCallback(
    async (options: { sync?: boolean; silent?: boolean; restart?: boolean } = {}) => {
      const sync = options.sync !== false
      const silent = options.silent === true
      const restart = options.restart === true
      if (silent && cacheController.current && !restart) return
      cacheController.current?.abort()
      const controller = new AbortController()
      cacheController.current = controller
      if (!silent) {
        setCacheLoading(true)
        setCacheError('')
      }
      const syncPromise = sync
        ? playerApi.cacheSync(userName || undefined, controller.signal).catch(() => undefined)
        : undefined
      let syncRefreshScheduled = false
      try {
        const result = await playerApi.cacheList(userName || undefined, controller.signal)
        if (controller.signal.aborted) return
        const nextItems = result.data ?? []
        setCacheItems(current => (sameCacheItems(current, nextItems) ? current : nextItems))
        setCacheDataScope(userName || '')
        setCacheError('')
        setCacheErrorScope(null)
        setSelected(current => {
          const available = new Set(nextItems.map(item => localCacheItemKey(item, userName)))
          const next = new Set([...current].filter(key => available.has(key)))
          if (next.size === current.size && [...current].every(key => next.has(key))) return current
          return next
        })
        if (syncPromise) {
          syncRefreshScheduled = true
          void syncPromise
            .then(async () => {
              if (controller.signal.aborted) return
              const refreshed = await playerApi.cacheList(userName || undefined, controller.signal)
              if (controller.signal.aborted) return
              const refreshedItems = refreshed.data ?? []
              setCacheItems(current => (sameCacheItems(current, refreshedItems) ? current : refreshedItems))
              setCacheDataScope(userName || '')
              setCacheError('')
              setCacheErrorScope(null)
              setSelected(current => {
                const available = new Set(refreshedItems.map(item => localCacheItemKey(item, userName)))
                const next = new Set([...current].filter(key => available.has(key)))
                if (next.size === current.size && [...current].every(key => next.has(key))) return current
                return next
              })
            })
            .catch(() => undefined)
            .finally(() => {
              if (cacheController.current === controller) cacheController.current = null
            })
        }
      } catch (error) {
        if (!controller.signal.aborted && !silent) {
          setCacheError(error instanceof Error ? error.message : '本地音乐加载失败')
          setCacheErrorScope(userName || '')
        }
      } finally {
        if (cacheController.current === controller) {
          if (syncPromise && !syncRefreshScheduled) {
            void syncPromise.finally(() => {
              if (cacheController.current === controller) cacheController.current = null
            })
          } else if (!syncPromise) {
            cacheController.current = null
          }
        }
        if (!silent) setCacheLoading(false)
      }
    },
    [userName],
  )
  useEffect(() => {
    const nextScope = userName || ''
    if (cacheUserScope.current === nextScope) return
    cacheUserScope.current = nextScope
    setCacheItems([])
    setCacheDataScope(null)
    setCacheError('')
    setCacheErrorScope(null)
    setSelected(new Set())
    setConfirmOpen(false)
  }, [userName])
  useEffect(() => {
    void loadCache({ sync: true })
    return () => cacheController.current?.abort()
  }, [loadCache])
  const eventsConnected = useCacheEvents({
    enabled: true,
    user: userName || undefined,
    onCache: () => {
      void loadCache({ sync: false, silent: true, restart: true })
    },
  })
  useRealtimePoll({
    enabled: !eventsConnected,
    intervalMs: 2500,
    refresh: () => loadCache({ sync: false, silent: true }),
  })
  const cacheFileUrl = useCallback(
    (item: CacheItem) => {
      const params = new URLSearchParams({ folder: String(item.folder || 'cache') })
      if (item.location === 'data' || item.location === 'root') params.set('location', item.location)
      const username = String(item.rawUsername || item.username || userName || '_open').trim()
      const encodedFilename = encodeURIComponent(String(item.filename))
      const isPublic = username === '_open' || username === 'open' || username === 'default'
      const target = isPublic ? encodedFilename : `${encodeURIComponent(username)}/${encodedFilename}`
      return `/api/music/cache/file/${target}?${params.toString()}`
    },
    [userName],
  )
  const cacheSong = useCallback(
    (item: CacheItem): Song => {
      const metadata = item.songInfo ?? {}
      const image = [item.img, songImage(metadata), metadata.img, metadata.pic, metadata.picUrl].find(
        value => typeof value === 'string' && value.trim(),
      ) as string | undefined
      return {
        ...metadata,
        id: item.id ?? metadata.id,
        songmid: item.songmid ?? metadata.songmid ?? metadata.id,
        name: item.name || metadata.name,
        singer: item.singer || songArtist(metadata),
        albumName: item.albumName || songAlbum(metadata),
        source: item.source || metadata.source,
        img: image,
        size: item.size ?? songSizeValue(metadata),
        quality: item.quality || metadata.quality,
        url: cacheFileUrl(item),
        cacheItem: item,
      }
    },
    [cacheFileUrl],
  )
  const visibleCacheItems = useMemo(() => {
    const needle = keyword.trim().toLocaleLowerCase()
    const currentItems = cacheDataScope === (userName || '') ? cacheItems : []
    return currentItems.filter(
      item =>
        (cacheFilter === 'all' || item.folder === cacheFilter) &&
        (!needle ||
          `${item.name} ${item.singer} ${item.albumName} ${item.filename}`.toLocaleLowerCase().includes(needle)),
    )
  }, [cacheDataScope, cacheFilter, cacheItems, keyword, userName])
  const pageCount = Math.max(1, Math.ceil(visibleCacheItems.length / LOCAL_MUSIC_PAGE_SIZE))
  const pageIndex = Math.min(page, pageCount - 1)
  const pageItems = useMemo(
    () => visibleCacheItems.slice(pageIndex * LOCAL_MUSIC_PAGE_SIZE, (pageIndex + 1) * LOCAL_MUSIC_PAGE_SIZE),
    [pageIndex, visibleCacheItems],
  )
  const hasCacheDataForCurrentUser = cacheDataScope === (userName || '')
  const cacheErrorForCurrentUser = cacheErrorScope === (userName || '') ? cacheError : ''
  const allVisibleSelected =
    visibleCacheItems.length > 0 && visibleCacheItems.every(item => selected.has(localCacheItemKey(item, userName)))
  useEffect(() => {
    setPage(0)
    setSelected(new Set())
  }, [cacheFilter, keyword])
  const toggleSelected = (item: CacheItem) =>
    setSelected(current => {
      const next = new Set(current)
      const key = localCacheItemKey(item, userName)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  useEffect(() => {
    if (!batchMode) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setBatchMode(false)
      setSelected(new Set())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [batchMode])
  const deleteSelected = async () => {
    const items = visibleCacheItems
      .filter(item => selected.has(localCacheItemKey(item, userName)))
      .map(item => ({
        filename: String(item.filename),
        folder: String(item.folder),
        location: item.location,
        user: item.rawUsername,
      }))
    if (!items.length) return
    try {
      await playerApi.cacheRemove(items, userName || undefined)
      notify(`已删除 ${items.length} 个本地文件`)
      setConfirmOpen(false)
      setSelected(new Set())
      await loadCache()
    } catch (error) {
      notify(error instanceof Error ? error.message : '删除本地文件失败')
    }
  }
  const serverSongs = useMemo(() => visibleCacheItems.map(cacheSong), [cacheSong, visibleCacheItems])
  const cacheDuration = (item: CacheItem, song: Song): string => {
    const value = item.duration ?? item.interval ?? songDurationValue(item) ?? songDurationValue(song)
    if (typeof value === 'string' && value.includes(':')) return value
    return formatDuration(value)
  }
  return (
    <ViewFrame
      title="本地音乐"
      actions={
        batchMode ? undefined : (
          <div className="react-view-header-actions react-playlist-header-actions">
            <Button
              className="react-icon-only-button"
              aria-label="多选操作"
              onClick={() => {
                setBatchMode(true)
                setSelected(new Set())
              }}
              disabled={!visibleCacheItems.length}
            >
              <Icon name="list" />
            </Button>
          </div>
        )
      }
    >
      <section className="react-toolbar-card t-bg-panel react-local-toolbar">
        <div className="react-toolbar-field">
          <span>目录</span>
          <SelectMenu
            label="本地音乐目录"
            value={cacheFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'cache', label: '缓存' },
              { value: 'music', label: '已下载' },
            ]}
            onChange={value => {
              setPage(0)
              setCacheFilter(value as typeof cacheFilter)
            }}
          />
        </div>
        <label className="react-global-search react-local-search">
          <Icon name="search" />
          <input
            value={keyword}
            onChange={event => {
              setPage(0)
              setKeyword(event.target.value)
            }}
            placeholder="搜索歌曲、歌手或文件名"
            aria-label="搜索本地音乐"
          />
        </label>
        <Button onClick={() => void loadCache({ sync: true })} disabled={cacheLoading}>
          <Icon name={cacheLoading ? 'spinner' : 'rotate'} />
          刷新
        </Button>
      </section>
      <section className="react-content-card t-bg-panel">
        <div className="react-section-heading">
          <div>
            <h2>
              服务器音乐 <small>{visibleCacheItems.length} 首</small>
            </h2>
            <p>缓存与明确下载的音乐共用现有服务器存储规则</p>
          </div>
        </div>
        {cacheErrorForCurrentUser && hasCacheDataForCurrentUser && (
          <p className="react-cache-refresh-error" role="status">
            无法刷新本地音乐：{cacheErrorForCurrentUser}
          </p>
        )}
        {!hasCacheDataForCurrentUser ? (
          cacheErrorForCurrentUser ? (
            <p className="react-error" role="alert">
              {cacheErrorForCurrentUser}
            </p>
          ) : (
            <Loading label="正在扫描本地音乐…" />
          )
        ) : visibleCacheItems.length ? (
          <div className="react-song-table react-local-song-table">
            <ul className="react-song-list">
              {pageItems.map((item, offset) => {
                const index = pageIndex * LOCAL_MUSIC_PAGE_SIZE + offset
                const song = serverSongs[index]
                const key = localCacheItemKey(item, userName)
                const album = songAlbum(song)
                const sizeBytes = songSizeBytes(item.size ?? song)
                return (
                  <li
                    className={`react-song-row react-local-cache-row ${batchMode ? 'is-selectable' : ''} ${
                      selected.has(key) ? 'is-selected' : ''
                    }`}
                    key={key}
                  >
                    <span className="react-song-index" aria-hidden="true">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <button
                      type="button"
                      className="react-song-main"
                      aria-pressed={batchMode ? selected.has(key) : undefined}
                      onClick={() => {
                        if (batchMode) {
                          toggleSelected(item)
                          return
                        }
                        void playerApi
                          .cachePlayback({
                            filename: String(item.filename),
                            folder: String(item.folder),
                            location: item.location,
                            user: item.rawUsername,
                          })
                          .catch(() => undefined)
                        playSong(song, serverSongs, index)
                      }}
                    >
                      <SafeImage src={songImage(song)} width="48" height="48" loading="lazy" alt="" />
                      <span className="react-song-text">
                        <strong>{songTitle(song)}</strong>
                        <small>{songArtist(song)}</small>
                      </span>
                    </button>
                    <span className="react-song-album">{album}</span>
                    <span className="react-song-duration">{cacheDuration(item, song)}</span>
                    <span className="react-song-size">{sizeBytes === undefined ? '—' : formatBytes(sizeBytes)}</span>
                    <span className="react-song-quality">
                      {String(item.quality || songFormatValue(song) || '未知').toUpperCase()}
                    </span>
                    <span className="react-song-actions">
                      <a
                        className="react-row-play"
                        href={cacheFileUrl(item)}
                        download={String(item.filename).split('/').pop()}
                        aria-label={`下载 ${songTitle(song)}`}
                      >
                        <Icon name="download" />
                      </a>
                    </span>
                  </li>
                )
              })}
            </ul>
            {pageCount > 1 && (
              <nav className="react-dialog-actions react-local-pagination" aria-label="本地音乐列表分页">
                <Button disabled={pageIndex === 0} onClick={() => setPage(pageIndex - 1)}>
                  上一页
                </Button>
                <span aria-live="polite">
                  第 {pageIndex + 1} / {pageCount} 页
                </span>
                <Button disabled={pageIndex + 1 >= pageCount} onClick={() => setPage(pageIndex + 1)}>
                  下一页
                </Button>
              </nav>
            )}
            {batchMode && <div className="react-selection-dock-spacer" aria-hidden="true" />}
          </div>
        ) : (
          <div className="react-empty">
            <Icon name="cloud-arrow-down" />
            <p>暂无服务器缓存或下载音乐</p>
          </div>
        )}
        {batchMode && (
          <SelectionDock
            count={selected.size}
            allSelected={allVisibleSelected}
            canSelectAll={visibleCacheItems.length > 0}
            onToggleAll={() =>
              setSelected(
                allVisibleSelected
                  ? new Set()
                  : new Set(visibleCacheItems.map(item => localCacheItemKey(item, userName))),
              )
            }
            onClose={() => {
              setBatchMode(false)
              setSelected(new Set())
            }}
          >
            <button
              type="button"
              className="react-selection-action is-danger"
              onClick={() => setConfirmOpen(true)}
              disabled={!selected.size}
            >
              <Icon name="trash" />
              <span>删除</span>
            </button>
          </SelectionDock>
        )}
        <Modal open={confirmOpen} title="删除本地音乐" onClose={() => setConfirmOpen(false)}>
          <p>确定删除选中的 {selected.size} 个服务器文件吗？该操作会同时清理关联歌词、封面与缓存索引。</p>
          <div className="react-dialog-actions">
            <Button onClick={() => setConfirmOpen(false)}>取消</Button>
            <Button variant="danger" onClick={() => void deleteSelected()}>
              确认删除
            </Button>
          </div>
        </Modal>
      </section>
    </ViewFrame>
  )
}
