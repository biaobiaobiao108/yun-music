import { create } from 'zustand'
import { readJson, readString, writeJson, writeString } from '../../../../shared/src/storage'
import { subscribePlaybackService, type PlaybackServiceEvent } from '../playback_service'
import { getSessionGeneration, scopedStorageKey } from '../session'
import type { PlayMode, Song } from '../types'
import { songKey } from '../types'
import { localCacheSong } from '../local_cache'
import { playerApi } from '../api'
import { browserStorage } from './shared'

export type RemoteQueueState = {
  token: string
  total: number
  pageSize: number
  revision: number
  baseOffset: number
  loading: boolean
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
  resolving: boolean
  error: string
  remoteQueue: RemoteQueueState | null
  playSong: (song: Song, queue?: Song[], index?: number, remoteQueue?: RemoteQueueState | null) => void
  toggle: () => void
  setPlaying: (isPlaying: boolean) => void
  setProgress: (time: number, duration?: number) => void
  setVolume: (volume: number) => void
  toggleMute: () => void
  setMode: (mode: PlayMode) => void
  setQuality: (quality: string) => void
  setResolvedUrl: (url: string | null) => void
  attachRemoteQueue: (remoteQueue: RemoteQueueState | null) => void
  setRandomNextSongKey: (key: string | null) => void
  setSongUrl: (song: Song, url: string, sessionGeneration: number) => void
  seek: (time: number) => void
  next: () => void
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
  resolving: false,
  error: '',
  remoteQueue: null,
  // Loading a new song is asynchronous. AudioRuntime owns the actual play
  // call after the new source is ready.
  playSong: (song, queue = get().queue, index, remoteQueue = null) => {
    const wasPlaying = get().isPlaying
    const sameCurrentSong = Boolean(get().currentSong && songKey(get().currentSong as Song) === songKey(song))
    const immediateUrl = typeof song.url === 'string' && song.url ? song.url : undefined
    primeCommand?.({ wasPlaying, immediateUrl, song })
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
      isPlaying: true,
      resolvedUrl: sameCurrentSong ? state.resolvedUrl : null,
      error: '',
      priorityNextSongKey,
      randomNextSongKey: null,
      remoteQueue,
    }
    set(next)
    persistPlaybackNow({ ...get(), ...next })
    if (remoteQueue && nextIndex >= nextQueue.length - 20) void appendRemoteQueuePage()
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
  setResolvedUrl: resolvedUrl => set({ resolvedUrl }),
  attachRemoteQueue: remoteQueue => {
    set({ remoteQueue })
    const state = get()
    if (remoteQueue && state.currentIndex >= state.queue.length - 20) void appendRemoteQueuePage()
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
        if (prioritySong) get().playSong(prioritySong, queue, priorityIndex)
        return
      }
      set({ priorityNextSongKey: null })
    }
    if (mode === 'random' && randomNextSongKey) {
      const randomIndex = queue.findIndex(song => songKey(song) === randomNextSongKey)
      if (randomIndex >= 0 && randomIndex !== currentIndex) {
        const song = queue[randomIndex]
        if (song) get().playSong(song, queue, randomIndex)
        return
      }
      set({ randomNextSongKey: null })
    }
    if (mode === 'random' && remoteQueue && remoteQueue.total > queue.length) {
      const globalIndex = Math.floor(Math.random() * remoteQueue.total)
      void playRemoteQueuePosition(globalIndex)
      return
    }
    if (currentIndex + 1 >= queue.length && remoteQueue && remoteQueue.baseOffset + queue.length < remoteQueue.total) {
      void appendRemoteQueuePage().then(appended => {
        if (appended) get().next()
        else if (!get().remoteQueue) get().next()
      })
      return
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
  },
  previous: () => {
    const { queue, currentIndex, remoteQueue } = get()
    if (!queue.length) return
    if (currentIndex === 0 && remoteQueue && remoteQueue.baseOffset > 0) {
      void prependRemoteQueuePage().then(prepended => {
        if (!prepended) {
          if (!get().remoteQueue && get().queue.length) get().previous()
          return
        }
        const state = get()
        const index = state.currentIndex - 1
        const song = state.queue[index]
        if (song) state.playSong(song, state.queue, index, state.remoteQueue)
      })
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
    set({ queue })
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
      get().playSong(queue[nextIndex], queue, nextIndex)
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

async function fetchRemoteQueuePage(remoteQueue: RemoteQueueState, page: number): Promise<Song[] | null> {
  try {
    const result = await playerApi.localQueuePage(remoteQueue.token, page)
    const data = result.data
    if (!data || data.revision !== remoteQueue.revision) return null
    return data.data.map(item => localCacheSong(item, String(item.rawUsername || '')))
  } catch {
    return null
  }
}

async function appendRemoteQueuePage(): Promise<boolean> {
  const state = usePlaybackStore.getState()
  const remoteQueue = state.remoteQueue
  if (!remoteQueue || remoteQueue.loading) return false
  const nextOffset = remoteQueue.baseOffset + state.queue.length
  if (nextOffset >= remoteQueue.total) return false
  const page = Math.floor(nextOffset / remoteQueue.pageSize)
  usePlaybackStore.setState({ remoteQueue: { ...remoteQueue, loading: true } })
  const songs = await fetchRemoteQueuePage(remoteQueue, page)
  const latest = usePlaybackStore.getState()
  if (latest.remoteQueue?.token !== remoteQueue.token) return false
  if (!songs) {
    usePlaybackStore.setState({ remoteQueue: null })
    return false
  }
  usePlaybackStore.setState({
    queue: [...latest.queue, ...songs],
    remoteQueue: { ...remoteQueue, loading: false },
  })
  return songs.length > 0
}

async function prependRemoteQueuePage(): Promise<boolean> {
  const state = usePlaybackStore.getState()
  const remoteQueue = state.remoteQueue
  if (!remoteQueue || remoteQueue.loading || remoteQueue.baseOffset <= 0) return false
  const page = Math.max(0, Math.floor((remoteQueue.baseOffset - 1) / remoteQueue.pageSize))
  usePlaybackStore.setState({ remoteQueue: { ...remoteQueue, loading: true } })
  const songs = await fetchRemoteQueuePage(remoteQueue, page)
  const latest = usePlaybackStore.getState()
  if (latest.remoteQueue?.token !== remoteQueue.token) return false
  if (!songs) {
    usePlaybackStore.setState({ remoteQueue: null })
    return false
  }
  usePlaybackStore.setState({
    queue: [...songs, ...latest.queue],
    currentIndex: latest.currentIndex + songs.length,
    remoteQueue: {
      ...remoteQueue,
      baseOffset: page * remoteQueue.pageSize,
      loading: false,
    },
  })
  return songs.length > 0
}

async function playRemoteQueuePosition(globalIndex: number) {
  const state = usePlaybackStore.getState()
  const remoteQueue = state.remoteQueue
  if (!remoteQueue || globalIndex < 0 || globalIndex >= remoteQueue.total) return
  const localIndex = globalIndex - remoteQueue.baseOffset
  if (localIndex >= 0 && localIndex < state.queue.length) {
    const song = state.queue[localIndex]
    if (song) state.playSong(song, state.queue, localIndex, remoteQueue)
    return
  }
  const page = Math.floor(globalIndex / remoteQueue.pageSize)
  const songs = await fetchRemoteQueuePage(remoteQueue, page)
  const latest = usePlaybackStore.getState()
  if (latest.remoteQueue?.token !== remoteQueue.token) return
  if (!songs) {
    usePlaybackStore.setState({ remoteQueue: null })
    usePlaybackStore.getState().next()
    return
  }
  const index = globalIndex - page * remoteQueue.pageSize
  const song = songs[index]
  if (!song) return
  latest.playSong(song, songs, index, { ...remoteQueue, baseOffset: page * remoteQueue.pageSize, loading: false })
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
