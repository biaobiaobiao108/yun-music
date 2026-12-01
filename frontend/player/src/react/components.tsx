import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { safeImageUrl, formatBytes, formatDuration } from '../../../shared/src/runtime'
import type { Song } from './types'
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
} from './types'
import { isSongInLoveList, useLibraryStore, usePlaybackStore, usePlayerUiStore } from './store'

export function Icon({ name }: { name: string }) {
  return <i className={`fas fa-${name}`} aria-hidden="true" />
}

export function SongEqualizer({
  size = 'md',
  paused = false,
  className = '',
}: {
  size?: 'xs' | 'sm' | 'md'
  paused?: boolean
  className?: string
}) {
  return (
    <span
      className={`react-song-equalizer react-song-equalizer--${size} ${paused ? 'is-paused' : ''} ${className}`}
      aria-hidden="true"
    >
      <span />
      <span />
      <span />
      <span />
    </span>
  )
}

export function Button({
  children,
  variant = 'secondary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' }) {
  return (
    <button type="button" className={`react-player-button react-player-button-${variant} ${className}`} {...props}>
      {children}
    </button>
  )
}

export function SelectionDock({
  count,
  allSelected,
  canSelectAll,
  busy = false,
  onToggleAll,
  onClose,
  children,
  label = '已选歌曲操作',
}: {
  count: number
  allSelected: boolean
  canSelectAll: boolean
  busy?: boolean
  onToggleAll: () => void
  onClose: () => void
  children?: ReactNode
  label?: string
}) {
  return (
    <div className="react-selection-dock" role="toolbar" aria-label={label}>
      <span className="react-selection-count" aria-live="polite">
        <span>已选</span>
        <strong>{count}</strong>
        <span>首</span>
      </span>
      <span className="react-selection-divider" aria-hidden="true" />
      <button type="button" className="react-selection-action" onClick={onToggleAll} disabled={!canSelectAll || busy}>
        <Icon name={allSelected ? 'xmark' : 'check'} />
        <span>{allSelected ? '取消全选' : '全选'}</span>
      </button>
      {children}
      <button type="button" className="react-selection-close" aria-label="退出多选" onClick={onClose} disabled={busy}>
        <Icon name="xmark" />
      </button>
    </div>
  )
}

export type SelectOption = { value: string; label: string; disabled?: boolean }

const firstEnabledOption = (options: SelectOption[]): number => options.findIndex(option => !option.disabled)
const lastEnabledOption = (options: SelectOption[]): number => {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index
  }
  return -1
}

/** A small semantic listbox used instead of browser-dependent native selects. */
export function SelectMenu({
  value,
  options,
  onChange,
  label,
  disabled = false,
  className = '',
  placeholder = '请选择',
}: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  label?: string
  disabled?: boolean
  className?: string
  placeholder?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxId = useId()
  const [open, setOpen] = useState(false)
  const selectedIndex = Math.max(
    0,
    options.findIndex(option => option.value === value),
  )
  const initialHighlighted =
    options[selectedIndex] && !options[selectedIndex].disabled ? selectedIndex : firstEnabledOption(options)
  const [highlighted, setHighlighted] = useState(initialHighlighted)
  const selected = options[selectedIndex]

  useEffect(() => {
    if (!open) {
      setHighlighted(initialHighlighted)
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      window.requestAnimationFrame(() => triggerRef.current?.focus())
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onEscape)
    }
  }, [initialHighlighted, open])

  useEffect(() => {
    if (!open) return
    document.getElementById(`${listboxId}-${highlighted}`)?.scrollIntoView({ block: 'nearest' })
  }, [highlighted, listboxId, open])

  const move = (direction: 1 | -1) => {
    if (!options.length || highlighted < 0) {
      setHighlighted(direction > 0 ? firstEnabledOption(options) : lastEnabledOption(options))
      return
    }
    let next = highlighted
    for (let count = 0; count < options.length; count += 1) {
      next = (next + direction + options.length) % options.length
      if (!options[next]?.disabled) {
        setHighlighted(next)
        return
      }
    }
  }

  const choose = (option: SelectOption) => {
    if (option.disabled) return
    onChange(option.value)
    setOpen(false)
    window.requestAnimationFrame(() => triggerRef.current?.focus())
  }

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      setOpen(true)
      move(1)
      return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      setOpen(true)
      move(-1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setOpen(true)
      setHighlighted(firstEnabledOption(options))
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setOpen(true)
      setHighlighted(lastEnabledOption(options))
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      const option = options[highlighted]
      if (option && !option.disabled) choose(option)
      return
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      setOpen(false)
      return
    }
  }

  return (
    <div ref={rootRef} className={`react-select-menu ${open ? 'is-open' : ''} ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        className="react-select-menu-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={open && highlighted >= 0 ? `${listboxId}-${highlighted}` : undefined}
        aria-autocomplete="none"
        disabled={disabled}
        onClick={() => setOpen(current => !current)}
        onKeyDown={onTriggerKeyDown}
      >
        <span>{selected?.label ?? placeholder}</span>
        <Icon name="chevron-down" />
      </button>
      {open && (
        <div id={listboxId} className="react-select-menu-list" role="listbox" aria-label={label}>
          {options.map((option, index) => (
            <button
              id={`${listboxId}-${index}`}
              key={`${option.value}-${index}`}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`react-select-menu-option ${option.value === value ? 'is-selected' : ''} ${index === highlighted ? 'is-highlighted' : ''}`}
              disabled={option.disabled}
              onMouseEnter={() => setHighlighted(index)}
              onClick={() => choose(option)}
            >
              <span>{option.label}</span>
              {option.value === value && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

type SafeImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & { src?: unknown; fallback?: string }

export function SafeImage({ src, fallback = '/music/assets/yun-yin.png', onError, ...props }: SafeImageProps) {
  const fallbackUrl = safeImageUrl(fallback)
  const imageSrc = safeImageUrl(src, fallback)
  return (
    <img
      {...props}
      key={`${imageSrc}\u0000${fallbackUrl}`}
      decoding={props.decoding ?? 'async'}
      src={imageSrc}
      onError={event => {
        onError?.(event)
        const target = event.currentTarget
        if (target.dataset.fallbackApplied === 'true') return
        target.dataset.fallbackApplied = 'true'
        target.src = fallbackUrl
      }}
    />
  )
}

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
}: {
  songs: Song[]
  empty?: string
  compact?: boolean
  listId?: string
  selected?: Set<string>
  onSelect?: (song: Song) => void
  showFileMetadata?: boolean
}) {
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

export function Modal({
  open,
  title,
  onClose,
  children,
  className,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      dialog.showModal()
      const initialFocus =
        dialog.querySelector<HTMLElement>('[autofocus]:not(:disabled)') ??
        dialog.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)') ??
        dialog.querySelector<HTMLElement>('button:not(:disabled)')
      initialFocus?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
      const focusTarget = lastFocus.current
      const restoreFallback = () => {
        if (document.querySelector('dialog[open]')) return
        ;(document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
      }
      if (
        focusTarget?.isConnected &&
        focusTarget !== document.body &&
        !dialog.contains(focusTarget) &&
        !focusTarget.matches(':disabled')
      )
        focusTarget.focus()
      else window.requestAnimationFrame(restoreFallback)
      lastFocus.current = null
    }
  }, [open])
  useEffect(
    () => () => {
      const dialog = ref.current
      if (dialog?.open) dialog.close()
      const focusTarget = lastFocus.current
      const restoreFallback = () => {
        if (document.querySelector('dialog[open]')) return
        ;(document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
      }
      if (focusTarget?.isConnected && focusTarget !== document.body && !focusTarget.matches(':disabled'))
        focusTarget.focus()
      else window.requestAnimationFrame(restoreFallback)
      lastFocus.current = null
    },
    [],
  )
  return (
    <dialog
      ref={ref}
      className={`react-dialog${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onClick={event => {
        if (event.target === ref.current) onClose()
      }}
    >
      <div className="react-dialog-content">
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="react-icon-button" aria-label="关闭" onClick={onClose}>
            <Icon name="xmark" />
          </button>
        </header>
        <div className="react-dialog-body">{children}</div>
      </div>
    </dialog>
  )
}

let drawerFocusTarget: HTMLElement | null = null
let drawerFocusRestoreFrame: number | null = null

function cancelDrawerFocusRestore(): void {
  if (drawerFocusRestoreFrame === null) return
  window.cancelAnimationFrame(drawerFocusRestoreFrame)
  drawerFocusRestoreFrame = null
}

function scheduleDrawerFocusRestore(): void {
  cancelDrawerFocusRestore()
  drawerFocusRestoreFrame = window.requestAnimationFrame(() => {
    drawerFocusRestoreFrame = null
    const target = drawerFocusTarget
    if (target?.isConnected && !target.matches(':disabled')) target.focus()
    else (document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
    drawerFocusTarget = null
  })
}

export function Drawer({
  open,
  title,
  titleSuffix,
  onClose,
  children,
  labelledBy,
  className = '',
  headerActions,
}: {
  open: boolean
  title: string
  titleSuffix?: ReactNode
  onClose: () => void
  children: ReactNode
  labelledBy?: string
  className?: string
  headerActions?: ReactNode
}) {
  const drawerRef = useRef<HTMLElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    if (!open) {
      if (drawerFocusTarget) scheduleDrawerFocusRestore()
      return undefined
    }

    cancelDrawerFocusRestore()
    if (!drawerFocusTarget || !drawerFocusTarget.isConnected || drawerFocusTarget.closest('.react-player-drawer')) {
      const activeElement = document.activeElement
      drawerFocusTarget =
        activeElement instanceof HTMLElement &&
        activeElement !== document.body &&
        !activeElement.closest('.react-player-drawer')
          ? activeElement
          : null
    }
    headingRef.current?.focus()

    {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onCloseRef.current()
          return
        }
        if (event.key !== 'Tab') return

        const drawer = drawerRef.current
        if (!drawer) return
        const focusable = Array.from(
          drawer.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter(element => !element.closest('[inert], [aria-hidden="true"]') && element.getClientRects().length > 0)
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (!first || !last) {
          event.preventDefault()
          drawer.focus()
        } else if (!focusable.includes(document.activeElement as HTMLElement)) {
          event.preventDefault()
          const target = event.shiftKey ? last : first
          target.focus()
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
      const onPointerDown = (event: PointerEvent) => {
        if (!drawerRef.current?.contains(event.target as Node)) {
          onCloseRef.current()
        }
      }
      window.addEventListener('keydown', onKeyDown, true)
      const timer = setTimeout(() => {
        window.addEventListener('pointerdown', onPointerDown)
      }, 0)
      return () => {
        clearTimeout(timer)
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('pointerdown', onPointerDown)
        scheduleDrawerFocusRestore()
      }
    }
  }, [open])

  return (
    <>
      {open && <div className="react-drawer-backdrop" onClick={onClose} aria-hidden="true" />}
      <aside
        ref={drawerRef}
        className={'react-player-drawer ' + className + (open ? ' is-open' : '')}
        role="dialog"
        aria-modal={open ? true : undefined}
        aria-hidden={!open}
        aria-labelledby={labelledBy}
        inert={!open ? true : undefined}
        tabIndex={-1}
      >
        <div className="react-drawer-header">
          <h2 ref={headingRef} id={labelledBy} tabIndex={-1}>
            {title}
            {titleSuffix}
          </h2>
          <div className="react-drawer-actions">
            {headerActions}
            <button type="button" className="react-icon-button" onClick={onClose} aria-label={'关闭' + title}>
              <Icon name="xmark" />
            </button>
          </div>
        </div>
        <div className="react-drawer-body">{children}</div>
      </aside>
    </>
  )
}

export function DrawerState({
  kind,
  title,
  description,
  icon = 'music',
  actionLabel,
  onAction,
}: {
  kind: 'loading' | 'empty' | 'error'
  title: string
  description?: string
  icon?: string
  actionLabel?: string
  onAction?: () => void
}) {
  const statusIcon = kind === 'loading' ? 'spinner' : kind === 'error' ? 'triangle-exclamation' : icon
  return (
    <div
      className={`react-drawer-state is-${kind}`}
      role={kind === 'loading' ? 'status' : kind === 'error' ? 'alert' : undefined}
      aria-live={kind === 'empty' ? undefined : 'polite'}
    >
      <span className="react-drawer-state-icon">
        <Icon name={statusIcon} />
      </span>
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {actionLabel && onAction && (
        <Button className="react-drawer-state-action" onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  )
}

export function ToastRegion() {
  const notice = usePlayerUiStore(state => state.notice)
  const clear = usePlayerUiStore(state => state.clearNotice)
  const [phase, setPhase] = useState<'entering' | 'visible' | 'leaving'>('entering')
  const noticeId = notice?.id
  const noticeDurationMs = notice?.durationMs ?? 0
  useEffect(() => {
    if (noticeId === undefined) return undefined
    setPhase('entering')
    const frame = window.requestAnimationFrame(() => setPhase('visible'))
    const leaveTimer = window.setTimeout(() => setPhase('leaving'), Math.max(0, noticeDurationMs - 120))
    const clearTimer = window.setTimeout(clear, noticeDurationMs)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(leaveTimer)
      window.clearTimeout(clearTimer)
    }
  }, [clear, noticeDurationMs, noticeId])
  if (!notice) return null
  const icon =
    notice.kind === 'success'
      ? 'circle-check'
      : notice.kind === 'warning'
        ? 'triangle-exclamation'
        : notice.kind === 'error'
          ? 'circle-xmark'
          : 'circle-info'
  return (
    <div className={`react-player-toast is-${phase}`} role="status" aria-live="polite">
      <Icon name={icon} />
      <span>{notice.message}</span>
    </div>
  )
}

/** Keep long entity introductions compact while leaving the complete text one click away. */
export function DescriptionDisclosure({ text }: { text: string }) {
  const value = text.trim()
  const paragraphRef = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [canExpand, setCanExpand] = useState(false)
  const likelyLong = value.length > 96 || value.split(/\r?\n/).length > 3

  useLayoutEffect(() => {
    const paragraph = paragraphRef.current
    if (!paragraph) return undefined
    const measure = () => setCanExpand(likelyLong || paragraph.scrollHeight > paragraph.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(paragraph)
    return () => observer.disconnect()
  }, [likelyLong, value])

  if (!value) return null
  return (
    <div className={`react-description-disclosure${expanded ? ' is-expanded' : ''}`}>
      <p ref={paragraphRef} className={expanded ? undefined : 'is-collapsed'}>
        {value}
      </p>
      {canExpand && (
        <button
          type="button"
          className="react-description-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}
        >
          {expanded ? '收起简介' : '展开简介'}
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
        </button>
      )}
    </div>
  )
}

export function Loading({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="react-loading" role="status">
      <Icon name="spinner" />
      <span>{label}</span>
    </div>
  )
}

export function SongMeta({ song }: { song: Song | null }) {
  return (
    <>
      {song ? (
        <>
          <strong>{songTitle(song)}</strong>
          <small>{songArtist(song)}</small>
        </>
      ) : (
        <>
          <strong>云鹿音乐</strong>
          <small>选择一首歌曲开始播放</small>
        </>
      )}
    </>
  )
}

export function Time({ value }: { value: number }) {
  return <span>{formatDuration(value, 'seconds')}</span>
}
