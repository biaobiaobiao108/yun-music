import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dns from 'node:dns/promises'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import * as identify from '@/server/utils/identify'
import * as fileCache from '@/server/fileCache'
import * as serverDownloadQueue from '@/server/serverDownloadQueue'
import * as musicResolver from '@/server/services/musicResolver'
import * as networkSecurity from '@/server/networkSecurity'
import { createCacheRouter } from '@/server/routes/cache'
import { createProxyResponseStream, createTempFileResponseStream } from '@/server/services/upstreamRelayStream'
import { createMusicRouter } from '@/server/routes/music'
import { normalizeSongListId } from '@/server/routes/musicRouteShared'
import { userSessions } from '@/server/routes/auth'
import { ADMIN_SESSION_COOKIE_NAME, createAdminSession } from '@/server/auth'
import { closeDb, getDb, initDatabase } from '@/database'
import { syncUsersToDatabase } from '@/user'
import { issueDownloadToken } from '@/server/downloadToken'
import { invalidateCacheListSync } from '@/server/cacheEvents'
import { updateServerConfig } from '@/server/services/systemConfig'

const persistUserSession = (sessionId: string, username: string, createdAt = Date.now()) => {
  getDb().run('INSERT OR REPLACE INTO user_sessions (session_hash, user_name, created_at) VALUES (?, ?, ?)', [
    createHash('sha256').update(sessionId).digest('hex'),
    username,
    createdAt,
  ])
}

// 所有落盘路径必须指向临时目录：否则 closeDb() 之后的 getDb() 会重新打开
// 仓库内的 data/yun-yin.db（见 database/index.ts 的 assertTestDatabasePath）。
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-cache-routes-test-'))

const createMinimalLxFixture = (enablePublicLocalMusic: boolean): typeof global.lx => ({
  logPath: testDataDir,
  dataPath: testDataDir,
  userPath: testDataDir,
  staticPath: path.join(process.cwd(), 'public'),
  config: {
    serverName: 'Test',
    'proxy.enabled': false,
    'proxy.header': 'x-forwarded-for',
    'proxy.trustedAddresses': [],
    bindIP: '127.0.0.1',
    port: 9527,
    'list.addMusicLocationType': 'bottom',
    users: [],
    'singer.sourcePriority': ['tx', 'wy'],
    'user.enablePublicNonAdminLocalMusic': enablePublicLocalMusic,
    'frontend.password': '',
  },
  saveConfig: () => {},
})

describe('cache list user scope', () => {
  const username = 'cache_owner'
  const sessionId = 'cache-owner-session'
  let previousLx: typeof global.lx

  beforeEach(async () => {
    previousLx = global.lx
    closeDb()
    initDatabase(':memory:')
    // The download queue is process-global and may already be initialized by
    // another test file, so every route flush needs a valid temporary dataPath.
    const fixture = createMinimalLxFixture(false)
    fixture.config.users = [{ name: username, password: 'password', dataPath: path.join(testDataDir, username) }]
    fixture.config['frontend.password'] = 'cache-admin'
    global.lx = fixture
    await syncUsersToDatabase(global.lx.config.users)
    const createdAt = Date.now()
    userSessions.set(sessionId, { username, createdAt })
    persistUserSession(sessionId, username, createdAt)
  })

  afterEach(() => {
    userSessions.delete(sessionId)
    closeDb()
    global.lx = previousLx
  })

  test('closes a cache event stream when its user session is revoked', async () => {
    const response = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/events', {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready')
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: queue')
      getDb().run('DELETE FROM user_sessions WHERE user_name = ?', [username])
      invalidateCacheListSync(username)
      expect((await reader.read()).done).toBe(true)
    } finally {
      await reader.cancel()
    }
  })

  test('lets administrators request paged storage with the specified folder', async () => {
    const load = spyOn(fileCache, 'getCachePage').mockReturnValue({
      data: [],
      page: 1,
      pageSize: 100,
      total: 102,
      filtered: 102,
      size: 340,
      counts: { all: 102, cache: 0, music: 102 },
      filteredCounts: { all: 102, cache: 0, music: 102 },
      revision: 1,
    })
    try {
      const url = 'http://localhost/api/music/cache/list?user=all&folder=music&page=1&query=Track&sort=name-asc'
      const router = createCacheRouter()
      expect((await router.handle(new Request(url))).status).toBe(403)
      const result = await router.handle(
        new Request(url, {
          headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}` },
        }),
      )
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ data: [], page: 1, total: 102 })
      expect(load).toHaveBeenCalledWith(undefined, {
        folder: 'music',
        page: 1,
        pageSize: 100,
        query: 'Track',
        sort: 'name-asc',
      })
    } finally {
      load.mockRestore()
    }
  })

  test('lets an authenticated user page their own local music without administrator access', async () => {
    const load = spyOn(fileCache, 'getCachePage').mockReturnValue({
      data: [],
      page: 0,
      pageSize: 100,
      total: 0,
      filtered: 0,
      size: 0,
      counts: { all: 0, cache: 0, music: 0 },
      filteredCounts: { all: 0, cache: 0, music: 0 },
      revision: 0,
    })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/list?folder=all&page=0&pageSize=100&query=', {
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )
      expect(response.status).toBe(200)
      expect(load).toHaveBeenCalledWith(username, {
        folder: 'all',
        page: 0,
        pageSize: 100,
        query: '',
        sort: '',
      })
    } finally {
      load.mockRestore()
    }
  })

  test('creates and pages a revision-bound local playback queue', async () => {
    fileCache.indexManager.update(
      username,
      {
        id: 'queue-song',
        name: 'Queue Song',
        singer: 'Singer',
        albumName: '',
        source: 'wy',
        quality: 'flac',
        filename: 'queue-song.flac',
        folder: 'music',
        mtime: 1,
        size: 10,
        ext: 'flac',
      },
      'music',
      'root',
    )
    const revision = fileCache.indexManager.getRevision([username])
    const router = createCacheRouter()
    const snapshotResponse = await router.handle(
      new Request('http://localhost/api/music/cache/local/queue-snapshot', {
        method: 'POST',
        headers: {
          cookie: `lx_user_session=${sessionId}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ folder: 'all', query: '', sort: 'default', revision }),
      }),
    )
    expect(snapshotResponse.status).toBe(200)
    const snapshot = (await snapshotResponse.json()) as { data?: { token?: string } }
    expect(typeof snapshot.data?.token).toBe('string')

    const pageResponse = await router.handle(
      new Request(
        `http://localhost/api/music/cache/local/queue?token=${encodeURIComponent(snapshot.data!.token!)}&page=0`,
        { headers: { cookie: `lx_user_session=${sessionId}` } },
      ),
    )
    expect(pageResponse.status).toBe(200)
    expect(await pageResponse.json()).toMatchObject({
      data: {
        data: [{ id: 'queue-song', rawUsername: username }],
        page: 0,
      },
    })
  })

  const addRemovalTrack = (id: string) => {
    fileCache.indexManager.update(
      username,
      {
        id,
        name: `Track ${id}`,
        filename: `${id}.mp3`,
        singer: 'Singer',
        albumName: '',
        source: 'wy',
        quality: 'mp3',
        folder: 'music',
        mtime: 1,
        size: 10,
        ext: 'mp3',
      },
      'music',
      'root',
    )
  }

  const removeFilteredTracks = (revision: number, exclude: string[] = []) =>
    createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/remove-filter', {
        method: 'POST',
        headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
        body: JSON.stringify({ folder: 'music', query: 'Track', exclude, revision }),
      }),
    )

  test('removes a match beyond the first 200 explicitly excluded files', async () => {
    const excluded = Array.from({ length: 200 }, (_, index) => String(index).padStart(3, '0'))
    for (const id of [...excluded, 'last']) addRemovalTrack(id)
    const revision = fileCache.indexManager.getRevision([username])
    const remove = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'music' })
    try {
      const response = await removeFilteredTracks(
        revision,
        excluded.map(id => `${username}:root:music:${id}.mp3`),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ success: true, deletedCount: 1, failedCount: 0 })
      expect(remove.mock.calls.map(([filename]) => filename)).toEqual(['last.mp3'])
    } finally {
      remove.mockRestore()
    }
  })

  test('keeps the original removal targets and publishes successful deletes around failures', async () => {
    const ids = Array.from({ length: 52 }, (_, index) => String(index).padStart(3, '0'))
    for (const id of ids) addRemovalTrack(id)
    const revision = fileCache.indexManager.getRevision([username])
    const remove = spyOn(fileCache, 'removeCacheFile').mockImplementation(filename => {
      if (filename === '000.mp3') setImmediate(() => addRemovalTrack('new'))
      if (filename === '050.mp3') throw new Error('simulated read-only file')
      return { deleted: true, folder: 'music' }
    })
    try {
      const response = await removeFilteredTracks(revision)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ success: false, deletedCount: 51, failedCount: 1 })
      expect(remove.mock.calls.map(([filename]) => filename).sort()).toEqual(ids.map(id => `${id}.mp3`))
      expect(fileCache.indexManager.findByFilename(username, 'new.mp3', 'music', 'root')).toBeDefined()
      expect(fileCache.indexManager.getRevision([username])).toBe(revision + 3)
    } finally {
      remove.mockRestore()
    }
  })

  test('rejects filtered removal when the list revision changed', async () => {
    addRemovalTrack('first')
    const remove = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: false })
    try {
      const response = await removeFilteredTracks(0)
      expect(response.status).toBe(409)
      expect(remove).not.toHaveBeenCalled()
    } finally {
      remove.mockRestore()
    }
  })

  test('uses the authenticated user cache when no public alias is requested', async () => {
    const getCacheList = spyOn(fileCache, 'getCacheList').mockResolvedValue([])
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/list', {
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true, data: [] })
      expect(getCacheList).toHaveBeenCalledWith(username)
    } finally {
      getCacheList.mockRestore()
    }
  })

  test('keeps an explicit public alias scoped to the public cache', async () => {
    const getCacheList = spyOn(fileCache, 'getCacheList').mockResolvedValue([])
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/list?user=_open', {
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )

      expect(response.status).toBe(200)
      expect(getCacheList).toHaveBeenCalledWith('_open')
    } finally {
      getCacheList.mockRestore()
    }
  })

  test('keeps personal cache sync private and protects public cache sync', async () => {
    const syncCacheIndex = spyOn(fileCache, 'syncCacheIndex').mockResolvedValue(undefined)
    try {
      const personalResponse = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/sync', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )
      expect(personalResponse.status).toBe(200)
      expect(syncCacheIndex).toHaveBeenLastCalledWith(username)

      const publicResponse = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/sync?user=_open', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )
      expect(publicResponse.status).toBe(403)
      expect(syncCacheIndex).toHaveBeenCalledTimes(1)
    } finally {
      syncCacheIndex.mockRestore()
    }
  })

  test('lets public readers wait for the throttled scan only when public reading is enabled', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const scan = spyOn(fileCache, 'scheduleCacheIndexSync').mockReturnValue(promise)
    const list = spyOn(fileCache, 'getCacheList').mockResolvedValue([])
    try {
      const router = createCacheRouter()
      const url = 'http://localhost/api/music/cache/list?waitForSync=1'
      expect((await router.handle(new Request(url))).status).toBe(403)
      expect(scan).not.toHaveBeenCalled()
      global.lx.config['user.enablePublicNonAdminLocalMusic'] = true
      const pending = router.handle(new Request(url))
      await Promise.resolve()
      expect(scan).toHaveBeenCalledWith('_open')
      expect(list).not.toHaveBeenCalled()
      resolve()
      expect((await pending).status).toBe(200)
      expect(list).toHaveBeenCalledWith('_open')
    } finally {
      resolve()
      scan.mockRestore()
      list.mockRestore()
    }
  })

  test('queues an existing private cache without validating an unused remote URL', async () => {
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({
      exists: true,
      isCollision: false,
      foundIn: username,
      folder: 'cache',
      filename: 'cached-song.mp3',
      path: 'cached-song.mp3',
      quality: '128k',
    } as any)
    const enqueue = spyOn(serverDownloadQueue, 'enqueue').mockReturnValue([])
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/download', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            songInfo: { source: 'wy', songmid: 'cached-song', name: 'Cached Song' },
            url: 'http://127.0.0.1/unreachable.mp3',
            quality: '128k',
            enableOnlyDownloadMode: true,
          }),
        }),
      )
      expect(response.status).toBe(200)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue.mock.calls[0]?.[1]?.[0]?.resolvedUrl).toBeUndefined()
    } finally {
      enqueue.mockRestore()
      checkCache.mockRestore()
    }
  })

  test('rejects unsigned browser-supplied download URLs before queueing or resolving them', async () => {
    const enqueue = spyOn(serverDownloadQueue, 'enqueue').mockReturnValue([])
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({ exists: false } as any)
    const assertSafe = spyOn(networkSecurity, 'assertSafeRemoteHttpUrl')
    const router = createCacheRouter()
    try {
      const queueResponse = await router.handle(
        new Request('http://localhost/api/music/cache/queue', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: [
              {
                id: 'unsigned-queue',
                songInfo: { source: 'wy', songmid: 'unsigned-queue' },
                resolvedUrl: 'https://public.example/unsigned.mp3',
              },
            ],
          }),
        }),
      )
      expect(queueResponse.status).toBe(403)

      const downloadResponse = await router.handle(
        new Request('http://localhost/api/music/cache/download', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            songInfo: { source: 'wy', songmid: 'unsigned-download' },
            url: 'https://public.example/unsigned.mp3',
            quality: 'flac',
          }),
        }),
      )
      expect(downloadResponse.status).toBe(403)
      expect(enqueue).not.toHaveBeenCalled()
      expect(assertSafe).not.toHaveBeenCalled()
    } finally {
      enqueue.mockRestore()
      checkCache.mockRestore()
      assertSafe.mockRestore()
    }
  })

  test('accepts browser-supplied download URLs only with a matching signed proof', async () => {
    const url = 'https://public.example/signed.mp3'
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({ exists: false } as any)
    const assertSafe = spyOn(networkSecurity, 'assertSafeRemoteHttpUrl').mockResolvedValue(new URL(url) as any)
    const enqueue = spyOn(serverDownloadQueue, 'enqueue').mockReturnValue([])
    const router = createCacheRouter()
    const body = {
      songInfo: { source: 'wy', songmid: 'signed-download', name: 'Signed Song' },
      url,
      downloadToken: issueDownloadToken(url),
      quality: 'flac',
      enableOnlyDownloadMode: true,
    }
    try {
      const downloadResponse = await router.handle(
        new Request('http://localhost/api/music/cache/download', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      expect(downloadResponse.status).toBe(200)
      expect(enqueue).toHaveBeenCalledWith(
        username,
        expect.arrayContaining([
          expect.objectContaining({
            resolvedUrl: url,
            resolvedUrlToken: body.downloadToken,
          }),
        ]),
      )

      enqueue.mockClear()
      const queueResponse = await router.handle(
        new Request('http://localhost/api/music/cache/queue', {
          method: 'POST',
          headers: { cookie: `lx_user_session=${sessionId}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: [
              {
                id: 'signed-queue',
                songInfo: { source: 'wy', songmid: 'signed-queue' },
                resolvedUrl: url,
                resolvedUrlToken: body.downloadToken,
              },
            ],
          }),
        }),
      )
      expect(queueResponse.status).toBe(200)
      expect(enqueue).toHaveBeenCalledWith(
        username,
        expect.arrayContaining([expect.objectContaining({ resolvedUrl: url, resolvedUrlToken: body.downloadToken })]),
      )
    } finally {
      checkCache.mockRestore()
      assertSafe.mockRestore()
      enqueue.mockRestore()
    }
  })

  test('opens an authenticated live cache event stream', async () => {
    const response = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/events', {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body?.getReader()
    expect(reader).toBeTruthy()
    const first = await reader!.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value)).toContain('event: ready')
    await reader!.cancel()
  })

  test('persists global cache configuration changes', async () => {
    const setCacheLocation = spyOn(fileCache, 'setCacheLocation').mockImplementation(() => {})
    const setNamingPattern = spyOn(fileCache, 'setNamingPattern').mockImplementation(pattern =>
      fileCache.normalizeNamingPattern(pattern),
    )
    const previousSaveConfig = global.lx.saveConfig
    let saveCalls = 0
    global.lx.saveConfig = async () => {
      saveCalls += 1
    }
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/config', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`,
          },
          body: JSON.stringify({
            location: fileCache.CACHE_ROOTS.DATA,
            namingPattern: fileCache.CACHE_NAMING_PATTERNS.STANDARD,
          }),
        }),
      )

      expect(response.status).toBe(200)
      expect(global.lx.config.serverCacheLocation).toBe(fileCache.CACHE_ROOTS.DATA)
      expect(global.lx.config['cache.namingPattern']).toBe(fileCache.CACHE_NAMING_PATTERNS.STANDARD)
      expect(saveCalls).toBe(1)
    } finally {
      setNamingPattern.mockRestore()
      setCacheLocation.mockRestore()
      global.lx.saveConfig = previousSaveConfig
    }
  })

  test('serializes cache configuration writes with system config updates', async () => {
    const setCacheLocation = spyOn(fileCache, 'setCacheLocation').mockImplementation(() => {})
    const setNamingPattern = spyOn(fileCache, 'setNamingPattern').mockImplementation(pattern =>
      fileCache.normalizeNamingPattern(pattern),
    )
    const lxGlobal = global.lx
    const previousSaveConfig = lxGlobal.saveConfig
    const savedSnapshots: Array<{ serverName: string; location?: string; namingPattern?: string }> = []
    let markFirstSaveStarted!: () => void
    let releaseFirstSave!: () => void
    const firstSaveStarted = new Promise<void>(resolve => {
      markFirstSaveStarted = resolve
    })
    const firstSaveGate = new Promise<void>(resolve => {
      releaseFirstSave = resolve
    })

    try {
      lxGlobal.saveConfig = async () => {
        savedSnapshots.push({
          serverName: lxGlobal.config.serverName,
          location: lxGlobal.config.serverCacheLocation,
          namingPattern: lxGlobal.config['cache.namingPattern'],
        })
        if (savedSnapshots.length === 1) {
          markFirstSaveStarted()
          await firstSaveGate
        }
      }

      const systemUpdate = updateServerConfig({ serverName: 'Serialized System' })
      await firstSaveStarted
      const cacheUpdate = createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/config', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`,
          },
          body: JSON.stringify({
            location: fileCache.CACHE_ROOTS.DATA,
            namingPattern: fileCache.CACHE_NAMING_PATTERNS.SIMPLE,
          }),
        }),
      )
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(savedSnapshots).toHaveLength(1)
      expect(lxGlobal.config.serverCacheLocation).toBeUndefined()
      expect(lxGlobal.config['cache.namingPattern']).toBeUndefined()

      releaseFirstSave()
      const [cacheResponse] = await Promise.all([cacheUpdate, systemUpdate])
      expect(cacheResponse.status).toBe(200)
      expect(savedSnapshots).toEqual([
        { serverName: 'Serialized System', location: undefined, namingPattern: undefined },
        {
          serverName: 'Serialized System',
          location: fileCache.CACHE_ROOTS.DATA,
          namingPattern: fileCache.CACHE_NAMING_PATTERNS.SIMPLE,
        },
      ])
      expect(lxGlobal.config.serverCacheLocation).toBe(fileCache.CACHE_ROOTS.DATA)
      expect(lxGlobal.config['cache.namingPattern']).toBe(fileCache.CACHE_NAMING_PATTERNS.SIMPLE)
    } finally {
      releaseFirstSave?.()
      lxGlobal.saveConfig = previousSaveConfig
      setNamingPattern.mockRestore()
      setCacheLocation.mockRestore()
    }
  })

  test('rejects an invalid naming pattern without applying the submitted cache location', async () => {
    const location = fileCache.getCacheLocation()
    const nextLocation = location === 'root' ? 'data' : 'root'
    const previousConfigLocation = global.lx.config.serverCacheLocation
    const save = spyOn(global.lx, 'saveConfig')
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/config', {
          method: 'POST',
          headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}` },
          body: JSON.stringify({ location: nextLocation, namingPattern: 'invalid' }),
        }),
      )
      expect(response.status).toBe(422)
      expect(fileCache.getCacheLocation()).toBe(location)
      expect(global.lx.config.serverCacheLocation).toBe(previousConfigLocation)
      expect(save).not.toHaveBeenCalled()
    } finally {
      save.mockRestore()
    }
  })

  test('rejects anonymous live cache event streams', async () => {
    const response = await createCacheRouter().handle(new Request('http://localhost/api/music/cache/events'))
    expect(response.status).toBe(401)
  })

  test('rejects non-admin from querying cache list for user=all', async () => {
    const response = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/list?user=all', {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(response.status).toBe(403)
  })

  test('allows admin to query cache list with user=all', async () => {
    const getAllCacheList = spyOn(fileCache, 'getAllCacheList').mockResolvedValue([
      {
        id: '1',
        songmid: '1',
        name: 'Song 1',
        singer: 'Singer 1',
        path: '',
        size: 100,
        mtime: 1,
        quality: '128k',
        folder: 'cache',
        username: '用户: user1',
        rawUsername: 'user1',
      } as any,
    ])
    try {
      const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/list?user=all', {
          headers: { cookie: adminCookie },
        }),
      )
      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.success).toBe(true)
      expect(data.data.length).toBe(1)
      expect(data.data[0].rawUsername).toBe('user1')
      expect(getAllCacheList).toHaveBeenCalled()
    } finally {
      getAllCacheList.mockRestore()
    }
  })

  test('allows admin to clear audio cache across all users with user=all', async () => {
    const clearAllUsersAudioCache = spyOn(fileCache, 'clearAllUsersAudioCache').mockImplementation(() => ({
      deletedCount: 0,
      freedSize: 0,
    }))
    try {
      const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/clear?user=all', {
          method: 'POST',
          headers: { cookie: adminCookie },
        }),
      )
      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.success).toBe(true)
      expect(clearAllUsersAudioCache).toHaveBeenCalled()
    } finally {
      clearAllUsersAudioCache.mockRestore()
    }
  })

  test('allows admin to remove cache files for multiple users via item.user', async () => {
    const removeCacheFile = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'cache' })
    try {
      const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/remove', {
          method: 'POST',
          headers: {
            cookie: adminCookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            items: [
              { filename: 'song1.mp3', folder: 'cache', user: 'user1' },
              { filename: 'song2.mp3', folder: 'music', user: '_open' },
            ],
          }),
        }),
      )
      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.success).toBe(true)
      expect(data.deletedCount).toBe(2)
      expect(removeCacheFile).toHaveBeenCalledWith('song1.mp3', 'user1', 'cache', undefined, undefined, false)
      expect(removeCacheFile).toHaveBeenCalledWith('song2.mp3', '_open', 'music', undefined, undefined, false)
    } finally {
      removeCacheFile.mockRestore()
    }
  })

  test('rejects anonymous public cache mutations', async () => {
    const response = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/queue', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tasks: [{ id: 'anonymous-task' }] }),
      }),
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ success: false })
  })

  test('rejects anonymous reads of public cache when public local music is disabled', async () => {
    const getCacheList = spyOn(fileCache, 'getCacheList').mockResolvedValue([])
    try {
      const response = await createCacheRouter().handle(new Request('http://localhost/api/music/cache/list?user=_open'))

      expect(response.status).toBe(403)
      expect(getCacheList).not.toHaveBeenCalled()
    } finally {
      getCacheList.mockRestore()
    }
  })

  test('uses the authenticated user for cache removal when user is omitted', async () => {
    const removeCacheFile = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'music' })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/remove', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ items: [{ filename: 'album/song.mp3', folder: 'music' }] }),
        }),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ success: true, deletedCount: 1 })
      expect(removeCacheFile).toHaveBeenCalledWith('album/song.mp3', username, 'music', undefined, undefined, false)
    } finally {
      removeCacheFile.mockRestore()
    }
  })

  test('rejects a cache owner override from a non-admin removal request', async () => {
    const removeCacheFile = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'cache' })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/remove', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ items: [{ filename: 'song.mp3', folder: 'cache', user: 'other-user' }] }),
        }),
      )

      expect(response.status).toBe(400)
      expect(removeCacheFile).not.toHaveBeenCalled()
    } finally {
      removeCacheFile.mockRestore()
    }
  })

  test('accepts the authenticated user as an explicit cache owner', async () => {
    const removeCacheFile = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'cache' })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/remove', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ items: [{ filename: 'song.mp3', folder: 'cache', user: username }] }),
        }),
      )

      expect(response.status).toBe(200)
      expect(removeCacheFile).toHaveBeenCalledWith('song.mp3', username, 'cache', undefined, undefined, false)
    } finally {
      removeCacheFile.mockRestore()
    }
  })

  test('keeps an explicit public cache removal protected for personal sessions', async () => {
    const removeCacheFile = spyOn(fileCache, 'removeCacheFile').mockReturnValue({ deleted: true, folder: 'music' })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/remove?user=_open', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ items: [{ filename: 'public/song.mp3', folder: 'music' }] }),
        }),
      )

      expect(response.status).toBe(403)
      expect(removeCacheFile).not.toHaveBeenCalled()
    } finally {
      removeCacheFile.mockRestore()
    }
  })

  test('uses the authenticated user for cover lookup when user is omitted', async () => {
    const getCacheCover = spyOn(fileCache, 'getCacheCover').mockResolvedValue({
      data: Buffer.from('cover'),
      mime: 'image/png',
      etag: '"cover-etag"',
    })
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/cover?filename=album/song.mp3', {
          headers: { cookie: `lx_user_session=${sessionId}` },
        }),
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(response.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from('cover'))
      expect(getCacheCover).toHaveBeenCalledWith('album/song.mp3', username)
    } finally {
      getCacheCover.mockRestore()
    }
  })

  test('rejects an invalid admin cache owner before reading a cover', async () => {
    const getCacheCover = spyOn(fileCache, 'getCacheCover')
    try {
      const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
      const response = await createCacheRouter().handle(
        new Request(
          `http://localhost/api/music/cache/cover?user=${encodeURIComponent('../escape')}&filename=cover.jpg`,
          { headers: { cookie: adminCookie } },
        ),
      )

      expect(response.status).toBe(400)
      expect(getCacheCover).not.toHaveBeenCalled()
    } finally {
      getCacheCover.mockRestore()
    }
  })

  test('records playback time in the authenticated user cache scope', async () => {
    const markCachePlayback = spyOn(fileCache, 'markCachePlayback').mockReturnValue(true)
    try {
      const response = await createCacheRouter().handle(
        new Request('http://localhost/api/music/cache/playback', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ filename: 'album/song.mp3', folder: 'cache' }),
        }),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true, data: { marked: true } })
      expect(markCachePlayback).toHaveBeenCalledWith('album/song.mp3', username, 'cache')
    } finally {
      markCachePlayback.mockRestore()
    }
  })

  test('reports queued cache work as processing before a file exists', async () => {
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({ exists: false })
    const getActiveCacheProgress = spyOn(fileCache, 'getActiveCacheProgress').mockReturnValue(null)
    const getActiveTaskProgress = spyOn(serverDownloadQueue, 'getActiveTaskProgress').mockReturnValue({
      status: 'waiting',
      progress: 0,
      total: 0,
      received: 0,
      speed: 0,
      updatedAt: Date.now(),
    })
    try {
      const response = await createCacheRouter().handle(
        new Request(
          'http://localhost/api/music/cache/check?name=Song&singer=Singer&source=wy&songmid=123&quality=flac',
          {
            headers: { cookie: `lx_user_session=${sessionId}` },
          },
        ),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        exists: false,
        processing: true,
        progress: { status: 'waiting' },
      })
      expect(getActiveTaskProgress).toHaveBeenCalledWith(
        username,
        expect.objectContaining({ songmid: '123', source: 'wy' }),
        'flac',
      )
      expect(getActiveCacheProgress).not.toHaveBeenCalled()
    } finally {
      getActiveTaskProgress.mockRestore()
      getActiveCacheProgress.mockRestore()
      checkCache.mockRestore()
    }
  })

  test('recognizes an absolute cache URL using the browser-facing origin behind TLS proxying', async () => {
    const switchFolder = spyOn(fileCache, 'switchFolder').mockResolvedValue({
      successCount: 1,
      failCount: 0,
      moved: ['saved.mp3'],
    } as any)
    const enqueue = spyOn(serverDownloadQueue, 'enqueue').mockReturnValue([] as any)
    try {
      const response = await createCacheRouter().handle(
        new Request('http://internal/api/music/cache/download?user=cache_owner', {
          method: 'POST',
          headers: {
            cookie: `lx_user_session=${sessionId}`,
            'content-type': 'application/json',
            host: 'music.example',
            origin: 'https://music.example',
            'x-forwarded-proto': 'https',
          },
          body: JSON.stringify({
            songInfo: { source: 'wy', songmid: '123', name: 'Song', singer: 'Singer' },
            url: 'https://music.example/api/music/cache/file/cache_owner/saved.mp3?folder=cache',
            quality: 'flac',
          }),
        }),
      )

      expect(response.status).toBe(200)
      expect(switchFolder).toHaveBeenCalledWith(['saved.mp3'], 'cache_owner', 'music')
      expect(enqueue).not.toHaveBeenCalled()
    } finally {
      enqueue.mockRestore()
      switchFolder.mockRestore()
    }
  })

  test('keeps an existing cache playable while its user-scoped task is still active', async () => {
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({
      exists: true,
      url: '/api/music/cache/file/_open/cached.mp3?folder=cache',
      quality: 'flac',
      folder: 'cache',
      filename: 'cached.mp3',
    } as any)
    const getActiveTaskProgress = spyOn(serverDownloadQueue, 'getActiveTaskProgress').mockReturnValue({
      status: 'tagging',
      progress: 100,
      total: 100,
      received: 100,
      speed: 0,
      updatedAt: Date.now(),
    })
    try {
      const response = await createCacheRouter().handle(
        new Request(
          'http://localhost/api/music/cache/check?name=Song&singer=Singer&source=wy&songmid=123&quality=flac',
          {
            headers: { cookie: `lx_user_session=${sessionId}` },
          },
        ),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        exists: true,
        processing: true,
        progress: { status: 'tagging' },
      })
      expect(checkCache).toHaveBeenCalledWith(
        expect.objectContaining({ songmid: '123', source: 'wy' }),
        username,
        false,
        { ignoreActiveProgress: true },
      )
    } finally {
      getActiveTaskProgress.mockRestore()
      checkCache.mockRestore()
    }
  })
})

test('cache file routes honor the requested folder and keep personal media private', async () => {
  const previousLx = global.lx
  const username = 'file_owner'
  const sessionId = 'file-owner-session'
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-file-route-test-'))
  const cacheDir = path.join(tempRoot, 'cache')
  const musicDir = path.join(tempRoot, 'music')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.mkdirSync(musicDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, 'song.mp3'), 'cache-file')
  fs.writeFileSync(path.join(musicDir, 'song.mp3'), 'music-file')
  closeDb()
  initDatabase(':memory:')
  global.lx = {
    config: { users: [{ name: username, password: 'password' }], 'frontend.password': 'file-route-admin' },
  } as typeof global.lx
  await syncUsersToDatabase(global.lx.config.users)
  const createdAt = Date.now()
  userSessions.set(sessionId, { username, createdAt })
  persistUserSession(sessionId, username, createdAt)
  const getCacheLocation = spyOn(fileCache, 'getCacheLocation').mockReturnValue(fileCache.CACHE_ROOTS.ROOT)
  const getCacheDir = spyOn(fileCache, 'getCacheDir').mockImplementation((_username, isOnlyDownload) =>
    isOnlyDownload ? musicDir : cacheDir,
  )

  try {
    const response = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.text()).toBe('music-file')

    const etag = response.headers.get('etag')
    const conditional = (headers: Record<string, string>) =>
      createCacheRouter().handle(
        new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
          headers: { cookie: `lx_user_session=${sessionId}`, ...headers },
        }),
      )
    expect((await conditional({ 'if-none-match': `"other", ${etag}` })).status).toBe(304)
    expect(
      (await conditional({ 'if-none-match': '"other"', 'if-modified-since': response.headers.get('last-modified')! }))
        .status,
    ).toBe(200)
    expect((await conditional({ range: 'bytes=0-3', 'if-range': `W/${etag}` })).status).toBe(200)
    const clampedRange = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}`, range: 'bytes=0-999' },
      }),
    )
    expect(clampedRange.status).toBe(206)
    expect(clampedRange.headers.get('content-range')).toMatch(/^bytes 0-9\/10$/)
    expect(clampedRange.headers.get('content-length')).toBe('10')
    expect(await clampedRange.text()).toBe('music-file')

    const suffixRange = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}`, range: 'bytes=-4' },
      }),
    )
    expect(suffixRange.status).toBe(206)
    expect(suffixRange.headers.get('content-range')).toMatch(/^bytes 6-9\/10$/)
    expect(await suffixRange.text()).toBe('file')

    const rangedWithValidator = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}`, range: 'bytes=0-3', 'if-none-match': etag || '' },
      }),
    )
    expect(rangedWithValidator.status).toBe(206)
    expect(await rangedWithValidator.text()).toBe('musi')

    fs.writeFileSync(
      path.join(musicDir, 'legacy.mp3'),
      Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0xff, 0xf1, 0x50, 0x40, 0x19, 0x7f, 0xfc]),
    )
    const legacyAac = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/legacy.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}`, range: 'bytes=10-11' },
      }),
    )
    expect(legacyAac.status).toBe(206)
    expect(legacyAac.headers.get('content-type')).toBe('audio/aac')
    expect(new Uint8Array(await legacyAac.arrayBuffer())).toEqual(Uint8Array.of(0xff, 0xf1))

    const unsatisfiableRange = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}`, range: 'bytes=999-' },
      }),
    )
    expect(unsatisfiableRange.status).toBe(416)
    expect(unsatisfiableRange.headers.get('content-range')).toBe('bytes */10')

    fs.writeFileSync(path.join(musicDir, 'empty.mp3'), '')
    const emptyFile = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/empty.mp3?folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(emptyFile.status).toBe(404)

    const invalidFolder = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/file/${username}/song.mp3?folder=other`, {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(invalidFolder.status).toBe(400)

    const publicResponse = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/file/_open/song.mp3?folder=music'),
    )
    expect(publicResponse.status).toBe(403)

    global.lx.config['user.enablePublicNonAdminLocalMusic'] = true
    const enabledPublicResponse = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/file/_open/song.mp3?folder=music'),
    )
    expect(enabledPublicResponse.status).toBe(200)
    expect(enabledPublicResponse.headers.get('cache-control')).toBe('public, max-age=86400')
    expect(await enabledPublicResponse.text()).toBe('music-file')

    // Logged-in users may read _open when anonymous access is disabled, but
    // that response must not be cacheable by a shared proxy.
    global.lx.config['user.enablePublicNonAdminLocalMusic'] = false
    const signedInPublicResponse = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/file/_open/song.mp3?folder=music', {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(signedInPublicResponse.status).toBe(200)
    expect(signedInPublicResponse.headers.get('cache-control')).toBe('private, no-store')
  } finally {
    getCacheDir.mockRestore()
    getCacheLocation.mockRestore()
    userSessions.delete(sessionId)
    closeDb()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    global.lx = previousLx
  }
})

test('cover routes forward the requested folder and return public cache headers only for public storage', async () => {
  const previousLx = global.lx
  const username = 'cover_owner'
  const sessionId = 'cover-owner-session'
  closeDb()
  initDatabase(':memory:')
  global.lx = {
    config: { users: [{ name: username, password: 'password' }], 'frontend.password': 'cover-route-admin' },
  } as typeof global.lx
  await syncUsersToDatabase(global.lx.config.users)
  const createdAt = Date.now()
  userSessions.set(sessionId, { username, createdAt })
  persistUserSession(sessionId, username, createdAt)
  const getCacheCover = spyOn(fileCache, 'getCacheCover').mockResolvedValue({
    data: Buffer.from('cover'),
    mime: 'image/png',
    etag: '"cover-etag"',
  })

  try {
    const response = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/cover?filename=album/song.mp3&user=${username}&folder=music`, {
        headers: { cookie: `lx_user_session=${sessionId}` },
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate')
    expect(response.headers.get('etag')).toBe('"cover-etag"')
    expect(getCacheCover).toHaveBeenCalledWith('album/song.mp3', username, 'music')

    const cachedResponse = await createCacheRouter().handle(
      new Request(`http://localhost/api/music/cache/cover?filename=album/song.mp3&user=${username}&folder=music`, {
        headers: {
          cookie: `lx_user_session=${sessionId}`,
          'if-none-match': '"other", "cover-etag"',
        },
      }),
    )
    expect(cachedResponse.status).toBe(304)
    expect(cachedResponse.headers.get('etag')).toBe('"cover-etag"')

    const deniedPublicResponse = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/cover?filename=album/song.mp3&user=_open&folder=cache'),
    )
    expect(deniedPublicResponse.status).toBe(403)
    expect(getCacheCover).toHaveBeenCalledTimes(2)

    global.lx.config['user.enablePublicNonAdminLocalMusic'] = true
    const publicResponse = await createCacheRouter().handle(
      new Request('http://localhost/api/music/cache/cover?filename=album/song.mp3&user=_open&folder=cache'),
    )
    expect(publicResponse.status).toBe(200)
    expect(publicResponse.headers.get('cache-control')).toBe('public, max-age=86400')
    expect(getCacheCover).toHaveBeenLastCalledWith('album/song.mp3', '_open', 'cache')
  } finally {
    getCacheCover.mockRestore()
    userSessions.delete(sessionId)
    closeDb()
    global.lx = previousLx
  }
})

test('tagged file response bounds unread data and cleans up after cancellation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-tagged-response-'))
  const tempPath = path.join(directory, 'audio.mp3')
  fs.writeFileSync(tempPath, Buffer.alloc(4 * 1024 * 1024, 7))
  let source: fs.ReadStream | undefined
  const originalCreateReadStream = fs.createReadStream
  const readFile = spyOn(fs, 'createReadStream').mockImplementation((...args) => {
    source = originalCreateReadStream(...args)
    return source
  })
  let releases = 0
  let finish!: () => void
  const finished = new Promise<void>(resolve => {
    finish = resolve
  })
  try {
    const stream = createTempFileResponseStream(tempPath, () => {
      releases++
      expect(source?.closed).toBe(true)
      fs.unlinkSync(tempPath)
      finish()
    })
    await Bun.sleep(30)
    expect(source?.bytesRead).toBeLessThan(512 * 1024)
    expect(releases).toBe(0)
    await stream.cancel()
    await finished
    await stream.cancel()
    expect(releases).toBe(1)
    expect(source?.destroyed).toBe(true)
    expect(fs.existsSync(tempPath)).toBe(false)
  } finally {
    readFile.mockRestore()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('tagged file response delivers bytes and releases resources on completion and read errors', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-tagged-response-'))
  const tempPath = path.join(directory, 'audio.mp3')
  const content = Buffer.alloc(192 * 1024, 23)
  try {
    for (const missing of [false, true]) {
      if (!missing) fs.writeFileSync(tempPath, content)
      let releases = 0
      let finish!: () => void
      const finished = new Promise<void>(resolve => {
        finish = resolve
      })
      const stream = createTempFileResponseStream(tempPath, () => {
        releases++
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
        finish()
      })
      const response = new Response(stream)
      if (missing) await expect(response.arrayBuffer()).rejects.toThrow('ENOENT')
      else expect(Buffer.from(await response.arrayBuffer())).toEqual(content)
      await finished
      expect(releases).toBe(1)
      expect(fs.existsSync(tempPath)).toBe(false)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('small relay responses hold their slot until consumed or cancelled', async () => {
  for (const cancel of [false, true]) {
    let releases = 0
    const stream = createProxyResponseStream(Readable.from([Buffer.alloc(1024)]), { destroy() {} } as any, 4096, () => {
      releases++
    })
    await Bun.sleep(10)
    expect(releases).toBe(0)
    if (cancel) await stream.cancel()
    else expect((await new Response(stream).arrayBuffer()).byteLength).toBe(1024)
    expect(releases).toBe(1)
  }
})

test('proxy stream bounds unread data and cancels the upstream transport', async () => {
  let produced = 0
  let destroyed = false
  const source = new Readable({
    highWaterMark: 16 * 1024,
    read() {
      produced += 16 * 1024
      this.push(Buffer.alloc(16 * 1024))
    },
  })
  const stream = createProxyResponseStream(
    source,
    {
      destroy() {
        destroyed = true
      },
    } as any,
    10 * 1024 * 1024,
  )
  await Bun.sleep(20)
  expect(produced).toBeLessThan(512 * 1024)
  await stream.cancel()
  await Bun.sleep(10)
  expect(source.destroyed).toBe(true)
  expect(destroyed).toBe(true)
})

test('proxy stream propagates size violations and truncated upstream responses', async () => {
  for (const oversized of [true, false]) {
    let destroyed = false
    const source = oversized
      ? Readable.from([Buffer.alloc(128)])
      : new Readable({
          read() {
            this.destroy(new Error('truncated'))
          },
        })
    const stream = createProxyResponseStream(
      source,
      {
        destroy() {
          destroyed = true
        },
      } as any,
      64,
    )
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow(
      oversized ? 'Remote file is too large' : 'truncated',
    )
    await Bun.sleep(10)
    expect(destroyed).toBe(true)
  }
})

test('proxy stream enforces a shared byte budget before forwarding data', async () => {
  let remaining = 64
  const consumeBytes = (byteCount: number) => {
    if (byteCount > remaining) return false
    remaining -= byteCount
    return true
  }
  const source = Readable.from([Buffer.alloc(64), Buffer.alloc(1)])
  const stream = createProxyResponseStream(source, { destroy() {} } as any, 1024, undefined, consumeBytes)
  await expect(new Response(stream).arrayBuffer()).rejects.toThrow('Download relay bandwidth budget exceeded')
})

test('download proxy isolates active content and preserves media responses', async () => {
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  let mime = 'text/html'
  const content = Buffer.from('<script>window.untrusted=true</script>')
  const mockRequest = (
    _url: string | URL | http.RequestOptions,
    optionsOrCallback?: http.RequestOptions | ((response: http.IncomingMessage) => void),
    callback?: (response: http.IncomingMessage) => void,
  ): http.ClientRequest => {
    const responseCallback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
    const request = new EventEmitter() as http.ClientRequest
    request.destroy = () => request
    request.end = () => {
      const response = Object.assign(Readable.from([content]), {
        statusCode: 200,
        headers: { 'content-type': mime },
      }) as http.IncomingMessage
      responseCallback?.(response)
      return request
    }
    return request
  }
  const request = spyOn(http, 'request').mockImplementation(mockRequest)
  try {
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'audio/mpeg', 'image/png']) {
      mime = type
      const target = 'http://example.com/file'
      const response = await createCacheRouter().handle(
        new Request(
          `http://localhost/api/music/download?inline=1&url=${encodeURIComponent(target)}&token=${issueDownloadToken(target)}`,
        ),
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toContain('sandbox')
      const media = type === 'audio/mpeg' || type === 'image/png'
      expect(response.headers.get('content-type')).toBe(media ? type : 'application/octet-stream')
      if (media) expect(response.headers.get('content-disposition')).toBeNull()
      else expect(response.headers.get('content-disposition')).toStartWith('attachment;')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(content)
    }
  } finally {
    request.mockRestore()
    lookup.mockRestore()
  }
})

test('tagged downloads reject upstream errors without treating the error page as audio', async () => {
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  let upstream: http.IncomingMessage | undefined
  const request = spyOn(http, 'request').mockImplementation(((_url: unknown, _options: unknown, callback: any) => {
    const req = new EventEmitter() as http.ClientRequest
    req.destroy = () => req
    req.end = () => {
      upstream = Object.assign(Readable.from([Buffer.alloc(200)]), {
        statusCode: 403,
        headers: { 'content-type': 'text/html', 'content-length': '200' },
      }) as http.IncomingMessage
      callback(upstream)
      return req
    }
    return req
  }) as typeof http.request)
  try {
    const target = 'http://example.com/denied'
    const response = await createCacheRouter().handle(
      new Request(
        `http://localhost/api/music/download?tag=1&url=${encodeURIComponent(target)}&token=${issueDownloadToken(target)}`,
      ),
    )
    expect(response.status).toBe(502)
    expect(upstream?.destroyed).toBe(true)
    expect(await response.text()).toContain('远程服务器返回下载错误')
  } finally {
    request.mockRestore()
    lookup.mockRestore()
  }
})

test('download proxy closes an unfinished redirect body before following its location', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(false)
  closeDb()
  initDatabase(':memory:')
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  const content = Buffer.from('audio bytes')
  let redirectBodyReads = 0
  const redirect = Object.assign(
    new Readable({
      read() {
        redirectBodyReads += 1
      },
    }),
    {
      statusCode: 302,
      headers: { location: '/audio' },
    },
  ) as http.IncomingMessage
  const visited: string[] = []
  let redirectClosedBeforeNextHop = false
  const mockRequest = (
    url: string | URL | http.RequestOptions,
    optionsOrCallback?: http.RequestOptions | ((response: http.IncomingMessage) => void),
    callback?: (response: http.IncomingMessage) => void,
  ): http.ClientRequest => {
    const responseCallback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
    const req = new EventEmitter() as http.ClientRequest
    req.destroy = () => req
    req.end = () => {
      visited.push(String(url))
      queueMicrotask(() => {
        if (visited.length === 1) responseCallback?.(redirect)
        else {
          redirectClosedBeforeNextHop = redirect.destroyed
          responseCallback?.(
            Object.assign(Readable.from([content]), {
              statusCode: 200,
              headers: { 'content-type': 'audio/mpeg' },
            }) as http.IncomingMessage,
          )
        }
      })
      return req
    }
    return req
  }
  const request = spyOn(http, 'request').mockImplementation(mockRequest)
  try {
    const target = 'http://example.com/redirect'
    const response = await createCacheRouter().handle(
      new Request(
        `http://localhost/api/music/download?url=${encodeURIComponent(target)}&token=${issueDownloadToken(target)}`,
      ),
    )
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(content)
    expect(visited).toEqual([target, 'http://example.com/audio'])
    expect(redirectClosedBeforeNextHop).toBe(true)
    expect(redirectBodyReads).toBe(0)
  } finally {
    redirect.destroy()
    request.mockRestore()
    lookup.mockRestore()
    closeDb()
    global.lx = previousLx
  }
})

test('download proxy treats client aborts as normal request cancellation', async () => {
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  const request = spyOn(http, 'request').mockImplementation(() => {
    const req = new EventEmitter() as any
    req.destroy = () => {}
    req.end = () => {
      queueMicrotask(() => {
        const error = Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'ABORT_ERR',
        })
        req.emit('error', error)
      })
    }
    return req
  })
  const errorLog = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const target = 'http://example.com/audio'
    const response = await createCacheRouter().handle(
      new Request(
        `http://localhost/api/music/download?url=${encodeURIComponent(target)}&token=${issueDownloadToken(target)}`,
      ),
    )
    expect(response.status).toBe(499)
    expect(errorLog).not.toHaveBeenCalled()
  } finally {
    errorLog.mockRestore()
    request.mockRestore()
    lookup.mockRestore()
  }
})

test('tagged download proxy waits for the shared native limit and cancels queued processing', async () => {
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const started = new Promise<void>(resolve => {
    entered = resolve
  })
  const held = fileCache.withCachePostProcess(undefined, 'test held native slot', async () => {
    entered()
    await gate
  })
  await started
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  const request = spyOn(http, 'request').mockImplementation(
    (_url: any, optionsOrCallback?: any, callback?: any): any => {
      const responseCallback = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback
      const req = new EventEmitter() as any
      req.destroy = () => req
      req.end = () => {
        responseCallback(
          Object.assign(Readable.from([Buffer.alloc(256)]), {
            statusCode: 200,
            headers: { 'content-type': 'audio/mpeg', 'content-length': '256' },
          }),
        )
        return req
      }
      return req
    },
  )
  const controller = new AbortController()
  try {
    const target = 'http://example.com/audio'
    const response = createCacheRouter().handle(
      new Request(
        `http://localhost/api/music/download?tag=1&url=${encodeURIComponent(target)}&token=${issueDownloadToken(target)}`,
        { signal: controller.signal },
      ),
      { remoteAddress: '203.0.113.219' },
    )
    for (let attempt = 0; attempt < 100 && fileCache.getCachePostProcessStats().waiting === 0; attempt++)
      await Bun.sleep(5)
    expect(fileCache.getCachePostProcessStats()).toMatchObject({ active: 1, waiting: 1 })
    controller.abort()
    expect((await response).status).toBe(499)
    for (let attempt = 0; attempt < 100 && fileCache.getCachePostProcessStats().waiting; attempt++) await Bun.sleep(5)
    expect(fileCache.getCachePostProcessStats()).toMatchObject({ active: 1, waiting: 0 })
  } finally {
    controller.abort()
    release()
    await held
    request.mockRestore()
    lookup.mockRestore()
  }
})

test('local identification resolves its module and forwards a bounded file path', async () => {
  const previousLx = global.lx
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-identify-test-'))
  const file = path.join(dir, 'song.mp3')
  fs.writeFileSync(file, 'fixture')
  closeDb()
  initDatabase(':memory:')
  global.lx = { dataPath: dir, config: { 'frontend.password': 'identify-admin' } } as typeof global.lx
  const cacheDir = spyOn(fileCache, 'getCacheDir').mockReturnValue(dir)
  const identifySong = spyOn(identify, 'identifyLocalSong').mockResolvedValue([{ name: 'Identified song' }] as any)
  try {
    const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
    const request = (filename: string) =>
      createCacheRouter().handle(
        new Request('http://localhost/api/music/identify', {
          method: 'POST',
          headers: { cookie: adminCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ filename }),
        }),
      )
    const response = await request('song.mp3')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, results: [{ name: 'Identified song' }] })
    expect(identifySong).toHaveBeenCalledWith(file)
    identifySong.mockClear()
    expect((await request('../outside.mp3')).status).toBe(500)
    expect(identifySong).not.toHaveBeenCalled()
  } finally {
    identifySong.mockRestore()
    cacheDir.mockRestore()
    closeDb()
    global.lx = previousLx
    fs.unlinkSync(file)
    fs.rmdirSync(dir)
  }
})

test('checkCache allows logged in users to fallback to _open shared cache', () => {
  closeDb()
  initDatabase(':memory:')
  const checkCacheSpy = spyOn(fileCache.indexManager, 'get').mockImplementation((username, songId) => {
    if (username === '_open' && songId === 'wy_12345') {
      return {
        id: 'wy_12345',
        name: 'Test Song',
        singer: 'Test Singer',
        quality: '128k',
        folder: 'cache',
        filename: 'test.mp3',
      } as any
    }
    return undefined
  })
  const isUsable = spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1000 } as any)
  try {
    const res = fileCache.checkCache(
      { source: 'wy', songmid: '12345', name: 'Test Song', singer: 'Test Singer', quality: '320k' },
      'user_alice',
    )
    expect(res.exists).toBe(true)
    expect(res.foundIn).toBe('_open')
    expect(res.url).toContain('/api/music/cache/file/_open/test.mp3')
  } finally {
    checkCacheSpy.mockRestore()
    isUsable.mockRestore()
    closeDb()
  }
})

test('song list IDs only accept numbers or official provider links', async () => {
  expect(normalizeSongListId('wy', '12345')).toBe('12345')
  expect(normalizeSongListId('wy', 'https://music.163.com/#/playlist?id=12345')).toBe('12345')
  expect(normalizeSongListId('tx', 'https://y.qq.com/n/yqq/playlist/7217720898.html')).toBe('7217720898')
  expect(normalizeSongListId('tx', 'https://i.y.qq.com/n2/m/share/details/taoge.html?id=7217720898')).toBe('7217720898')
  expect(normalizeSongListId('wy', 'http://127.0.0.1:9527/internal')).toBeNull()
  expect(normalizeSongListId('wy', 'https://evil.example/playlist/12345')).toBeNull()

  const previousFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = Object.assign(
    async () => {
      fetchCalls++
      return new Response('', { status: 500 })
    },
    { preconnect: previousFetch.preconnect },
  )
  try {
    const response = await createMusicRouter().handle(
      new Request(
        'http://localhost/api/music/songList/detail?source=wy&id=' +
          encodeURIComponent('http://127.0.0.1:9527/internal'),
      ),
    )
    expect(response.status).toBe(400)
    expect(fetchCalls).toBe(0)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('/api/music/url intercepts request when cache exists and avoids online resolution', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(true)
  const checkCacheSpy = spyOn(fileCache, 'checkCache').mockReturnValue({
    exists: true,
    url: '/api/music/cache/file/_open/cached.mp3',
    quality: '128k',
    folder: 'cache',
    filename: 'cached.mp3',
  } as any)
  try {
    const router = createMusicRouter()
    const req = new Request('http://localhost/api/music/url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        songInfo: { source: 'wy', songmid: '12345', name: 'Test Song', singer: 'Test Singer' },
        quality: '320k',
      }),
    })
    const res = await router.handle(req)
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.fromCache).toBe(true)
    expect(data.url).toBe('/api/music/cache/file/_open/cached.mp3')
    expect(data.sourceName).toBe('本地缓存')
    expect(checkCacheSpy).toHaveBeenCalledWith(expect.objectContaining({ quality: '320k' }), '_open', false, {
      preferredFolder: 'music',
    })
  } finally {
    checkCacheSpy.mockRestore()
    global.lx = previousLx
  }
})

test('/api/music/quality/size follows redirects and validates each public target', async () => {
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  const resolveServerSong = spyOn(musicResolver, 'resolveServerSong').mockResolvedValue({
    url: 'https://origin.example/audio',
    quality: 'flac',
    songInfo: { source: 'wy' },
    downloadSource: 'wy',
    sourceName: 'test',
  } as any)
  const probeRequests: Array<{ url: string; method: string | undefined; discardResponseBody: boolean | undefined }> = []
  const fetchSafeRemote = spyOn(networkSecurity, 'fetchSafeRemote').mockImplementation(async (url, options) => {
    probeRequests.push({
      url: url.href,
      method: options?.method,
      discardResponseBody: options?.discardResponseBody,
    })
    if (probeRequests.length === 1) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example/audio' } })
    }
    return new Response(null, { status: 200, headers: { 'content-length': '123456' } })
  })
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/quality/size', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          songInfo: { source: 'wy', songmid: '123', name: 'Song', singer: 'Singer' },
          quality: 'flac',
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true, bytes: 123456 })
    expect(probeRequests).toEqual([
      { url: 'https://origin.example/audio', method: 'HEAD', discardResponseBody: true },
      { url: 'https://cdn.example/audio', method: 'HEAD', discardResponseBody: true },
    ])
    expect(lookup).toHaveBeenCalledTimes(2)
  } finally {
    fetchSafeRemote.mockRestore()
    resolveServerSong.mockRestore()
    lookup.mockRestore()
  }
})

test('/api/music/quality/size does not treat a location-less redirect body as the audio size', async () => {
  const lookup = spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as any)
  const resolveServerSong = spyOn(musicResolver, 'resolveServerSong').mockResolvedValue({
    url: 'https://origin.example/audio',
    quality: 'flac',
    songInfo: { source: 'wy' },
    downloadSource: 'wy',
  } as any)
  const probeRequests: Array<{ method: string | undefined; range: string | null }> = []
  const fetchSafeRemote = spyOn(networkSecurity, 'fetchSafeRemote').mockImplementation(async (_url, options) => {
    const headers = new Headers(options?.headers)
    probeRequests.push({ method: options?.method, range: headers.get('range') })
    if (probeRequests.length === 1) {
      return new Response(null, { status: 302, headers: { 'content-length': '9999' } })
    }
    return new Response(null, {
      status: 206,
      headers: { 'content-range': 'bytes 0-0/123456', 'content-length': '1' },
    })
  })
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/quality/size', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ songInfo: { source: 'wy', songmid: '123' }, quality: 'flac' }),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true, bytes: 123456 })
    expect(probeRequests).toEqual([
      { method: 'HEAD', range: null },
      { method: 'GET', range: 'bytes=0-0' },
    ])
  } finally {
    fetchSafeRemote.mockRestore()
    resolveServerSong.mockRestore()
    lookup.mockRestore()
  }
})

test('/api/music/quality/size refuses a private redirect target', async () => {
  const lookup = spyOn(dns, 'lookup').mockImplementation(
    async (hostname: string) =>
      [
        {
          address: hostname === '127.0.0.1' ? '127.0.0.1' : '8.8.8.8',
          family: 4,
        },
      ] as any,
  )
  const resolveServerSong = spyOn(musicResolver, 'resolveServerSong').mockResolvedValue({
    url: 'https://origin.example/audio',
    quality: 'flac',
    songInfo: { source: 'wy' },
    downloadSource: 'wy',
  } as any)
  const probedUrls: string[] = []
  const fetchSafeRemote = spyOn(networkSecurity, 'fetchSafeRemote').mockImplementation(async url => {
    probedUrls.push(url.href)
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } })
  })
  const errorLog = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/quality/size', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ songInfo: { source: 'wy', songmid: '123' }, quality: 'flac' }),
      }),
    )

    expect(response.status).toBe(500)
    expect(probedUrls).toEqual(['https://origin.example/audio', 'https://origin.example/audio'])
    expect(probedUrls.some(url => url.startsWith('http://127.0.0.1'))).toBe(false)
  } finally {
    errorLog.mockRestore()
    fetchSafeRemote.mockRestore()
    resolveServerSong.mockRestore()
    lookup.mockRestore()
  }
})

test('/api/music/url does not expose a public cache hit when public local music is disabled', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(false)
  const checkCacheSpy = spyOn(fileCache, 'checkCache').mockReturnValue({
    exists: true,
    url: '/api/music/cache/file/_open/cached.mp3',
    quality: '128k',
    folder: 'cache',
    filename: 'cached.mp3',
  } as any)
  try {
    const req = new Request('http://localhost/api/music/url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        songInfo: { source: 'unsupported', songmid: '12345', name: 'Test Song', singer: 'Test Singer' },
        quality: '320k',
      }),
    })
    const res = await createMusicRouter().handle(req)
    expect(res.status).toBe(422)
    expect(checkCacheSpy).not.toHaveBeenCalled()
  } finally {
    checkCacheSpy.mockRestore()
    global.lx = previousLx
  }
})

test('/api/music/lyric does not read public lyric cache when public local music is disabled', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(false)
  const checkLyricCacheSpy = spyOn(fileCache, 'checkLyricCache').mockReturnValue({
    exists: true,
    content: { lyric: 'private lyric' },
  } as any)
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/lyric?source=unsupported&songmid=123'),
    )
    expect(response.status).toBe(500)
    expect(checkLyricCacheSpy).not.toHaveBeenCalled()
  } finally {
    checkLyricCacheSpy.mockRestore()
    global.lx = previousLx
  }
})

test('/api/music/lyric POST returns local lyric cache when available', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(true)
  const checkLyricCacheSpy = spyOn(fileCache, 'checkLyricCache').mockReturnValue({
    exists: true,
    content: { lyric: '[00:01.00]Local Cached Lyric' },
  } as any)
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/lyric', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songInfo: { source: 'wy', songmid: '123' } }),
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, max-age=86400')
    const data = await response.json()
    expect(data.lyric).toBe('[00:01.00]Local Cached Lyric')
    expect(data._fromLocalCache).toBe(true)
    expect(checkLyricCacheSpy).toHaveBeenCalled()
  } finally {
    checkLyricCacheSpy.mockRestore()
    global.lx = previousLx
  }
})

test('/api/music/lyric POST falls back to local lyric cache when upstream source is unsupported', async () => {
  const previousLx = global.lx
  global.lx = createMinimalLxFixture(true)
  const checkLyricCacheSpy = spyOn(fileCache, 'checkLyricCache').mockReturnValue({
    exists: true,
    content: { lyric: '[00:02.00]Fallback Lyric' },
  } as any)
  try {
    const response = await createMusicRouter().handle(
      new Request('http://localhost/api/music/lyric', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ songInfo: { source: 'local', songmid: 'offline-song' } }),
      }),
    )
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.lyric).toBe('[00:02.00]Fallback Lyric')
    expect(data._fromLocalCache).toBe(true)
  } finally {
    checkLyricCacheSpy.mockRestore()
    global.lx = previousLx
  }
})

test('/api/music/cache/list forbids non-admin cross-user queries and keeps Cache-Control out of JSON error bodies', async () => {
  const previousLx = global.lx
  const alice = 'cache_list_alice'
  const bob = 'cache_list_bob'
  const aliceSession = 'cache-list-alice-session'
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-cache-list-scope-'))
  closeDb()
  initDatabase(':memory:')
  global.lx = {
    ...createMinimalLxFixture(false),
    appPath: tempRoot,
    dataPath: tempRoot,
    userPath: tempRoot,
    config: {
      ...createMinimalLxFixture(false).config,
      users: [
        { name: alice, password: 'pw1', dataPath: alice },
        { name: bob, password: 'pw2', dataPath: bob },
      ],
    },
  } as typeof global.lx
  await syncUsersToDatabase(global.lx.config.users)
  userSessions.set(aliceSession, { username: alice, createdAt: Date.now() })
  persistUserSession(aliceSession, alice)

  const getCacheDir = spyOn(fileCache, 'getCacheDir').mockImplementation((user = '_open', isMusic = false) => {
    const dir = path.join(tempRoot, isMusic ? 'music' : 'cache', user)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  })

  try {
    const router = createCacheRouter()

    const crossUser = await router.handle(
      new Request(`http://localhost/api/music/cache/list?user=${bob}`, {
        headers: { cookie: `lx_user_session=${aliceSession}` },
      }),
    )
    expect(crossUser.status).toBe(403)
    expect(crossUser.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate')
    const crossUserBody = (await crossUser.json()) as Record<string, unknown>
    expect(crossUserBody.success).toBe(false)
    expect('Cache-Control' in crossUserBody).toBe(false)

    const unauthUser = await router.handle(new Request(`http://localhost/api/music/cache/list?user=${bob}`))
    expect(unauthUser.status).toBe(401)
    expect(unauthUser.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate')
    const unauthBody = (await unauthUser.json()) as Record<string, unknown>
    expect(unauthBody.success).toBe(false)
    expect('Cache-Control' in unauthBody).toBe(false)

    const publicFile = await router.handle(
      new Request('http://localhost/api/music/cache/file/_open/song.mp3?folder=music'),
    )
    expect(publicFile.status).toBe(403)
    expect(publicFile.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate')
    const publicFileBody = (await publicFile.json()) as Record<string, unknown>
    expect(publicFileBody.success).toBe(false)
    expect('Cache-Control' in publicFileBody).toBe(false)
  } finally {
    getCacheDir.mockRestore()
    userSessions.delete(aliceSession)
    closeDb()
    fs.rmSync(tempRoot, { recursive: true, force: true })
    global.lx = previousLx
  }
})
