import { useEffect } from 'react'
import { usePlaybackStore, usePlayerUiStore } from '../store'
import { currentMediaSource, isSameMediaSource } from '../media_url'
import { songKey } from '../types'
import type { PlaybackSession } from '../playback_session'
import type { VolumeFade } from './volume_fade'
import type { CrossfadeTransition } from './crossfade_cleanup'

/**
 * Play-request effect for AudioRuntime.
 *
 * Extracted from AudioRuntime: when the store asks to play and the current
 * song is resolved, start the element; when playback stops, pause and tear
 * down any natural-fade or crossfade transition so a stale ramp cannot leak
 * into the next song. The session check reads the store's current song and
 * quality at effect time, matching the previous inline behaviour.
 */
export function usePlayRequest(options: {
  isPlaying: boolean
  session: PlaybackSession
  volumeFade: VolumeFade
  crossfadeTransition: { current: CrossfadeTransition | null }
  crossfadeIncoming: { current: boolean }
  naturalFadeKey: { current: string }
  naturalFadeNextSongKey: { current: string }
  audioRef: { current: HTMLAudioElement | null }
}): void {
  const {
    isPlaying,
    session,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  } = options
  const setPlaying = usePlaybackStore(state => state.setPlaying)
  const notify = usePlayerUiStore(state => state.notify)

  useEffect(() => {
    const audio = audioRef.current
    const state = usePlaybackStore.getState()
    if (
      !audio ||
      !state.currentSong ||
      !state.isPlaying ||
      !session.isResolvedFor(songKey(state.currentSong), state.quality)
    ) {
      if (audio && !state.isPlaying) {
        audio.pause()
        if (naturalFadeKey.current) {
          naturalFadeKey.current = ''
          naturalFadeNextSongKey.current = ''
          volumeFade.cancelAnimation()
          volumeFade.factor = 1
          volumeFade.sync()
        }
        if (crossfadeTransition.current) {
          volumeFade.cancelAnimation()
          crossfadeTransition.current = null
          crossfadeIncoming.current = false
          volumeFade.factor = 1
          volumeFade.sync()
          audio.removeAttribute('src')
          audio.load()
        }
      }
      return
    }
    const requestedSource = currentMediaSource(audio)
    void audio.play().catch(error => {
      if (
        !isSameMediaSource(currentMediaSource(audio), requestedSource) ||
        !usePlaybackStore.getState().isPlaying ||
        (error instanceof DOMException && error.name === 'AbortError')
      )
        return
      setPlaying(false)
      if (error instanceof DOMException && error.name === 'NotAllowedError')
        notify('浏览器阻止了自动播放，请点击播放按钮')
    })
  }, [
    isPlaying,
    notify,
    session,
    setPlaying,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  ])
}
