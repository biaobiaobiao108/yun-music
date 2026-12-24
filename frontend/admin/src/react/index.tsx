import {
  Component,
  lazy,
  StrictMode,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type FormEvent,
  type ReactNode,
} from 'react'
import { createRoot } from 'react-dom/client'
import { runtimeConfig } from '../../../shared/src/runtime'
import { applyThemePreferences, readThemePreferences, updateThemePreferences } from '../../../shared/src/theme'
import { Button, Icon, Loading, SelectMenu } from './components'
import { useAdminStore, type AdminView } from './store'

applyThemePreferences(readThemePreferences())

const ConfigView = lazy(() => import('./config-view').then(module => ({ default: module.ConfigView })))
const DashboardView = lazy(() => import('./views').then(module => ({ default: module.DashboardView })))
const LogsView = lazy(() => import('./views').then(module => ({ default: module.LogsView })))
const BackupView = lazy(() => import('./views').then(module => ({ default: module.BackupView })))
const StorageView = lazy(() => import('./storage-view').then(module => ({ default: module.StorageView })))
const UsersView = lazy(() => import('./views').then(module => ({ default: module.UsersView })))
const CustomSourcesView = lazy(() =>
  import('./custom-sources-view').then(module => ({ default: module.CustomSourcesView })),
)

const NAV_GROUPS: { label: string; items: { id: AdminView; label: string; icon: string }[] }[] = [
  { label: '概览', items: [{ id: 'dashboard', label: '仪表盘', icon: 'chart-line' }] },
  { label: '账户', items: [{ id: 'users', label: '用户管理', icon: 'users' }] },
  {
    label: '音乐库',
    items: [
      { id: 'storage', label: '存储管理', icon: 'hard-drive' },
      { id: 'sources', label: '自定义音源', icon: 'plug' },
    ],
  },
  {
    label: '系统',
    items: [
      { id: 'config', label: '系统配置', icon: 'gear' },
      { id: 'backups', label: '备份与维护', icon: 'file-zipper' },
      { id: 'logs', label: '系统日志', icon: 'file-lines' },
    ],
  },
]

function LoginGate() {
  const signIn = useAdminStore(state => state.signIn)
  const error = useAdminStore(state => state.error)
  const busy = useAdminStore(state => state.busy)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await signIn(password)
    } catch {
      /* store exposes the safe message */
    }
  }
  return (
    <main id="admin-main" className="admin-react-login overlay" tabIndex={-1}>
      <section className="login-box glass" aria-labelledby="login-title">
        <div className="login-header">
          <img className="logo-icon" src="/assets/yun-yin.png" width="56" height="56" alt="云鹿音乐图标" />
          <h1 id="login-title">云鹿音乐</h1>
        </div>
        <p className="login-subtitle">管理控制台</p>
        <form onSubmit={submit} className="admin-react-login-form" noValidate>
          <label htmlFor="access-password" className="sr-only">
            访问密码
          </label>
          <div className="login-password-field">
            <input
              id="access-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={event => setPassword(event.target.value)}
              placeholder="请输入访问密码"
              autoComplete="current-password"
              required
            />
            <button
              type="button"
              className="login-password-toggle"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              aria-pressed={showPassword}
              onClick={() => setShowPassword(value => !value)}
            >
              <Icon name={showPassword ? 'eye-slash' : 'eye'} />
            </button>
          </div>
          <Button variant="primary" className="admin-react-login-submit" type="submit" disabled={busy}>
            {busy ? (
              <>
                <Icon name="spinner" />
                登录中…
              </>
            ) : (
              '登录'
            )}
          </Button>
          {error && (
            <p className="error-msg" role="alert">
              {error}
            </p>
          )}
        </form>
      </section>
    </main>
  )
}

function viewFor(view: AdminView) {
  switch (view) {
    case 'users':
      return <UsersView />
    case 'storage':
      return <StorageView />
    case 'config':
      return <ConfigView />
    case 'logs':
      return <LogsView />
    case 'backups':
      return <BackupView />
    case 'sources':
      return <CustomSourcesView />
    default:
      return <DashboardView />
  }
}

class AdminErrorBoundary extends Component<
  { viewKey: string; onRetry: () => void; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: '' }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || '页面加载失败' }
  }

  componentDidUpdate(prevProps: { viewKey: string }) {
    if (prevProps.viewKey !== this.props.viewKey && this.state.hasError) {
      this.setState({ hasError: false, message: '' })
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AdminErrorBoundary]', error, info.componentStack)
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="admin-react-empty" role="alert">
          <p>{this.state.message}</p>
          <Button
            onClick={() => {
              this.setState({ hasError: false, message: '' })
              this.props.onRetry()
            }}
          >
            重新加载
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}

function AdminShell() {
  const view = useAdminStore(state => state.view)
  const setView = useAdminStore(state => state.setView)
  const signOut = useAdminStore(state => state.signOut)
  const notify = useAdminStore(state => state.notify)
  const toast = useAdminStore(state => state.toast)
  const clearToast = useAdminStore(state => state.clearToast)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [toastPhase, setToastPhase] = useState<'entering' | 'visible' | 'leaving'>('entering')
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [appearance, setAppearance] = useState(() => readThemePreferences().appearance || 'system')
  const config = runtimeConfig()
  const title = NAV_GROUPS.flatMap(group => group.items).find(item => item.id === view)?.label ?? '管理控制台'

  useEffect(() => {
    document.title = `${title} - 云鹿音乐`
    if (!toast) return undefined
    setToastPhase('entering')
    const frame = window.requestAnimationFrame(() => setToastPhase('visible'))
    const leaveTimer = window.setTimeout(() => setToastPhase('leaving'), 4200)
    const clearTimer = window.setTimeout(clearToast, 4500)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(leaveTimer)
      window.clearTimeout(clearTimer)
    }
  }, [clearToast, title, toast])
  useEffect(() => {
    const syncAppearance = (event: StorageEvent) => {
      if (event.key === 'lx_settings') setAppearance(readThemePreferences().appearance || 'system')
    }
    window.addEventListener('storage', syncAppearance)
    return () => window.removeEventListener('storage', syncAppearance)
  }, [])
  useEffect(() => {
    const handle = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as BeforeInstallPromptEvent)
    }
    window.addEventListener('beforeinstallprompt', handle)
    return () => window.removeEventListener('beforeinstallprompt', handle)
  }, [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !mobileOpen) return
      event.preventDefault()
      setMobileOpen(false)
      window.requestAnimationFrame(() => menuButtonRef.current?.focus())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileOpen])
  const install = async () => {
    if (!installPrompt) return
    await installPrompt.prompt()
    setInstallPrompt(null)
  }
  const closeMobile = () => {
    setMobileOpen(false)
    window.requestAnimationFrame(() => menuButtonRef.current?.focus())
  }
  const handleSignOut = async () => {
    if (signingOut) return
    setSigningOut(true)
    try {
      await signOut()
    } catch (error) {
      notify(`退出登录失败：${error instanceof Error ? error.message : '请求失败，请稍后重试'}`)
    } finally {
      setSigningOut(false)
    }
  }
  const selectView = (next: AdminView) => {
    setView(next)
    closeMobile()
  }
  return (
    <div className="admin-react-shell">
      <div
        className={`mobile-sidebar-overlay ${mobileOpen ? 'active' : 'hidden'}`}
        onClick={closeMobile}
        aria-hidden="true"
      />
      <aside className={`sidebar glass ${mobileOpen ? 'active' : ''}`} aria-label="管理导航">
        <div className="sidebar-header">
          <div className="sidebar-brand">
            <img src="/assets/yun-yin.png" className="logo-icon" width="42" height="42" alt="云鹿音乐图标" />
            <h2>云鹿音乐</h2>
          </div>
          <button
            type="button"
            className="admin-react-icon-button admin-react-mobile-close"
            aria-label="关闭导航菜单"
            onClick={closeMobile}
          >
            <Icon name="xmark" />
          </button>
        </div>
        <nav className="sidebar-nav">
          {NAV_GROUPS.map(group => (
            <div className="admin-react-nav-group" key={group.label}>
              <p className="admin-react-nav-label">{group.label}</p>
              {group.items.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${view === item.id ? 'active' : ''}`}
                  aria-current={view === item.id ? 'page' : undefined}
                  onClick={() => selectView(item.id)}
                >
                  <span className="admin-react-nav-icon">
                    <Icon name={item.icon} />
                  </span>
                  <span className="admin-react-nav-text">{item.label}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="admin-react-nav-group admin-react-nav-tools">
            <p className="admin-react-nav-label">云鹿音乐</p>
            <a className="nav-item" href={String(config['player.path'] || '/music')}>
              <span className="admin-react-nav-icon">
                <Icon name="music" />
              </span>
              <span className="admin-react-nav-text">打开播放器</span>
            </a>
          </div>
        </nav>
        <div className="sidebar-footer">
          <Button onClick={() => void handleSignOut()} disabled={signingOut} className="btn-logout">
            <Icon name="right-from-bracket" />
            退出登录
          </Button>
        </div>
      </aside>
      <div className="admin-react-main">
        <header className="admin-react-topbar">
          <button
            ref={menuButtonRef}
            type="button"
            className="admin-react-menu-button"
            aria-label="打开导航菜单"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
          >
            <Icon name="bars" />
          </button>
          <div>
            <h1 id="page-title">{title}</h1>
          </div>
          <div className="admin-react-top-actions">
            <SelectMenu
              label="外观模式"
              value={appearance}
              options={[
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
                { value: 'system', label: '跟随系统' },
              ]}
              onChange={value => {
                setAppearance(value as 'system' | 'light' | 'dark')
                updateThemePreferences({ appearance: value as 'system' | 'light' | 'dark' })
              }}
            />
            {installPrompt && (
              <Button onClick={() => void install()}>
                <Icon name="download" />
                安装应用
              </Button>
            )}
            <Button variant="secondary" onClick={() => void handleSignOut()} disabled={signingOut}>
              <Icon name="right-from-bracket" />
              退出
            </Button>
          </div>
        </header>
        <main id="admin-main" className="admin-react-content" tabIndex={-1}>
          <AdminErrorBoundary viewKey={view} onRetry={() => void useAdminStore.getState().loadView(view)}>
            <Suspense fallback={<Loading label="正在加载页面…" />}>{viewFor(view)}</Suspense>
          </AdminErrorBoundary>
        </main>
      </div>
      {toast && (
        <div className={`admin-react-toast is-${toastPhase}`} role="status" aria-live="polite">
          <Icon name="circle-info" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  )
}

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

function App() {
  const authenticated = useAdminStore(state => state.authenticated)
  const checking = useAdminStore(state => state.checking)
  const hydrate = useAdminStore(state => state.hydrate)
  useEffect(() => {
    void hydrate()
  }, [hydrate])
  if (checking)
    return (
      <main id="admin-main" className="admin-react-loading-screen" tabIndex={-1}>
        <Loading label="正在检查登录状态…" />
      </main>
    )
  return authenticated ? <AdminShell /> : <LoginGate />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
