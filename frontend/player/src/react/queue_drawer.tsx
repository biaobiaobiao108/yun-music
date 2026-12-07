import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Drawer, DrawerState, Icon, SafeImage, SongEqualizer } from './components'
import { usePlaybackStore, usePlayerUiStore } from './store'
import { formatSongDuration, songArtist, songDurationValue, songImage, songKey, songTitle, type Song } from './types'

export function QueueDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queue = usePlaybackStore(state => state.queue)
  const currentIndex = usePlaybackStore(state => state.currentIndex)
  const currentSong = usePlaybackStore(state => state.currentSong)
  const isPlaying = usePlaybackStore(state => state.isPlaying)
  const hasHydrated = usePlaybackStore(state => state.hasHydrated)
  const playSong = usePlaybackStore(state => state.playSong)
  const playNext = usePlaybackStore(state => state.playNext)
  const moveQueueItem = usePlaybackStore(state => state.moveQueueItem)
  const remove = usePlaybackStore(state => state.removeFromQueue)
  const mode = usePlaybackStore(state => state.mode)
  const setMode = usePlaybackStore(state => state.setMode)
  const clearQueue = usePlaybackStore(state => state.clearQueue)
  const setTab = usePlayerUiStore(state => state.setTab)
  const notify = usePlayerUiStore(state => state.notify)
  const queueRows = useRef(new Map<string, HTMLLIElement>())
  const queueSongs = useRef(new Map<string, HTMLButtonElement>())
  const queueAnimations = useRef(new Map<string, Animation>())
  const previousQueuePositions = useRef<Map<string, number> | null>(null)
  const [reorderAnnouncement, setReorderAnnouncement] = useState('')
  const modeLabel = mode === 'random' ? '随机播放' : mode === 'single' ? '单曲循环' : '列表循环'
  const cycleMode = () => setMode(mode === 'list' ? 'random' : mode === 'random' ? 'single' : 'list')
  const openSearch = () => {
    onClose()
    setTab('search')
  }

  const captureQueuePositions = () => {
    const positions = new Map<string, number>()
    queueRows.current.forEach((row, key) => positions.set(key, row.getBoundingClientRect().top))
    previousQueuePositions.current = positions
    return positions
  }

  const reorderQueueItem = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) return
    captureQueuePositions()
    moveQueueItem(fromIndex, toIndex)
  }

  const animateQueuePositions = (song: Song) => {
    const before = queue.map(songKey)
    captureQueuePositions()
    playNext(song)
    const after = usePlaybackStore.getState().queue.map(songKey)
    if (before.length === after.length && before.every((key, index) => key === after[index]))
      previousQueuePositions.current = null
  }

  useLayoutEffect(() => {
    const previous = previousQueuePositions.current
    previousQueuePositions.current = null
    if (!previous || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    queueRows.current.forEach((row, key) => {
      const oldTop = previous.get(key)
      if (oldTop === undefined) return
      const deltaY = oldTop - row.getBoundingClientRect().top
      if (Math.abs(deltaY) < 1) return
      queueAnimations.current.get(key)?.cancel()
      const animation = row.animate(
        [{ transform: `translateY(${deltaY}px) scale(.995)` }, { transform: 'translateY(0) scale(1)' }],
        { duration: 170, easing: 'cubic-bezier(.2, .75, .25, 1)' },
      )
      queueAnimations.current.set(key, animation)
      animation.onfinish = () => {
        if (queueAnimations.current.get(key) === animation) queueAnimations.current.delete(key)
      }
      animation.oncancel = () => {
        if (queueAnimations.current.get(key) === animation) queueAnimations.current.delete(key)
      }
    })
  }, [queue])

  useEffect(() => {
    const animations = queueAnimations.current
    return () => {
      animations.forEach(animation => animation.cancel())
      animations.clear()
    }
  }, [])

  const announcePosition = (key: string) => {
    const state = usePlaybackStore.getState()
    const index = state.queue.findIndex(song => songKey(song) === key)
    const song = state.queue[index]
    if (song && index >= 0)
      setReorderAnnouncement(`${songTitle(song)}，已移动到第 ${index + 1} 首，共 ${state.queue.length} 首`)
  }

  const reorderByKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>, key: string) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const state = usePlaybackStore.getState()
    const fromIndex = state.queue.findIndex(song => songKey(song) === key)
    const toIndex = Math.max(0, Math.min(state.queue.length - 1, fromIndex + (event.key === 'ArrowUp' ? -1 : 1)))
    if (fromIndex < 0 || fromIndex === toIndex) return
    reorderQueueItem(fromIndex, toIndex)
    announcePosition(key)
    queueSongs.current.get(key)?.focus({ preventScroll: true })
  }

  return (
    <Drawer
      open={open}
      title="播放列表"
      titleSuffix={<small className="react-drawer-count">{queue.length}</small>}
      onClose={onClose}
      labelledBy="queue-title"
      className="react-queue-drawer react-glass-drawer"
      headerActions={
        <>
          <button
            type="button"
            className={`react-icon-button react-queue-mode-button ${mode === 'single' ? 'is-single' : ''}`}
            aria-label={'播放模式：' + modeLabel}
            aria-pressed={mode !== 'list'}
            onClick={cycleMode}
          >
            <Icon name={mode === 'random' ? 'shuffle' : 'repeat'} />
            {mode === 'single' && (
              <span className="react-mode-one" aria-hidden="true">
                1
              </span>
            )}
          </button>
          <button
            type="button"
            className="react-icon-button"
            aria-label="清空播放列表"
            disabled={!queue.length}
            onClick={clearQueue}
          >
            <Icon name="trash" />
          </button>
          <span className="react-drawer-header-separator" aria-hidden="true" />
        </>
      }
    >
      {!hasHydrated ? (
        <DrawerState kind="loading" title="正在恢复播放列表…" />
      ) : queue.length ? (
        <>
          <p id="queue-reorder-help" className="sr-only">
            使用上下方向键调整歌曲顺序。
          </p>
          <span className="sr-only" role="status" aria-live="polite">
            {reorderAnnouncement}
          </span>
          <ol className="react-queue-list" aria-label="播放队列">
            {queue.map((song, index) => {
              const key = songKey(song)
              const isCurrent = index === currentIndex && Boolean(currentSong && key === songKey(currentSong))
              return (
                <li
                  key={key}
                  ref={element => {
                    if (element) queueRows.current.set(key, element)
                    else queueRows.current.delete(key)
                  }}
                  data-queue-index={index}
                  className={isCurrent ? `is-current ${isPlaying ? 'is-playing' : 'is-paused'}` : ''}
                  aria-current={isCurrent ? 'true' : undefined}
                >
                  <button
                    ref={element => {
                      if (element) queueSongs.current.set(key, element)
                      else queueSongs.current.delete(key)
                    }}
                    type="button"
                    className="react-queue-song"
                    aria-label={`${songTitle(song)}，${songArtist(song)}${isCurrent ? (isPlaying ? '，正在播放' : '，当前歌曲已暂停') : ''}，可用上下方向键调整顺序`}
                    aria-describedby="queue-reorder-help"
                    aria-keyshortcuts="ArrowUp ArrowDown"
                    onKeyDown={event => reorderByKeyboard(event, key)}
                    onClick={() => playSong(song, queue, index, usePlaybackStore.getState().remoteQueue)}
                  >
                    <span className="react-queue-cover">
                      <SafeImage src={songImage(song)} width="48" height="48" loading="lazy" draggable={false} alt="" />
                      {isCurrent && (
                        <span className="react-queue-current-cover">
                          {isPlaying ? <SongEqualizer size="sm" /> : <Icon name="pause" />}
                        </span>
                      )}
                    </span>
                    <span className="react-queue-meta">
                      <strong>{songTitle(song)}</strong>
                      <small>
                        <span className="react-queue-artist">{songArtist(song)}</span>
                      </small>
                    </span>
                  </button>
                  <span className="react-queue-actions">
                    <time className="react-queue-duration">{formatSongDuration(songDurationValue(song))}</time>
                    <button
                      type="button"
                      className="react-queue-action react-queue-play-next"
                      aria-label={`将 ${songTitle(song)} 设为下一首播放`}
                      disabled={isCurrent}
                      onClick={() => {
                        animateQueuePositions(song)
                        notify(currentSong ? `已将《${songTitle(song)}》设为下一首` : `开始播放《${songTitle(song)}》`)
                      }}
                    >
                      <Icon name="forward-step" />
                    </button>
                    <button
                      type="button"
                      className="react-queue-action react-queue-remove"
                      aria-label={'移除 ' + songTitle(song)}
                      onClick={() => remove(index)}
                    >
                      <Icon name="trash" />
                    </button>
                  </span>
                </li>
              )
            })}
          </ol>
        </>
      ) : (
        <DrawerState
          kind="empty"
          icon="list-music"
          title="播放列表为空"
          description="搜索歌曲并加入队列后，会显示在这里。"
          actionLabel="去搜索音乐"
          onAction={openSearch}
        />
      )}
    </Drawer>
  )
}
