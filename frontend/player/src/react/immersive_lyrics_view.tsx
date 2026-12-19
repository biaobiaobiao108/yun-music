import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Icon, Loading } from './components'
import { consumeImmersiveLyricsTrigger, PlayerFooterBar } from './player_footer'
import { useLyricStore, usePlaybackStore, usePlayerUiStore, useSettingsStore } from './store'
import { songImage, songTitle } from './types'
import { safeImageUrl } from '../../../shared/src/runtime'
import { findActiveLyricIndex, RhythmLyrics } from './immersive_rhythm_lyrics'
import type { LyricLine } from './types'

type ImmersiveFooterHost = 'normal' | 'immersive'

export type ImmersiveLyricsProps = {
  open: boolean
  footerHost: ImmersiveFooterHost
  onFooterHostChange: (host: ImmersiveFooterHost) => void
  onClose: () => void
  onClosed?: () => void
}

function ScrollingLyrics({
  lines,
  loading,
  error,
  showTranslation,
  showRoma,
  seek,
}: {
  lines: LyricLine[]
  loading: boolean
  error: string
  showTranslation: boolean
  showRoma: boolean
  seek: (time: number) => void
}) {
  const activeIndex = usePlaybackStore(state => findActiveLyricIndex(lines, state.currentTime))
  const listRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const list = listRef.current
    const active = list?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!list || !active) return
    const center = (smooth: boolean) => {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const listRect = list.getBoundingClientRect()
      const activeRect = active.getBoundingClientRect()
      list.scrollTo({
        top: list.scrollTop + (activeRect.top - listRect.top) - (list.clientHeight - active.offsetHeight) / 2,
        behavior: smooth && !reduced ? 'smooth' : 'auto',
      })
    }
    center(true)
    let width = list.clientWidth
    let height = list.clientHeight
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (width === list.clientWidth && height === list.clientHeight) return
            width = list.clientWidth
            height = list.clientHeight
            center(false)
          })
    observer?.observe(list)
    return () => observer?.disconnect()
  }, [activeIndex, lines])

  return (
    <div className="react-immersive-lyrics-grid react-scrolling-lyrics-grid">
      <section ref={listRef} className="react-immersive-lyrics-list react-scrolling-lyrics" aria-label="滚动歌词">
        {loading ? (
          <Loading label="正在加载歌词…" />
        ) : error ? (
          <p className="react-error" role="alert">
            {error}
          </p>
        ) : lines.length ? (
          lines.map((line, index) => (
            <button
              key={`${line.time}-${index}`}
              type="button"
              className={index === activeIndex ? 'is-active' : ''}
              aria-current={index === activeIndex ? 'true' : undefined}
              onClick={() => seek(line.time)}
            >
              <span>{line.text}</span>
              {showTranslation && line.translation && <small>{line.translation}</small>}
              {showRoma && line.roma && <small>{line.roma}</small>}
            </button>
          ))
        ) : (
          <div className="react-empty">
            <Icon name="file-lines" />
            <p>暂无歌词</p>
          </div>
        )}
      </section>
    </div>
  )
}

export function ImmersiveLyricsView({ open, footerHost, onFooterHostChange, onClose, onClosed }: ImmersiveLyricsProps) {
  const song = usePlaybackStore(state => state.currentSong)
  const seek = usePlaybackStore(state => state.seek)
  const lines = useLyricStore(state => state.lines)
  const loading = useLyricStore(state => state.loading)
  const error = useLyricStore(state => state.error)
  const load = useLyricStore(state => state.load)
  const lyricFontSize = useSettingsStore(state => state.settings.lyricFontSize)
  const showLyricTranslation = useSettingsStore(state => Boolean(state.settings.showLyricTranslation))
  const showLyricRoma = useSettingsStore(state => Boolean(state.settings.showLyricRoma))
  const notify = usePlayerUiStore(state => state.notify)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const fullscreenOwned = useRef(false)
  const openRef = useRef(open)
  openRef.current = open
  const [fullscreenSupported, setFullscreenSupported] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const lastFocus = useRef<HTMLElement | null>(null)
  const closeTimer = useRef<number | null>(null)
  const [isClosing, setIsClosing] = useState(false)
  const [lyricMode, setLyricMode] = useState<'rhythm' | 'scroll'>('rhythm')
  const artwork = safeImageUrl(songImage(song))
  const [statusColor, setStatusColor] = useState('#3b3b3b')
  useEffect(() => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null
      webkitExitFullscreen?: () => void
      webkitFullscreenEnabled?: boolean
    }
    const root = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void }
    const fullscreenEnabled = document.fullscreenEnabled ?? doc.webkitFullscreenEnabled ?? true
    setFullscreenSupported(Boolean(fullscreenEnabled && (root.requestFullscreen || root.webkitRequestFullscreen)))
    const syncFullscreen = () => {
      const active = doc.fullscreenElement ?? doc.webkitFullscreenElement
      setFullscreen(Boolean(active))
      if (!active) fullscreenOwned.current = false
      else if (!openRef.current && fullscreenOwned.current && active === document.documentElement) {
        fullscreenOwned.current = false
        if (doc.exitFullscreen) void doc.exitFullscreen().catch(error => console.error('退出全屏失败:', error))
        else doc.webkitExitFullscreen?.()
      }
    }
    syncFullscreen()
    document.addEventListener('fullscreenchange', syncFullscreen)
    document.addEventListener('webkitfullscreenchange', syncFullscreen)
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen)
      document.removeEventListener('webkitfullscreenchange', syncFullscreen)
    }
  }, [])
  const exitOwnedFullscreen = useCallback(() => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void }
    if (!fullscreenOwned.current) return
    const active = doc.fullscreenElement ?? doc.webkitFullscreenElement
    if (!active) return
    fullscreenOwned.current = false
    if (active !== document.documentElement) return
    if (doc.exitFullscreen) void doc.exitFullscreen().catch(error => console.error('退出全屏失败:', error))
    else doc.webkitExitFullscreen?.()
  }, [])
  useEffect(() => {
    if (!open) exitOwnedFullscreen()
  }, [exitOwnedFullscreen, open])
  useEffect(() => {
    openRef.current = open
  }, [open])
  useEffect(() => {
    return () => {
      openRef.current = false
      exitOwnedFullscreen()
    }
  }, [exitOwnedFullscreen])
  const toggleFullscreen = async () => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void }
    const root = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void }
    try {
      if (doc.fullscreenElement ?? doc.webkitFullscreenElement) {
        if (doc.exitFullscreen) await doc.exitFullscreen()
        else doc.webkitExitFullscreen?.()
        fullscreenOwned.current = false
      } else {
        fullscreenOwned.current = true
        if (root.requestFullscreen) await root.requestFullscreen()
        else root.webkitRequestFullscreen?.()
        if (!openRef.current) exitOwnedFullscreen()
      }
    } catch (error) {
      fullscreenOwned.current = false
      console.error('切换全屏失败:', error)
      notify('无法切换全屏，请检查浏览器设置')
    }
  }
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setStatusColor('#3b3b3b')
    if (!artwork) return
    let canSample = artwork.startsWith('data:') || artwork.startsWith('blob:')
    if (!canSample) {
      try {
        canSample = new URL(artwork, window.location.origin).origin === window.location.origin
      } catch {
        canSample = false
      }
    }
    if (!canSample) return
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = 16
        canvas.height = 16
        const context = canvas.getContext('2d')
        if (!context) return
        context.drawImage(image, 0, 0, 16, 16)
        const pixels = context.getImageData(0, 0, 16, 4).data
        const sums = [0, 0, 0]
        for (let i = 0; i < pixels.length; i += 4) {
          for (let channel = 0; channel < 3; channel++) sums[channel] += pixels[i + channel]
        }
        if (!cancelled)
          setStatusColor(`rgb(${sums.map(sum => Math.round((sum / (pixels.length / 4)) * 0.58)).join(' ')})`)
      } catch {
        // Cross-origin artwork can be displayed but cannot always be sampled.
      }
    }
    image.src = artwork
    return () => {
      cancelled = true
      image.onload = null
    }
  }, [artwork, open])
  useEffect(() => {
    if (open) void load(song)
  }, [load, open, song])
  const finishClose = useCallback(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    const surface = dialog.querySelector<HTMLElement>('.react-immersive-lyrics')
    if (dialog.open) dialog.close()
    surface?.style.removeProperty('--react-immersive-scrollbar-gutter')
    const focusTarget = lastFocus.current
    const restoreFallback = () =>
      document
        .querySelector<HTMLButtonElement>('.react-player-main > #player-footer .react-footer-cover-button')
        ?.focus()
    if (
      focusTarget?.isConnected &&
      focusTarget !== document.body &&
      !dialog.contains(focusTarget) &&
      !focusTarget.matches(':disabled')
    )
      focusTarget.focus()
    else if (document.querySelector('.react-player-main > #player-footer .react-footer-cover-button')) restoreFallback()
    else window.requestAnimationFrame(restoreFallback)
    lastFocus.current = null
    onFooterHostChange('normal')
    setIsClosing(false)
    onClosed?.()
  }, [onClosed, onFooterHostChange])
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const surface = dialog.querySelector<HTMLElement>('.react-immersive-lyrics')
    const syncFooterPosition = () => {
      const bodyWidth = document.body.getBoundingClientRect().width
      const viewportWidth = window.innerWidth
      const scrollbarGutter = Math.max(0, viewportWidth - bodyWidth)
      surface?.style.setProperty('--react-immersive-scrollbar-gutter', `${scrollbarGutter}px`)
    }
    if (open) {
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = null
      }
      setIsClosing(false)
    }
    if (open && !dialog.open) {
      lastFocus.current =
        consumeImmersiveLyricsTrigger() ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)
      syncFooterPosition()
      dialog.showModal()
      onFooterHostChange('immersive')
      surface?.focus({ preventScroll: true })
    } else if (open) {
      syncFooterPosition()
      onFooterHostChange('immersive')
    } else if (dialog.open && !isClosing) {
      setIsClosing(true)
      const closeDuration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 220
      if (closeDuration === 0) finishClose()
      else closeTimer.current = window.setTimeout(finishClose, closeDuration)
    } else if (!open && !dialog.open) {
      onFooterHostChange('normal')
      onClosed?.()
    }
    if (open) {
      window.addEventListener('resize', syncFooterPosition)
      return () => window.removeEventListener('resize', syncFooterPosition)
    }
    return undefined
  }, [finishClose, isClosing, onClosed, onFooterHostChange, open])
  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
      if (dialogRef.current?.open) dialogRef.current.close()
      const focusTarget = lastFocus.current
      const restoreFallback = () =>
        document
          .querySelector<HTMLButtonElement>('.react-player-main > #player-footer .react-footer-cover-button')
          ?.focus()
      if (focusTarget?.isConnected && focusTarget !== document.body && !focusTarget.matches(':disabled'))
        focusTarget.focus()
      else window.requestAnimationFrame(restoreFallback)
      lastFocus.current = null
      onFooterHostChange('normal')
    },
    [onFooterHostChange],
  )
  const lyricStyle = {
    '--react-lyric-size': `${Math.max(0.9, Number(lyricFontSize || 1.25))}rem`,
  } as CSSProperties
  const title = songTitle(song)
  const immersiveStyle = {
    ...lyricStyle,
    '--react-immersive-art': `url("${artwork.replaceAll('"', '\\"')}")`,
    '--immersive-status-color': statusColor,
  } as CSSProperties
  return (
    <dialog
      ref={dialogRef}
      className={`react-immersive-lyrics-dialog ${isClosing ? 'is-closing' : ''}`}
      style={immersiveStyle}
      aria-label={song ? `${title} 歌词` : '沉浸式歌词'}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="immersive-status-color" aria-hidden="true" />
      <div className="react-immersive-lyrics" style={immersiveStyle} tabIndex={-1}>
        <header className="react-immersive-lyrics-header">
          {fullscreenSupported && (
            <button
              type="button"
              className="react-lyrics-fullscreen"
              aria-label={fullscreen ? '退出全屏' : '进入全屏'}
              aria-pressed={fullscreen}
              onClick={() => void toggleFullscreen()}
            >
              <Icon name={fullscreen ? 'compress' : 'expand'} />
            </button>
          )}
          <button
            type="button"
            className="react-immersive-nav-button"
            data-immersive-close
            aria-label="关闭沉浸式歌词"
            onClick={onClose}
          >
            <Icon name="chevron-down" />
          </button>
          <button
            type="button"
            className="react-lyrics-mode"
            aria-label={lyricMode === 'rhythm' ? '当前为律动歌词，切换到滚动歌词' : '当前为滚动歌词，切换到律动歌词'}
            onClick={() => setLyricMode(mode => (mode === 'rhythm' ? 'scroll' : 'rhythm'))}
          >
            {lyricMode === 'rhythm' ? <Icon name="music" /> : <Icon name="list" />}
          </button>
        </header>
        {lyricMode === 'rhythm' ? (
          <RhythmLyrics
            open={open}
            lines={lines}
            loading={loading}
            error={error}
            showTranslation={showLyricTranslation}
            showRoma={showLyricRoma}
            seek={seek}
          />
        ) : (
          <ScrollingLyrics
            lines={lines}
            loading={loading}
            error={error}
            showTranslation={showLyricTranslation}
            showRoma={showLyricRoma}
            seek={seek}
          />
        )}
        <PlayerFooterBar variant="immersive" isActive={footerHost === 'immersive'} />
      </div>
    </dialog>
  )
}

export function LyricsDialog(props: ImmersiveLyricsProps) {
  return <ImmersiveLyricsView {...props} />
}
