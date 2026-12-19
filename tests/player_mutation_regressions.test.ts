import { afterEach, expect, spyOn, test } from 'bun:test'
import { playerApi, type LocalQueueFilter } from '../frontend/player/src/react/api'
import { ApiRequestError } from '../frontend/player/src/react/data/request'
import { getSessionGeneration, setSessionScope } from '../frontend/player/src/react/session'
import { NextSongPrefetcher } from '../frontend/player/src/react/audio/next_prefetch'
import { playbackSourceResolver } from '../frontend/player/src/react/source_resolver'
import { previewNextSong, usePlaybackStore } from '../frontend/player/src/react/store/playback'
import { useMediaLibraryStore } from '../frontend/player/src/react/store/media_library'
import { localCacheSong } from '../frontend/player/src/react/local_cache'
import { songKey, type Song } from '../frontend/player/src/react/types'

const first: Song = { id: 'first', source: 'wy', name: '第一项' }
const second: Song = { id: 'second', source: 'wy', name: '第二项' }
const filter: LocalQueueFilter = { folder: 'music', query: '', sort: 'default', revision: 1 }

function markMediaLibraryLoaded(): void {
  useMediaLibraryStore.setState({ loadedAt: Date.now() })
}

afterEach(() => {
  usePlaybackStore.getState().reset()
  useMediaLibraryStore.getState().reset()
  setSessionScope(null)
})

test('switching songs clears the previous playback duration', () => {
  usePlaybackStore.getState().playSong(first, [first, second], 0)
  usePlaybackStore.setState({ currentTime: 30, duration: 180 })
  usePlaybackStore.getState().playSong(second, [first, second], 1)
  expect(usePlaybackStore.getState().currentTime).toBe(0)
  expect(usePlaybackStore.getState().duration).toBe(0)
})

test('replaying the current song keeps its resolved source and duration', () => {
  usePlaybackStore.getState().playSong(first, [first], 0)
  usePlaybackStore.setState({
    currentTime: 30,
    duration: 180,
    resolvedUrl: '/first.mp3',
    resolvedDownloadToken: 'signed-token',
  })
  usePlaybackStore.getState().playSong(first, [first], 0)
  const state = usePlaybackStore.getState()
  expect(state.currentTime).toBe(0)
  expect(state.duration).toBe(180)
  expect(state.resolvedUrl).toBe('/first.mp3')
  expect(state.resolvedDownloadToken).toBe('signed-token')
})

test('removing the current song while paused does not resume playback', () => {
  usePlaybackStore.getState().playSong(first, [first, second], 0)
  usePlaybackStore.setState({ isPlaying: false, resolvedUrl: '/first.mp3', resolvedDownloadToken: 'signed-token' })

  usePlaybackStore.getState().removeFromQueue(0)

  const state = usePlaybackStore.getState()
  expect(state.currentSong).toBe(second)
  expect(state.queue).toEqual([second])
  expect(state.currentIndex).toBe(0)
  expect(state.isPlaying).toBe(false)
  expect(state.resolvedUrl).toBeNull()
  expect(state.resolvedDownloadToken).toBeNull()
})

test('playing a song outside the supplied queue keeps the queue index consistent', () => {
  const outside: Song = { id: 'outside', source: 'wy', name: '队列外歌曲' }
  usePlaybackStore.getState().playSong(outside, [first, second])
  const state = usePlaybackStore.getState()
  expect(state.currentSong).toBe(outside)
  expect(state.queue[state.currentIndex]).toBe(outside)
  expect(state.currentIndex).toBe(0)
})

test('appends and prepends local queue pages without losing the current position', async () => {
  const cacheItem = (id: string) => ({
    id,
    name: id,
    singer: '歌手',
    albumName: '',
    source: 'wy',
    quality: 'flac',
    filename: `${id}.flac`,
    folder: 'music' as const,
    location: 'root',
    rawUsername: 'alice',
    username: 'alice',
    mtime: 1,
    size: 1,
    ext: 'flac',
  })
  const first = cacheItem('first')
  const second = cacheItem('second')
  const queue = [localCacheSong(first, 'alice')]
  const remoteQueue = { token: 'queue-token', total: 2, pageSize: 1, revision: 1, baseOffset: 0, filter }
  const page = spyOn(playerApi, 'localQueuePage').mockResolvedValue({
    data: { data: [second], page: 1, pageSize: 1, total: 2, revision: 1 },
  })
  try {
    usePlaybackStore.setState({
      queue,
      currentIndex: 0,
      currentSong: queue[0],
      mode: 'list',
      remoteQueue,
    })

    usePlaybackStore.getState().next()
    await Bun.sleep(1)

    expect(page).toHaveBeenCalledWith('queue-token', 1)
    expect(usePlaybackStore.getState().currentSong?.id).toBe('second')
    expect(usePlaybackStore.getState().currentIndex).toBe(1)
  } finally {
    page.mockRestore()
  }

  const previousPage = spyOn(playerApi, 'localQueuePage').mockResolvedValue({
    data: { data: [first], page: 0, pageSize: 1, total: 2, revision: 1 },
  })
  try {
    const current = localCacheSong(second, 'alice')
    usePlaybackStore.setState({
      queue: [current],
      currentIndex: 0,
      currentSong: current,
      mode: 'list',
      remoteQueue: { ...remoteQueue, baseOffset: 1 },
    })

    usePlaybackStore.getState().previous()
    await Bun.sleep(1)

    expect(previousPage).toHaveBeenCalledWith('queue-token', 0)
    expect(usePlaybackStore.getState().currentSong?.id).toBe('first')
  } finally {
    previousPage.mockRestore()
  }
})

test('keeps duplicate local songs when appending remote queue pages', async () => {
  const cacheItem = (filename: string) => ({
    id: 'same-song',
    name: 'Same Song',
    singer: '歌手',
    albumName: '',
    source: 'wy',
    quality: 'flac',
    filename,
    folder: 'music' as const,
    location: 'root',
    rawUsername: 'alice',
    username: 'alice',
    mtime: 1,
    size: 1,
    ext: 'flac',
  })
  const first = localCacheSong(cacheItem('first.flac'), 'alice')
  const duplicate = localCacheSong(cacheItem('duplicate.flac'), 'alice')
  const page = spyOn(playerApi, 'localQueuePage').mockResolvedValue({
    data: { data: [cacheItem('duplicate.flac')], page: 1, pageSize: 1, total: 2, revision: 1 },
  })
  try {
    usePlaybackStore.setState({
      queue: [first],
      currentIndex: 0,
      currentSong: first,
      mode: 'list',
      remoteQueue: { token: 'queue-token', total: 2, pageSize: 1, revision: 1, baseOffset: 0, filter },
    })

    usePlaybackStore.getState().next()
    await Bun.sleep(1)

    expect(page).toHaveBeenCalledWith('queue-token', 1)
    expect(usePlaybackStore.getState().queue.map(songKey)).toEqual([songKey(first), songKey(duplicate)])
    expect(usePlaybackStore.getState().currentSong?.url).toContain('duplicate.flac')
  } finally {
    page.mockRestore()
  }
})

test('prefers the local cover endpoint for indexed embedded or cached covers', () => {
  const song = localCacheSong(
    {
      id: 'cover-song',
      name: 'Cover Song',
      singer: 'Singer',
      source: 'wy',
      quality: 'flac',
      filename: 'album/cover-song.flac',
      folder: 'music',
      location: 'root',
      rawUsername: 'alice',
      img: 'https://example.com/remote.jpg',
      coverType: 'cached',
    },
    'alice',
  )

  expect(song.img).toContain('/api/music/cache/cover?')
  expect(song.img).toContain('filename=album%2Fcover-song.flac')
  expect(song.img).toContain('user=alice')
})

test('single repeat only previews an explicit next song', () => {
  const peek = spyOn(playbackSourceResolver, 'peek').mockReturnValue(undefined)
  try {
    usePlaybackStore.setState({
      queue: [first, second],
      currentSong: first,
      currentIndex: 0,
      mode: 'single',
      duration: 100,
      currentTime: 85,
    })
    const prefetch = new NextSongPrefetcher()
    prefetch.maybePrefetch('128k')
    expect(peek).not.toHaveBeenCalled()
    expect(previewNextSong()).toBeUndefined()
    usePlaybackStore.getState().playNext(second)
    peek.mockReturnValue({ result: { url: '/local' }, expiresAt: Date.now() + 1000 })
    prefetch.maybePrefetch('128k')
    expect(peek).toHaveBeenCalledTimes(1)
    expect(peek.mock.calls[0]?.[0]).toBe(second)
    expect(previewNextSong()?.id).toBe(second.id)
    usePlaybackStore.getState().next()
    expect(usePlaybackStore.getState().currentSong?.id).toBe(second.id)
  } finally {
    peek.mockRestore()
  }
})

test('preview and prefetch share the global random position across a paginated queue', () => {
  const random = spyOn(Math, 'random').mockReturnValue(0.95)
  try {
    const queue = Array.from({ length: 100 }, (_, index) => ({ ...first, id: String(index), url: '/local/' + index }))
    usePlaybackStore.setState({
      queue,
      currentSong: queue[0],
      currentIndex: 0,
      mode: 'random',
      duration: 100,
      currentTime: 85,
      remoteQueue: { token: 'snapshot', total: 1000, pageSize: 100, revision: 1, baseOffset: 0, filter },
    })
    new NextSongPrefetcher().maybePrefetch('128k')
    expect(usePlaybackStore.getState().randomNextPosition).toBe(950)
    random.mockReturnValue(0)
    expect(previewNextSong()).toBeUndefined()
    expect(usePlaybackStore.getState().nextPosition()).toBe(950)
  } finally {
    random.mockRestore()
  }
})

test('random local playback can jump to a page outside the attached window', async () => {
  const cacheItem = (id: string) => ({
    id,
    name: id,
    singer: '歌手',
    albumName: '',
    source: 'wy',
    quality: 'flac',
    filename: `${id}.flac`,
    folder: 'music' as const,
    location: 'root',
    rawUsername: 'alice',
    username: 'alice',
    mtime: 1,
    size: 1,
    ext: 'flac',
  })
  const first = cacheItem('first')
  const fourth = cacheItem('fourth')
  const page = spyOn(playerApi, 'localQueuePage').mockResolvedValue({
    data: { data: [fourth], page: 3, pageSize: 1, total: 5, revision: 1 },
  })
  const random = spyOn(Math, 'random').mockReturnValue(0.6)
  try {
    const queue = [localCacheSong(first, 'alice')]
    usePlaybackStore.setState({
      queue,
      currentIndex: 0,
      currentSong: queue[0],
      mode: 'random',
      remoteQueue: { token: 'queue-token', total: 5, pageSize: 1, revision: 1, baseOffset: 0, filter },
    })

    expect(previewNextSong()).toBeUndefined()
    random.mockReturnValue(0)
    await usePlaybackStore.getState().next()

    expect(page).toHaveBeenCalledWith('queue-token', 3)
    expect(usePlaybackStore.getState().currentSong?.id).toBe('fourth')
  } finally {
    page.mockRestore()
    random.mockRestore()
  }
})

test('clears a local remote queue when the server revision changes', async () => {
  const first = { id: 'first', name: 'first', source: 'wy', quality: 'flac' } satisfies Song
  const page = spyOn(playerApi, 'localQueuePage').mockResolvedValue({
    data: { data: [], page: 0, pageSize: 1, total: 2, revision: 2 },
  })
  try {
    usePlaybackStore.setState({
      queue: [first],
      currentIndex: 0,
      currentSong: first,
      mode: 'list',
      remoteQueue: { token: 'queue-token', total: 2, pageSize: 1, revision: 1, baseOffset: 0, filter },
    })

    usePlaybackStore.getState().next()
    await Bun.sleep(1)

    expect(usePlaybackStore.getState().remoteQueue).toBeNull()
    expect(usePlaybackStore.getState().currentSong).toBe(first)
  } finally {
    page.mockRestore()
  }
})

test('wraps local playback at both ends of the complete queue', async () => {
  const items = ['first', 'middle', 'last'].map(id => ({
    id,
    name: id,
    singer: '歌手',
    filename: `${id}.flac`,
    folder: 'music',
    location: 'root',
    rawUsername: 'alice',
  }))
  const page = spyOn(playerApi, 'localQueuePage').mockImplementation(async (_token, index) => ({
    data: { data: [items[index]], page: index, pageSize: 1, total: items.length, revision: 1 },
  }))
  try {
    const last = localCacheSong(items[2])
    usePlaybackStore.setState({
      queue: [last],
      currentSong: last,
      currentIndex: 0,
      remoteQueue: { token: 'queue-token', total: items.length, pageSize: 1, revision: 1, baseOffset: 2, filter },
    })
    await usePlaybackStore.getState().next()
    expect(usePlaybackStore.getState().currentSong?.id).toBe('first')
    usePlaybackStore.getState().previous()
    await Bun.sleep(1)
    expect(usePlaybackStore.getState().currentSong?.id).toBe('last')
  } finally {
    page.mockRestore()
  }
})

test('preserves the local queue after a temporary failure and renews its expired token on retry', async () => {
  const remoteQueue = { token: 'expired-token', total: 2, pageSize: 1, revision: 1, baseOffset: 0, filter }
  const page = spyOn(playerApi, 'localQueuePage')
    .mockRejectedValueOnce(new Error('temporary network failure'))
    .mockRejectedValueOnce(new ApiRequestError('expired', 410, '/api/music/cache/local/queue'))
    .mockResolvedValue({
      data: {
        data: [
          {
            id: 'second',
            name: 'second',
            singer: '歌手',
            filename: 'second.flac',
            folder: 'music',
            location: 'root',
            rawUsername: 'alice',
          },
        ],
        page: 1,
        pageSize: 1,
        revision: 1,
        total: 2,
      },
    })
  const renew = spyOn(playerApi, 'localQueueSnapshot').mockResolvedValue({
    data: { token: 'renewed-token', total: 2, pageSize: 1, revision: 1, expiresAt: Date.now() + 600_000 },
  })
  try {
    usePlaybackStore.setState({ queue: [first], currentSong: first, currentIndex: 0, remoteQueue })
    await usePlaybackStore.getState().next()
    expect(usePlaybackStore.getState().remoteQueue).toBe(remoteQueue)
    expect(usePlaybackStore.getState().currentSong).toBe(first)

    await usePlaybackStore.getState().next()
    expect(renew).toHaveBeenCalledWith(filter)
    expect(page).toHaveBeenLastCalledWith('renewed-token', 1)
    expect(usePlaybackStore.getState().currentSong?.id).toBe('second')
    expect(usePlaybackStore.getState().remoteQueue?.token).toBe('renewed-token')
  } finally {
    page.mockRestore()
    renew.mockRestore()
  }
})

test('a completed download updates its original queue item after switching songs', () => {
  const generation = getSessionGeneration()
  const playback = usePlaybackStore.getState()
  playback.playSong(first, [first, second], 0)
  playback.playSong(second, [first, second], 1)
  playback.setSongUrl(first, '/api/music/cache/file/first.flac?folder=music', generation)
  const state = usePlaybackStore.getState()
  expect(state.currentSong).toBe(second)
  expect(state.queue[0]?.url).toContain('first.flac')
  expect(state.queue[1]?.url).toBeUndefined()
  playback.setSongUrl(second, '/second.flac', generation)
  expect(usePlaybackStore.getState().currentSong?.url).toBe('/second.flac')
})

test('download completion from a previous login cannot alter the new session queue', () => {
  setSessionScope('alice')
  const generation = getSessionGeneration()
  setSessionScope('bob')
  usePlaybackStore.getState().playSong(first, [first], 0)
  usePlaybackStore.getState().setSongUrl(first, '/alice-private.flac', generation)
  expect(usePlaybackStore.getState().currentSong?.url).toBeUndefined()
  expect(usePlaybackStore.getState().queue[0]?.url).toBeUndefined()
})

test.each(['album', 'artist'] as const)('serializes rapid %s saves so the latest collection persists', async kind => {
  const key = kind === 'album' ? 'albums' : 'artists'
  const method = kind === 'album' ? 'saveLibraryAlbums' : 'saveLibraryArtists'
  const writes: Array<{ items: Song[]; finish: () => void }> = []
  let persisted: Song[] = []
  const save = spyOn(playerApi, method).mockImplementation(
    items =>
      new Promise(resolve => {
        writes.push({
          items,
          finish: () => {
            persisted = items
            resolve({ success: true })
          },
        })
      }),
  )
  try {
    useMediaLibraryStore.getState().reset()
    markMediaLibraryLoaded()
    const one = useMediaLibraryStore.getState().toggle(kind, first)
    const two = useMediaLibraryStore.getState().toggle(kind, second)
    await Promise.resolve()
    expect(writes).toHaveLength(1)
    expect(writes[0]?.items.map(item => item.id)).toEqual(['first'])
    writes[0]!.finish()
    await one
    await Promise.resolve()
    expect(writes).toHaveLength(2)
    expect(writes[1]?.items.map(item => item.id)).toEqual(['first', 'second'])
    writes[1]!.finish()
    await two
    expect(persisted.map(item => item.id)).toEqual(['first', 'second'])
    expect(useMediaLibraryStore.getState()[key]).toEqual(persisted)
  } finally {
    save.mockRestore()
  }
})

test('a failed media save rolls back before constructing the next queued save', async () => {
  const save = spyOn(playerApi, 'saveLibraryAlbums')
    .mockRejectedValueOnce(new Error('保存失败'))
    .mockResolvedValue({ success: true })
  try {
    markMediaLibraryLoaded()
    const one = useMediaLibraryStore
      .getState()
      .toggle('album', first)
      .catch(error => error)
    const two = useMediaLibraryStore.getState().toggle('album', second)
    expect(await one).toBeInstanceOf(Error)
    await two
    expect(save.mock.calls[1]?.[0].map(item => item.id)).toEqual(['second'])
    expect(useMediaLibraryStore.getState().albums.map(item => item.id)).toEqual(['second'])
  } finally {
    save.mockRestore()
  }
})

test('reset discards queued media mutations from an old session', async () => {
  let finish: (() => void) | undefined
  const save = spyOn(playerApi, 'saveLibraryAlbums').mockImplementation(
    () =>
      new Promise(resolve => {
        finish = () => resolve({ success: true })
      }),
  )
  try {
    markMediaLibraryLoaded()
    const one = useMediaLibraryStore.getState().toggle('album', first)
    const two = useMediaLibraryStore
      .getState()
      .toggle('album', second)
      .catch(error => error)
    await Promise.resolve()
    useMediaLibraryStore.getState().reset()
    finish!()
    await one
    expect(await two).toBeInstanceOf(Error)
    expect(save).toHaveBeenCalledTimes(1)
    expect(useMediaLibraryStore.getState().albums).toEqual([])
  } finally {
    save.mockRestore()
  }
})
