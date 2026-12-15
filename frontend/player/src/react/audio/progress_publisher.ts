import { emitPlaybackService } from '../playback_service'

export const PROGRESS_EMIT_INTERVAL_MS = 200

/**
 * Progress publisher for the 200ms timer in AudioRuntime.
 *
 * Safari can throttle or skip `timeupdate` around a FLAC seek, which froze
 * the footer and scrolling lyrics until the next event arrived. A timer at
 * the publish cadence costs one wake-up per update instead of one per frame.
 * The position reader and the resolved-song gate stay in AudioRuntime; this
 * helper only owns the emit throttle and the payload shape.
 */
export class ProgressPublisher {
  private lastEmitAt = 0

  reset(): void {
    this.lastEmitAt = 0
  }

  /** Restart the throttle window after an out-of-band emit (seek completion). */
  markEmitted(now = Date.now()): void {
    this.lastEmitAt = now
  }

  /**
   * Emit progress when the throttle window has elapsed.
   * Returns true when a progress event was published.
   */
  maybeEmit(position: number | null, duration: number, now = Date.now()): boolean {
    if (position === null) return false
    if (now - this.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return false
    this.lastEmitAt = now
    emitPlaybackService({ type: 'progress', currentTime: position, duration })
    return true
  }
}
