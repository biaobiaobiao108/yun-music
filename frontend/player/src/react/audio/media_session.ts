import { useEffect, type RefObject } from 'react'
import { safeImageUrl } from '../../../../shared/src/runtime'
import { usePlaybackStore } from '../store'
import { songAlbum, songArtist, songImage, songTitle, type Song } from '../types'

export function setMediaSessionPlaybackState(state: MediaSessionPlaybackState): void {
  if (!('mediaSession' in navigator)) return
  try {
    if (navigator.mediaSession.playbackState !== state) navigator.mediaSession.playbackState = state
  } catch {
    // Media session may be unavailable in constrained browser contexts.
  }
}

export function syncMediaSessionMetadata(song: Song | null): void {
  if (!('mediaSession' in navigator)) return
  if (!song) {
    navigator.mediaSession.metadata = null
    setMediaSessionPlaybackState('none')
    try {
      navigator.mediaSession.setPositionState?.()
    } catch {
      // Position state is optional on older Safari versions.
    }
    return
  }
  const artwork = safeImageUrl(songImage(song))
  const title = songTitle(song)
  const artist = songArtist(song)
  const album = songAlbum(song)
  try {
    const artworkUrl = new URL(artwork, document.baseURI).href
    const current = navigator.mediaSession.metadata
    if (
      current?.title === title &&
      current.artist === artist &&
      current.album === album &&
      current.artwork[0]?.src === artworkUrl
    )
      return
    if (typeof MediaMetadata === 'undefined') return
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      album,
      artwork: [
        { src: artworkUrl, sizes: '512x512' },
        { src: artworkUrl, sizes: '256x256' },
        { src: artworkUrl, sizes: '128x128' },
      ],
    })
  } catch {
    try {
      if (typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album })
      }
    } catch {
      // MediaMetadata may be denied in privacy modes.
    }
  }
}

export function useMediaSessionIntegration(
  currentSong: Song | null,
  audioRef: RefObject<HTMLAudioElement | null>,
): void {
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const mediaSession = navigator.mediaSession
    const setActionHandler = (
      action: MediaSessionAction,
      handler: ((details: MediaSessionActionDetails) => void) | null,
    ) => {
      try {
        mediaSession.setActionHandler?.(action, handler)
      } catch {
        // Action is not supported by this browser.
      }
    }
    const actions: MediaSessionAction[] = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto', 'stop']
    setActionHandler('play', () => {
      const state = usePlaybackStore.getState()
      if (!state.isPlaying) state.toggle()
    })
    setActionHandler('pause', () => {
      const state = usePlaybackStore.getState()
      if (state.isPlaying) state.toggle()
    })
    setActionHandler('stop', () => {
      const state = usePlaybackStore.getState()
      if (state.isPlaying) state.toggle()
    })
    setActionHandler('seekto', details => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        usePlaybackStore.getState().seek(details.seekTime)
      }
    })
    const registerTrackActions = () => {
      setActionHandler('seekbackward', null)
      setActionHandler('seekforward', null)
      setActionHandler('previoustrack', () => usePlaybackStore.getState().previous())
      setActionHandler('nexttrack', () => usePlaybackStore.getState().next())
    }
    // Safari can publish its default seek commands when playback becomes active.
    const audio = audioRef.current
    audio?.addEventListener('playing', registerTrackActions)
    registerTrackActions()
    return () => {
      audio?.removeEventListener('playing', registerTrackActions)
      actions.forEach(action => setActionHandler(action, null))
      setActionHandler('seekbackward', null)
      setActionHandler('seekforward', null)
    }
  }, [audioRef])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    syncMediaSessionMetadata(currentSong)
    if (currentSong) setMediaSessionPlaybackState(usePlaybackStore.getState().isPlaying ? 'playing' : 'paused')
  }, [currentSong])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const refresh = () => {
      const audio = audioRef.current
      const song = usePlaybackStore.getState().currentSong
      if (song && audio && !audio.paused) {
        syncMediaSessionMetadata(song)
        setMediaSessionPlaybackState('playing')
      }
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pageshow', refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pageshow', refresh)
    }
  }, [audioRef])
}
