import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CacheTask } from './api'
import { formatBytes } from '../../../shared/src/runtime'
import { Drawer, DrawerState, Icon, SafeImage } from './components'
import { useCacheStore, usePlayerUiStore } from './store'
import { songArtist, songImage, songTitle } from './types'
import { useRealtimePoll } from './data/use_realtime_poll'
import { useCacheEvents } from './data/use_cache_events'

function cacheTaskText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function cacheTaskName(task: CacheTask): string {
  const songInfo = task.songInfo
  const infoName = songInfo ? songTitle(songInfo) : ''
  return (
    cacheTaskText(task.name) || (infoName !== '未知歌曲' ? infoName : '') || cacheTaskText(task.songKey) || '下载任务'
  )
}

function cacheTaskArtist(task: CacheTask): string {
  const artist = task.songInfo ? songArtist(task.songInfo) : ''
  return artist === '未知歌手' ? '' : artist
}

function cacheTaskStatus(status: unknown): string {
  const labels: Record<string, string> = {
    waiting: '等待中',
    downloading: '下载中',
    tagging: '整理中',
    paused: '已暂停',
    finished: '已完成',
    exists: '已完成',
    error: '失败',
  }
  const value = cacheTaskText(status)
  return labels[value] || value || '等待中'
}

function cacheTaskProgress(task: CacheTask): number | null {
  const value = Number(task.progress)
  if (!Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, Math.round(value)))
}

const CACHE_TASK_ROW_HEIGHT = 72
const CACHE_TASK_VIRTUAL_THRESHOLD = 180

export function CacheDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const tasks = useCacheStore(state => state.tasks)
  const stats = useCacheStore(state => state.stats)
  const loading = useCacheStore(state => state.loading)
  const error = useCacheStore(state => state.error)
  const loadedAt = useCacheStore(state => state.loadedAt)
  const pendingTaskActions = useCacheStore(state => state.pendingTaskActions)
  const pendingBatchAction = useCacheStore(state => state.pendingBatchAction)
  const load = useCacheStore(state => state.load)
  const applyQueue = useCacheStore(state => state.applyQueue)
  const pauseTask = useCacheStore(state => state.pauseTask)
  const resumeTask = useCacheStore(state => state.resumeTask)
  const pauseAll = useCacheStore(state => state.pauseAll)
  const resumeAll = useCacheStore(state => state.resumeAll)
  const remove = useCacheStore(state => state.remove)
  const removeCompleted = useCacheStore(state => state.removeCompleted)
  const taskListRef = useRef<HTMLUListElement>(null)
  const [taskWindow, setTaskWindow] = useState({
    scrollTop: 0,
    viewportHeight: 0,
    rowHeight: CACHE_TASK_ROW_HEIGHT,
  })
  const notify = usePlayerUiStore(state => state.notify)
  const setTab = usePlayerUiStore(state => state.setTab)
  const eventsConnected = useCacheEvents({
    enabled: open,
    onQueue: applyQueue,
    onCache: () => {
      void load({ force: true })
    },
  })
  useLayoutEffect(() => {
    const list = taskListRef.current
    if (!list) return
    let frame = 0
    const measure = () => {
      setTaskWindow(current => {
        const rowHeightValue = getComputedStyle(list).getPropertyValue('--react-cache-task-row-height').trim()
        const parsedRowHeight = Number.parseFloat(rowHeightValue)
        const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
        const rowHeight =
          rowHeightValue.endsWith('rem') && Number.isFinite(rootFontSize) && rootFontSize > 0
            ? parsedRowHeight * rootFontSize
            : Number.isFinite(parsedRowHeight) && parsedRowHeight > 0
              ? parsedRowHeight
              : CACHE_TASK_ROW_HEIGHT
        const next = { scrollTop: list.scrollTop, viewportHeight: list.clientHeight, rowHeight }
        return current.scrollTop === next.scrollTop &&
          current.viewportHeight === next.viewportHeight &&
          current.rowHeight === next.rowHeight
          ? current
          : next
      })
    }
    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        setTaskWindow(current => {
          const scrollTop = list.scrollTop
          const currentFirst = Math.floor(current.scrollTop / current.rowHeight)
          const nextFirst = Math.floor(scrollTop / current.rowHeight)
          return currentFirst === nextFirst ? current : { ...current, scrollTop }
        })
      })
    }
    measure()
    list.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', measure, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(list)
    return () => {
      list.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', measure)
      observer?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [open, tasks.length])
  useEffect(() => {
    if (open) void load({ force: true })
  }, [load, open])
  useRealtimePoll({ enabled: open && !eventsConnected, intervalMs: 1800, refresh: () => load({ force: true }) })
  const cacheSize = stats?.cacheSize ?? stats?.cache?.totalSize
  const musicSize = stats?.musicSize ?? stats?.music?.totalSize
  const completedCount = tasks.filter(task => ['finished', 'exists'].includes(cacheTaskText(task.status))).length
  const hasPausableTasks = tasks.some(task =>
    ['waiting', 'downloading', 'tagging'].includes(cacheTaskText(task.status)),
  )
  const hasResumableTasks = tasks.some(task => ['paused', 'error'].includes(cacheTaskText(task.status)))
  const batchAction = hasPausableTasks ? 'pause' : hasResumableTasks ? 'resume' : null
  const visibleBatchAction =
    pendingBatchAction === 'pause' || pendingBatchAction === 'resume' ? pendingBatchAction : batchAction
  const virtualizedTasks = tasks.length > CACHE_TASK_VIRTUAL_THRESHOLD
  const firstTask = virtualizedTasks ? Math.max(0, Math.floor(taskWindow.scrollTop / taskWindow.rowHeight) - 6) : 0
  const taskViewportRows =
    taskWindow.viewportHeight > 0 ? Math.ceil(taskWindow.viewportHeight / taskWindow.rowHeight) : 24
  const lastTask = virtualizedTasks ? Math.min(tasks.length, firstTask + taskViewportRows + 12) : tasks.length
  const openSearch = () => {
    onClose()
    setTab('search')
  }
  const clearCompleted = async () => {
    if (!completedCount) return
    if (await removeCompleted()) notify(`已清理 ${completedCount} 个已完成任务`)
  }
  return (
    <Drawer
      open={open}
      title="缓存与下载"
      titleSuffix={<small className="react-drawer-count">{tasks.length}</small>}
      onClose={onClose}
      labelledBy="cache-title"
      className="react-download-drawer react-glass-drawer"
      headerActions={
        <>
          <button
            type="button"
            className="react-icon-button"
            aria-label="刷新缓存与下载"
            onClick={() => void load({ force: true })}
          >
            <Icon name="rotate" />
          </button>
          <button
            type="button"
            className="react-icon-button"
            aria-label="清理已完成任务"
            disabled={!completedCount || pendingBatchAction !== null || Object.keys(pendingTaskActions).length > 0}
            onClick={() => void clearCompleted()}
          >
            <Icon name="broom" />
          </button>
          {visibleBatchAction && (
            <button
              type="button"
              className="react-icon-button"
              aria-label={visibleBatchAction === 'pause' ? '暂停全部下载' : '继续全部下载'}
              disabled={pendingBatchAction !== null || Object.keys(pendingTaskActions).length > 0}
              onClick={() => {
                if (visibleBatchAction === 'pause') void pauseAll()
                else void resumeAll()
              }}
            >
              <Icon name={pendingBatchAction ? 'spinner' : visibleBatchAction === 'pause' ? 'pause' : 'play'} />
            </button>
          )}
          <span className="react-drawer-header-separator" aria-hidden="true" />
        </>
      }
    >
      <div className="react-cache-stats" role="group" aria-label="存储空间">
        <div>
          <span>缓存占用</span>
          <strong>{stats ? formatBytes(cacheSize) : '—'}</strong>
        </div>
        <div>
          <span>下载占用</span>
          <strong>{stats ? formatBytes(musicSize) : '—'}</strong>
        </div>
      </div>
      {error && tasks.length > 0 && (
        <p className="react-cache-refresh-error" role="status">
          无法刷新任务：{error}
        </p>
      )}
      {loading && loadedAt === 0 ? (
        <DrawerState kind="loading" title="正在加载下载任务…" />
      ) : error && tasks.length === 0 ? (
        <DrawerState
          kind="error"
          title="下载任务加载失败"
          description={error}
          actionLabel="重试"
          onAction={() => void load({ force: true })}
        />
      ) : tasks.length ? (
        <ul
          ref={taskListRef}
          className={`react-cache-task-list${virtualizedTasks ? ' is-virtualized' : ''}`}
          aria-label="缓存与下载任务"
        >
          {virtualizedTasks && (
            <li
              className="react-cache-task-spacer"
              aria-hidden="true"
              style={{ height: `${tasks.length * taskWindow.rowHeight}px` }}
            />
          )}
          {tasks.slice(firstTask, lastTask).map((task, offset) => {
            const index = firstTask + offset
            const taskId = String(task.id ?? task.songKey ?? '')
            const key = taskId || `${cacheTaskName(task)}-${index}`
            const name = cacheTaskName(task)
            const artist = cacheTaskArtist(task)
            const progress = cacheTaskProgress(task)
            const rawStatus = cacheTaskText(task.status)
            const status = cacheTaskStatus(rawStatus)
            const taskError = cacheTaskText(task.errorMsg)
            const canPause = ['waiting', 'downloading', 'tagging'].includes(rawStatus)
            const canResume = rawStatus === 'paused'
            const canRetry = rawStatus === 'error'
            const pending = taskId ? pendingTaskActions[taskId] : undefined
            const pendingAction = pending === 'pause' || pending === 'resume' ? pending : null
            const taskActionLabel =
              pendingAction === 'pause'
                ? '正在暂停'
                : pendingAction === 'resume'
                  ? '正在继续'
                  : canPause
                    ? '暂停'
                    : canRetry
                      ? '重试'
                      : '继续'
            return (
              <li
                key={key}
                className={`react-cache-task${pending ? ' is-busy' : ''}`}
                aria-busy={Boolean(pending)}
                aria-setsize={virtualizedTasks ? tasks.length : undefined}
                aria-posinset={virtualizedTasks ? index + 1 : undefined}
                style={virtualizedTasks ? { top: `${index * taskWindow.rowHeight}px` } : undefined}
              >
                <span className="react-cache-cover" aria-hidden="true">
                  <SafeImage
                    src={task.songInfo ? songImage(task.songInfo) : undefined}
                    width="48"
                    height="48"
                    loading="lazy"
                    alt=""
                  />
                </span>
                <span className="react-cache-meta">
                  <strong>{name}</strong>
                  <small>
                    {artist ? `${artist} · ${status}` : status}
                    {progress === null ? '' : ` · ${progress}%`}
                  </small>
                  {taskError && (
                    <small className="react-cache-error-detail" title={taskError}>
                      {taskError}
                    </small>
                  )}
                  {progress !== null && (
                    <progress className="react-task-progress" max="100" value={progress} aria-label={`${name}下载进度`}>
                      {progress}%
                    </progress>
                  )}
                </span>
                <span className="react-cache-actions">
                  {(canPause || canResume || canRetry || pendingAction) && (
                    <button
                      type="button"
                      className="react-cache-task-action"
                      disabled={!taskId || pending !== undefined || pendingBatchAction !== null}
                      aria-label={`${taskActionLabel} ${name}`}
                      onClick={() => {
                        if (!taskId) return
                        void (canPause ? pauseTask(taskId) : resumeTask(taskId))
                      }}
                    >
                      <Icon name={pendingAction ? 'spinner' : canPause ? 'pause' : canRetry ? 'rotate' : 'play'} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="react-cache-remove"
                    disabled={!taskId || pending !== undefined || pendingBatchAction !== null}
                    onClick={() => {
                      if (taskId) void remove(taskId)
                    }}
                    aria-label={`移除${name}`}
                  >
                    <Icon name={pending === 'remove' ? 'spinner' : 'xmark'} />
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
      ) : (
        <DrawerState
          kind="empty"
          icon="download"
          title="暂无下载任务"
          description="加入下载的歌曲会显示在这里。"
          actionLabel="去搜索音乐"
          onAction={openSearch}
        />
      )}
    </Drawer>
  )
}
