import { useEffect } from 'react'

type ScreenWakeLockSentinel = {
  release: () => Promise<void>
  addEventListener: (type: 'release', listener: () => void, options?: AddEventListenerOptions | boolean) => void
}

type WakeLockNavigator = Navigator & {
  wakeLock?: { request: (type: 'screen') => Promise<ScreenWakeLockSentinel> }
}

export function useScreenWakeLock(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let requesting = false
    let sentinel: ScreenWakeLockSentinel | null = null
    const wakeLock = (navigator as WakeLockNavigator).wakeLock
    if (!wakeLock) return

    const release = () => {
      const active = sentinel
      sentinel = null
      if (active) void active.release().catch(() => undefined)
    }
    const request = async () => {
      if (disposed || requesting || sentinel || document.visibilityState !== 'visible') return
      requesting = true
      try {
        const active = await wakeLock.request('screen')
        if (disposed || document.visibilityState !== 'visible') {
          void active.release().catch(() => undefined)
          return
        }
        sentinel = active
        active.addEventListener(
          'release',
          () => {
            if (sentinel === active) sentinel = null
          },
          { once: true },
        )
      } catch {
        // The browser or operating system may deny a screen wake lock.
      } finally {
        requesting = false
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void request()
      else release()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    void request()
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      release()
    }
  }, [enabled])
}
