export type ResolvedPlayback = {
  songKey: string
  quality: string
  url: string
  downloadToken?: string
  fromCache: boolean
  sourceName?: string
}

/**
 * Per-runtime playback attempt state. It deliberately owns no timers or DOM:
 * AudioRuntime remains the only browser adapter, while this object can be
 * tested with plain values.
 */
export class PlaybackSession {
  resolvedSongKey = ''
  resolvedPlayback: ResolvedPlayback | null = null
  readonly recoveryAttempts = new Set<string>()

  resetUser(): void {
    this.resolvedSongKey = ''
    this.resolvedPlayback = null
    this.recoveryAttempts.clear()
  }

  isResolved(songKey: string): boolean {
    return this.resolvedSongKey === songKey
  }

  playbackFor(songKey: string): ResolvedPlayback | null {
    return this.resolvedPlayback?.songKey === songKey ? this.resolvedPlayback : null
  }

  resolvedFor(songKey: string, quality: string): ResolvedPlayback | null {
    const playback = this.playbackFor(songKey)
    return playback?.quality === quality ? playback : null
  }

  isResolvedFor(songKey: string, quality: string): boolean {
    return this.resolvedFor(songKey, quality) !== null
  }

  markResolved(playback: ResolvedPlayback): void {
    this.resolvedSongKey = playback.songKey
    this.resolvedPlayback = playback
  }

  clearResolved(songKey: string): void {
    if (this.resolvedSongKey === songKey) this.resolvedSongKey = ''
    if (this.resolvedPlayback?.songKey === songKey) this.resolvedPlayback = null
  }

  hasRecovery(key: string): boolean {
    return this.recoveryAttempts.has(key)
  }

  markRecovery(key: string): void {
    this.recoveryAttempts.add(key)
  }
}
