import { requestJson, type RequestPolicy, type RequestPriority } from './data/request'
import { scopedStorageKey } from './session'
import { readJson, writeJson } from '../../../shared/src/storage'
import type { RuntimeConfig } from '../../../shared/src/runtime'
import { songKey, type LyricLine, type LyricWord, type Song } from './types'

export type PlayerConfig = RuntimeConfig & {
  'player.enableAuth'?: boolean
  'user.enablePublicRestriction'?: boolean
  'user.enablePublicFavorites'?: boolean
  'user.enablePublicNonAdminLocalMusic'?: boolean
}
export type SearchType = 'song' | 'singer' | 'album' | 'playlist'
export type PlaylistDetail = Record<string, unknown> & { list: Song[]; total: number; page: number; limit: number }
export const PLAYLIST_ICON_OPTIONS = [
  { key: 'music', label: '通用' },
  { key: 'heart', label: '心动' },
  { key: 'moon', label: '夜晚' },
  { key: 'sun', label: '晴朗' },
  { key: 'cloud-rain', label: '雨天' },
  { key: 'fire', label: '热烈' },
  { key: 'leaf', label: '放松' },
  { key: 'bolt', label: '能量' },
] as const
export type PlaylistIconKey = (typeof PLAYLIST_ICON_OPTIONS)[number]['key']

const playlistIconKeys = new Set<PlaylistIconKey>(PLAYLIST_ICON_OPTIONS.map(option => option.key))

export function playlistIcon(value: unknown): PlaylistIconKey {
  return typeof value === 'string' && playlistIconKeys.has(value as PlaylistIconKey)
    ? (value as PlaylistIconKey)
    : 'music'
}

export type UserPlaylist = Record<string, unknown> & {
  id: string | number
  name: string
  list?: Song[]
  source?: string
  sourceListId?: string | number
  icon?: PlaylistIconKey
  img?: string
  pic?: string
  picUrl?: string
  image?: string
}
export type UserListData = { defaultList?: Song[]; loveList?: Song[]; userList?: UserPlaylist[] }
export type PlayHistoryItem = Song & { playedAt?: number; quality?: string }
export type PlayHistoryData = { items: PlayHistoryItem[]; revision: number; unchanged?: boolean }
export type CacheTask = Record<string, unknown> & {
  id?: string
  songKey?: string
  status?: string
  progress?: number
  name?: string
  songInfo?: Song
  quality?: string
  requestedQuality?: string
  total?: number
  received?: number
  errorMsg?: string
}
export type CacheStats = Record<string, unknown> & {
  cache?: { totalSize?: number; fileCount?: number }
  music?: { totalSize?: number; fileCount?: number }
  cacheSize?: number
  musicSize?: number
  cacheCount?: number
  musicCount?: number
}
export type CacheItem = Record<string, unknown> & {
  id: string
  songmid?: string | number
  name: string
  singer: string
  albumName?: string
  img?: string
  source?: string
  quality?: string
  filename: string
  folder: 'cache' | 'music' | string
  location?: 'data' | 'root' | string
  rawUsername?: string
  username?: string
  size?: number
  mtime?: number
  hasCover?: boolean
  coverType?: 'embedded' | 'cached' | 'remote' | 'none'
  hasLyric?: boolean
  songInfo?: Song
}
export type CacheCheckResult = {
  exists?: boolean
  filename?: string
  folder?: 'cache' | 'music'
  location?: string
  foundIn?: string
  quality?: string
  url?: string
}
export type CachePage = {
  data: CacheItem[]
  page: number
  pageSize: number
  total: number
  filtered: number
  size: number
  counts: { all: number; cache: number; music: number }
  filteredCounts: { all: number; cache: number; music: number }
  revision: number
}
export type CacheSyncStatus = {
  state: 'idle' | 'scanning' | 'done' | 'error'
  startedAt?: number
  finishedAt?: number
  scannedFiles?: number
  changedFiles?: number
  deletedFiles?: number
  error?: string
}
export type LocalQueueFilter = {
  folder: 'all' | 'cache' | 'music'
  query: string
  sort: string
  revision: number
}
export type LocalQueueSnapshot = {
  token: string
  total: number
  pageSize: number
  revision: number
  expiresAt: number
}
export type LocalQueuePage = {
  data: CacheItem[]
  page: number
  pageSize: number
  total: number
  revision: number
}
export type CommentItem = Record<string, unknown> & {
  userName?: string
  text?: string
  time?: number | string
  timeStr?: string
  likedCount?: number
  location?: string
  avatar?: string
  reply?: CommentItem[]
}

export const playerApi = {
  config: () => requestJson<PlayerConfig>('/api/music/config'),
  verify: () => requestJson<{ valid: boolean }>('/api/music/auth/verify'),
  login: (password: string) =>
    requestJson<{ success: boolean }>('/api/music/auth', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => requestJson('/api/music/auth/logout', { method: 'POST' }),
  userVerify: () => requestJson<{ valid: boolean; username?: string }>('/api/user/auth/verify'),
  userLogin: (username: string, password: string) =>
    requestJson<{ success: boolean; username: string }>('/api/user/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  userLogout: () => requestJson('/api/user/logout', { method: 'POST' }),
  search: (
    query: string,
    source: string,
    type: SearchType,
    page: number,
    signal?: AbortSignal,
    policy?: RequestPolicy,
  ) =>
    requestJson<Song[]>(
      `/api/music/search?name=${encodeURIComponent(query)}&source=${encodeURIComponent(source)}&type=${type}&page=${page}&limit=40`,
      { signal, ...policy },
    ),
  tips: (query: string, source: string, signal?: AbortSignal) =>
    requestJson<string[]>(
      `/api/music/tipSearch?name=${encodeURIComponent(query)}&source=${encodeURIComponent(source)}`,
      { signal },
    ),
  artistDetail: (source: string, id: string, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<unknown>(`/api/music/artistDetail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`, {
      signal,
      ...policy,
    }),
  artistSongs: (
    source: string,
    id: string,
    order = 'hot',
    page = 1,
    limit = 40,
    signal?: AbortSignal,
    policy?: RequestPolicy,
  ) =>
    requestJson<unknown>(
      `/api/music/artistSongs?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&order=${encodeURIComponent(order)}&page=${page}&limit=${limit}`,
      { signal, ...policy },
    ),
  artistAlbums: (source: string, id: string, page = 1, limit = 40, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<unknown>(
      `/api/music/artistAlbums?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&page=${page}&limit=${limit}`,
      { signal, ...policy },
    ),
  albumSongs: (source: string, id: string, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<unknown>(`/api/music/albumSongs?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`, {
      signal,
      ...policy,
    }),
  songUrl: (
    songInfo: Song,
    quality: string,
    signal?: AbortSignal,
    enableAutoSwitchApiSource = true,
    priority: RequestPriority = 'high',
  ) =>
    requestJson<{
      url: string
      quality?: string
      type?: string
      sourceName?: string
      fromCache?: boolean
      downloadToken?: string
    }>('/api/music/url', {
      method: 'POST',
      body: JSON.stringify({ songInfo, quality, enableAutoSwitchApiSource }),
      signal,
      priority,
    }),
  lyric: (songInfo: Song, signal?: AbortSignal) =>
    requestJson<Record<string, unknown>>('/api/music/lyric', {
      method: 'POST',
      body: JSON.stringify({ songInfo }),
      signal,
      cacheKey: `lyric:${songKey(songInfo)}`,
      cacheTtlMs: 10 * 60 * 1000,
    }),
  listData: (user?: string, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<UserListData>(user ? `/api/user/list?user=${encodeURIComponent(user)}` : '/api/user/list', {
      signal,
      ...policy,
    }),
  playHistory: (signal?: AbortSignal, revision?: number) =>
    requestJson<PlayHistoryData>(`/api/user/play-history${revision === undefined ? '' : `?since=${revision}`}`, {
      signal,
    }),
  savePlayHistoryEvents: (events: { id: string; song: PlayHistoryItem }[], signal?: AbortSignal) =>
    requestJson<PlayHistoryData>('/api/user/play-history/events', {
      method: 'POST',
      body: JSON.stringify({ events }),
      signal,
    }),
  mutatePlaylist: (
    mutation:
      | { action: 'create' | 'toggle'; playlist: UserPlaylist }
      | { action: 'rename'; id: string; name: string }
      | { action: 'delete'; id: string },
  ) =>
    requestJson<{ success: boolean; added: boolean }>('/api/user/playlists', {
      method: 'POST',
      body: JSON.stringify(mutation),
    }),
  saveListData: (data: UserListData) => requestJson('/api/user/list', { method: 'POST', body: JSON.stringify(data) }),
  addToList: (listId: string, musicInfos: Song[], location?: 'top' | 'bottom') =>
    requestJson('/api/music/user/list/add', {
      method: 'POST',
      body: JSON.stringify({ listId, musicInfos, ...(location ? { location } : {}) }),
    }),
  removeFromList: (listId: string, songIds: string[]) =>
    requestJson('/api/music/user/list/remove', { method: 'POST', body: JSON.stringify({ listId, songIds }) }),
  settings: () => requestJson<Record<string, unknown>>('/api/user/settings'),
  saveSettings: (settings: Record<string, unknown>) =>
    requestJson('/api/user/settings', { method: 'POST', body: JSON.stringify(settings) }),
  libraryArtists: (signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<Song[]>('/api/user/library/artists', { signal, ...policy }),
  libraryAlbums: (signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<Song[]>('/api/user/library/albums', { signal, ...policy }),
  saveLibraryArtists: (items: Song[]) =>
    requestJson('/api/user/library/artists', { method: 'POST', body: JSON.stringify(items) }),
  saveLibraryAlbums: (items: Song[]) =>
    requestJson('/api/user/library/albums', { method: 'POST', body: JSON.stringify(items) }),
  songListTags: (source: string, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<unknown>(`/api/music/songList/tags?source=${encodeURIComponent(source)}`, { signal, ...policy }),
  songList: (source: string, tagId = '', sortId = 'hot', page = 1, signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<unknown>(
      `/api/music/songList/list?source=${encodeURIComponent(source)}&tagId=${encodeURIComponent(tagId)}&sortId=${encodeURIComponent(sortId)}&page=${page}`,
      { signal, ...policy },
    ),
  songListDetail: (source: string, id: string, signal?: AbortSignal, policy?: RequestPolicy, page = 1, limit = 50) =>
    requestJson<PlaylistDetail>(
      `/api/music/songList/detail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&page=${page}&limit=${limit}`,
      { signal, ...policy },
    ),
  leaderboardBoards: async (source: string, signal?: AbortSignal, policy?: RequestPolicy) => {
    const payload = await requestJson<unknown>(`/api/music/leaderboard/boards?source=${encodeURIComponent(source)}`, {
      signal,
      ...policy,
    })
    if (Array.isArray(payload)) return payload
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>
      for (const key of ['list', 'boards', 'data', 'result'])
        if (Array.isArray(record[key])) return record[key] as unknown[]
    }
    return []
  },
  leaderboard: (source: string, boardId: string, page = 1, signal?: AbortSignal, policy?: RequestPolicy, limit = 40) =>
    requestJson<unknown>(
      `/api/music/leaderboard/list?source=${encodeURIComponent(source)}&bangid=${encodeURIComponent(boardId)}&page=${page}&limit=${limit}`,
      { signal, ...policy },
    ),
  comments: (songInfo: Song, type: 'hot' | 'new', page = 1, limit = 20, signal?: AbortSignal) =>
    requestJson<unknown>('/api/music/comment', {
      method: 'POST',
      body: JSON.stringify({ songInfo, type, page, limit }),
      signal,
    }),
  cacheQueue: (signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<{ success?: boolean; data?: CacheTask[] }>('/api/music/cache/queue', { signal, ...policy }),
  cacheStats: (signal?: AbortSignal, policy?: RequestPolicy) =>
    requestJson<{ success?: boolean; data?: CacheStats }>('/api/music/cache/stats', { signal, ...policy }),
  cacheEventsUrl: (user?: string) => `/api/music/cache/events${user ? `?user=${encodeURIComponent(user)}` : ''}`,
  cacheList: (user?: string, signal?: AbortSignal, waitForSync = false) => {
    const params = new URLSearchParams()
    if (user) params.set('user', user)
    if (waitForSync) params.set('waitForSync', '1')
    const query = params.toString()
    return requestJson<{ success?: boolean; data?: CacheItem[] }>(`/api/music/cache/list${query ? `?${query}` : ''}`, {
      signal,
    })
  },
  cachePage: (
    user: string | undefined,
    request: {
      page: number
      pageSize?: number
      folder: 'all' | 'cache' | 'music'
      query: string
      sort?: string
    },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({
      page: String(request.page),
      pageSize: String(request.pageSize ?? 100),
      folder: request.folder,
      query: request.query,
      sort: request.sort ?? 'default',
    })
    if (user) params.set('user', user)
    return requestJson<CachePage>(`/api/music/cache/list?${params}`, { signal })
  },
  cacheSyncStatus: (user?: string, signal?: AbortSignal) => {
    const query = user ? `?user=${encodeURIComponent(user)}` : ''
    return requestJson<{ success?: boolean; data?: CacheSyncStatus }>(`/api/music/cache/sync/status${query}`, {
      signal,
    })
  },
  localQueueSnapshot: (request: LocalQueueFilter, signal?: AbortSignal) =>
    requestJson<{ success?: boolean; data?: LocalQueueSnapshot }>('/api/music/cache/local/queue-snapshot', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    }),
  localQueuePage: (token: string, page: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ token, page: String(page) })
    return requestJson<{ success?: boolean; data?: LocalQueuePage }>(`/api/music/cache/local/queue?${params}`, {
      signal,
    })
  },
  cacheCheck: (song: Song, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      name: String(song.name ?? ''),
      singer: String(song.singer ?? ''),
      source: String(song.source ?? ''),
      songmid: String(song.songmid ?? song.id ?? ''),
      quality: String(song.quality ?? ''),
    })
    return requestJson<CacheCheckResult>(`/api/music/cache/check?${params}`, { signal })
  },
  cacheSync: (user?: string, signal?: AbortSignal, background = false) => {
    const params = new URLSearchParams()
    if (user) params.set('user', user)
    if (background) params.set('async', '1')
    const query = params.toString()
    return requestJson(`/api/music/cache/sync${query ? `?${query}` : ''}`, { method: 'POST', signal })
  },
  cacheRemove: (items: Array<{ filename: string; folder?: string; location?: string; user?: string }>, user?: string) =>
    requestJson(`/api/music/cache/remove${user ? `?user=${encodeURIComponent(user)}` : ''}`, {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  cacheRemoveFilter: (request: {
    folder: 'all' | 'cache' | 'music'
    query: string
    exclude: string[]
    revision: number
  }) =>
    requestJson<{ success?: boolean; deletedCount?: number; failedCount?: number }>('/api/music/cache/remove-filter', {
      method: 'POST',
      body: JSON.stringify(request),
    }),
  cacheClear: (user?: string) =>
    requestJson(`/api/music/cache/clear${user ? `?user=${encodeURIComponent(user)}` : ''}`, { method: 'POST' }),
  cachePlayback: (item: { filename: string; folder?: string; location?: string; user?: string }) =>
    requestJson(`/api/music/cache/playback${item.user ? `?user=${encodeURIComponent(item.user)}` : ''}`, {
      method: 'POST',
      body: JSON.stringify({ filename: item.filename, folder: item.folder, location: item.location }),
    }),
  cacheMove: (
    items: Array<{
      filename: string
      folder?: string
      location?: string
      user?: string
      rawUsername?: string
      sourceUser?: string
    }>,
    targetFolder: 'cache' | 'music' = 'music',
  ) =>
    requestJson<{ success?: boolean; successCount?: number; failCount?: number; moved?: unknown[] }>(
      '/api/music/cache/move',
      { method: 'POST', body: JSON.stringify({ items, targetFolder }) },
    ),
  queueTasks: (tasks: unknown[], concurrency?: number) =>
    requestJson<{ success?: boolean; data?: CacheTask[] }>('/api/music/cache/queue', {
      method: 'POST',
      body: JSON.stringify({ tasks, concurrency }),
    }),
  stopQueue: (queueId?: string, all = false) =>
    requestJson('/api/music/cache/stop', { method: 'POST', body: JSON.stringify({ queueId, all }) }),
  resumeQueue: (id?: string, all = false) =>
    requestJson('/api/music/cache/queue/resume', { method: 'POST', body: JSON.stringify({ id, all }) }),
  removeQueue: (id?: string, all?: boolean, completed?: boolean) =>
    requestJson('/api/music/cache/queue/remove', { method: 'POST', body: JSON.stringify({ id, all, completed }) }),
  download: (songInfo: Song, url: string, quality: string, downloadToken?: string) =>
    requestJson('/api/music/cache/download', {
      method: 'POST',
      body: JSON.stringify({
        songInfo,
        url,
        quality,
        ...(downloadToken ? { downloadToken } : {}),
        enableOnlyDownloadMode: true,
        cacheLyric: true,
        embedLyric: true,
      }),
    }),
}

function lyricText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  for (const key of ['lyric', 'lrc', 'text', 'content', 'value']) {
    const text = lyricText(record[key])
    if (text) return text
  }
  return ''
}

function lyricRoots(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  const roots: Record<string, unknown>[] = [root]
  for (const value of [root.data, root.result, root.body]) {
    if (value && typeof value === 'object' && !Array.isArray(value)) roots.push(value as Record<string, unknown>)
  }
  return roots
}

function pickLyricText(roots: Record<string, unknown>[], keys: string[]): string {
  for (const root of roots) {
    for (const key of keys) {
      const text = lyricText(root[key])
      if (text) return text
    }
  }
  return ''
}

/** Read every page before saving an online playlist as a personal copy. */
export async function loadPlaylistSongs(source: string, id: string, signal?: AbortSignal): Promise<Song[]> {
  const songs: Song[] = []
  const limit = 100
  for (let page = 1; page <= 1000; page += 1) {
    signal?.throwIfAborted()
    const result = await playerApi.songListDetail(source, id, signal, undefined, page, limit)
    signal?.throwIfAborted()
    songs.push(...result.list)
    if (page * limit >= result.total) return songs
    if (!result.list.length) throw new Error('歌单未能完整加载，请稍后重试')
  }
  throw new Error('歌单歌曲数量超出加载范围')
}

export function parseLyric(payload: Record<string, unknown>): LyricLine[] {
  const roots = lyricRoots(payload)
  const source = pickLyricText(roots, ['lyric', 'lrc', 'content', 'text'])
  const translation = pickLyricText(roots, ['tlyric', 'translation', 'translatedLyric', 'tLrc'])
  const roma = pickLyricText(roots, ['rlyric', 'romalrc', 'roma', 'romanizedLyric'])
  const translated = new Map<number, string>()
  const romanized = new Map<number, string>()
  const wordLines = new Map<number, { text: string; rawText: string; words: LyricWord[] }>()
  const parse = (text: string, target = new Map<number, string>()) => {
    for (const line of text.split(/\r?\n/)) {
      const matches = [...line.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)]
      if (!matches.length) continue
      const textContent = line.replace(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g, '').trim()
      if (
        !textContent ||
        /^(作词|作曲|编曲|制作人|监制|出品|发行|混音|母带|录音|音频|电吉他|低音吉他|吉他|贝斯|鼓|和声|主人声|伴唱|键盘)\s*[:：]/i.test(
          textContent,
        )
      )
        continue
      for (const match of matches) {
        const fractionText = match[3] || ''
        const fraction = fractionText ? Number(fractionText) / 10 ** fractionText.length : 0
        const time = Number(match[1]) * 60 + Number(match[2]) + fraction
        target.set(Math.round(time * 1000), textContent)
      }
    }
    return target
  }
  parse(translation, translated)
  parse(roma, romanized)
  const parseTimedWords = (raw: string) => {
    const lines = new Map<number, { text: string; rawText: string; words: LyricWord[] }>()
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const lrcTag = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(line)
      const yrcTag = /^\[(\d+),(\d+)\]/.exec(line)
      const lx = Boolean(lrcTag)
      if (!lx && !yrcTag) continue
      const lineTime = lrcTag
        ? Number(lrcTag[1]) * 60 + Number(lrcTag[2]) + Number(lrcTag[3] || 0) / 10 ** (lrcTag[3] || '').length
        : Number(yrcTag![1]) / 1000
      const body = line.slice((lrcTag || yrcTag)![0].length)
      const tokenPattern = lx ? /<(\d+),(\d+)(?:,([^>]*))?>/g : /\((\d+),(\d+)(?:,([^)]*))?\)/g
      const tokens = [...body.matchAll(tokenPattern)]
      if (!tokens.length) continue
      const words: LyricWord[] = []
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]
        const text = body.slice(token.index! + token[0].length, tokens[index + 1]?.index ?? body.length)
        if (!text) continue
        const offsetOrTime = Number(token[1])
        const duration = Number(token[2])
        if (!Number.isFinite(offsetOrTime) || !Number.isFinite(duration) || duration < 0) continue
        const time = (lx ? lineTime * 1000 + offsetOrTime : offsetOrTime) / 1000
        words.push({ text, time, duration: duration / 1000 })
      }
      if (!words.length) continue
      const timeMs = Math.round(lineTime * 1000)
      lines.set(timeMs, {
        text: words
          .map(word => word.text)
          .join('')
          .trim(),
        rawText: body,
        words,
      })
    }
    return lines
  }
  // Sources sometimes populate an ordinary but untimed `klyric` field before
  // the useful `lxlyric` field. Try each alias and keep the first one that
  // actually contains parseable timing tokens.
  for (const candidate of ['lxlyric', 'klyric', 'wordLyric', 'yrc']) {
    const timedLines = parseTimedWords(pickLyricText(roots, [candidate]))
    if (timedLines.size) {
      for (const [time, entry] of timedLines) wordLines.set(time, entry)
      break
    }
  }
  const sourceLines = parse(source)
  // Word-timed formats can be the only lyric payload. Retain their line timing
  // and derive display text from the parsed word segments in that case.
  if (!sourceLines.size) {
    for (const [time, entry] of wordLines) {
      if (entry.text) sourceLines.set(time, entry.text)
    }
  }
  const alignMetadata = (metadata: Map<number, string>) => {
    const aligned = new Map<number, string>()
    const usedMetadata = new Set<number>()
    for (const time of sourceLines.keys()) {
      if (metadata.has(time)) {
        aligned.set(time, metadata.get(time)!)
        usedMetadata.add(time)
      }
    }
    const candidates: { lineTime: number; lyricTime: number; gap: number }[] = []
    const metadataTimes = [...metadata.keys()].filter(time => !usedMetadata.has(time)).sort((a, b) => a - b)
    let firstCandidate = 0
    for (const lineTime of [...sourceLines.keys()].sort((a, b) => a - b)) {
      if (aligned.has(lineTime)) continue
      while (firstCandidate < metadataTimes.length && metadataTimes[firstCandidate]! < lineTime - 1500)
        firstCandidate += 1
      for (let i = firstCandidate; i < metadataTimes.length && metadataTimes[i]! <= lineTime + 1500; i += 1) {
        const lyricTime = metadataTimes[i]!
        const gap = Math.abs(lineTime - lyricTime)
        if (gap <= 1500) candidates.push({ lineTime, lyricTime, gap })
      }
    }
    candidates.sort((a, b) => a.gap - b.gap || a.lineTime - b.lineTime || a.lyricTime - b.lyricTime)
    for (const { lineTime, lyricTime } of candidates) {
      if (aligned.has(lineTime) || usedMetadata.has(lyricTime)) continue
      aligned.set(lineTime, metadata.get(lyricTime)!)
      usedMetadata.add(lyricTime)
    }
    return aligned
  }
  const translationsByLine = alignMetadata(translated)
  const romaByLine = alignMetadata(romanized)
  const timedEntries = [...wordLines.entries()].sort((a, b) => a[0] - b[0])
  const normalizeLyricText = (text: string) =>
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]/gu, '')
  const timedByText = new Map<string, typeof timedEntries>()
  for (const entry of timedEntries) {
    const text = normalizeLyricText(entry[1].text)
    const matches = timedByText.get(text) ?? []
    matches.push(entry)
    timedByText.set(text, matches)
  }
  const wordMatches: { lineTime: number; lyricTime: number; gap: number }[] = []
  for (const [lineTime, text] of sourceLines) {
    const normalized = normalizeLyricText(text)
    if (!normalized) continue
    for (const [lyricTime] of timedByText.get(normalized) ?? []) {
      const gap = Math.abs(lineTime - lyricTime)
      if (gap <= 1500) wordMatches.push({ lineTime, lyricTime, gap })
    }
  }
  wordMatches.sort((a, b) => a.gap - b.gap || a.lineTime - b.lineTime || a.lyricTime - b.lyricTime)
  const timedEntryByLine = new Map<number, (typeof timedEntries)[number][1]>()
  const timedTimeByLine = new Map<number, number>()
  const usedTimedLines = new Set<number>()
  for (const { lineTime, lyricTime } of wordMatches) {
    if (timedEntryByLine.has(lineTime) || usedTimedLines.has(lyricTime)) continue
    timedEntryByLine.set(lineTime, wordLines.get(lyricTime)!)
    timedTimeByLine.set(lineTime, lyricTime)
    usedTimedLines.add(lyricTime)
  }
  return [...sourceLines]
    .map(([time, text]) => {
      const wordEntry = timedEntryByLine.get(time)
      const line: LyricLine = {
        time: (timedTimeByLine.get(time) ?? time) / 1000,
        text,
        translation: translationsByLine.get(time),
      }
      const translatedText = translationsByLine.get(time)
      const romanizedText = romaByLine.get(time)
      if (translatedText) line.translation = translatedText
      if (romanizedText) line.roma = romanizedText
      if (wordEntry) {
        // Preserve the legacy raw payload in `words`; timed segments have
        // their own normalized representation in `timedWords`.
        line.words = wordEntry.rawText
        line.timedWords = wordEntry.words
      }
      return line
    })
    .filter(line => line.text)
    .sort((a, b) => a.time - b.time)
}

export function readLocalSettings<T extends object>(defaults: T): T {
  const storage = typeof localStorage === 'undefined' ? null : localStorage
  const stored = readJson<Record<string, unknown>>(storage, scopedStorageKey('lx_settings'), {})
  return { ...defaults, ...stored } as T
}

export function persistLocalSettings(settings: object): void {
  const storage = typeof localStorage === 'undefined' ? null : localStorage
  writeJson(storage, scopedStorageKey('lx_settings'), settings)
}
