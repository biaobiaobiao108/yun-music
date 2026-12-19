import { describe, test, expect, beforeEach, afterEach, afterAll } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { closeDb, getDb, initDatabase } from '@/database'
import { syncUsersToDatabase } from '@/user/data'
import { hashPassword } from '@/utils/passwordHash'

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-yin-auth-routes-test-'))
const testUserDir = path.join(testDataDir, 'users')

;(global as any).lx = {
  dataPath: testDataDir,
  userPath: testUserDir,
  config: {
    'frontend.password': 'admin123',
    'player.password': 'player456',
    'player.enableAuth': true,
    'proxy.enabled': true,
    'proxy.header': 'x-forwarded-for',
    'proxy.trustedAddresses': ['127.0.0.1'],
    users: [{ name: 'test_user', password: 'password123' }],
  },
}

const { createAuthRouter, userSessions, verifyUserAuth } = await import('@/server/routes/auth')
const { PLAYER_SESSION_TTL, clearLoginFailures } = await import('@/server/auth')

describe('Web Cookie Authentication', () => {
  beforeEach(async () => {
    closeDb()
    initDatabase(':memory:')
    const lxGlobal = (global as any).lx
    lxGlobal.config['frontend.password'] = 'admin123'
    lxGlobal.config['player.password'] = 'player456'
    delete lxGlobal.config['frontend.passwordHash']
    delete lxGlobal.config['player.passwordHash']
    lxGlobal.config.users = [{ name: 'test_user', password: 'password123' }]
    await syncUsersToDatabase(lxGlobal.config.users)
    userSessions.clear()
  })

  afterEach(() => {
    clearLoginFailures('192.0.2.45')
    closeDb()
  })

  test('admin verification and login share their failure budget', async () => {
    const router = createAuthRouter()
    const ip = '192.0.2.45'
    const verify = (password: string) =>
      router.handle(
        new Request('http://localhost/api/admin/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        }),
        { remoteAddress: ip },
      )
    for (let i = 0; i < 9; i++) expect((await verify('wrong')).status).toBe(401)
    expect((await verify('admin123')).status).toBe(200)
    for (let i = 0; i < 10; i++) expect((await verify('wrong')).status).toBe(401)
    expect((await verify('admin123')).status).toBe(429)
  })

  test('user and player logins cannot clear or consume the administrator failure budget', async () => {
    const router = createAuthRouter()
    const ip = '192.0.2.45'
    const post = (route: string, body: object) =>
      router.handle(
        new Request(`http://localhost${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        { remoteAddress: ip },
      )
    for (let i = 0; i < 9; i++) expect((await post('/api/login', { password: 'wrong' })).status).toBe(401)
    expect((await post('/api/user/login', { username: 'test_user', password: 'password123' })).status).toBe(200)
    expect((await post('/api/music/auth', { password: 'player456' })).status).toBe(200)
    expect((await post('/api/login', { password: 'wrong' })).status).toBe(401)
    expect((await post('/api/admin/verify', { password: 'admin123' })).status).toBe(429)
    expect((await post('/api/user/login', { username: 'test_user', password: 'password123' })).status).toBe(200)
    for (let i = 0; i < 10; i++) expect((await post('/api/music/auth', { password: 'wrong' })).status).toBe(401)
    expect((await post('/api/music/auth', { password: 'player456' })).status).toBe(429)
    expect((await post('/api/user/login', { username: 'test_user', password: 'password123' })).status).toBe(200)
  })

  test('admin and player login issue HttpOnly SameSite cookies', async () => {
    const router = createAuthRouter()
    const admin = await router.handle(
      new Request('http://localhost/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'admin123' }),
      }),
    )
    expect(admin.status).toBe(200)
    expect(admin.headers.get('set-cookie')).toContain('lx_admin_session=')
    expect(admin.headers.get('set-cookie')).toContain('HttpOnly')
    expect(admin.headers.get('set-cookie')).toContain('SameSite=Strict')

    const player = await router.handle(
      new Request('http://localhost/api/music/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'player456' }),
      }),
    )
    expect(player.status).toBe(200)
    expect(player.headers.get('set-cookie')).toContain('lx_player_session=')
    expect(player.headers.get('set-cookie')).toContain(`Max-Age=${PLAYER_SESSION_TTL / 1000}`)
  })

  test('admin login fails when its session cannot be persisted', async () => {
    const router = createAuthRouter()
    const db = (await import('@/database')).getDb()
    db.run('DROP TABLE admin_sessions')

    const response = await router.handle(
      new Request('http://localhost/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'admin123' }),
      }),
    )

    expect(response.status).toBe(503)
    expect(response.headers.get('Set-Cookie')).toBeNull()
    expect(await response.json()).toMatchObject({ success: false })
  })

  test('admin and player login verify persisted password hashes', async () => {
    const lxGlobal = (global as any).lx
    lxGlobal.config['frontend.passwordHash'] = await hashPassword('admin123')
    lxGlobal.config['player.passwordHash'] = await hashPassword('player456')
    delete lxGlobal.config['frontend.password']
    delete lxGlobal.config['player.password']
    const router = createAuthRouter()

    const admin = await router.handle(
      new Request('http://localhost/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'admin123' }),
      }),
    )
    const player = await router.handle(
      new Request('http://localhost/api/music/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'player456' }),
      }),
    )

    expect(admin.status).toBe(200)
    expect(player.status).toBe(200)
  })

  test('admin, player and user login reject empty passwords before hash verification', async () => {
    const lxGlobal = (global as any).lx
    const salt = '0123456789abcdef0123456789abcdef'
    const digest = crypto.scryptSync('', salt, 64).toString('hex')
    const emptyPasswordHash = `scrypt$${salt}$${digest}`
    lxGlobal.config['frontend.passwordHash'] = emptyPasswordHash
    lxGlobal.config['player.passwordHash'] = emptyPasswordHash
    lxGlobal.config.users = [{ name: 'empty_password_user', passwordHash: emptyPasswordHash }]
    delete lxGlobal.config['frontend.password']
    delete lxGlobal.config['player.password']
    await syncUsersToDatabase(lxGlobal.config.users)
    const router = createAuthRouter()
    const routes = [
      { path: '/api/login', body: { password: '' } },
      { path: '/api/user/login', body: { username: 'empty_password_user', password: '' } },
      { path: '/api/music/auth', body: { password: '' } },
    ]

    for (const route of routes) {
      const response = await router.handle(
        new Request(`http://localhost${route.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(route.body),
        }),
        { remoteAddress: '192.0.2.45' },
      )
      expect(response.status).toBe(400)
    }
  })

  test('password calculation overload is bounded across IPs and reports 503', async () => {
    const lxGlobal = (global as any).lx
    lxGlobal.config['frontend.passwordHash'] = await hashPassword('admin123')
    lxGlobal.config['player.passwordHash'] = await hashPassword('player456')
    delete lxGlobal.config['frontend.password']
    delete lxGlobal.config['player.password']
    const routes = [
      { path: '/api/login', body: { password: 'admin123' } },
      { path: '/api/user/login', body: { username: 'test_user', password: 'password123' } },
      { path: '/api/music/auth', body: { password: 'player456' } },
    ]
    const router = createAuthRouter()
    const requestCount = 35
    const responses = await Promise.all(
      Array.from({ length: requestCount }, (_, index) =>
        router.handle(
          new Request(`http://localhost${routes[index % routes.length]!.path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(routes[index % routes.length]!.body),
          }),
          { remoteAddress: `192.0.2.${index + 1}` },
        ),
      ),
    )

    expect(responses.filter(response => response.status === 503)).toHaveLength(1)
    expect(responses.every(response => response.status === 200 || response.status === 503)).toBe(true)
  })

  test('HTTPS reverse proxy requests keep same-origin access and secure cookies', async () => {
    const router = createAuthRouter()
    const response = await router.handle(
      new Request('http://127.0.0.1:9527/api/login', {
        method: 'POST',
        headers: {
          Host: 'music.example.com',
          Origin: 'https://music.example.com',
          'X-Forwarded-Proto': 'https',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ password: 'admin123' }),
      }),
      { remoteAddress: '127.0.0.1' },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toContain('Secure')
  })

  test('user session survives in-memory cache loss and logout revokes it', async () => {
    const router = createAuthRouter()
    const login = await router.handle(
      new Request('http://localhost/api/user/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'test_user', password: 'password123' }),
      }),
    )
    expect(login.status).toBe(200)
    const cookie = login.headers.get('Set-Cookie')!.split(';', 1)[0]
    const sessionId = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))
    userSessions.delete(sessionId)

    const verify = await router.handle(new Request('http://localhost/api/user/auth/verify', { headers: { cookie } }))
    expect(await verify.json()).toEqual({ valid: true, username: 'test_user' })
    expect(verifyUserAuth(new Request('http://localhost/api/user/auth/verify', { headers: { cookie } }))).toBe(
      'test_user',
    )

    const logout = await router.handle(
      new Request('http://localhost/api/user/logout', { method: 'POST', headers: { cookie } }),
    )
    expect(logout.headers.get('Set-Cookie')).toContain('Max-Age=0')
    const afterLogout = await router.handle(
      new Request('http://localhost/api/user/auth/verify', { headers: { cookie } }),
    )
    expect(await afterLogout.json()).toEqual({ valid: false, username: null })
  })

  test('logout reports a persistence failure instead of pretending the session was revoked', async () => {
    const router = createAuthRouter()
    const login = await router.handle(
      new Request('http://localhost/api/user/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'test_user', password: 'password123' }),
      }),
    )
    const cookie = login.headers.get('Set-Cookie')!.split(';', 1)[0]
    getDb().run('DROP TABLE user_sessions')
    const logout = await router.handle(
      new Request('http://localhost/api/user/logout', { method: 'POST', headers: { cookie } }),
    )
    expect(logout.status).toBe(500)
    expect(logout.headers.get('Set-Cookie')).toBeNull()
  })

  test('legacy password, token headers and token query parameters are rejected', async () => {
    const router = createAuthRouter()
    const response = await router.handle(
      new Request('http://localhost/api/user/auth/verify?token=legacy', {
        headers: { 'x-user-name': 'test_user', 'x-user-password': 'password123' },
      }),
    )
    expect(await response.json()).toEqual({ valid: false, username: null })
  })

  afterAll(() => {
    closeDb()
    try {
      fs.rmSync(testDataDir, { recursive: true, force: true })
    } catch {
      // 临时文件清理尽力而为，残留文件后续回收。
    }
  })
})
