import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStaticRouter } from '@/server/routes/static'
import { isPathInside } from '@/utils/pathSecurity'
import { ADMIN_SESSION_COOKIE_NAME, createAdminSession } from '@/server/auth'
import { Router } from '@/server/core'
import { closeDb } from '@/database'

describe('Static Routing & Frontend Serving (routes/static.ts)', () => {
  const publicDir = path.join(process.cwd(), 'public')
  let testDataDir = ''

  beforeEach(() => {
    testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-yin-static-test-'))
    closeDb()
    ;(global as any).lx = {
      dataPath: testDataDir,
      staticPath: publicDir,
      config: {
        'player.path': '/music',
        'admin.path': '',
        'player.enableAuth': false,
        port: 9527,
      },
    }
  })

  afterEach(() => {
    closeDb()
    if (testDataDir) {
      try {
        fs.rmSync(testDataDir, { recursive: true, force: true })
      } catch {
        // 临时文件清理尽力而为，残留文件后续回收。
      }
      testDataDir = ''
    }
  })

  test('isPathInside prevents directory traversal attacks', () => {
    expect(isPathInside(publicDir, path.join(publicDir, 'app.js'))).toBe(true)
    expect(isPathInside(publicDir, path.join(publicDir, 'music/index.html'))).toBe(true)
    expect(isPathInside(publicDir, path.join(publicDir, '../config.js'))).toBe(false)
    expect(isPathInside(publicDir, '/etc/passwd')).toBe(false)
  })

  test('GET /js/config.js returns dynamic runtime configuration', async () => {
    const router = new Router()
    router.mount('/', createStaticRouter())

    const req = new Request('http://localhost:9527/js/config.js')
    const res = await router.handle(req)

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('javascript')
    const text = await res.text()
    expect(text).toContain('window.CONFIG =')
    expect(text).not.toContain('"port"')
    expect(text).not.toContain('"bindIP"')
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string }
    expect(text).toContain(`"version": "v${pkg.version}"`)
    expect(text).toMatch(/"buildHash":\s*"[a-f0-9]{7}"/)
  })

  test('Serves static files and handles ETag/304 caching', async () => {
    const router = new Router()
    router.mount('/', createStaticRouter())

    // First request
    const adminEntry = fs.readdirSync(publicDir).find(name => /^app-[a-z0-9]+\.js$/i.test(name))
    expect(adminEntry).toBeTruthy()
    const req1 = new Request(`http://localhost:9527/${adminEntry}`)
    const res1 = await router.handle(req1)
    if (res1.status === 200) {
      expect(res1.headers.get('Cache-Control')).toContain('immutable')
      const etag = res1.headers.get('ETag')
      expect(etag).toBeTruthy()

      // Conditional request
      const req2 = new Request(`http://localhost:9527/${adminEntry}`, {
        headers: {
          'if-none-match': etag!,
        },
      })
      const res2 = await router.handle(req2)
      expect(res2.status).toBe(304)
    }

    const html = await router.handle(new Request('http://localhost:9527/'))
    expect(html.headers.get('Cache-Control')).toContain('no-cache')
    expect(html.headers.get('Cache-Control')).not.toContain('no-store')
    const htmlEtag = html.headers.get('ETag')
    const lastModified = html.headers.get('Last-Modified')
    expect(htmlEtag).toBeTruthy()
    expect(lastModified).toBeTruthy()
    const staleValidator = await router.handle(
      new Request('http://localhost:9527/', {
        headers: {
          'if-none-match': 'W/"stale"',
          'if-modified-since': lastModified!,
        },
      }),
    )
    expect(staleValidator.status).toBe(200)
    const head = await router.handle(new Request(`http://localhost:9527/${adminEntry}`, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(await head.arrayBuffer()).toHaveLength(0)
  })

  test('Player auth redirects to login when enabled and unauthenticated', async () => {
    ;(global as any).lx.config['player.enableAuth'] = true

    const router = new Router()
    router.mount('/', createStaticRouter())

    const req = new Request('http://localhost:9527/music/')
    const res = await router.handle(req)

    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/music/login')
  })

  test('Public player assets bypass player auth', async () => {
    ;(global as any).lx.config['player.enableAuth'] = true

    const router = new Router()
    router.mount('/', createStaticRouter())

    const req = new Request('http://localhost:9527/music/manifest.json')
    const res = await router.handle(req)
    // Should not redirect to login, either 200 or 404
    expect(res.status).not.toBe(302)
  })

  test.each(['/music', '/listen'])('Built login entry loads without a session at %s', async playerPath => {
    global.lx.config['player.enableAuth'] = true
    global.lx.config['player.path'] = playerPath
    const router = createStaticRouter()
    const loginUrl = `http://localhost:9527${playerPath}/login`
    const loginPage = await router.handle(new Request(loginUrl))
    expect(loginPage.status).toBe(200)
    const html = await loginPage.text()
    const loginEntry = html.match(/<script type="module" src="([^"]+)"/i)?.[1]
    expect(loginEntry).toMatch(/^login-[a-z0-9]{8,}\.js$/i)

    const script = await router.handle(new Request(new URL(loginEntry!, loginUrl)))
    expect(script.status).toBe(200)
    expect(script.headers.get('Content-Type')).toContain('javascript')
    expect((await script.text()).length).toBeGreaterThan(0)

    for (const suffix of ['/', '/index.html', '/login-private.html']) {
      const protectedPage = await router.handle(new Request(`http://localhost:9527${playerPath}${suffix}`))
      expect(protectedPage.status).toBe(302)
      expect(protectedPage.headers.get('Location')).toBe(`${playerPath}/login`)
    }
  })

  test('GET / serves index.html for default admin path', async () => {
    const router = new Router()
    router.mount('/', createStaticRouter())

    const req = new Request('http://localhost:9527/')
    const res = await router.handle(req)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/html')
  })

  test('does not serve runtime database files from the static root', async () => {
    const router = new Router()
    router.mount('/', createStaticRouter())

    const database = await router.handle(new Request('http://localhost:9527/yun-yin.db'))
    const wal = await router.handle(new Request('http://localhost:9527/yun-yin.db-wal'))

    expect(database.status).toBe(404)
    expect(wal.status).toBe(404)
  })

  test('RootRouter with corsMiddleware handles unhandled routes with null fallback gracefully', async () => {
    const { createRootRouter } = await import('@/server/routes')
    const rootRouter = createRootRouter().setNotFound(() => null)

    const req = new Request('http://localhost:9527/api/unhandled-custom-non-existent')
    const res = await rootRouter.handle(req)
    // Should return null (fallback to legacy server handler) without throwing TypeError
    expect(res).toBeNull()
  })

  test('Removed admin file manager does not remove player cache routes', async () => {
    const { createRootRouter } = await import('@/server/routes')
    const rootRouter = createRootRouter().setNotFound(() => null)

    const filePage = await rootRouter.handle(new Request('http://localhost:9527/filemanager.html'))
    expect(filePage.status).toBe(404)

    const elFinder = await rootRouter.handle(new Request('http://localhost:9527/api/elfinder/connector?cmd=open'))
    expect(elFinder).toBeNull()

    const legacyFiles = await rootRouter.handle(new Request('http://localhost:9527/api/files'))
    expect(legacyFiles).toBeNull()

    const cacheStats = await rootRouter.handle(new Request('http://localhost:9527/api/music/cache/stats'))
    expect(cacheStats).not.toBeNull()
    expect(cacheStats.status).not.toBe(404)
  })

  test('authenticated admin session bypasses player auth redirect on static pages', async () => {
    ;(global as any).lx.config['player.enableAuth'] = true
    ;(global as any).lx.config['frontend.password'] = 'static-admin-pass'

    const router = new Router()
    router.mount('/', createStaticRouter())

    const anonymous = await router.handle(new Request('http://localhost:9527/music/'))
    expect(anonymous.status).toBe(302)
    expect(anonymous.headers.get('Location')).toBe('/music/login')

    const adminCookie = `${ADMIN_SESSION_COOKIE_NAME}=${createAdminSession()}`
    const adminPage = await router.handle(
      new Request('http://localhost:9527/music/', {
        headers: { cookie: adminCookie },
      }),
    )
    expect(adminPage.status).toBe(200)
    expect(adminPage.headers.get('Content-Type')).toContain('text/html')
  })

  test('serves static assets when staticPath is configured as a relative path', async () => {
    const previousStaticPath = (global as any).lx.staticPath
    ;(global as any).lx.staticPath = 'public'
    try {
      const router = new Router()
      router.mount('/', createStaticRouter())
      const res = await router.handle(new Request('http://localhost:9527/music/manifest.json'))
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toContain('json')
    } finally {
      ;(global as any).lx.staticPath = previousStaticPath
    }
  })

  test('custom admin.path blocks case-variant and percent-encoded /index.html fallback', async () => {
    const previousAdminPath = (global as any).lx.config['admin.path']
    ;(global as any).lx.config['admin.path'] = '/secret-admin'
    try {
      const router = new Router()
      router.mount('/', createStaticRouter())

      for (const probe of ['/index.html', '/INDEX.HTML', '/%69ndex.html']) {
        const res = await router.handle(new Request(`http://localhost:9527${probe}`))
        expect(res.status).toBe(404)
      }

      const customRes = await router.handle(new Request('http://localhost:9527/secret-admin/'))
      expect(customRes.status).toBe(200)
      expect(customRes.headers.get('Content-Type')).toContain('text/html')
    } finally {
      ;(global as any).lx.config['admin.path'] = previousAdminPath
    }
  })
})
