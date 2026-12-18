import { memo, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { formatBytes, formatDuration } from '../../../../shared/src/runtime'
import { isSongInLoveList, useLibraryStore, usePlaybackStore, usePlayerUiStore } from '../store'
import {
  sameSong,
  songAlbum,
  songArtist,
  songDurationValue,
  songFormatValue,
  songImage,
  songKey,
  songSizeBytes,
  songTitle,
  type Song,
} from '../types'
import { Icon, SafeImage, SongEqualizer } from './controls'
import { SongListSkeleton } from './meta'

function songDuration(song: Song): string {
  const value = songDurationValue(song)
  if (typeof value === 'string' && value.includes(':')) return value
  return formatDuration(value)
}

function songSize(song: Song): string {
  const bytes = songSizeBytes(song)
  return bytes === undefined ? '—' : formatBytes(bytes)
}

function songFormat(song: Song): string {
  return String(songFormatValue(song) || 'FLAC').toUpperCase()
}

export const SongRow = memo(function SongRow({
  song,
  index,
  list,
  listId = 'love',
  compact = false,
  selected = false,
  onSelect,
  showFileMetadata = true,
  style,
  virtualTotal,
}: {
  song: Song
  index: number
  list: Song[]
  listId?: string
  compact?: boolean
  selected?: boolean
  onSelect?: (song: Song) => void
  showFileMetadata?: boolean
  style?: CSSProperties
  virtualTotal?: number
}) {
  const playSong = usePlaybackStore(state => state.playSong)
  const enqueue = usePlaybackStore(state => state.enqueue)
  const isCurrent = usePlaybackStore(state => Boolean(state.currentSong && sameSong(state.currentSong, song)))
  const isPlaying = usePlaybackStore(state =>
    Boolean(state.isPlaying && state.currentSong && sameSong(state.currentSong, song)),
  )
  const addSong = useLibraryStore(state => state.addSong)
  const removeSong = useLibraryStore(state => state.removeSong)
  const isLoved = useLibraryStore(state => isSongInLoveList(state, song))
  const notify = usePlayerUiStore(state => state.notify)
  const toggleFavorite = () => {
    const operation = isLoved ? removeSong('love', song) : addSong('love', song)
    void operation
      .then(() => notify(isLoved ? '已取消收藏' : '已收藏'))
      .catch(error => notify(error instanceof Error ? error.message : '操作失败'))
  }
  const removeFromPlaylist = () => {
    void removeSong(listId, song)
      .then(() => notify('已从歌单移除'))
      .catch(error => notify(error instanceof Error ? error.message : '操作失败'))
  }
  const handleMainClick = () => {
    if (onSelect) {
      onSelect(song)
      return
    }
    playSong(song, list, index)
  }
  return (
    <li
      className={`react-song-row ${onSelect ? 'is-selectable' : ''} ${selected ? 'is-selected' : ''} ${compact ? 'is-compact' : ''} ${isCurrent ? (isPlaying ? 'is-current is-playing' : 'is-current is-paused') : ''}`}
      style={style}
      aria-setsize={virtualTotal}
      aria-posinset={virtualTotal ? index + 1 : undefined}
      aria-current={isCurrent ? 'true' : undefined}
    >
      {onSelect && (
        <span className="react-song-select">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onSelect(song)}
            aria-label={`选择 ${songTitle(song)}`}
          />
        </span>
      )}
      <span className="react-song-index" aria-hidden="true">
        {isCurrent ? <SongEqualizer paused={!isPlaying} /> : String(index + 1).padStart(2, '0')}
      </span>
      <button
        type="button"
        className="react-song-main"
        aria-pressed={onSelect ? selected : undefined}
        onClick={handleMainClick}
      >
        <SafeImage src={songImage(song)} width="48" height="48" loading="lazy" decoding="async" alt="" />
        <span className="react-song-text">
          <strong className={isCurrent ? 'is-current-title' : ''}>
            <span>{songTitle(song)}</span>
            {isCurrent && (
              <span className="react-song-mobile-equalizer">
                <SongEqualizer size="xs" paused={!isPlaying} />
              </span>
            )}
          </strong>
          <small>{songArtist(song)}</small>
        </span>
      </button>
      <span className="react-song-album">{songAlbum(song)}</span>
      <button
        type="button"
        className={`react-song-favorite ${isLoved ? 'is-loved' : ''}`}
        aria-label={`${isLoved ? '取消收藏' : '收藏'} ${songTitle(song)}`}
        aria-pressed={isLoved}
        onClick={toggleFavorite}
      >
        <Icon name="heart" />
      </button>
      <span className="react-song-duration">{songDuration(song)}</span>
      {showFileMetadata && (
        <>
          <span className="react-song-size">{songSize(song)}</span>
          <span className="react-song-quality">{songFormat(song)}</span>
        </>
      )}
      <span className="react-song-actions">
        {listId !== 'love' && (
          <button type="button" aria-label={`从当前歌单移除 ${songTitle(song)}`} onClick={removeFromPlaylist}>
            <Icon name="trash" />
          </button>
        )}
        <button
          type="button"
          aria-label={`将 ${songTitle(song)} 加入队列`}
          onClick={() => {
            enqueue([song])
            notify('已加入播放队列')
          }}
        >
          <Icon name="plus" />
        </button>
      </span>
    </li>
  )
})

const VIRTUAL_LIST_THRESHOLD = 180

function findScrollParent(element: HTMLElement): HTMLElement {
  let parent = element.parentElement
  while (parent) {
    const overflowY = getComputedStyle(parent).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return parent
    parent = parent.parentElement
  }
  return (document.scrollingElement as HTMLElement | null) || document.documentElement
}

function resolveVirtualRowHeight(element: HTMLElement): number {
  const value = getComputedStyle(element).getPropertyValue('--react-song-row-height').trim()
  const numeric = Number.parseFloat(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return 70
  if (value.endsWith('rem')) {
    const rootSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    return numeric * (Number.isFinite(rootSize) && rootSize > 0 ? rootSize : 16)
  }
  if (value.endsWith('em')) {
    const elementSize = Number.parseFloat(getComputedStyle(element).fontSize)
    return numeric * (Number.isFinite(elementSize) && elementSize > 0 ? elementSize : 16)
  }
  return numeric
}

function buildSongRowKeys(songs: Song[]): string[] {
  const seen = new Map<string, number>()
  return songs.map(song => {
    const base = songKey(song)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}#${count}`
  })
}

function VirtualSongRows({
  songs,
  compact,
  listId,
  selected,
  onSelect,
  showFileMetadata,
}: {
  songs: Song[]
  compact: boolean
  listId: string
  selected?: Set<string>
  onSelect?: (song: Song) => void
  showFileMetadata: boolean
}) {
  const listRef = useRef<HTMLUListElement>(null)
  const [windowState, setWindowState] = useState({ scrollTop: 0, viewportHeight: 0, listTop: 0, rowHeight: 70 })

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const scrollParent = findScrollParent(list)
    let frame = 0

    const measure = () => {
      const listRect = list.getBoundingClientRect()
      const parentRect = scrollParent.getBoundingClientRect()
      const next = {
        scrollTop: scrollParent.scrollTop,
        viewportHeight: scrollParent.clientHeight,
        listTop: listRect.top - parentRect.top + scrollParent.scrollTop,
        rowHeight: resolveVirtualRowHeight(list),
      }
      setWindowState(current =>
        current.scrollTop === next.scrollTop &&
        current.viewportHeight === next.viewportHeight &&
        current.listTop === next.listTop &&
        current.rowHeight === next.rowHeight
          ? current
          : next,
      )
    }
    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        const scrollTop = scrollParent.scrollTop
        setWindowState(current => {
          const currentFirst = Math.max(
            0,
            Math.floor(Math.max(0, current.scrollTop - current.listTop) / current.rowHeight),
          )
          const nextFirst = Math.max(0, Math.floor(Math.max(0, scrollTop - current.listTop) / current.rowHeight))
          return currentFirst === nextFirst ? current : { ...current, scrollTop }
        })
      })
    }

    measure()
    scrollParent.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', measure, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    if (observer) {
      observer.observe(scrollParent)
      let flowNode: HTMLElement | null = list
      while (flowNode && flowNode !== scrollParent) {
        let previous = flowNode.previousElementSibling
        while (previous) {
          observer.observe(previous)
          previous = previous.previousElementSibling
        }
        flowNode = flowNode.parentElement
      }
    }
    return () => {
      scrollParent.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', measure)
      observer?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [songs.length])

  const rowHeight = windowState.rowHeight
  const viewportRows = windowState.viewportHeight > 0 ? Math.ceil(windowState.viewportHeight / rowHeight) : 32
  const overscan = 8
  const firstVisible = Math.max(0, Math.floor(Math.max(0, windowState.scrollTop - windowState.listTop) / rowHeight))
  const start = Math.max(0, firstVisible - overscan)
  const count = Math.min(songs.length - start, viewportRows + overscan * 2)
  const end = Math.min(songs.length, start + Math.max(1, count))
  const visibleSongs = songs.slice(start, end)

  const rowKeys = buildSongRowKeys(songs)
  return (
    <ul
      ref={listRef}
      className="react-song-list is-virtualized"
      aria-label="歌曲列表"
      style={{ height: `${songs.length * rowHeight}px` }}
    >
      {visibleSongs.map((song, offset) => {
        const index = start + offset
        return (
          <SongRow
            key={rowKeys[index]}
            song={song}
            index={index}
            list={songs}
            listId={listId}
            compact={compact}
            selected={selected?.has(songKey(song))}
            onSelect={onSelect}
            showFileMetadata={showFileMetadata}
            virtualTotal={songs.length}
            style={{ top: `${index * rowHeight}px` }}
          />
        )
      })}
    </ul>
  )
}

export function SongList({
  songs,
  empty = '暂无歌曲',
  compact = false,
  listId = 'love',
  selected,
  onSelect,
  showFileMetadata = false,
  loading = false,
}: {
  songs: Song[]
  empty?: string
  compact?: boolean
  listId?: string
  selected?: Set<string>
  onSelect?: (song: Song) => void
  showFileMetadata?: boolean
  loading?: boolean
}) {
  if (loading && songs.length === 0) return <SongListSkeleton />
  if (!songs.length)
    return (
      <div className="react-empty">
        <Icon name="music" />
        <p>{empty}</p>
      </div>
    )
  const rowKeys = songs.length > VIRTUAL_LIST_THRESHOLD ? [] : buildSongRowKeys(songs)
  return (
    <div className={`react-song-table ${showFileMetadata ? '' : 'react-song-table--without-file-metadata'}`}>
      {songs.length > VIRTUAL_LIST_THRESHOLD ? (
        <VirtualSongRows
          songs={songs}
          compact={compact}
          listId={listId}
          selected={selected}
          onSelect={onSelect}
          showFileMetadata={showFileMetadata}
        />
      ) : (
        <ul className="react-song-list" aria-label="歌曲列表">
          {songs.map((song, index) => (
            <SongRow
              key={rowKeys[index]}
              song={song}
              index={index}
              list={songs}
              listId={listId}
              compact={compact}
              selected={selected?.has(songKey(song))}
              onSelect={onSelect}
              showFileMetadata={showFileMetadata}
            />
          ))}
        </ul>
      )}
    </div>
  )
}
