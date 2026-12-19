import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { closeDb, getDb, initDatabase } from '@/database'
import { readMusicLibrary, saveMediaLibraryItems, saveMusicLibrary } from '@/database/musicLibrary'
import { releaseUserSpace, syncUsersToDatabase } from '@/user'
import { createUserRouter } from '@/server/routes/user'
import { createAuthRouter, revokeUserAuth, userSessions, verifyUserAuth } from '@/server/routes/auth'
import * as downloadQueue from '@/server/serverDownloadQueue'
import * as fileCache from '@/server/fileCache'
import * as userApi from '@/server/userApi'
import { spyOn } from 'bun:test'
import { ADMIN_SESSION_COOKIE_NAME, createAdminSession } from '@/server/auth'

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-user-routes-test-'))

describe('User data routes', () => {
  let previousLx: typeof global.lx
  const username = 'user_data_owner'
  const sessionToken = 'user-data-session'
  const userHeaders = { cookie: `lx_user_session=${sessionToken}` }
  let adminHeaders: Record<string, string>

  beforeEach(async () => {
    previousLx = global.lx
    closeDb()
    initDatabase(':memory:')
    global.lx = {
      userPath: testDataDir,
      config: {
        users: [{ name: username, password: 'password' }],
        'frontend.password': 'user-data-admin',
        'user.enablePublicFavorites': true,
        'user.enablePublicNonAdminAccess': true,
        'user.enablePublicRestriction': true,
      },
    } as typeof global.lx
    await syncUsersToDatabase(global.lx.config.users)
    adminHeaders = { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}` }
    const createdAt = Date.now()
    userSessions.set(sessionToken, { username, createdAt })
    getDb().run('INSERT OR REPLACE INTO user_sessions (session_hash, user_name, created_at) VALUES (?, ?, ?)', [
      createHash('sha256').update(sessionToken).digest('hex'),
      username,
      createdAt,
    ])
  })

  afterEach(() => {
    userSessions.delete(sessionToken)
    for (const owner of ['_open', username]) releaseUserSpace(owner, true)
    closeDb()
    global.lx = previousLx
  })

  test('personal settings use the logged-in user and preserve earlier keys', async () => {
    const router = createUserRouter()
    const save = (body: Record<string, unknown>, url = 'http://localhost/api/user/settings', headers = userHeaders) =>
      router.handle(
        new Request(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )

    expect((await save({ preferredQuality: 'flac' })).status).toBe(200)
    expect((await save({ theme: 'dark' })).status).toBe(200)
    const personal = await router.handle(new Request('http://localhost/api/user/settings', { headers: userHeaders }))
    expect(await personal.json()).toEqual({ preferredQuality: 'flac', theme: 'dark' })
    expect(
      getDb()
        .query<{ value: string }, [string, string]>('SELECT value FROM user_settings WHERE user_name = ? AND key = ?')
        .get(username, 'settings')?.value,
    ).toBe(JSON.stringify({ preferredQuality: 'flac', theme: 'dark' }))

    const publicSettings = await router.handle(
      new Request('http://localhost/api/user/settings?user=_open', { headers: userHeaders }),
    )
    expect(await publicSettings.json()).toEqual({})
    expect((await save({ theme: 'light' }, 'http://localhost/api/user/settings?user=_open')).status).toBe(403)
    expect((await save({ theme: 'light' }, 'http://localhost/api/user/settings?user=other')).status).toBe(403)
  })

  test('playback settings merge saved values with the web player defaults', async () => {
    const router = createUserRouter()
    const saved = await router.handle(
      new Request('http://localhost/api/user/settings', {
        method: 'POST',
        headers: { ...userHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          defaultSource: 'tx',
          preferredQuality: '320k',
          enableServerCache: false,
          enableAutoDegradeQuality: false,
        }),
      }),
    )
    expect(saved.status).toBe(200)

    const response = await router.handle(
      new Request('http://localhost/api/user/playback-settings', { headers: userHeaders }),
    )
    expect(await response.json()).toEqual({
      defaultSource: 'tx',
      preferredQuality: '320k',
      enableAutoSwitchSource: true,
      enableAutoDegradeQuality: false,
      enableServerCache: false,
      enableServerLyricCache: true,
      embedLyricToFile: true,
    })
  })

  test('play history events are account-bound and survive a user-space reload', async () => {
    const router = createUserRouter()
    const endpoint = 'http://localhost/api/user/play-history'
    expect((await router.handle(new Request(endpoint))).status).toBe(401)
    const event = { id: 'event-one', song: { id: 'recent-1', name: 'Recent 1', source: 'wy' } }
    const save = (headers: Record<string, string>) =>
      router.handle(
        new Request(`${endpoint}/events`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ events: [event] }),
        }),
      )
    expect((await save({})).status).toBe(401)
    const saved = await save(userHeaders)
    expect(saved.status).toBe(200)
    const savedHistory = await saved.json()
    releaseUserSpace(username, true)
    const read = await router.handle(new Request(`${endpoint}?user=_open`, { headers: userHeaders }))
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(savedHistory)
    expect(
      getDb()
        .query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM play_history_items WHERE user_name = ?')
        .get(username),
    ).toEqual({ count: 1 })
    expect(
      getDb()
        .query<{ value: string }, [string, string]>('SELECT value FROM user_settings WHERE user_name = ? AND key = ?')
        .get(username, 'play_history'),
    ).toBeNull()
  })

  test('merges playback events across devices and ignores retries', async () => {
    const router = createUserRouter()
    const endpoint = 'http://localhost/api/user/play-history/events'
    const save = (events: unknown[]) =>
      router.handle(
        new Request(endpoint, {
          method: 'POST',
          headers: { ...userHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ events }),
        }),
      )
    const song = (id: string, playedAt: number) => ({ id, source: 'wy', name: id, playedAt })
    const first = { id: 'event-one', song: song('one', 9999999999999) }
    const second = { id: 'event-two', song: song('two', 1) }
    const results = await Promise.all([save([first]), save([second])])
    expect(results.map(result => result.status)).toEqual([200, 200])
    const read = async () =>
      (
        await (
          await router.handle(new Request('http://localhost/api/user/play-history', { headers: userHeaders }))
        ).json()
      ).items
    const beforeRetry = await read()
    expect(beforeRetry.map((item: { id: string }) => item.id)).toEqual(['two', 'one'])
    expect(beforeRetry[0].playedAt).toBeGreaterThan(1)
    expect(beforeRetry[1].playedAt).toBeLessThan(9999999999999)
    expect((await save([first])).status).toBe(200)
    expect(await read()).toEqual(beforeRetry)
    expect((await save([{ id: 'event-three', song: song('one', 0) }])).status).toBe(200)
    expect((await read()).map((item: { id: string }) => item.id)).toEqual(['one', 'two'])
  })

  test('returns versioned history without resending unchanged data', async () => {
    const router = createUserRouter()
    const song = { id: 'song', name: 'Song', source: 'wy' }
    const save = () =>
      router.handle(
        new Request('http://localhost/api/user/play-history/events', {
          method: 'POST',
          headers: { ...userHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ events: [{ id: 'new-event', song }] }),
        }),
      )
    const created = await (await save()).json()
    const unchanged = await router.handle(
      new Request(`http://localhost/api/user/play-history?since=${created.revision}`, { headers: userHeaders }),
    )
    expect(await unchanged.json()).toEqual({ items: [], revision: created.revision, unchanged: true })
    expect(await (await save()).json()).toEqual(created)
  })

  test('does not lose the first favorite or playlist write during user-space initialization', async () => {
    const router = createUserRouter()
    releaseUserSpace(username, true)
    const song = { id: 'song-1', songmid: 'song-1', name: 'Song 1', singer: 'Singer 1', source: 'wy' }
    const savedData = {
      defaultList: [],
      loveList: [song],
      userList: [{ id: 'playlist-1', name: '我的歌单', icon: 'cloud-rain', list: [song] }],
    }

    const save = await router.handle(
      new Request('http://localhost/api/user/list', {
        method: 'POST',
        headers: { ...userHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(savedData),
      }),
    )
    expect(save.status).toBe(200)

    // Force the next read through a newly-created in-memory user space, as a
    // browser refresh does after the previous request has completed.
    releaseUserSpace(username, true)
    const read = await router.handle(new Request('http://localhost/api/user/list', { headers: userHeaders }))
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(savedData)
  })

  test('persists an incremental favorite across a browser refresh', async () => {
    const router = createUserRouter()
    releaseUserSpace(username, true)
    const song = { id: 'favorite-1', songmid: 'favorite-1', name: 'Favorite 1', singer: 'Singer 1', source: 'wy' }

    const add = await router.handle(
      new Request('http://localhost/api/music/user/list/add', {
        method: 'POST',
        headers: { ...userHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ listId: 'love', musicInfos: [song] }),
      }),
    )
    expect(add.status).toBe(200)
    expect(add.headers.get('content-type')).toContain('application/json')
    expect(await add.json()).toEqual({ success: true })

    // A refresh creates a new in-memory user space, so this verifies the
    // actual favorite-button write path rather than only the full-save route.
    releaseUserSpace(username, true)
    const read = await router.handle(new Request('http://localhost/api/user/list', { headers: userHeaders }))
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({ defaultList: [], loveList: [song], userList: [] })

    const remove = await router.handle(
      new Request('http://localhost/api/music/user/list/remove', {
        method: 'POST',
        headers: { ...userHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ listId: 'love', songIds: [song.id] }),
      }),
    )
    expect(remove.status).toBe(200)
    expect(await remove.json()).toEqual({ success: true })

    releaseUserSpace(username, true)
    const afterRemove = await router.handle(new Request('http://localhost/api/user/list', { headers: userHeaders }))
    expect(await afterRemove.json()).toEqual({ defaultList: [], loveList: [], userList: [] })
  })

  test('favorite add and remove reject invalid payloads as JSON', async () => {
    const router = createUserRouter()
    for (const path of ['/api/music/user/list/add', '/api/music/user/list/remove']) {
      const response = await router.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { ...userHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ listId: 'love' }),
        }),
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 400, success: false })
    }
  })

  test('public library writes require an administrator while personal libraries remain writable', async () => {
    const router = createUserRouter()
    for (const type of ['artists', 'albums']) {
      const original = [{ id: 'saved-item', name: 'Saved' }]
      saveMediaLibraryItems(getDb(), '_open', type === 'artists' ? 'artist' : 'album', original as LX.Music.MusicInfo[])
      const write = (owner: string, headers: Record<string, string>, body: unknown = []) =>
        router.handle(
          new Request(`http://localhost/api/user/library/${type}?user=${owner}`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        )
      for (const owner of ['_open', 'default', '']) {
        expect((await write(owner, {})).status).toBe(403)
      }
      expect((await write('_open', userHeaders)).status).toBe(403)
      const read = await router.handle(new Request(`http://localhost/api/user/library/${type}?user=_open`))
      expect(await read.json()).toEqual(original)
      expect((await write('_open', adminHeaders)).status).toBe(200)
      expect((await write(username, userHeaders, original)).status).toBe(200)
      expect((await write('another-user', userHeaders)).status).toBe(401)
    }
  })

  test('public sound effects can only be changed by an administrator', async () => {
    const router = createUserRouter()
    const write = (owner: string, headers: Record<string, string>) =>
      router.handle(
        new Request(`http://localhost/api/user/sound-effects?user=${owner}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
      )

    expect((await write('_open', {})).status).toBe(403)
    expect((await write('_open', userHeaders)).status).toBe(403)
    expect((await write('_open', adminHeaders)).status).toBe(200)
    expect((await write(username, userHeaders)).status).toBe(200)
  })
})

describe('Deleted account credentials', () => {
  let previousLx: typeof global.lx
  let previousCacheLocation: string
  let tempDir: string
  const username = 'deleted_account'
  let adminHeaders: Record<string, string>

  beforeEach(async () => {
    previousLx = global.lx
    previousCacheLocation = fileCache.getCacheLocation()
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-account-test-'))
    fileCache.setCacheLocation(fileCache.CACHE_ROOTS.ROOT)
    closeDb()
    initDatabase(':memory:')
    global.lx = {
      appPath: tempDir,
      logPath: tempDir,
      dataPath: tempDir,
      userPath: tempDir,
      staticPath: path.join(tempDir, 'static'),
      saveConfig: () => {},
      config: {
        users: [{ name: username, password: 'old-password' }],
        'frontend.password': 'account-admin',
      },
    } as unknown as typeof global.lx
    await syncUsersToDatabase(global.lx.config.users)
    adminHeaders = {
      cookie: `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`,
      'content-type': 'application/json',
    }
  })

  afterEach(async () => {
    revokeUserAuth(username)
    releaseUserSpace(username, true)
    await downloadQueue.removeUser(username)
    await new Promise(resolve => setTimeout(resolve, 220))
    closeDb()
    fileCache.setCacheLocation(previousCacheLocation)
    global.lx = previousLx
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const deleteAccount = (deleteData: boolean) =>
    createUserRouter().handle(
      new Request('http://localhost/api/users', {
        method: 'DELETE',
        headers: adminHeaders,
        body: JSON.stringify({ name: username, deleteData }),
      }),
    )

  const seedUserData = () => {
    const now = Date.now()
    saveMusicLibrary(
      getDb(),
      username,
      { defaultList: [], loveList: [], userList: [] },
      { defaultList: [], loveList: [{ id: 'favorite' }] as LX.Music.MusicInfo[], userList: [] },
    )
    getDb().run('INSERT OR REPLACE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      username,
      'dislike_rules',
      'blocked@singer',
      now,
    ])
    getDb().run('INSERT OR REPLACE INTO user_settings (user_name, key, value, updated_at) VALUES (?, ?, ?, ?)', [
      username,
      'pref',
      '"kept"',
      now,
    ])
  }

  const countRows = () => ({
    settings: Number(
      getDb().query<{ c: number }, [string]>('SELECT COUNT(*) c FROM user_settings WHERE user_name = ?').get(username)
        ?.c ?? 0,
    ),
    libraryTracks: Number(
      getDb()
        .query<{ c: number }, [string]>('SELECT COUNT(*) c FROM music_playlist_tracks WHERE user_name = ?')
        .get(username)?.c ?? 0,
    ),
    users: Number(
      getDb().query<{ c: number }, [string]>('SELECT COUNT(*) c FROM users WHERE name = ?').get(username)?.c ?? 0,
    ),
    sessions: Number(
      getDb().query<{ c: number }, [string]>('SELECT COUNT(*) c FROM user_sessions WHERE user_name = ?').get(username)
        ?.c ?? 0,
    ),
  })

  test('deleting an account keeps its structured data unless deleteData is set', async () => {
    seedUserData()
    const musicDir = fileCache.getCacheDir(username, true)
    const cacheDir = fileCache.getCacheDir(username, false)
    fs.writeFileSync(path.join(musicDir, 'downloaded.mp3'), 'keep')
    fs.writeFileSync(path.join(cacheDir, 'cached.mp3'), 'remove')
    const response = await deleteAccount(false)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { dataPreserved?: string[] }
    expect(body.dataPreserved).toEqual([username])
    // Account gone (login must not be revived) but structured data kept.
    expect(countRows()).toEqual({ settings: 2, libraryTracks: 1, users: 0, sessions: 0 })
    expect(fs.existsSync(path.join(musicDir, 'downloaded.mp3'))).toBe(true)
    expect(fs.existsSync(cacheDir)).toBe(false)
  })

  test('deleting an account with deleteData wipes playlists and settings', async () => {
    seedUserData()
    const musicDir = fileCache.getCacheDir(username, true)
    fs.writeFileSync(path.join(musicDir, 'downloaded.mp3'), 'remove')
    const response = await deleteAccount(true)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { dataPreserved?: string[] }
    expect(body.dataPreserved).toBeUndefined()
    expect(countRows()).toEqual({ settings: 0, libraryTracks: 0, users: 0, sessions: 0 })
    expect(fs.existsSync(path.join(musicDir, 'downloaded.mp3'))).toBe(false)
  })

  test('rejects account names that would share a case-insensitive media directory', async () => {
    const router = createUserRouter()
    const result = await router.handle(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: username.toUpperCase(), password: 'other-password' }),
      }),
    )
    expect(result.status).toBe(409)
    expect(countRows().users).toBe(1)
  })

  test('reports failed account cleanup, retries independently, and leaves a recreated account alone', async () => {
    const router = createUserRouter()
    const music = fileCache.getCacheDir(username, true)
    const source = path.join(tempDir, 'users', 'source', username)
    fs.mkdirSync(source, { recursive: true })
    const remove = fs.rmSync
    const failMusic = spyOn(fs, 'rmSync').mockImplementation((...args: Parameters<typeof fs.rmSync>) => {
      if (args[0] === music) throw new Error('simulated filesystem failure')
      return remove(...args)
    })
    try {
      const result = await deleteAccount(true)
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ cleanupWarnings: [username] })
      expect(fs.existsSync(source)).toBe(false)
      expect(fs.existsSync(music)).toBe(true)
      const pending = await router.handle(new Request('http://localhost/api/users/cleanup', { headers: adminHeaders }))
      expect(await pending.json()).toEqual([username])
    } finally {
      failMusic.mockRestore()
    }
    const retry = () =>
      router.handle(
        new Request('http://localhost/api/users', {
          method: 'DELETE',
          headers: adminHeaders,
          body: JSON.stringify({ name: username, retryCleanup: true }),
        }),
      )
    expect(await (await retry()).json()).toMatchObject({ success: true, deletedCount: 0 })
    expect(fs.existsSync(music)).toBe(false)
    const recreate = await router.handle(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: username, password: 'new-password' }),
      }),
    )
    expect(recreate.status).toBe(200)
    expect((await retry()).status).toBe(200)
    expect(countRows().users).toBe(1)
  })

  test('deletion drains active downloads, rejects recreation during cleanup and removes old tasks', async () => {
    const checkCache = spyOn(fileCache, 'checkCache').mockReturnValue({ exists: false } as any)
    let settle!: () => void
    const pending = new Promise<void>(resolve => {
      settle = resolve
    })
    try {
      downloadQueue.initialize(async () => {
        await pending
        return { url: 'https://example.com/audio.mp3' }
      })
      downloadQueue.enqueue(username, [{ songInfo: { id: 'old-account-download' } }])
      const router = createUserRouter()
      let deleted = false
      const removal = router
        .handle(
          new Request('http://localhost/api/users', {
            method: 'DELETE',
            headers: adminHeaders,
            body: JSON.stringify({ name: username }),
          }),
        )
        .then(response => {
          deleted = true
          return response
        })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(deleted).toBe(false)
      expect(
        (
          await router.handle(
            new Request('http://localhost/api/users', {
              method: 'POST',
              headers: adminHeaders,
              body: JSON.stringify({ name: username, password: 'new-password' }),
            }),
          )
        ).status,
      ).toBe(409)
      settle()
      expect((await removal).status).toBe(200)
      expect(downloadQueue.list(username)).toEqual([])
      expect(
        (
          await router.handle(
            new Request('http://localhost/api/users', {
              method: 'POST',
              headers: adminHeaders,
              body: JSON.stringify({ name: username, password: 'new-password' }),
            }),
          )
        ).status,
      ).toBe(200)
      expect(downloadQueue.list(username)).toEqual([])
    } finally {
      settle()
      checkCache.mockRestore()
    }
  })

  test('deleting and recreating an account does not revive old sessions', async () => {
    const auth = createAuthRouter()
    const login = await auth.handle(
      new Request('http://localhost/api/user/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'old-password' }),
      }),
    )
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const sessionToken = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))
    const cookieRequest = new Request('http://localhost/api/user/auth/verify', { headers: { cookie } })
    expect(verifyUserAuth(cookieRequest)).toBe(username)

    const users = createUserRouter()
    const deleted = await users.handle(
      new Request('http://localhost/api/users', {
        method: 'DELETE',
        headers: adminHeaders,
        body: JSON.stringify({ name: username }),
      }),
    )
    expect(deleted.status).toBe(200)
    expect(userSessions.has(sessionToken)).toBe(false)
    expect(getDb().query('SELECT * FROM user_sessions WHERE user_name = ?').all(username)).toEqual([])
    expect(verifyUserAuth(cookieRequest)).toBeNull()
    expect(getDb().query('SELECT * FROM user_settings WHERE user_name = ?').all(username)).toEqual([])
    expect(getDb().query('SELECT * FROM music_playlists WHERE user_name = ?').all(username)).toEqual([])
    expect(getDb().query('SELECT * FROM music_playlist_tracks WHERE user_name = ?').all(username)).toEqual([])
    expect(getDb().query('SELECT * FROM music_library_items WHERE user_name = ?').all(username)).toEqual([])

    const recreated = await users.handle(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: username, password: 'new-password' }),
      }),
    )
    expect(recreated.status).toBe(200)
    expect(verifyUserAuth(cookieRequest)).toBeNull()
    userSessions.clear()
    expect(verifyUserAuth(cookieRequest)).toBeNull()
    expect(
      (
        await auth.handle(
          new Request('http://localhost/api/user/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password: 'new-password' }),
          }),
        )
      ).status,
    ).toBe(200)
  }, 15_000)

  test('changing a password revokes the account’s existing sessions', async () => {
    const auth = createAuthRouter()
    const login = (password: string) =>
      auth.handle(
        new Request('http://localhost/api/user/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username, password }),
        }),
      )
    const firstLogin = await login('old-password')
    expect(firstLogin.status).toBe(200)
    const cookie = firstLogin.headers.get('set-cookie')!.split(';')[0]
    const authenticated = new Request('http://localhost/api/user/auth/verify', { headers: { cookie } })
    expect(verifyUserAuth(authenticated)).toBe(username)

    const changed = await createUserRouter().handle(
      new Request('http://localhost/api/users', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ name: username, password: 'new-password' }),
      }),
    )
    expect(changed.status).toBe(200)
    expect(verifyUserAuth(authenticated)).toBeNull()
    expect(getDb().query('SELECT * FROM user_sessions WHERE user_name = ?').all(username)).toEqual([])
    expect((await login('old-password')).status).toBe(401)
    expect((await login('new-password')).status).toBe(200)
  })

  test('authentication rejects cached and persisted sessions for users removed from configuration', async () => {
    const login = await createAuthRouter().handle(
      new Request('http://localhost/api/user/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'old-password' }),
      }),
    )
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const request = new Request('http://localhost/api/user/auth/verify', { headers: { cookie } })
    userSessions.set('cached-removed-account', { username, createdAt: Date.now() })
    userSessions.delete(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)))
    global.lx.config.users = []
    expect(verifyUserAuth(request)).toBeNull()
    expect(userSessions.has('cached-removed-account')).toBe(false)
    expect(getDb().query('SELECT * FROM user_sessions WHERE user_name = ?').all(username)).toEqual([])
  })

  test('renaming a user rolls back reloaded custom sources if downloadQueue.renameUser fails', async () => {
    const renamed = `${username}_renamed`
    const reloadSpy = spyOn(userApi, 'reloadUserCustomSources').mockResolvedValue(undefined)
    const queueRenameSpy = spyOn(downloadQueue, 'renameUser').mockRejectedValueOnce(new Error('queue rename failed'))
    try {
      const response = await createUserRouter().handle(
        new Request('http://localhost/api/users', {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ name: username, newName: renamed }),
        }),
      )
      expect(response.status).toBe(500)
      expect(reloadSpy).toHaveBeenNthCalledWith(1, username, renamed)
      expect(reloadSpy).toHaveBeenNthCalledWith(2, renamed, username)
      expect(global.lx.config.users[0]?.name).toBe(username)
    } finally {
      queueRenameSpy.mockRestore()
      reloadSpy.mockRestore()
      releaseUserSpace(renamed, true)
    }
  })

  const renameAccount = (newName: string) =>
    createUserRouter().handle(
      new Request('http://localhost/api/users', {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ name: username, newName }),
      }),
    )

  test('rename preserves a deleted account’s library without a user directory', async () => {
    const target = 'preserved'
    saveMediaLibraryItems(getDb(), target, 'artist', [{ id: 'saved' }] as LX.Music.MusicInfo[])
    expect((await renameAccount(target)).status).toBe(409)
    expect(getDb().query('SELECT track_id FROM music_library_items WHERE user_name = ?').get(target)).toBeTruthy()
    expect(getDb().query('SELECT name FROM users WHERE name = ?').get(username)).toBeTruthy()
  })

  test('rename preserves retained downloads even when only the index remains', async () => {
    getDb().run(`INSERT INTO cache_index (location,user_name,folder,song_id,quality,data,updated_at)
      VALUES ('data','preserved','music','saved','320k','{}',1)`)
    expect((await renameAccount('preserved')).status).toBe(409)
    expect(getDb().query('SELECT user_name FROM cache_index').get()).toEqual({ user_name: 'preserved' })
  })

  test('rename cannot inherit a retained music directory without an index', async () => {
    const dir = fileCache.getCacheDir('preserved', true, fileCache.CACHE_ROOTS.DATA)
    const file = path.join(dir, 'retained.mp3')
    fs.writeFileSync(file, 'audio')
    expect((await renameAccount('preserved')).status).toBe(409)
    expect(fs.readFileSync(file, 'utf8')).toBe('audio')
  })

  test('failed rename rolls back physical files and the original cache index', async () => {
    const dir = fileCache.getCacheDir(username)
    const file = path.join(dir, 'song.mp3')
    fs.writeFileSync(file, 'audio')
    getDb().run(
      `INSERT INTO cache_index (location,user_name,folder,song_id,quality,data,updated_at)
      VALUES ('root',?,'cache','song','320k','{}',1)`,
      [username],
    )
    getDb().run(
      `CREATE TRIGGER fail_rename BEFORE UPDATE ON cache_index BEGIN SELECT RAISE(ABORT, 'test rollback'); END`,
    )
    expect((await renameAccount('rollback_target')).status).toBe(500)
    expect(fs.readFileSync(file, 'utf8')).toBe('audio')
    expect(getDb().query('SELECT user_name FROM cache_index').get()).toEqual({ user_name: username })
    expect(getDb().query('SELECT name FROM users WHERE name = ?').get(username)).toBeTruthy()
  })

  test('renaming a user moves its relational playlists and media favorites', async () => {
    const renamed = `${username}_renamed`
    saveMusicLibrary(
      getDb(),
      username,
      { defaultList: [], loveList: [], userList: [] },
      {
        defaultList: [],
        loveList: [{ id: 'rename-favorite' }] as LX.Music.MusicInfo[],
        userList: [
          {
            id: 'rename-list',
            name: 'Rename',
            locationUpdateTime: 1,
            list: [{ id: 'rename-track' }] as LX.Music.MusicInfo[],
          },
        ],
      },
    )
    saveMediaLibraryItems(getDb(), username, 'artist', [{ id: 'rename-artist' }] as LX.Music.MusicInfo[])
    getDb().run(
      `INSERT INTO cache_index (location, user_name, folder, song_id, quality, data, updated_at)
       VALUES ('root', ?, 'cache', 'rename-cache-song', '320k', ?, 1000)`,
      [username, JSON.stringify({ songId: 'rename-cache-song', quality: '320k', filename: 'rename-cache.mp3' })],
    )
    try {
      const response = await createUserRouter().handle(
        new Request('http://localhost/api/users', {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ name: username, newName: renamed }),
        }),
      )
      expect(response.status).toBe(200)
      expect(readMusicLibrary(getDb(), username)).toEqual({ defaultList: [], loveList: [], userList: [] })
      expect(readMusicLibrary(getDb(), renamed)).toMatchObject({
        loveList: [{ id: 'rename-favorite' }],
        userList: [{ id: 'rename-list', list: [{ id: 'rename-track' }] }],
      })
      expect(getDb().query('SELECT track_id FROM music_library_items WHERE user_name = ?').get(renamed)).toBeTruthy()
      expect(getDb().query('SELECT song_id FROM cache_index WHERE user_name = ?').get(renamed)).toEqual({
        song_id: 'rename-cache-song',
      })
      expect(getDb().query('SELECT song_id FROM cache_index WHERE user_name = ?').get(username)).toBeNull()
    } finally {
      releaseUserSpace(renamed, true)
    }
  })

  test('blocks anonymous reads/writes on _open settings when public non-admin access is disabled and allows admin full keys', async () => {
    const router = createUserRouter()
    global.lx.config['user.enablePublicNonAdminAccess'] = false
    global.lx.config['user.enablePublicRestriction'] = false

    const anonRead = await router.handle(new Request('http://localhost/api/user/settings'))
    expect(anonRead.status).toBe(401)

    const anonWrite = await router.handle(
      new Request('http://localhost/api/user/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ theme: 'dark' }),
      }),
    )
    expect(anonWrite.status).toBe(401)

    const adminWrite = await router.handle(
      new Request('http://localhost/api/user/settings?user=_open', {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ customAdminKey: 'enabled' }),
      }),
    )
    expect(adminWrite.status).toBe(200)
    const adminRead = await router.handle(
      new Request('http://localhost/api/user/settings?user=_open', { headers: adminHeaders }),
    )
    expect(await adminRead.json()).toEqual({ customAdminKey: 'enabled' })
  })

  test('anonymous public settings only persist player options, never instance-wide cache configuration', async () => {
    const router = createUserRouter()
    global.lx.config['user.enablePublicNonAdminAccess'] = true
    global.lx.config['user.enablePublicRestriction'] = false

    const response = await router.handle(
      new Request('http://localhost/api/user/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          serverCacheLocation: 'data',
          serverCacheNamingPattern: 'standard',
          downloadConcurrency: 5,
          preferredQuality: '320k',
          enablePublicSources: false,
        }),
      }),
    )

    expect(response.status).toBe(200)
    const stored = getDb()
      .query<{ value: string }, [string, string]>('SELECT value FROM user_settings WHERE user_name = ? AND key = ?')
      .get('_open', 'settings')?.value
    expect(JSON.parse(stored || '{}')).toEqual({
      downloadConcurrency: 5,
      preferredQuality: '320k',
      enablePublicSources: false,
    })
  })
})
