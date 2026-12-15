import { usePlaybackStore, useSettingsStore } from '../store'
import { playbackSourceResolver } from '../source_resolver'
import { songKey } from '../types'

/**
 * Silent next-song URL prefetch at 80% progress.
 *
 * Extracted from AudioRuntime. This only resolves the next song's URL
 * through SourceResolver; it never starts media download or playback, so
 * the server cache queue still sees exactly one enqueue per played song.
 */
export class NextSongPrefetcher {
  private triggeredKey = ''
  private idleHandle: number | null = null
  private controller: AbortController | null = null

  reset(): void {
    this.triggeredKey = ''
  }

  cancel(): void {
    this.controller?.abort()
    this.controller = null
    if (this.idleHandle === null) return
    const idleWindow = window as Window & {
      cancelIdleCallback?: (handle: number) => void
    }
    if (idleWindow.cancelIdleCallback) idleWindow.cancelIdleCallback(this.idleHandle)
    else window.clearTimeout(this.idleHandle)
    this.idleHandle = null
  }

  maybePrefetch(quality: string): void {
    const state = usePlaybackStore.getState()
    const { enablePreloader: preloaderEnabled, enableAutoSwitchSource: autoSwitchEnabled } =
      useSettingsStore.getState().settings
    const duration = state.duration
    if (
      !preloaderEnabled ||
      !state.currentSong ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      state.currentTime / duration < 0.8
    )
      return
    if (state.queue.length <= 1) return
    const currentPlaybackKey = `${songKey(state.currentSong)}:${quality}`
    const priorityNextIndex = state.priorityNextSongKey
      ? state.queue.findIndex(song => songKey(song) === state.priorityNextSongKey)
      : -1
    const randomNextIndex =
      state.mode === 'random' && state.randomNextSongKey
        ? state.queue.findIndex(song => songKey(song) === state.randomNextSongKey)
        : -1
    const queuedNextIndex = priorityNextIndex >= 0 ? priorityNextIndex : randomNextIndex
    const nextIndex =
      queuedNextIndex >= 0
        ? queuedNextIndex
        : state.mode === 'random'
          ? (state.queue.map((_, index) => index).filter(index => index !== state.currentIndex)[
              Math.floor(Math.random() * (state.queue.length - 1))
            ] ?? -1)
          : (state.currentIndex + 1) % state.queue.length
    const nextSong = state.queue[nextIndex]
    if (state.mode === 'random' && nextSong && queuedNextIndex < 0) {
      usePlaybackStore.getState().setRandomNextSongKey(songKey(nextSong))
    }
    if (!nextSong || nextIndex === state.currentIndex) return
    const prefetchKey = `${currentPlaybackKey}:${songKey(nextSong)}`
    if (this.triggeredKey === prefetchKey) return
    this.cancel()
    this.triggeredKey = prefetchKey
    if (nextSong.url) return
    if (
      playbackSourceResolver.peek(nextSong, {
        quality,
        enableAutoSwitchSource: autoSwitchEnabled !== false,
      })
    )
      return

    const isBackground = typeof document !== 'undefined' && document.hidden
    const runPrefetch = () => {
      this.idleHandle = null
      const controller = new AbortController()
      this.controller = controller
      void playbackSourceResolver
        .resolve(
          nextSong,
          {
            quality,
            enableAutoSwitchSource: autoSwitchEnabled !== false,
            priority: 'low',
          },
          controller.signal,
        )
        .catch(() => undefined)
        .finally(() => {
          if (this.controller === controller) this.controller = null
        })
    }
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
    }
    if (isBackground || !idleWindow.requestIdleCallback) {
      this.idleHandle = window.setTimeout(runPrefetch, 0)
    } else {
      this.idleHandle = idleWindow.requestIdleCallback(runPrefetch, { timeout: 1500 })
    }
  }
}
