import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { playerApi, type CacheItem, type CachePage, type CacheSyncStatus, type LocalQueueFilter } from '../api'
import { Button, Icon, Loading, Modal, SafeImage, SelectMenu, SelectionDock } from '../components'
import { useAuthStore, usePlaybackStore, usePlayerUiStore } from '../store'
import {
  songAlbum,
  songArtist,
  songDurationValue,
  songFormatValue,
  songImage,
  songSizeBytes,
  songKey,
  songTitle,
  type Song,
} from '../types'
import { formatBytes, formatDuration } from '../../../../shared/src/runtime'
import { ViewFrame } from '../view_frame'
import { useCacheEvents } from '../data/use_cache_events'
import { useRealtimePoll } from '../data/use_realtime_poll'
import { ApiRequestError } from '../data/request'
import { LOCAL_MUSIC_PAGE_SIZE } from './parsers'
import { localCacheFileUrl, localCacheItemKey, localCacheSong } from '../local_cache'

const isCacheFilter = (value: string): value is 'all' | 'cache' | 'music' =>
  value === 'all' || value === 'cache' || value === 'music'

export function LocalMusicView() {
  const userName = useAuthStore(state => state.userName)
  const [cachePage, setCachePage] = useState<(CachePage & { filter: LocalQueueFilter }) | null>(null)
  const [cacheLoading, setCacheLoading] = useState(false)
  const [cacheScanning, setCacheScanning] = useState(false)
  const [cacheScanStatus, setCacheScanStatus] = useState<CacheSyncStatus>({ state: 'idle' })
  const [cacheError, setCacheError] = useState('')
  const [accessDenied, setAccessDenied] = useState(false)
  const [cacheFilter, setCacheFilter] = useState<'all' | 'cache' | 'music'>('all')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Map<string, CacheItem>>(() => new Map())
  const [selectAllMatching, setSelectAllMatching] = useState(false)
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())
  const [batchMode, setBatchMode] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const cacheController = useRef<AbortController | null>(null)
  const cacheUserScope = useRef(userName || '')
  const scanPollController = useRef<AbortController | null>(null)
  const initialScanTriggered = useRef(false)
  const currentRevision = useRef<number | null>(null)
  const playSong = usePlaybackStore(state => state.playSong)
  const attachRemoteQueue = usePlaybackStore(state => state.attachRemoteQueue)
  const notify = usePlayerUiStore(state => state.notify)
  const loadCache = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (silent && cacheController.current) return
      cacheController.current?.abort()
      const controller = new AbortController()
      cacheController.current = controller
      if (!silent) {
        setCacheLoading(true)
        setCacheError('')
      }

      try {
        const filter = { folder: cacheFilter, query: debouncedKeyword, sort: 'default' }
        const result = await playerApi.cachePage(
          userName || undefined,
          {
            page,
            pageSize: LOCAL_MUSIC_PAGE_SIZE,
            ...filter,
          },
          controller.signal,
        )
        if (controller.signal.aborted) return
        setCachePage({ ...result, filter: { ...filter, revision: result.revision } })
        setPage(result.page)
        setCacheError('')
        if (currentRevision.current !== null && currentRevision.current !== result.revision) {
          setSelected(new Map())
          setSelectAllMatching(false)
          setExcluded(new Set())
        }
        currentRevision.current = result.revision
      } catch (error) {
        if (!controller.signal.aborted && !silent) {
          if (error instanceof ApiRequestError && error.status === 403) setAccessDenied(true)
          setCacheError(error instanceof Error ? error.message : '本地音乐加载失败')
        }
      } finally {
        if (cacheController.current === controller) {
          cacheController.current = null
          if (!silent) setCacheLoading(false)
        }
      }
    },
    [cacheFilter, debouncedKeyword, page, userName],
  )
  useEffect(() => {
    const nextScope = userName || ''
    if (cacheUserScope.current === nextScope) return
    cacheUserScope.current = nextScope
    setCachePage(null)
    setCacheError('')
    setAccessDenied(false)
    setSelected(new Map())
    setSelectAllMatching(false)
    setExcluded(new Set())
    setConfirmOpen(false)
    setPage(0)
    setCacheScanning(false)
    setCacheScanStatus({ state: 'idle' })
    initialScanTriggered.current = false
    currentRevision.current = null
  }, [userName])
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKeyword(keyword.trim()), 250)
    return () => clearTimeout(timer)
  }, [keyword])
  useEffect(() => {
    void loadCache()
    return () => cacheController.current?.abort()
  }, [loadCache])
  useEffect(() => {
    if (!cachePage || accessDenied) return
    const controller = new AbortController()
    void playerApi
      .cacheSyncStatus(userName || undefined, controller.signal)
      .then(result => {
        if (controller.signal.aborted || !result.data) return
        setCacheScanStatus(result.data)
        if (result.data.state === 'scanning') {
          initialScanTriggered.current = true
          setCacheScanning(true)
        }
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [accessDenied, cachePage, userName])
  useEffect(() => {
    if (!cacheScanning) return
    const poll = async () => {
      scanPollController.current?.abort()
      const controller = new AbortController()
      scanPollController.current = controller
      try {
        const result = await playerApi.cacheSyncStatus(userName || undefined, controller.signal)
        if (controller.signal.aborted) return
        setCacheScanStatus(result.data ?? { state: 'idle' })
        if (!result.data || result.data.state !== 'scanning') {
          setCacheScanning(false)
          if (result.data?.state === 'done' || result.data?.state === 'error') await loadCache({ silent: true })
        }
      } catch {
        // The cache events connection remains the primary refresh path.
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 1200)
    return () => {
      clearInterval(timer)
      scanPollController.current?.abort()
    }
  }, [cacheScanning, loadCache, userName])
  const startScan = useCallback(async () => {
    setCacheScanning(true)
    setCacheScanStatus({ state: 'scanning', scannedFiles: 0 })
    try {
      await playerApi.cacheSync(userName || undefined, undefined, true)
    } catch (error) {
      setCacheScanning(false)
      notify(error instanceof Error ? error.message : '启动扫描失败')
    }
  }, [notify, userName])
  useEffect(() => {
    if (!cachePage || cachePage.total > 0 || initialScanTriggered.current) return
    initialScanTriggered.current = true
    void startScan()
  }, [cachePage, startScan])
  const eventsConnected = useCacheEvents({
    enabled: !accessDenied && cachePage !== null,
    user: userName || undefined,
    onCache: revision => {
      if (currentRevision.current !== null && revision <= currentRevision.current) return
      void loadCache({ silent: true })
    },
  })
  useRealtimePoll({
    enabled: !eventsConnected && !accessDenied && cachePage !== null,
    intervalMs: 2500,
    refresh: () => loadCache({ silent: true }),
  })
  const cacheFileUrl = useCallback((item: CacheItem) => localCacheFileUrl(item, userName), [userName])
  const cacheSong = useCallback((item: CacheItem): Song => localCacheSong(item, userName), [userName])
  const pageItems = useMemo(() => cachePage?.data ?? [], [cachePage])
  const filteredCount = cachePage?.filtered ?? 0
  const pageCount = Math.max(1, Math.ceil(filteredCount / LOCAL_MUSIC_PAGE_SIZE))
  const pageIndex = cachePage?.page ?? 0
  const selectionCount = selectAllMatching ? Math.max(0, filteredCount - excluded.size) : selected.size
  const isItemSelected = (item: CacheItem) => {
    const key = localCacheItemKey(item, userName)
    return selectAllMatching ? !excluded.has(key) : selected.has(key)
  }
  const allVisibleSelected = pageItems.length > 0 && pageItems.every(isItemSelected)
  useEffect(() => {
    setPage(0)
    setSelected(new Map())
    setSelectAllMatching(false)
    setExcluded(new Set())
  }, [cacheFilter, keyword])
  const toggleSelected = (item: CacheItem) => {
    if (selectAllMatching) {
      const key = localCacheItemKey(item, userName)
      setExcluded(current => {
        const next = new Set(current)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
      return
    }
    setSelected(current => {
      const next = new Map(current)
      const key = localCacheItemKey(item, userName)
      if (next.has(key)) next.delete(key)
      else next.set(key, item)
      return next
    })
  }
  useEffect(() => {
    if (!batchMode) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setBatchMode(false)
      setSelected(new Map())
      setSelectAllMatching(false)
      setExcluded(new Set())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [batchMode])
  const deleteSelected = async () => {
    if (selectAllMatching && cachePage) {
      try {
        const result = await playerApi.cacheRemoveFilter({
          folder: cachePage.filter.folder,
          query: cachePage.filter.query,
          exclude: [...excluded],
          revision: cachePage.revision,
        })
        const deletedCount = result.deletedCount ?? 0
        const failedCount = result.failedCount ?? 0
        notify(
          failedCount
            ? `已删除 ${deletedCount} 个文件，${failedCount} 个文件未删除`
            : `已删除 ${deletedCount} 个本地文件`,
        )
        setConfirmOpen(false)
        setSelected(new Map())
        setSelectAllMatching(false)
        setExcluded(new Set())
        await loadCache()
      } catch (error) {
        notify(error instanceof Error ? error.message : '删除本地文件失败')
      }
      return
    }
    const items = [...selected.values()].map(item => ({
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
      setSelected(new Map())
      await loadCache()
    } catch (error) {
      notify(error instanceof Error ? error.message : '删除本地文件失败')
    }
  }
  const serverSongs = useMemo(() => pageItems.map(cacheSong), [cacheSong, pageItems])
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
                setSelected(new Map())
                setSelectAllMatching(false)
                setExcluded(new Set())
              }}
              disabled={!pageItems.length}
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
              if (!isCacheFilter(value)) return
              setPage(0)
              setCacheFilter(value)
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
        <Button onClick={() => void startScan()} disabled={cacheScanning || cacheLoading}>
          <Icon name={cacheScanning ? 'spinner' : 'rotate'} />
          {cacheScanning ? `扫描 ${cacheScanStatus.scannedFiles ?? 0}` : '刷新'}
        </Button>
      </section>
      <section className="react-content-card t-bg-panel">
        <div className="react-section-heading">
          <div>
            <h2>
              服务器音乐 <small>{filteredCount} 首</small>
            </h2>
            <p>缓存与明确下载的音乐共用现有服务器存储规则</p>
          </div>
        </div>
        {cacheError && cachePage && (
          <p className="react-cache-refresh-error" role="status">
            无法刷新本地音乐：{cacheError}
          </p>
        )}
        {!cachePage ? (
          cacheError ? (
            <p className="react-error" role="alert">
              {cacheError}
            </p>
          ) : (
            <Loading label="正在加载本地音乐…" />
          )
        ) : pageItems.length ? (
          <div className="react-song-table react-local-song-table">
            <ul className="react-song-list">
              {pageItems.map((item, offset) => {
                const index = pageIndex * LOCAL_MUSIC_PAGE_SIZE + offset
                const song = serverSongs[offset]
                const key = localCacheItemKey(item, userName)
                const album = songAlbum(song)
                const sizeBytes = songSizeBytes(item.size ?? song)
                return (
                  <li
                    className={`react-song-row react-local-cache-row ${batchMode ? 'is-selectable' : ''} ${
                      isItemSelected(item) ? 'is-selected' : ''
                    }`}
                    key={key}
                  >
                    <span className="react-song-index" aria-hidden="true">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <button
                      type="button"
                      className="react-song-main"
                      aria-pressed={batchMode ? isItemSelected(item) : undefined}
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
                        playSong(song, serverSongs, offset)
                        const startedKey = songKey(song)
                        const filter = cachePage.filter
                        void playerApi
                          .localQueueSnapshot(filter)
                          .then(result => {
                            const snapshot = result.data
                            const current = usePlaybackStore.getState()
                            if (
                              !snapshot ||
                              current.queue !== serverSongs ||
                              !current.currentSong ||
                              songKey(current.currentSong) !== startedKey
                            )
                              return
                            attachRemoteQueue({
                              token: snapshot.token,
                              total: snapshot.total,
                              pageSize: snapshot.pageSize,
                              revision: snapshot.revision,
                              baseOffset: pageIndex * LOCAL_MUSIC_PAGE_SIZE,
                              filter,
                            })
                          })
                          .catch((error: unknown) => {
                            const current = usePlaybackStore.getState()
                            if (current.queue === serverSongs && !current.remoteQueue)
                              notify(error instanceof Error ? error.message : '无法创建本地播放队列')
                          })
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
                      {String(
                        item.audioContainer === 'aac' ? 'aac' : item.ext || songFormatValue(song) || '未知',
                      ).toUpperCase()}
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
            count={selectionCount}
            allSelected={selectAllMatching}
            canSelectAll={pageItems.length > 0}
            selectAllLabel={allVisibleSelected ? '全选全部' : '全选'}
            onToggleAll={() => {
              if (selectAllMatching) {
                setSelectAllMatching(false)
                setExcluded(new Set())
                setSelected(new Map())
                return
              }
              if (allVisibleSelected) {
                setSelectAllMatching(true)
                setSelected(new Map())
                setExcluded(new Set())
                return
              }
              setSelected(current => {
                const next = new Map(current)
                for (const item of pageItems) next.set(localCacheItemKey(item, userName), item)
                return next
              })
            }}
            onClose={() => {
              setBatchMode(false)
              setSelected(new Map())
              setSelectAllMatching(false)
              setExcluded(new Set())
            }}
          >
            <button
              type="button"
              className="react-selection-action is-danger"
              onClick={() => setConfirmOpen(true)}
              disabled={!selectionCount}
            >
              <Icon name="trash" />
              <span>删除</span>
            </button>
          </SelectionDock>
        )}
        <Modal open={confirmOpen} title="删除本地音乐" onClose={() => setConfirmOpen(false)}>
          <p>确定删除选中的 {selectionCount} 个服务器文件吗？该操作会同时清理关联歌词、封面与缓存索引。</p>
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
