import { useEffect, useEffectEvent, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { usePlaybackStore, useSettingsStore } from '../store'
import {
  buildPlaybackUrl,
  currentMediaSource,
  isSameMediaSource,
  normalizeCachePlaybackUrl,
  parseCachePlaybackUrl,
} from '../media_url'
import { clearPlayerPerformanceMark, markPlayerPerformance } from '../performance'
import { playbackSourceResolver } from '../source_resolver'
import { songKey } from '../types'
import type { PlaybackSession } from '../playback_session'
import type { VolumeFade } from './volume_fade'
import type { CrossfadeTransition } from './crossfade_cleanup'

export const CROSSFADE_DURATION_MS = 300

/**
 * Resolution effect for AudioRuntime.
 *
 * Extracted from AudioRuntime: resolving the next song must preserve an
 * in-flight crossfade transition, and tearing down a superseded resolution
 * has to restore volume and drop the outgoing source. The session, fade and
 * transition refs stay owned by AudioRuntime and are passed in as mutable
 * holders so this effect keeps single ownership of source switching.
 */
export function usePlaybackResolution(options: {
  audioRef: RefObject<HTMLAudioElement | null>
  songId: string
  quality: string
  userName: string | null
  playbackTraceName: string
  session: PlaybackSession
  setResolvedError: Dispatch<SetStateAction<string>>
  setResolvedUrl: (url: string | null, downloadToken?: string | null) => void
  setPlaying: (playing: boolean) => void
  notify: (message: string) => void
  notifyPlayback: (notice: string) => void
  volumeFade: VolumeFade
  crossfadeTransition: { current: CrossfadeTransition | null }
  crossfadeIncoming: { current: boolean }
  naturalFadeKey: { current: string }
  naturalFadeNextSongKey: { current: string }
  lastSwitchWasPlaying: { current: boolean }
}): void {
  const {
    audioRef,
    songId,
    quality,
    userName,
    playbackTraceName,
    session,
    setResolvedError,
    setResolvedUrl,
    setPlaying,
    notify,
    notifyPlayback,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    lastSwitchWasPlaying,
  } = options
  const onAnimateVolumeFactor = useEffectEvent((target: number, duration: number) =>
    volumeFade.animateTo(target, duration),
  )

  useEffect(() => {
    const audio = audioRef.current
    const targetSong = usePlaybackStore.getState().currentSong
    if (!audio || !targetSong || !songId) return
    let cancelled = false
    const controller = new AbortController()
    const isCurrentSelection = () => {
      const state = usePlaybackStore.getState()
      return Boolean(state.currentSong && songKey(state.currentSong) === songId && state.quality === quality)
    }
    setResolvedError('')
    usePlaybackStore.setState({ resolving: true })
    if (playbackTraceName) markPlayerPerformance(`${playbackTraceName}:start`)
    const storedCacheUrl =
      typeof targetSong.url === 'string' && targetSong.url ? normalizeCachePlaybackUrl(targetSong.url, userName) : ''
    const hasStoredCacheUrl = Boolean(storedCacheUrl && parseCachePlaybackUrl(storedCacheUrl))
    if (!hasStoredCacheUrl) notifyPlayback('检查缓存')
    void (async () => {
      try {
        const result = hasStoredCacheUrl
          ? { url: storedCacheUrl, downloadToken: undefined, fromCache: true, sourceName: '本地缓存' }
          : await playbackSourceResolver.resolve(
              targetSong,
              {
                quality,
                enableAutoSwitchSource: useSettingsStore.getState().settings.enableAutoSwitchSource !== false,
              },
              controller.signal,
            )
        if (cancelled || controller.signal.aborted || !isCurrentSelection()) return
        const transition = crossfadeTransition.current
        const crossfadeEnabled = Boolean(useSettingsStore.getState().settings.enableCrossfade)
        const isBackground = typeof document !== 'undefined' && document.hidden
        const state = usePlaybackStore.getState()
        const canCrossfade =
          crossfadeEnabled && state.isPlaying && !isBackground && !audio.paused && !audio.ended && volumeFade.factor > 0
        const completedNaturalFade = naturalFadeNextSongKey.current === songId
        if (completedNaturalFade) naturalFadeKey.current = ''
        if (transition?.to === songId && (canCrossfade || completedNaturalFade)) {
          if (crossfadeEnabled && state.isPlaying && !isBackground) {
            if (completedNaturalFade || audio.paused || audio.ended || volumeFade.factor <= 0) volumeFade.factor = 0
            else await onAnimateVolumeFactor(0, CROSSFADE_DURATION_MS)
            if (cancelled || controller.signal.aborted || !isCurrentSelection()) return
            const latestState = usePlaybackStore.getState()
            if (
              crossfadeTransition.current?.to === songId &&
              useSettingsStore.getState().settings.enableCrossfade &&
              latestState.isPlaying
            ) {
              audio.pause()
              crossfadeTransition.current = null
              crossfadeIncoming.current = true
              volumeFade.factor = 0
              naturalFadeNextSongKey.current = ''
            } else {
              volumeFade.cancelAnimation()
              crossfadeTransition.current = null
              crossfadeIncoming.current = false
              volumeFade.factor = 1
              naturalFadeNextSongKey.current = ''
            }
          } else {
            volumeFade.cancelAnimation()
            if (transition?.to === songId && !isBackground) audio.pause()
            crossfadeTransition.current = null
            crossfadeIncoming.current = false
            volumeFade.factor = 1
            naturalFadeNextSongKey.current = ''
          }
        } else {
          crossfadeIncoming.current = false
          volumeFade.factor = 1
          naturalFadeKey.current = ''
          naturalFadeNextSongKey.current = ''
        }
        volumeFade.sync()
        usePlaybackStore.setState({ resolving: false })
        session.markResolved({
          songKey: songId,
          quality,
          url: result.url,
          downloadToken: result.downloadToken,
          fromCache: Boolean(result.fromCache) || /\/api\/music\/cache\/file\//.test(result.url),
          sourceName: result.sourceName,
        })
        setResolvedUrl(result.url, result.downloadToken)
        audio.loop = false
        const targetPlaybackUrl = buildPlaybackUrl(
          result.url,
          targetSong,
          useSettingsStore.getState().settings,
          undefined,
          result.downloadToken,
        )
        if (!isSameMediaSource(currentMediaSource(audio), targetPlaybackUrl)) {
          audio.src = targetPlaybackUrl
        }
        if (!parseCachePlaybackUrl(result.url) && !result.fromCache) {
          notifyPlayback(result.sourceName ? `连接 · ${result.sourceName}` : '连接在线音源')
        }
        if (usePlaybackStore.getState().isPlaying && audio.paused) {
          try {
            await audio.play()
          } catch (error) {
            if (
              cancelled ||
              !usePlaybackStore.getState().isPlaying ||
              (error instanceof DOMException && error.name === 'AbortError')
            )
              return
            if (error instanceof DOMException && error.name === 'NotAllowedError') {
              setPlaying(false)
              notify('歌曲已就绪，请点击播放按钮继续')
              return
            }
            throw error
          }
        }
      } catch (error) {
        if (cancelled || !isCurrentSelection()) return
        if (crossfadeTransition.current?.to === songId) {
          volumeFade.cancelAnimation()
          crossfadeTransition.current = null
          crossfadeIncoming.current = false
          volumeFade.factor = 1
          volumeFade.sync()
          audio.pause()
          audio.removeAttribute('src')
          audio.load()
          session.clearResolved(songId)
        }
        usePlaybackStore.setState({ resolving: false })
        setResolvedUrl(null)
        setPlaying(false)
        setResolvedError(error instanceof Error ? error.message : '歌曲解析失败')
        notify(error instanceof Error ? error.message : '歌曲解析失败')
      }
    })()
    return () => {
      usePlaybackStore.setState({ resolving: false })
      cancelled = true
      controller.abort()
      if (playbackTraceName) clearPlayerPerformanceMark(`${playbackTraceName}:start`)
      const state = usePlaybackStore.getState()
      const selectedSongKey = state.currentSong ? songKey(state.currentSong) : ''
      const transition = crossfadeTransition.current
      const crossfadeEnabled = Boolean(useSettingsStore.getState().settings.enableCrossfade)
      const preserveTransition = Boolean(
        crossfadeEnabled && state.isPlaying && selectedSongKey === songId && transition?.to === songId,
      )
      const wasPlayingBeforeSwitch = lastSwitchWasPlaying.current
      lastSwitchWasPlaying.current = false
      const startTransition = Boolean(
        crossfadeEnabled &&
        state.isPlaying &&
        wasPlayingBeforeSwitch &&
        selectedSongKey &&
        selectedSongKey !== songId &&
        (session.isResolvedFor(songId, quality) || transition),
      )
      if (startTransition) {
        crossfadeTransition.current = { from: transition?.from || songId, to: selectedSongKey }
        crossfadeIncoming.current = false
      }
      const playbackUrl = session.resolvedFor(songId, quality)?.url ?? null
      session.clearResolved(songId)
      if (playbackUrl && usePlaybackStore.getState().resolvedUrl === playbackUrl) setResolvedUrl(null)
      if (!startTransition && !preserveTransition) {
        volumeFade.cancelAnimation()
        crossfadeTransition.current = null
        crossfadeIncoming.current = false
        volumeFade.factor = 1
        volumeFade.sync()
        if (!session.isResolvedFor(selectedSongKey, quality)) {
          audio.pause()
          audio.removeAttribute('src')
          audio.load()
        } else if (!selectedSongKey || !state.isPlaying) {
          audio.removeAttribute('src')
          audio.load()
        }
      }
    }
  }, [
    audioRef,
    crossfadeIncoming,
    crossfadeTransition,
    lastSwitchWasPlaying,
    naturalFadeKey,
    naturalFadeNextSongKey,
    notify,
    notifyPlayback,
    playbackTraceName,
    quality,
    session,
    setResolvedError,
    setPlaying,
    setResolvedUrl,
    songId,
    userName,
    volumeFade,
  ])
}
