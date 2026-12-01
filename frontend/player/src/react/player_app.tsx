import { useEffect, useState, type FormEvent } from 'react'
import { Button, Loading } from './components'
import { useAuthStore } from './store'
import { PlayerShell } from './shell'

export function PlayerAuthGate() {
  const login = useAuthStore(state => state.login)
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await login(password)
    } catch (e) {
      setError(e instanceof Error ? e.message : '登录失败')
    }
  }
  return (
    <main className="react-player-auth-page">
      <section className="react-player-auth-card">
        <img src="/music/assets/yun-yin.png" width="80" height="80" alt="云鹿音乐图标" />
        <h1>云鹿音乐</h1>
        <p>输入密码以访问播放器</p>
        <form onSubmit={submit}>
          <label htmlFor="auth-password">访问密码</label>
          <input
            id="auth-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={event => setPassword(event.target.value)}
            required
            placeholder="请输入访问密码"
          />
          {error && (
            <p className="react-error" role="alert">
              {error}
            </p>
          )}
          <Button variant="primary" type="submit">
            进入播放器
          </Button>
        </form>
      </section>
    </main>
  )
}

export function PlayerApp() {
  const checking = useAuthStore(state => state.checking)
  const required = useAuthStore(state => state.playerAuthRequired)
  const authenticated = useAuthStore(state => state.playerAuthenticated)
  const startupError = useAuthStore(state => state.error)
  const hydrate = useAuthStore(state => state.hydrate)
  useEffect(() => {
    const root = document.documentElement
    const onPointerDown = () => root.setAttribute('data-focus-modality', 'pointer')
    const onKeyDown = () => root.removeAttribute('data-focus-modality')
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      root.removeAttribute('data-focus-modality')
    }
  }, [])
  useEffect(() => {
    void hydrate()
  }, [hydrate])
  if (checking)
    return (
      <main className="react-player-loading">
        <Loading label="正在准备播放器…" />
      </main>
    )
  if (startupError)
    return (
      <main className="react-player-loading">
        <p className="react-error" role="alert">
          {startupError}
        </p>
        <Button variant="primary" onClick={() => void hydrate()}>
          重新加载
        </Button>
      </main>
    )
  if (required && !authenticated) return <PlayerAuthGate />
  return <PlayerShell />
}
