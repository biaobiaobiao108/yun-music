/**
 * Volume fade for crossfade and natural-outro transitions.
 *
 * Extracted from AudioRuntime: the fade timer, its cancellation, and the
 * clamped volume write all live here so the runtime component only owns
 * playback state transitions. The audio element and the target volume are
 * read through accessors because both change outside this module.
 */
export class VolumeFade {
  factor = 1

  private animation: { cancel: () => void; finish: () => void } | null = null

  constructor(
    private readonly getAudio: () => HTMLAudioElement | null,
    private readonly getTargetVolume: () => number,
  ) {}

  get isAnimating(): boolean {
    return this.animation !== null
  }

  sync(): void {
    const audio = this.getAudio()
    if (audio) {
      try {
        audio.volume = Math.max(0, Math.min(1, this.getTargetVolume() * this.factor))
      } catch {
        // iOS Safari throws or ignores volume modification on HTMLMediaElement
      }
    }
  }

  cancelAnimation(): void {
    const animation = this.animation
    if (!animation) return
    this.animation = null
    animation.cancel()
    animation.finish()
  }

  reset(): void {
    this.cancelAnimation()
    this.factor = 1
    this.sync()
  }

  animateTo(target: number, duration: number): Promise<void> {
    return new Promise<void>(resolve => {
      const audio = this.getAudio()
      const isBackground = typeof document !== 'undefined' && document.hidden
      if (!audio || duration <= 0 || isBackground) {
        this.factor = target
        this.sync()
        resolve()
        return
      }
      this.cancelAnimation()
      const startFactor = this.factor
      const startTime = performance.now()
      const stepInterval = 20
      let timer: ReturnType<typeof setTimeout> | null = null
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (this.animation?.finish === finish) this.animation = null
        resolve()
      }
      const cancel = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
      const tick = () => {
        const now = performance.now()
        const progress = Math.min(1, Math.max(0, (now - startTime) / duration))
        this.factor = startFactor + (target - startFactor) * progress
        this.sync()
        if (progress >= 1) {
          this.factor = target
          this.sync()
          finish()
        } else if (this.animation?.finish === finish) {
          timer = setTimeout(tick, stepInterval)
        }
      }
      this.animation = { cancel, finish }
      timer = setTimeout(tick, stepInterval)
    })
  }
}
