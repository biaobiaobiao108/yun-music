import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { playerApi } from './api'
import {
  connectAudioCommands,
  useAuthStore,
  useCacheStore,
  usePlaybackStore,
  usePlayerUiStore,
  useRecentStore,
  useSettingsStore,
} from './store'
import { songKey, type Song } from './types'
import { emitPlaybackService } from './playback_service'
import {
  buildPlaybackUrl,
  currentMediaSource,
  isSameMediaSource,
  normalizeCachePlaybackUrl,
  parseCachePlaybackUrl,
  selectImmediatePlaybackSource,
} from './media_url'
import { beginSeek, isSeekSettled, readMediaClock, resolveMediaClock, type SeekHold } from './media_clock'
import { clearPlayerPerformanceMark, markPlayerPerformance, measurePlayerPerformance } from './performance'
import { PlaybackSession } from './playback_session'
import { playbackSourceResolver } from './source_resolver'
import {
  setMediaSessionPlaybackState,
  syncMediaSessionMetadata,
  useMediaSessionIntegration,
} from './audio/media_session'
import { useScreenWakeLock } from './audio/wake_lock'
import { NextSongPrefetcher } from './audio/next_prefetch'
import { VolumeFade } from './audio/volume_fade'
import { useCrossfadeCleanup } from './audio/crossfade_cleanup'
import { ProgressPublisher, PROGRESS_EMIT_INTERVAL_MS } from './audio/progress_publisher'
import { usePlayRequest } from './audio/play_request'

const QUALITY_FALLBACKS = ['hires', 'flac', '320k', '128k']
const CROSSFADE_DURATION_MS = 300

export function AudioRuntime() {
  const audioRef = useRef<HTMLAudioElement>(null)
  const currentSong = usePlaybackStore(state => state.currentSong)
  const quality = usePlaybackStore(state => state.quality)
  const isPlaying = usePlaybackStore(state => state.isPlaying)
  const setPlaying = usePlaybackStore(state => state.setPlaying)
  const setResolvedUrl = usePlaybackStore(state => state.setResolvedUrl)
  const volume = usePlaybackStore(state => state.volume)
  const muted = usePlaybackStore(state => state.muted)
  const setQuality = usePlaybackStore(state => state.setQuality)
  const recordRecent = useRecentStore(state => state.record)
  const enqueueCache = useCacheStore(state => state.enqueue)
  const keepScreenAwake = useSettingsStore(state => Boolean(state.settings.keepScreenAwake))
  const enableCrossfade = useSettingsStore(state => Boolean(state.settings.enableCrossfade))
  const userName = useAuthStore(state => state.userName)
  const [resolvedError, setResolvedError] = useState('')
  const notify = usePlayerUiStore(state => state.notify)
  const notifyPlayback = usePlayerUiStore(state => state.notifyPlayback)
  const songId = currentSong ? songKey(currentSong) : ''
  const session = useRef(new PlaybackSession()).current
  const cacheQueued = useRef(new Set<string>())
  const historyRecordedKey = useRef('')
  const playbackStatusKey = useRef('')
  const progressPublisher = useRef(new ProgressPublisher()).current
  const confirmedAudioPosition = useRef(0)
  const pendingSeek = useRef<SeekHold | null>(null)
  const lastMediaSessionAt = useRef(0)
  const playbackTraceName = songId
    ? `yun-music:play:${encodeURIComponent(songId).slice(0, 120)}:${encodeURIComponent(quality)}`
    : ''
  const volumeTarget = useRef(muted ? 0 : volume)
  const volumeFade = useRef(
    new VolumeFade(
      () => audioRef.current,
      () => volumeTarget.current,
    ),
  ).current
  const prefetcher = useRef(new NextSongPrefetcher()).current
  const crossfadeTransition = useRef<{ from: string; to: string } | null>(null)
  const crossfadeIncoming = useRef(false)
  const naturalFadeKey = useRef('')
  const naturalFadeNextSongKey = useRef('')
  const lastSwitchWasPlaying = useRef(false)
  volumeTarget.current = muted ? 0 : volume

  /** Single reader for the lyric view, the footer and media session progress. */
  const samplePosition = (): number | null => {
    const audio = audioRef.current
    if (!audio || !session.isResolvedFor(songId, quality)) return null
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) return null
    const resolved = resolveMediaClock(readMediaClock(audio), pendingSeek.current, Date.now(), audio.seeking)
    pendingSeek.current = resolved.hold
    if (resolved.position !== null) confirmedAudioPosition.current = resolved.position
    return confirmedAudioPosition.current
  }

  useEffect(() => () => volumeFade.cancelAnimation(), [volumeFade])

  useEffect(() => {
    session.resetUser()
    cacheQueued.current.clear()
    prefetcher.reset()
    historyRecordedKey.current = ''
    playbackStatusKey.current = ''
  }, [prefetcher, session, userName])

  useScreenWakeLock(keepScreenAwake && isPlaying)

  const onSamplePosition = useEffectEvent(samplePosition)
  const onAnimateVolumeFactor = useEffectEvent((target: number, duration: number) =>
    volumeFade.animateTo(target, duration),
  )
  const onPrefetchNext = useEffectEvent(() => prefetcher.maybePrefetch(quality))

  useEffect(() => {
    historyRecordedKey.current = ''
    playbackStatusKey.current = ''
    progressPublisher.reset()
    confirmedAudioPosition.current = 0
    pendingSeek.current = null
    lastMediaSessionAt.current = 0
    naturalFadeKey.current = ''
    prefetcher.cancel()
    return () => prefetcher.cancel()
  }, [prefetcher, progressPublisher, quality, songId])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    let retryCancelled = false
    let retryController: AbortController | null = null
    // Read settings at callback time so volume/setting changes do not tear down
    // and rebuild the whole audio pipeline (which also cancels URL retries).
    const getSettings = () => useSettingsStore.getState().settings
    const disconnectAudioCommands = connectAudioCommands({
      prime: options => {
        if (options?.song && session.isResolvedFor(songKey(options.song), quality)) {
          if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) audio.currentTime = 0
          void audio.play().catch(() => undefined)
          return
        }
        const audioPlaying = !audio.paused && !audio.ended
        // A natural outro has already reached `ended` by the time `next()`
        // primes the audio element. Preserve the intent to crossfade into the
        // selected next track even though the outgoing element is no longer
        // actively playing.
        const wasNaturalFade = Boolean(naturalFadeNextSongKey.current && options?.wasPlaying)
        const wasPlaying = Boolean(options ? options.wasPlaying && (audioPlaying || wasNaturalFade) : audioPlaying)
        lastSwitchWasPlaying.current = wasPlaying
        let cached: ReturnType<typeof playbackSourceResolver.peek>
        if (!options?.immediateUrl && options?.song) {
          cached = playbackSourceResolver.peek(options.song, {
            quality,
            enableAutoSwitchSource: getSettings().enableAutoSwitchSource !== false,
          })
        }
        const immediate = selectImmediatePlaybackSource(options?.immediateUrl, options?.immediateDownloadToken, cached)
        if (immediate && options?.song) {
          try {
            const primedKey = songKey(options.song)
            audio.loop = false
            const targetUrl = buildPlaybackUrl(
              immediate.url,
              options.song,
              getSettings(),
              undefined,
              immediate.downloadToken,
            )
            session.markResolved({
              songKey: primedKey,
              quality,
              url: immediate.url,
              downloadToken: immediate.downloadToken,
              fromCache: Boolean(parseCachePlaybackUrl(immediate.url)),
              sourceName: undefined,
            })
            if (!isSameMediaSource(currentMediaSource(audio), targetUrl)) audio.src = targetUrl
            const p = audio.play()
            if (p !== undefined) {
              p.catch(() => {})
            }
            return
          } catch {}
        }
      },
      play: () => {
        const selected = usePlaybackStore.getState().currentSong
        if (!selected || !session.isResolvedFor(songKey(selected), quality)) return
        const requestedSource = currentMediaSource(audio)
        if (!requestedSource) {
          setPlaying(false)
          notify('请选择歌曲后再播放')
          return
        }
        void audio.play().catch(error => {
          // A stale play() rejection must not stop a newer source selected by
          // the user. This is especially common when switching songs quickly.
          const activeSource = currentMediaSource(audio)
          if (
            !isSameMediaSource(activeSource, requestedSource) ||
            !usePlaybackStore.getState().isPlaying ||
            (error instanceof DOMException && error.name === 'AbortError')
          )
            return
          setPlaying(false)
          if (error instanceof DOMException && error.name === 'NotAllowedError') {
            notify('浏览器阻止了自动播放，请点击播放按钮')
          }
        })
      },
      pause: () => audio.pause(),
      position: () => onSamplePosition(),
      seek: time => {
        if (!Number.isFinite(time) || audio.readyState < HTMLMediaElement.HAVE_METADATA) return
        // A seek away from the outro must also cancel its in-flight volume fade.
        if (naturalFadeKey.current) {
          naturalFadeKey.current = ''
          naturalFadeNextSongKey.current = ''
          volumeFade.cancelAnimation()
          volumeFade.factor = 1
          volumeFade.sync()
        }
        const target = Math.max(0, Number.isFinite(audio.duration) ? Math.min(time, audio.duration) : time)
        // Safari reports the pre-seek position for a while after a jump and can
        // keep `seeking` set even when playback already resumed, so the target
        // itself anchors the clock until the decoder catches up.
        pendingSeek.current = beginSeek(target, Date.now())
        confirmedAudioPosition.current = target
        audio.currentTime = target
      },
      volume: next => {
        volumeTarget.current = next
        volumeFade.sync()
      },
    })
    volumeFade.sync()
    const onPlay = () => {
      const state = usePlaybackStore.getState()
      if (
        audio.paused ||
        !session.isResolvedFor(songId, quality) ||
        !state.currentSong ||
        songKey(state.currentSong) !== songId
      )
        return
      if (!state.isPlaying) {
        audio.pause()
        return
      }
      const activeSong = state.currentSong
      if (activeSong) syncMediaSessionMetadata(activeSong)
      setMediaSessionPlaybackState('playing')
      emitPlaybackService({ type: 'play' })
      if (activeSong) {
        const playback = session.resolvedFor(songId, quality)
        const playbackUrl = playback?.url || activeSong.url || ''
        const cacheReference = parseCachePlaybackUrl(playbackUrl)
        if (cacheReference) {
          void playerApi
            .cachePlayback({
              filename: cacheReference.filename,
              folder: cacheReference.folder,
              location: cacheReference.location,
              user: cacheReference.username || '_open',
            })
            .catch(() => undefined)
        }
        const status =
          cacheReference?.folder === 'music'
            ? { message: '下载播放', kind: 'success' as const, key: 'download' }
            : cacheReference?.folder === 'cache'
              ? { message: '命中缓存', kind: 'success' as const, key: 'cache' }
              : playback?.fromCache
                ? { message: '本地播放', kind: 'success' as const, key: 'local' }
                : {
                    message: playback?.sourceName ? `在线播放 · ${playback.sourceName}` : '在线播放',
                    kind: 'info' as const,
                    key: 'online',
                  }
        const statusKey = `${songId}:${quality}:${status.key}:${playback?.sourceName || ''}`
        if (playbackStatusKey.current !== statusKey) {
          playbackStatusKey.current = statusKey
          notifyPlayback(status.message, status.kind)
        }
      }
      const historyKey = `${songId}:${quality}`
      if (activeSong && historyRecordedKey.current !== historyKey) {
        historyRecordedKey.current = historyKey
        recordRecent(activeSong, quality)
      }
    }
    const onPlaying = () => {
      if (!session.isResolvedFor(songId, quality)) return
      const state = usePlaybackStore.getState()
      const activeSong = state.currentSong
      if (audio.paused || !state.isPlaying || !activeSong || songKey(activeSong) !== songId) return
      if (getSettings().enableServerCache) {
        const cacheKey = `${songKey(activeSong)}:${quality}`
        const playback = session.resolvedPlayback
        const cacheUrl =
          playback?.songKey === songKey(activeSong) &&
          playback.quality === quality &&
          playback.url &&
          !playback.fromCache
            ? playback.url
            : undefined
        if (!cacheQueued.current.has(cacheKey) && cacheUrl) {
          cacheQueued.current.add(cacheKey)
          // Reuse the URL that started playback. Resolving the source again
          // here would consume a second custom-source quota for the same song.
          void enqueueCache(activeSong, quality, cacheUrl, {
            cacheLyric: getSettings().enableServerLyricCache !== false,
            embedLyric: getSettings().embedLyricToFile !== false,
            downloadToken: playback?.downloadToken,
          }).catch(() => cacheQueued.current.delete(cacheKey))
        }
      }
      if (crossfadeIncoming.current) {
        crossfadeIncoming.current = false
        void onAnimateVolumeFactor(1, CROSSFADE_DURATION_MS)
      }
      if (!playbackTraceName) return
      const endMark = `${playbackTraceName}:playing-end`
      markPlayerPerformance(endMark)
      measurePlayerPerformance(`${playbackTraceName}:playing`, `${playbackTraceName}:start`, endMark)
    }
    const onPause = () => {
      if (
        !audio.paused ||
        audio.ended ||
        !session.isResolvedFor(songId, quality) ||
        songKey(usePlaybackStore.getState().currentSong ?? {}) !== songId
      )
        return
      setMediaSessionPlaybackState(usePlaybackStore.getState().currentSong ? 'paused' : 'none')
      emitPlaybackService({ type: 'pause' })
    }
    let crossfadeSelection: {
      queue: Song[]
      currentIndex: number
      mode: string
      priorityNextSongKey: string | null
      randomNextSongKey: string | null
      nextSong?: Song
    } | null = null
    const getCrossfadeNextSong = () => {
      let state = usePlaybackStore.getState()
      const cached = crossfadeSelection
      if (
        cached &&
        cached.queue === state.queue &&
        cached.currentIndex === state.currentIndex &&
        cached.mode === state.mode &&
        cached.priorityNextSongKey === state.priorityNextSongKey &&
        cached.randomNextSongKey === state.randomNextSongKey
      )
        return cached.nextSong

      let nextSong: Song | undefined
      const priorityNextSong = state.priorityNextSongKey
        ? state.queue.find(song => songKey(song) === state.priorityNextSongKey)
        : undefined
      const randomNextSong =
        state.mode === 'random' && state.randomNextSongKey
          ? state.queue.find(song => songKey(song) === state.randomNextSongKey)
          : undefined
      if (priorityNextSong || randomNextSong) {
        nextSong = priorityNextSong ?? randomNextSong
      } else if (state.mode !== 'single' && state.queue.length > 1) {
        const nextIndex =
          state.mode === 'random'
            ? (state.queue.map((_, index) => index).filter(index => index !== state.currentIndex)[
                Math.floor(Math.random() * (state.queue.length - 1))
              ] ?? -1)
            : (state.currentIndex + 1) % state.queue.length
        nextSong = state.queue[nextIndex]
        if (state.mode === 'random' && nextSong) {
          usePlaybackStore.getState().setRandomNextSongKey(songKey(nextSong))
          state = usePlaybackStore.getState()
        }
      }
      crossfadeSelection = {
        queue: state.queue,
        currentIndex: state.currentIndex,
        mode: state.mode,
        priorityNextSongKey: state.priorityNextSongKey,
        randomNextSongKey: state.randomNextSongKey,
        nextSong,
      }
      return nextSong
    }
    const onTime = () => {
      if (!session.isResolvedFor(songId, quality)) return
      // `timeupdate` is unreliable on Safari while a FLAC decode is repositioning,
      // so the shared sampler owns the reading instead of the event.
      const currentTime = onSamplePosition() ?? 0
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      const isBackground = typeof document !== 'undefined' && document.hidden
      if (getSettings().enableCrossfade && duration > 0 && currentTime < duration && !isBackground) {
        const nextSong = getCrossfadeNextSong()
        const remaining = duration - currentTime
        if (nextSong && songKey(nextSong) !== songId && remaining <= CROSSFADE_DURATION_MS / 1000 && remaining > 0) {
          const fadeKey = `${songId}:${songKey(nextSong)}`
          if (naturalFadeKey.current !== fadeKey) {
            naturalFadeKey.current = fadeKey
            naturalFadeNextSongKey.current = songKey(nextSong)
            void onAnimateVolumeFactor(0, Math.min(CROSSFADE_DURATION_MS, remaining * 1000))
          }
        } else if (
          naturalFadeKey.current &&
          (!nextSong || songKey(nextSong) === songId || remaining > CROSSFADE_DURATION_MS / 1000)
        ) {
          naturalFadeKey.current = ''
          naturalFadeNextSongKey.current = ''
          volumeFade.cancelAnimation()
          volumeFade.factor = 1
          volumeFade.sync()
        }
      }
      const now = Date.now()
      // Safari can dispatch timeupdate more often than the footer needs. Keep
      // the imperative audio element smooth while limiting store, React and
      // synchronous localStorage work to a modest update rate.
      if (progressPublisher.maybeEmit(currentTime, duration)) {
        onPrefetchNext()
      }
      if (
        usePlaybackStore.getState().currentSong &&
        'mediaSession' in navigator &&
        navigator.mediaSession.setPositionState &&
        Number.isFinite(duration) &&
        duration > 0 &&
        (now - lastMediaSessionAt.current >= 1000 || currentTime === 0)
      ) {
        lastMediaSessionAt.current = now
        try {
          const validDuration = Math.max(0.1, duration)
          const validPosition = Number.isFinite(currentTime) ? Math.max(0, Math.min(currentTime, validDuration)) : 0
          const rate = Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1
          navigator.mediaSession.setPositionState({
            duration: validDuration,
            playbackRate: rate,
            position: validPosition,
          })
        } catch {
          /* browser may reject transient media metadata */
        }
      }
    }
    const onSeeked = () => {
      if (!session.isResolvedFor(songId, quality)) return
      // The decoder has committed, so its reading is authoritative again. The
      // seeked event must always publish, otherwise a seek that Safari reports
      // while `seeking` is still set would be dropped entirely.
      const reading = readMediaClock(audio)
      // WebKit also fires `seeked` while still handing back the pre-seek
      // position. Publishing that would snap the lyrics back for one frame, so
      // keep the target anchor until the sampler sees the decoder arrive.
      const hold = pendingSeek.current
      const keepAnchor = hold !== null && !isSeekSettled(reading, hold)
      // `seeked` itself is fresh evidence of a repositioning, so the grace window
      // restarts here; otherwise a late `seeked` would expire it immediately and
      // publish the stale reading anyway.
      pendingSeek.current = keepAnchor ? { ...hold, refreshedAt: Date.now(), lastReading: null } : null
      const currentTime = keepAnchor ? hold.target : (reading ?? confirmedAudioPosition.current)
      confirmedAudioPosition.current = currentTime
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      progressPublisher.markEmitted()
      emitPlaybackService({ type: 'progress', currentTime, duration })
    }
    const onLoaded = () => {
      if (!session.isResolvedFor(songId, quality)) return
      const state = usePlaybackStore.getState()
      const resumeTime = state.currentTime
      pendingSeek.current = null
      const currentTime = readMediaClock(audio) ?? 0
      confirmedAudioPosition.current = currentTime
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      if (playbackTraceName) {
        const endMark = `${playbackTraceName}:metadata-end`
        markPlayerPerformance(endMark)
        measurePlayerPerformance(`${playbackTraceName}:metadata`, `${playbackTraceName}:start`, endMark, false)
      }
      emitPlaybackService({ type: 'loaded', duration })
      const shouldResume =
        getSettings().autoResume &&
        duration > 0 &&
        resumeTime > 0 &&
        resumeTime < duration &&
        !session.hasRecovery(`resume:${songId}`)
      if (shouldResume) {
        session.markRecovery(`resume:${songId}`)
        if (Math.abs(currentTime - resumeTime) > 0.05) {
          // Wait for seeked before publishing the restored position. WebKit can
          // expose the requested time while the decoder is still seeking.
          pendingSeek.current = beginSeek(resumeTime, Date.now())
          audio.currentTime = resumeTime
          return
        }
      }
      emitPlaybackService({ type: 'progress', currentTime, duration })
    }
    const onEnded = () => {
      const state = usePlaybackStore.getState()
      if (
        !audio.ended ||
        !state.isPlaying ||
        !state.currentSong ||
        songKey(state.currentSong) !== songId ||
        !session.isResolvedFor(songId, quality)
      )
        return
      if (state.mode === 'single' && !state.priorityNextSongKey) {
        volumeFade.cancelAnimation()
        naturalFadeKey.current = ''
        naturalFadeNextSongKey.current = ''
        volumeFade.factor = 1
        volumeFade.sync()
        audio.currentTime = 0
        void audio.play().catch(error => {
          if (error instanceof DOMException && error.name === 'NotAllowedError') {
            setPlaying(false)
            notify('浏览器阻止了自动播放，请点击播放按钮')
          }
        })
        return
      }
      const expectedNaturalFadeTarget = naturalFadeNextSongKey.current
      const transition = state.next()
      if (transition) {
        void transition.then(() => {
          if (audio.ended && usePlaybackStore.getState().currentSong === state.currentSong) {
            setMediaSessionPlaybackState('paused')
            setPlaying(false)
          }
        })
      }
      const nextSong = usePlaybackStore.getState().currentSong
      const nextSongKey = nextSong ? songKey(nextSong) : ''
      if (expectedNaturalFadeTarget && expectedNaturalFadeTarget !== nextSongKey) {
        // The queue may have changed during the outro. Do not carry an old
        // fade target into a different song and leave its volume ramp behind.
        naturalFadeKey.current = ''
        naturalFadeNextSongKey.current = ''
        volumeFade.cancelAnimation()
        volumeFade.factor = 1
        volumeFade.sync()
      }
    }
    const reportPlaybackError = () => {
      const activeSong = usePlaybackStore.getState().currentSong
      if (getSettings().enableAutoDegradeQuality && activeSong && !activeSong.url) {
        const currentQualityIndex = QUALITY_FALLBACKS.indexOf(quality)
        const nextQuality = currentQualityIndex >= 0 ? QUALITY_FALLBACKS[currentQualityIndex + 1] : undefined
        const attemptKey = `${songId}:${quality}`
        if (nextQuality && !session.hasRecovery(attemptKey)) {
          session.markRecovery(attemptKey)
          setQuality(nextQuality)
          notify(`当前音质播放失败，已自动切换到 ${nextQuality}`)
          return
        }
      }
      const message = '播放失败，请尝试切换音质或音源'
      if (playbackTraceName) clearPlayerPerformanceMark(`${playbackTraceName}:start`)
      emitPlaybackService({ type: 'error', message })
      setResolvedError(message)
      notify(message)
    }
    const onError = () => {
      const selected = usePlaybackStore.getState().currentSong
      if (!audio.error || !selected || songKey(selected) !== songId || !session.isResolvedFor(songId, quality)) return
      const activePlayback = session.resolvedFor(songId, quality)
      const refreshKey = `url-refresh:${songId}:${quality}`
      if (
        activePlayback?.songKey === songId &&
        activePlayback.quality === quality &&
        !activePlayback.fromCache &&
        !parseCachePlaybackUrl(activePlayback.url) &&
        !session.hasRecovery(refreshKey)
      ) {
        session.markRecovery(refreshKey)
        playbackSourceResolver.invalidate(selected, {
          quality,
          enableAutoSwitchSource: getSettings().enableAutoSwitchSource !== false,
        })
        retryController?.abort()
        retryController = new AbortController()
        const signal = retryController.signal
        setResolvedError('')
        notifyPlayback('刷新播放链接')
        void playbackSourceResolver
          .resolve(
            selected,
            {
              quality,
              enableAutoSwitchSource: getSettings().enableAutoSwitchSource !== false,
              priority: 'high',
              refresh: true,
            },
            signal,
          )
          .then(async result => {
            const state = usePlaybackStore.getState()
            if (
              retryCancelled ||
              signal.aborted ||
              audioRef.current !== audio ||
              !state.currentSong ||
              songKey(state.currentSong) !== songId ||
              state.quality !== quality
            )
              return
            session.markResolved({
              songKey: songId,
              quality,
              url: result.url,
              downloadToken: result.downloadToken,
              fromCache: Boolean(result.fromCache) || /\/api\/music\/cache\/file\//.test(result.url),
              sourceName: result.sourceName,
            })
            setResolvedUrl(result.url, result.downloadToken)
            const targetPlaybackUrl = buildPlaybackUrl(
              result.url,
              state.currentSong,
              getSettings(),
              undefined,
              result.downloadToken,
            )
            if (!isSameMediaSource(currentMediaSource(audio), targetPlaybackUrl)) {
              audio.src = targetPlaybackUrl
            }
            if (!parseCachePlaybackUrl(result.url) && !result.fromCache) {
              notifyPlayback(result.sourceName ? `连接 · ${result.sourceName}` : '连接在线音源')
            }
            if (state.isPlaying) await audio.play()
          })
          .catch(error => {
            if (retryCancelled || signal.aborted) return
            if (error instanceof DOMException && error.name === 'NotAllowedError') {
              setPlaying(false)
              notify('歌曲已就绪，请点击播放按钮继续')
              return
            }
            reportPlaybackError()
          })
        return
      }
      reportPlaybackError()
    }
    audio.addEventListener('play', onPlay)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('timeupdate', onTime)
    audio.addEventListener('seeked', onSeeked)
    audio.addEventListener('loadedmetadata', onLoaded)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('error', onError)
    return () => {
      disconnectAudioCommands()
      retryCancelled = true
      retryController?.abort()
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('timeupdate', onTime)
      audio.removeEventListener('seeked', onSeeked)
      audio.removeEventListener('loadedmetadata', onLoaded)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('error', onError)
    }
  }, [
    enqueueCache,
    notify,
    notifyPlayback,
    playbackTraceName,
    quality,
    recordRecent,
    setPlaying,
    setQuality,
    setResolvedUrl,
    session,
    songId,
    userName,
    prefetcher,
    progressPublisher,
    volumeFade,
  ])

  useEffect(() => {
    if (!volumeFade.isAnimating) volumeFade.sync()
  }, [muted, volume, volumeFade])

  // Safari can throttle or skip `timeupdate` around a FLAC seek, which froze the
  // footer and the scrolling lyrics until the next event arrived. A 200ms timer
  // matches the publish cadence exactly, so it costs one wake-up per update
  // instead of one per display frame.
  useEffect(() => {
    if (!isPlaying) return
    const tick = () => {
      const audio = audioRef.current
      if (!audio || !session.isResolvedFor(songId, quality)) return
      const position = onSamplePosition()
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      progressPublisher.maybeEmit(position, duration)
    }
    const timer = window.setInterval(tick, PROGRESS_EMIT_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [isPlaying, progressPublisher, quality, session, songId])

  useCrossfadeCleanup({
    enableCrossfade,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  })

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
        setResolvedUrl(null)
        setPlaying(false)
        setResolvedError(error instanceof Error ? error.message : '歌曲解析失败')
        notify(error instanceof Error ? error.message : '歌曲解析失败')
      }
    })()
    return () => {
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
    notify,
    notifyPlayback,
    playbackTraceName,
    quality,
    session,
    setPlaying,
    setResolvedUrl,
    songId,
    userName,
    volumeFade,
  ])

  usePlayRequest({
    isPlaying,
    session,
    volumeFade,
    crossfadeTransition,
    crossfadeIncoming,
    naturalFadeKey,
    naturalFadeNextSongKey,
    audioRef,
  })
  useMediaSessionIntegration(currentSong, audioRef)
  return (
    <>
      <audio ref={audioRef} preload="metadata" aria-label="音乐播放器" />
      {resolvedError && (
        <span className="sr-only" role="alert">
          {resolvedError}
        </span>
      )}
    </>
  )
}
