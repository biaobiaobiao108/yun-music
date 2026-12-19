import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'

test('external config reload preserves SQLite users and subsequent account writes', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-config-reload-'))
  const configPath = path.join(directory, 'config.js')
  const password = crypto.randomUUID()
  fs.writeFileSync(
    configPath,
    `module.exports = ${JSON.stringify({
      serverCacheLocation: 'data',
      users: [{ name: 'original', password: crypto.randomUUID() }],
    })}`,
  )
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = listener.port!
  listener.stop(true)
  const project = path.resolve(import.meta.dir, '..')
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LX_USER_')))
  const child = Bun.spawn([process.execPath, '--no-env-file', path.join(project, 'src/index.ts')], {
    cwd: directory,
    env: {
      ...environment,
      DATA_PATH: directory,
      CONFIG_PATH: configPath,
      LOG_PATH: path.join(directory, 'logs'),
      STATIC_PATH: path.join(project, 'public'),
      FRONTEND_PASSWORD: password,
      SERVER_NAME: 'from-env',
      PORT: String(port),
      BIND_IP: '127.0.0.1',
      DISABLE_TELEMETRY: 'true',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  try {
    const base = `http://127.0.0.1:${port}`
    let ready = false
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        if ((await fetch(`${base}/healthz`)).ok) {
          ready = true
          break
        }
      } catch {
        // 尽力而为：失败不能掩盖主流程结果。
      }
      if (child.exitCode !== null) break
      await Bun.sleep(50)
    }
    if (!ready) {
      child.kill()
      await child.exited
      throw new Error(`测试服务启动失败（退出码 ${child.exitCode}）\n${await stdout}\n${await stderr}`)
    }
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const users = async () =>
      (await (await fetch(`${base}/api/users`, { headers: { cookie } })).json()) as Array<{ name: string }>
    const frontendConfig = async () => await (await fetch(`${base}/js/config.js`)).text()
    expect((await users()).map(user => user.name)).toEqual(['original'])
    const saved = fs.readFileSync(configPath, 'utf8')
    expect(saved).toContain('"users": []')
    expect(saved).toContain('"serverName": "from-env"')
    expect(saved).toContain('"serverCacheLocation": "data"')
    fs.writeFileSync(configPath, saved.replace('"serverName": "from-env"', '"serverName": "file-edited"'))
    await Bun.sleep(900)
    expect((await users()).map(user => user.name)).toEqual(['original'])
    expect(await frontendConfig()).toContain('"serverName": "from-env"')
    expect(fs.readFileSync(configPath, 'utf8')).toContain('"serverName": "from-env"')
    const created = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'new_user', password: crypto.randomUUID() }),
    })
    expect(created.status).toBe(200)
    const db = new Database(path.join(directory, 'yun-yin.db'), { readonly: true })
    try {
      expect(
        db
          .query<{ name: string }, []>('SELECT name FROM users ORDER BY name')
          .all()
          .map(user => user.name),
      ).toEqual(['new_user', 'original'])
    } finally {
      db.close()
    }
  } finally {
    child.kill('SIGTERM')
    await child.exited
    await Bun.sleep(200)
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, 10_000)
