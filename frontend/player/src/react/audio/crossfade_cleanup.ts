import { useEffect } from 'react'
import { usePlaybackStore } from '../store'
import type { VolumeFade } from './volume_fade'

export type CrossfadeTransition = { from: string; to: string }

/**
 * Crossfade and natural-outro cleanup effects for AudioRuntime.
 *
 * Extracted from AudioRuntime: disabling crossfade mid-transition and
 * returning from a hidden tab both have to restore full volume and drop the
 * outgoing source, otherwise the next song starts faded out or doubled.
 * The transition refs stay in AudioRuntime and are passed in as mutable
 * holders so the selection effect keeps single ownership of them.
 */
export function useCrossfadeCleanup(options: {
  enableCrossfade: boolean
  volumeFade: VolumeFade
  crossfadeTransition: { current: CrossfadeTransition | null }
  crossfadeIncoming: { current: boolean }
  naturalFadeKey: { current: string }
  naturalFadeNextSongKey: { current: string }
  audioRef: { current: HTMLAudioElement | null }
}): void {
  const {
    enableCrossfade,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  } = options

  useEffect(() => {
    if (enableCrossfade || (!crossfadeTransition.current && !naturalFadeKey.current)) return
    volumeFade.cancelAnimation()
    naturalFadeKey.current = ''
    naturalFadeNextSongKey.current = ''
    const hadTransition = Boolean(crossfadeTransition.current)
    crossfadeTransition.current = null
    crossfadeIncoming.current = false
    volumeFade.factor = 1
    volumeFade.sync()
    const audio = audioRef.current
    if (audio && hadTransition) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
  }, [
    enableCrossfade,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  ])

  useEffect(() => {
    const handleVisibility = () => {
      if (typeof document === 'undefined') return
      if (!document.hidden) {
        const state = usePlaybackStore.getState()
        if (state.isPlaying && !crossfadeTransition.current && volumeFade.factor < 1) {
          volumeFade.cancelAnimation()
          crossfadeIncoming.current = false
          naturalFadeKey.current = ''
          naturalFadeNextSongKey.current = ''
          volumeFade.factor = 1
          volumeFade.sync()
        }
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('pageshow', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('pageshow', handleVisibility)
    }
  }, [volumeFade, crossfadeTransition, crossfadeIncoming, naturalFadeKey, naturalFadeNextSongKey])
}
