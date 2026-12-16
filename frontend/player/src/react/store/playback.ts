import { create } from 'zustand'
import { readJson, readString, writeJson, writeString } from '../../../../shared/src/storage'
import { subscribePlaybackService, type PlaybackServiceEvent } from '../playback_service'
import { getSessionGeneration, scopedStorageKey } from '../session'
import type { PlayMode, Song } from '../types'
import { songKey } from '../types'
import { localCacheSong } from '../local_cache'
import { playerApi, type LocalQueueFilter } from '../api'
import { ApiRequestError } from '../data/request'
import { browserStorage } from './shared'
import { usePlayerUiStore } from './ui'

export type RemoteQueueState = {
  token: string
  total: number
  pageSize: number
  revision: number
  baseOffset: number
  filter: LocalQueueFilter
}

export type PlaybackState = {
  queue: Song[]
  currentIndex: number
  currentSong: Song | null
  priorityNextSongKey: string | null
  randomNextSongKey: string | null
  hasHydrated: boolean
  isPlaying: boolean
  currentTime: number
  duration: number
  volume: number
  muted: boolean
  mode: PlayMode
  quality: string
  /** The exact source URL that resolved the current track, kept in memory for download reuse. */
  resolvedUrl: string | null
  /** Signed proof for resolvedUrl; never persisted. */
  resolvedDownloadToken: string | null
  resolving: boolean
  error: string
  remoteQueue: RemoteQueueState | null
  playSong: (
    song: Song,
    queue?: Song[],
    index?: number,
    remoteQueue?: RemoteQueueState | null,
    autoplay?: boolean,
  ) => void
  toggle: () => void
  setPlaying: (isPlaying: boolean) => void
  setProgress: (time: number, duration?: number) => void
  setVolume: (volume: number) => void
  toggleMute: () => void
  setMode: (mode: PlayMode) => void
  setQuality: (quality: string) => void
  setResolvedUrl: (url: string | null, downloadToken?: string | null) => void
  attachRemoteQueue: (remoteQueue: RemoteQueueState | null) => void
  setRandomNextSongKey: (key: string | null) => void
  setSongUrl: (song: Song, url: string, sessionGeneration: number) => void
  seek: (time: number) => void
  next: () => void | Promise<void>
  previous: () => void
  enqueue: (songs: Song[]) => void
  moveQueueItem: (fromIndex: number, toIndex: number) => void
  playNext: (song: Song) => void
  removeFromQueue: (index: number) => void
  clearQueue: () => void
  reset: () => void
  hydrate: () => void
}

let playCommand: () => void = () => undefined
let pauseCommand: () => void = () => undefined
let seekCommand: (time: number) => void = () => undefined
let volumeCommand: (volume: number) => void = () => undefined
let readAudioPosition: (() => number | null) | null = null
let lastPlaybackPersistAt = 0
let playbackSelection = 0
type PersistedPlaybackState = Pick<
  PlaybackState,
  'currentSong' | 'currentIndex' | 'currentTime' | 'queue' | 'mode' | 'quality' | 'priorityNextSongKey'
>
const MAX_PERSISTED_QUEUE_LENGTH = 300
type PlaybackPersistHandle = number | ReturnType<typeof setTimeout>
let pendingPlaybackTime: number | null = null
let playbackPersistHandle: PlaybackPersistHandle | null = null

export type AudioCommandOptions = {
  wasPlaying?: boolean
  immediateUrl?: string
  immediateDownloadToken?: string
  song?: Song
}

let primeCommand: ((options?: AudioCommandOptions) => void) | null = null

export function connectAudioCommands(commands: {
  play: () => void
  pause: () => void
  seek: (time: number) => void
  volume: (volume: number) => void
  prime?: (options?: AudioCommandOptions) => void
  position?: () => number | null
}): () => void {
  playCommand = commands.play
  pauseCommand = commands.pause
  seekCommand = commands.seek
  volumeCommand = commands.volume
  primeCommand = commands.prime ?? null
  readAudioPosition = commands.position ?? null
  return () => {
    if (seekCommand !== commands.seek) return
    playCommand = () => undefined
    pauseCommand = () => undefined
    seekCommand = () => undefined
    volumeCommand = () => undefined
    primeCommand = null
    readAudioPosition = null
  }
}

/** Read the media clock without publishing per-frame React state. */
export function readPlaybackPosition(): number | null {
  const state = usePlaybackStore.getState()
  if (!state.currentSong) return null
  // The media clock stops during Safari seeks and buffering; wall time does not.
  if (readAudioPosition) return readAudioPosition()
  return state.currentTime
}

export function pausePlaybackCommand(): void {
  pauseCommand()
}

const initialVolume = (() => {
  const value = Number(readString(browserStorage(), 'lx_volume', '0.8'))
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.8
})()

function persistPlayback(state: PersistedPlaybackState): void {
  let playlist = state.queue
  let index = state.currentIndex
  let song = state.currentSong
  if (song) {
    const currentKey = songKey(song)
    if (!playlist[index] || songKey(playlist[index] as Song) !== currentKey) {
      index = playlist.findIndex(item => songKey(item) === currentKey)
    }
    if (index < 0) {
      playlist = [song, ...playlist]
      index = 0
    }
  } else {
    index = -1
  }
  if (playlist.length > MAX_PERSISTED_QUEUE_LENGTH) {
    const start = index >= 0 ? Math.min(index, playlist.length - MAX_PERSISTED_QUEUE_LENGTH) : 0
    playlist = playlist.slice(start, start + MAX_PERSISTED_QUEUE_LENGTH)
    if (index >= 0) index -= start
  }
  song = index >= 0 ? (playlist[index] ?? null) : null
  writeJson(browserStorage(), scopedStorageKey('lx_playback_state'), {
    song,
    index,
    time: state.currentTime,
    playlist,
    playMode: state.mode,
    quality: state.quality,
    priorityNextSongKey: state.priorityNextSongKey,
    timestamp: Date.now(),
  })
}

function persistPlaybackTime(currentTime: number): void {
  if (!Number.isFinite(currentTime) || currentTime < 0) return
  writeString(browserStorage(), scopedStorageKey('lx_playback_time'), String(currentTime))
}

function cancelScheduledPlaybackPersist(): void {
  if (playbackPersistHandle === null) return
  const idleWindow =
    typeof window === 'undefined'
      ? null
      : (window as Window & {
          cancelIdleCallback?: (handle: number) => void
        })
  if (idleWindow?.cancelIdleCallback && typeof playbackPersistHandle === 'number') {
    idleWindow.cancelIdleCallback(playbackPersistHandle)
  } else {
    clearTimeout(playbackPersistHandle as ReturnType<typeof setTimeout>)
  }
  playbackPersistHandle = null
}

function persistPlaybackNow(state: PersistedPlaybackState): void {
  cancelScheduledPlaybackPersist()
  pendingPlaybackTime = null
  persistPlayback(state)
  persistPlaybackTime(state.currentTime)
}

function schedulePlaybackTimePersist(currentTime: number): void {
  pendingPlaybackTime = currentTime
  if (playbackPersistHandle !== null) return

  const flush = () => {
    playbackPersistHandle = null
    const next = pendingPlaybackTime
    pendingPlaybackTime = null
    if (next !== null) persistPlaybackTime(next)
  }
  const idleWindow =
    typeof window === 'undefined'
      ? null
      : (window as Window & {
          requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
        })
  playbackPersistHandle = idleWindow?.requestIdleCallback
    ? idleWindow.requestIdleCallback(flush, { timeout: 1200 })
    : setTimeout(flush, 180)
}

export const usePlaybackStore = create<PlaybackState>((set, get) => ({
  queue: [],
  currentIndex: -1,
  currentSong: null,
  priorityNextSongKey: null,
  randomNextSongKey: null,
  hasHydrated: false,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: initialVolume,
  muted: initialVolume === 0,
  mode: (['list', 'single', 'random'] as PlayMode[]).includes(
    readString(browserStorage(), 'lx_play_mode', 'list') as PlayMode,
  )
    ? (readString(browserStorage(), 'lx_play_mode', 'list') as PlayMode)
    : 'list',
  quality: 'flac',
  resolvedUrl: null,
  resolvedDownloadToken: null,
  resolving: false,
  error: '',
  remoteQueue: null,
  // Loading a new song is asynchronous. AudioRuntime owns the actual play
  // call after the new source is ready.
  playSong: (song, queue = get().queue, index, remoteQueue = null, autoplay = true) => {
    playbackSelection++
    const wasPlaying = get().isPlaying
    const sameCurrentSong = Boolean(get().currentSong && songKey(get().currentSong as Song) === songKey(song))
    const immediateUrl = typeof song.url === 'string' && song.url ? song.url : undefined
    if (autoplay) primeCommand?.({ wasPlaying, immediateUrl, song })
    const key = songKey(song)
    let nextQueue = queue.length ? queue : [song]
    let nextIndex = typeof index === 'number' ? index : -1
    if (nextIndex < 0 || !nextQueue[nextIndex] || songKey(nextQueue[nextIndex]) !== key) {
      nextIndex = nextQueue.findIndex(item => songKey(item) === key)
    }
    if (nextIndex < 0) {
      nextQueue = [song, ...nextQueue]
      nextIndex = 0
    }
    const state = get()
    const priorityNextSongKey = state.priorityNextSongKey === key ? null : state.priorityNextSongKey
    const next = {
      currentSong: song,
      queue: nextQueue,
      currentIndex: nextIndex,
      currentTime: 0,
      duration: sameCurrentSong ? state.duration : 0,
      isPlaying: autoplay,
      resolvedUrl: sameCurrentSong ? state.resolvedUrl : null,
      resolvedDownloadToken: sameCurrentSong ? state.resolvedDownloadToken : null,
      error: '',
      priorityNextSongKey,
      randomNextSongKey: null,
      remoteQueue,
    }
    set(next)
    persistPlaybackNow({ ...get(), ...next })
    if (remoteQueue && nextIndex >= nextQueue.length - 20) prefetchRemoteQueuePage()
  },
  toggle: () => {
    if (!get().currentSong) return
    if (get().isPlaying) {
      pauseCommand()
      set({ isPlaying: false })
      persistPlaybackNow(get())
    } else {
      playCommand()
      set({ isPlaying: true })
    }
  },
  setPlaying: isPlaying => {
    set({ isPlaying })
    if (!isPlaying) persistPlaybackNow(get())
  },
  setProgress: (currentTime, duration) => {
    set({ currentTime, ...(duration !== undefined ? { duration } : {}) })
    const now = Date.now()
    if (now - lastPlaybackPersistAt >= 5000) {
      lastPlaybackPersistAt = now
      schedulePlaybackTimePersist(currentTime)
    }
  },
  setVolume: volume => {
    const next = Math.min(1, Math.max(0, volume))
    writeString(browserStorage(), 'lx_volume', String(next))
    volumeCommand(next)
    set({ volume: next, muted: next === 0 })
  },
  toggleMute: () => {
    const state = get()
    if (!state.muted) {
      volumeCommand(0)
      set({ muted: true })
      return
    }
    const restored = state.volume > 0 ? state.volume : 0.8
    writeString(browserStorage(), 'lx_volume', String(restored))
    volumeCommand(restored)
    set({ volume: restored, muted: false })
  },
  setMode: mode => {
    writeString(browserStorage(), 'lx_play_mode', mode)
    set({ mode, randomNextSongKey: null })
    persistPlaybackNow({ ...get(), mode })
  },
  setQuality: quality => {
    const next = String(quality || 'flac')
    set({ quality: next })
    persistPlaybackNow({ ...get(), quality: next })
  },
  setResolvedUrl: (resolvedUrl, downloadToken = null) => set({ resolvedUrl, resolvedDownloadToken: downloadToken }),
  attachRemoteQueue: remoteQueue => {
    set({ remoteQueue })
    const state = get()
    if (remoteQueue && state.currentIndex >= state.queue.length - 20) prefetchRemoteQueuePage()
  },
  setRandomNextSongKey: key => {
    const state = get()
    const validKey =
      state.mode === 'random' &&
      key &&
      key !== (state.currentSong ? songKey(state.currentSong) : '') &&
      state.queue.some(song => songKey(song) === key)
        ? key
        : null
    set({ randomNextSongKey: validKey })
  },
  setSongUrl: (song, url, sessionGeneration) => {
    if (sessionGeneration !== getSessionGeneration()) return
    const state = get()
    const targetKey = songKey(song)
    const currentSong =
      state.currentSong && songKey(state.currentSong) === targetKey ? { ...state.currentSong, url } : state.currentSong
    const queue = state.queue.map(item => (songKey(item) === targetKey ? { ...item, url } : item))
    set({ currentSong, queue })
    persistPlaybackNow({ ...state, currentSong, queue })
  },
  seek: time => {
    if (!Number.isFinite(time)) return
    const duration = get().duration
    // Before metadata arrives the audio element ignores seeks; publishing the
    // requested position only makes the UI jump and then snap back.
    if (!(duration > 0)) return
    time = Math.max(0, Math.min(time, duration))
    seekCommand(time)
    set({ currentTime: time })
  },
  next: () => {
    const { queue, currentIndex, mode, priorityNextSongKey, randomNextSongKey, remoteQueue } = get()
    if (!queue.length) return
    if (priorityNextSongKey) {
      const priorityIndex = queue.findIndex(song => songKey(song) === priorityNextSongKey)
      if (priorityIndex >= 0) {
        const prioritySong = queue[priorityIndex]
        if (prioritySong) get().playSong(prioritySong, queue, priorityIndex, remoteQueue)
        return
      }
      set({ priorityNextSongKey: null })
    }
    if (mode === 'random' && randomNextSongKey) {
      const randomIndex = queue.findIndex(song => songKey(song) === randomNextSongKey)
      if (randomIndex >= 0 && randomIndex !== currentIndex) {
        const song = queue[randomIndex]
        if (song) get().playSong(song, queue, randomIndex, remoteQueue)
        return
      }
      set({ randomNextSongKey: null })
    }
    if (mode === 'random' && remoteQueue && remoteQueue.total > queue.length) {
      const current = remoteQueue.baseOffset + currentIndex
      const random = Math.floor(Math.random() * (remoteQueue.total - 1))
      return loadRemoteQueuePosition(random >= current ? random + 1 : random, true)
    }
    if (remoteQueue && remoteQueue.total > queue.length && mode !== 'random' && currentIndex + 1 >= queue.length) {
      return loadRemoteQueuePosition((remoteQueue.baseOffset + currentIndex + 1) % remoteQueue.total, true)
    }
    let index = (currentIndex + 1) % queue.length
    if (mode === 'random') {
      if (queue.length > 1) {
        let nextIndex = Math.floor(Math.random() * (queue.length - 1))
        if (nextIndex >= currentIndex) nextIndex += 1
        index = nextIndex
      } else {
        index = 0
      }
    }
    const song = queue[index]
    if (song) get().playSong(song, queue, index, remoteQueue)
    return undefined
  },
  previous: () => {
    const { queue, currentIndex, remoteQueue } = get()
    if (!queue.length) return
    if (currentIndex === 0 && remoteQueue && remoteQueue.total > queue.length) {
      const globalIndex = (remoteQueue.baseOffset + remoteQueue.total - 1) % remoteQueue.total
      void loadRemoteQueuePosition(globalIndex, true)
      return
    }
    const index = (currentIndex - 1 + queue.length) % queue.length
    const song = queue[index]
    if (song) get().playSong(song, queue, index, remoteQueue)
  },
  enqueue: songs => {
    const current = get().queue
    const queuedKeys = new Set(current.map(songKey))
    const additions = songs.filter(song => {
      const key = songKey(song)
      if (queuedKeys.has(key)) return false
      queuedKeys.add(key)
      return true
    })
    const queue = [...current, ...additions]
    set({ queue, ...(additions.length ? { remoteQueue: null } : {}) })
    persistPlaybackNow({ ...get(), queue })
  },
  moveQueueItem: (fromIndex, toIndex) => {
    const state = get()
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= state.queue.length ||
      toIndex >= state.queue.length
    )
      return
    const queue = [...state.queue]
    const [song] = queue.splice(fromIndex, 1)
    if (!song) return
    queue.splice(toIndex, 0, song)
    const currentIndex = state.currentSong
      ? queue.findIndex(item => songKey(item) === songKey(state.currentSong as Song))
      : -1
    const priorityNextSongKey =
      state.priorityNextSongKey && queue.some(item => songKey(item) === state.priorityNextSongKey)
        ? state.priorityNextSongKey
        : null
    set({ queue, currentIndex, priorityNextSongKey, remoteQueue: null })
    persistPlaybackNow({ ...state, queue, currentIndex, priorityNextSongKey })
  },
  playNext: song => {
    const state = get()
    const key = songKey(song)
    if (!key || (state.currentSong && songKey(state.currentSong) === key)) return
    const existingIndex = state.queue.findIndex(item => songKey(item) === key)
    const queuedSong = existingIndex >= 0 ? state.queue[existingIndex] : song
    const queue = state.queue.filter(item => songKey(item) !== key)
    const currentKey = state.currentSong ? songKey(state.currentSong) : ''
    const currentIndexBeforeInsert = currentKey ? queue.findIndex(item => songKey(item) === currentKey) : -1
    const insertAt = currentIndexBeforeInsert >= 0 ? currentIndexBeforeInsert + 1 : 0
    queue.splice(insertAt, 0, queuedSong)
    if (currentIndexBeforeInsert < 0) {
      get().playSong(queuedSong, queue, insertAt)
      return
    }
    const currentIndex = queue.findIndex(item => songKey(item) === currentKey)
    const next = { ...state, queue, currentIndex, priorityNextSongKey: key }
    set({ queue, currentIndex, priorityNextSongKey: key, randomNextSongKey: null, remoteQueue: null })
    persistPlaybackNow(next)
  },
  removeFromQueue: index => {
    const state = get()
    if (index < 0 || index >= state.queue.length) return
    const removingCurrent = state.currentIndex === index
    const removedSongKey = songKey(state.queue[index] as Song)
    const queue = state.queue.filter((_, itemIndex) => itemIndex !== index)
    if (!queue.length) {
      pauseCommand()
      set({
        queue: [],
        currentIndex: -1,
        currentSong: null,
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        resolvedUrl: null,
        resolvedDownloadToken: null,
        priorityNextSongKey: null,
        randomNextSongKey: null,
        remoteQueue: null,
      })
      persistPlaybackNow({
        ...state,
        queue: [],
        currentIndex: -1,
        currentSong: null,
        currentTime: 0,
        priorityNextSongKey: null,
      })
      return
    }
    if (removingCurrent) {
      const nextIndex = Math.min(index, queue.length - 1)
      get().playSong(queue[nextIndex], queue, nextIndex, undefined, state.isPlaying)
      return
    }
    const currentIndex = state.currentIndex > index ? state.currentIndex - 1 : state.currentIndex
    const currentSong = currentIndex >= 0 ? (queue[currentIndex] ?? null) : null
    const priorityNextSongKey = state.priorityNextSongKey === removedSongKey ? null : state.priorityNextSongKey
    const randomNextSongKey = state.randomNextSongKey === removedSongKey ? null : state.randomNextSongKey
    set({ queue, currentIndex, currentSong, priorityNextSongKey, randomNextSongKey, remoteQueue: null })
    persistPlaybackNow({ ...state, queue, currentIndex, currentSong, priorityNextSongKey })
  },
  clearQueue: () => {
    const state = get()
    if (
      !state.queue.length &&
      !state.currentSong &&
      !state.isPlaying &&
      state.currentIndex < 0 &&
      state.currentTime === 0 &&
      state.duration === 0 &&
      !state.resolvedUrl &&
      !state.resolving &&
      !state.error &&
      !state.priorityNextSongKey
    )
      return
    pauseCommand()
    const cleared = {
      queue: [],
      currentIndex: -1,
      currentSong: null,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      resolvedUrl: null,
      resolvedDownloadToken: null,
      resolving: false,
      error: '',
      priorityNextSongKey: null,
      randomNextSongKey: null,
      remoteQueue: null,
    }
    set(cleared)
    persistPlaybackNow({ ...state, ...cleared })
  },
  reset: () => {
    pauseCommand()
    cancelScheduledPlaybackPersist()
    pendingPlaybackTime = null
    lastPlaybackPersistAt = 0
    set({
      queue: [],
      currentIndex: -1,
      currentSong: null,
      priorityNextSongKey: null,
      randomNextSongKey: null,
      hasHydrated: false,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      mode: 'list',
      quality: 'flac',
      resolvedUrl: null,
      resolvedDownloadToken: null,
      resolving: false,
      error: '',
      remoteQueue: null,
    })
  },
  hydrate: () => {
    const saved = readJson<{
      song?: Song
      index?: number
      time?: number
      playlist?: Song[]
      playMode?: PlayMode
      quality?: string
      priorityNextSongKey?: string | null
    }>(browserStorage(), scopedStorageKey('lx_playback_state'), {})
    const savedTimeText = readString(browserStorage(), scopedStorageKey('lx_playback_time'), '')
    const savedTime = savedTimeText ? Number(savedTimeText) : Number.NaN
    const queue = Array.isArray(saved.playlist) ? saved.playlist : []
    const savedIndex = Number.isInteger(saved.index) ? Number(saved.index) : -1
    const matchingIndex = saved.song ? queue.findIndex(song => songKey(song) === songKey(saved.song as Song)) : -1
    const currentIndex = queue.length
      ? matchingIndex >= 0
        ? matchingIndex
        : Math.min(Math.max(savedIndex, 0), queue.length - 1)
      : -1
    const currentSong = currentIndex >= 0 ? (queue[currentIndex] ?? null) : null
    const requestedNextKey = typeof saved.priorityNextSongKey === 'string' ? saved.priorityNextSongKey : null
    set({
      hasHydrated: true,
      currentSong,
      currentIndex,
      currentTime:
        currentSong && Number.isFinite(savedTime)
          ? Math.max(0, savedTime)
          : currentSong && Number.isFinite(saved.time)
            ? Math.max(0, Number(saved.time))
            : 0,
      queue,
      mode: saved.playMode ?? get().mode,
      quality: saved.quality ?? 'flac',
      priorityNextSongKey:
        requestedNextKey && queue.some(song => songKey(song) === requestedNextKey) ? requestedNextKey : null,
      randomNextSongKey: null,
      remoteQueue: null,
    })
  },
}))

type RemoteQueuePageResult =
  { kind: 'page'; token: string; songs: Song[] } | { kind: 'stale' } | { kind: 'unavailable' }

const pendingRemotePages = new Map<string, Promise<RemoteQueuePageResult>>()

async function fetchRemoteQueuePage(remoteQueue: RemoteQueueState, page: number): Promise<RemoteQueuePageResult> {
  let token = remoteQueue.token
  try {
    const response = await playerApi.localQueuePage(token, page).catch(async (error: unknown) => {
      if (!(error instanceof ApiRequestError) || error.status !== 410) throw error
      const { data: renewed } = await playerApi.localQueueSnapshot(remoteQueue.filter)
      if (!renewed) throw new Error('无法恢复本地播放队列')
      if (
        renewed.revision !== remoteQueue.revision ||
        renewed.total !== remoteQueue.total ||
        renewed.pageSize !== remoteQueue.pageSize
      )
        return null
      token = renewed.token
      return playerApi.localQueuePage(token, page)
    })
    if (response === null || (response.data && response.data.revision !== remoteQueue.revision))
      return { kind: 'stale' }

    const data = response.data
    const expectedLength = Math.min(remoteQueue.pageSize, remoteQueue.total - page * remoteQueue.pageSize)
    if (!data || data.page !== page || data.total !== remoteQueue.total || data.data.length !== expectedLength)
      return { kind: 'unavailable' }

    return { kind: 'page', token, songs: data.data.map(item => localCacheSong(item, item.rawUsername)) }
  } catch (error) {
    return error instanceof ApiRequestError && error.status === 409 ? { kind: 'stale' } : { kind: 'unavailable' }
  }
}

function prefetchRemoteQueuePage() {
  const { remoteQueue, queue } = usePlaybackStore.getState()
  if (!remoteQueue) return
  const nextOffset = remoteQueue.baseOffset + queue.length
  if (nextOffset < remoteQueue.total) void loadRemoteQueuePosition(nextOffset, false)
}

async function loadRemoteQueuePosition(position: number, play: boolean): Promise<void> {
  const state = usePlaybackStore.getState()
  const remoteQueue = state.remoteQueue
  if (!remoteQueue || position < 0 || position >= remoteQueue.total) return

  const localIndex = position - remoteQueue.baseOffset
  if (localIndex >= 0 && localIndex < state.queue.length) {
    if (play) state.playSong(state.queue[localIndex], state.queue, localIndex, remoteQueue)
    return
  }

  const selection = playbackSelection
  const page = Math.floor(position / remoteQueue.pageSize)
  const requestKey = `${remoteQueue.token}:${page}`
  let pending = pendingRemotePages.get(requestKey)
  if (!pending) {
    pending = fetchRemoteQueuePage(remoteQueue, page).finally(() => pendingRemotePages.delete(requestKey))
    pendingRemotePages.set(requestKey, pending)
  }
  const result = await pending
  const latest = usePlaybackStore.getState()
  const active = latest.remoteQueue
  if (!active || active.filter !== remoteQueue.filter || (play && playbackSelection !== selection)) return

  if (result.kind !== 'page') {
    if (!play) return
    if (result.kind === 'stale') {
      usePlaybackStore.setState({ remoteQueue: null })
      usePlayerUiStore.getState().notifyPlayback('本地音乐已更新，请重新选择歌曲', 'warning')
    } else {
      usePlayerUiStore.getState().notifyPlayback('暂时无法加载播放队列，请重试', 'warning')
    }
    return
  }

  const pageOffset = page * active.pageSize
  let queue = latest.queue
  let baseOffset = active.baseOffset
  if (pageOffset === baseOffset + queue.length) {
    queue = [...queue, ...result.songs]
  } else if (pageOffset + result.songs.length === baseOffset) {
    if (!play) return
    queue = [...result.songs, ...queue]
    baseOffset = pageOffset
  } else if (position < baseOffset || position >= baseOffset + queue.length) {
    if (!play) return
    queue = result.songs
    baseOffset = pageOffset
  }

  const token = active.token === remoteQueue.token ? result.token : active.token
  const nextQueue = { ...active, token, baseOffset }
  if (play) {
    const index = position - baseOffset
    latest.playSong(queue[index], queue, index, nextQueue)
  } else if (queue !== latest.queue) {
    usePlaybackStore.setState({ queue, remoteQueue: nextQueue })
  }
}

export function connectPlaybackServiceStore(): () => void {
  return subscribePlaybackService((event: PlaybackServiceEvent) => {
    const state = usePlaybackStore.getState()
    if (event.type === 'play') state.setPlaying(true)
    else if (event.type === 'pause') state.setPlaying(false)
    else if (event.type === 'progress') state.setProgress(event.currentTime, event.duration)
    else if (event.type === 'loaded') usePlaybackStore.setState({ duration: event.duration })
    else if (event.type === 'error') usePlaybackStore.setState({ isPlaying: false, error: event.message })
  })
}
