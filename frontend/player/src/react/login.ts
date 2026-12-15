import { loginApi } from './login_api'
import { applyThemePreferences, readThemePreferences } from '../../../shared/src/theme'

/**
 * Standalone player login page without React.
 *
 * The login gate only needs config/verify/login calls plus theme restore;
 * pulling in React DOM cost ~210KB on the first screen every unauthenticated
 * visit pays. Markup and class names stay identical to the former React
 * version so the player stylesheet applies unchanged.
 */

const root = document.getElementById('root')
if (!root) throw new Error('登录页根节点缺失')

applyThemePreferences(readThemePreferences())

function icon(name: string): string {
  return `<i class="fas fa-${name}" aria-hidden="true"></i>`
}

function renderChecking(): void {
  root!.innerHTML = `
    <main class="react-player-login-page">
      <div class="react-player-login-card">
        ${icon('spinner')}
        <p>正在检查登录状态…</p>
      </div>
    </main>`
}

function renderForm(errorMessage = ''): void {
  root!.innerHTML = `
    <main class="react-player-login-page">
      <div class="react-player-login-card">
        <img src="assets/yun-yin.png" width="80" height="80" alt="云鹿音乐图标" />
        <h1>云鹿音乐</h1>
        <p>输入密码以访问播放器</p>
        <form id="login-form">
          <label for="auth-password-input">访问密码</label>
          <div class="react-login-input">
            ${icon('lock')}
            <input
              id="auth-password-input"
              type="password"
              value=""
              autocomplete="current-password"
              placeholder="请输入访问密码"
              required
            />
          </div>
          <p id="login-error" class="react-error" role="alert" hidden></p>
          <button type="submit" class="react-player-button react-player-button-primary">
            进入播放器
          </button>
        </form>
        <small>请联系管理员获取访问密码</small>
      </div>
    </main>`
  const form = root!.querySelector<HTMLFormElement>('#login-form')!
  const passwordInput = root!.querySelector<HTMLInputElement>('#auth-password-input')!
  const errorBox = root!.querySelector<HTMLElement>('#login-error')!
  const showError = (message: string) => {
    errorBox.textContent = message
    errorBox.hidden = !message
  }
  if (errorMessage) showError(errorMessage)
  passwordInput.focus()
  form.addEventListener('submit', event => {
    event.preventDefault()
    void (async () => {
      try {
        await loginApi.login(passwordInput.value)
        window.location.replace('./')
      } catch (error) {
        showError(error instanceof Error ? error.message : '密码错误，请重试')
      }
    })()
  })
}

renderChecking()

void Promise.all([loginApi.config(), loginApi.verify()])
  .then(([config, session]) => {
    if (!config['player.enableAuth'] || session.valid) {
      window.location.replace('./')
    } else {
      renderForm()
    }
  })
  .catch(() => {
    renderForm('初始化检查失败，请刷新页面重试')
  })
