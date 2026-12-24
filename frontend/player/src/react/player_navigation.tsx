import { useEffect, useRef, useState } from 'react'
import { playlistIcon } from './api'
import { Icon, SafeImage } from './components'
import { selectUserLists, useAuthStore, useLibraryStore, usePlayerUiStore } from './store'
import { getSidebarActiveTab, goBack, goForward } from './route_state'
import type { PlayerTab } from './types'

const SIDEBAR_HOME_ITEMS: { id: PlayerTab; label: string; icon: string }[] = [
  { id: 'home', label: '首页', icon: 'home' },
]

const SIDEBAR_MY_MUSIC_ITEMS: { id: PlayerTab; label: string; icon: string }[] = [
  { id: 'recent', label: '最近播放', icon: 'clock' },
  { id: 'favorites', label: '我的收藏', icon: 'heart' },
]

const SIDEBAR_LIBRARY_ITEMS: { id: PlayerTab; label: string; icon: string }[] = [
  { id: 'localmusic', label: '本地音乐', icon: 'folder-open' },
  { id: 'albums', label: '专辑', icon: 'compact-disc' },
  { id: 'artists', label: '歌手', icon: 'user' },
]

const SIDEBAR_DISCOVERY_ITEMS: { id: PlayerTab; label: string; icon: string }[] = [
  { id: 'songlist', label: '发现', icon: 'compass' },
  { id: 'leaderboard', label: '排行榜', icon: 'chart-line' },
  { id: 'search', label: '搜索', icon: 'search' },
]

const SIDEBAR_SETTINGS_ITEMS: { id: PlayerTab; label: string; icon: string }[] = [
  { id: 'settings', label: '设置', icon: 'gear' },
]

const ALL_NAV_ITEMS = [
  ...SIDEBAR_HOME_ITEMS,
  ...SIDEBAR_MY_MUSIC_ITEMS,
  ...SIDEBAR_LIBRARY_ITEMS,
  ...SIDEBAR_DISCOVERY_ITEMS,
  ...SIDEBAR_SETTINGS_ITEMS,
  { id: 'library', label: '资料库', icon: 'folder-open' },
  { id: 'playlists', label: '歌单', icon: 'list' },
]

export function Sidebar() {
  const tab = usePlayerUiStore(state => state.tab)
  const favoriteListId = usePlayerUiStore(state => state.favoriteListId)
  const activeTab = getSidebarActiveTab(tab, favoriteListId)
  const setTab = usePlayerUiStore(state => state.setTab)
  const openFavoriteList = usePlayerUiStore(state => state.openFavoriteList)
  const setDialog = usePlayerUiStore(state => state.setDialog)
  const sidebarOpen = usePlayerUiStore(state => state.sidebarOpen)
  const closeSidebar = usePlayerUiStore(state => state.closeSidebar)
  const userLists = useLibraryStore(selectUserLists)
  const setDrawer = usePlayerUiStore(state => state.setDrawer)
  const userName = useAuthStore(state => state.userName)
  const playerConfig = useAuthStore(state => state.config)
  const canAccessLocalMusic = Boolean(userName || playerConfig?.['user.enablePublicNonAdminLocalMusic'])
  const libraryItems = SIDEBAR_LIBRARY_ITEMS.filter(item => item.id !== 'localmusic' || canAccessLocalMusic)
  const userLogout = useAuthStore(state => state.userLogout)
  const notify = usePlayerUiStore(state => state.notify)
  const accountRef = useRef<HTMLDivElement>(null)
  const accountTriggerRef = useRef<HTMLButtonElement>(null)
  const [accountMenuOpen, setAccountMenuOpen] = useState(false)

  useEffect(() => {
    if (!accountMenuOpen) return
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!accountRef.current?.contains(event.target as Node)) setAccountMenuOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setAccountMenuOpen(false)
      accountTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [accountMenuOpen])

  const selectAccountAction = (action: 'home' | 'settings') => {
    setAccountMenuOpen(false)
    setTab(action)
  }

  const logoutAccount = async () => {
    setAccountMenuOpen(false)
    try {
      await userLogout()
    } catch (error) {
      notify(error instanceof Error ? error.message : '退出登录失败，请稍后重试')
    }
  }

  return (
    <>
      <div
        className={`react-sidebar-backdrop ${sidebarOpen ? 'is-open' : ''}`}
        onClick={closeSidebar}
        aria-hidden="true"
      />
      <aside id="main-sidebar" className={`react-sidebar ${sidebarOpen ? 'is-open' : ''}`} aria-label="主导航">
        <div className="react-sidebar-scroll-region">
          <nav className="react-sidebar-nav">
            {SIDEBAR_HOME_ITEMS.map(item => {
              const isActive = activeTab === item.id
              return (
                <button
                  type="button"
                  key={item.id}
                  className={`netease-nav-item ${isActive ? 'active-tab' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setTab(item.id)}
                >
                  <Icon name={item.icon} />
                  <span>{item.label}</span>
                </button>
              )
            })}
            {SIDEBAR_MY_MUSIC_ITEMS.map(item => {
              const isActive = activeTab === item.id
              return (
                <button
                  type="button"
                  key={item.id}
                  className={`netease-nav-item ${isActive ? 'active-tab' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => setTab(item.id)}
                >
                  <Icon name={item.icon} />
                  <span>{item.label}</span>
                </button>
              )
            })}
            {libraryItems.map(item => (
              <button
                type="button"
                key={item.id}
                className={`netease-nav-item ${activeTab === item.id ? 'active-tab' : ''}`}
                aria-current={activeTab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </button>
            ))}
            {SIDEBAR_DISCOVERY_ITEMS.map(item => (
              <button
                type="button"
                key={item.id}
                className={`netease-nav-item ${activeTab === item.id ? 'active-tab' : ''}`}
                aria-current={activeTab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </button>
            ))}
            <div className="react-sidebar-playlists-heading">
              <p className="react-sidebar-label">我的歌单</p>
              <button
                type="button"
                className="react-icon-button"
                aria-label="新建歌单"
                onClick={() => setDialog('createList')}
              >
                <Icon name="plus" />
              </button>
            </div>
            <div className="react-sidebar-playlists">
              {userLists.map((list, index) => {
                const id = String(list.id)
                const isActive = tab === 'favorites' && favoriteListId === id
                return (
                  <button
                    type="button"
                    className={`react-sidebar-playlist ${isActive ? 'is-active' : ''}`}
                    aria-current={isActive ? 'page' : undefined}
                    key={`${id}-${index}`}
                    onClick={() => openFavoriteList(id)}
                  >
                    <span className="react-sidebar-playlist-art">
                      {list.img || list.pic || list.picUrl || list.image ? (
                        <SafeImage
                          src={String(list.img || list.pic || list.picUrl || list.image)}
                          width="36"
                          height="36"
                          loading="lazy"
                          alt=""
                        />
                      ) : (
                        <Icon name={playlistIcon(list.icon)} />
                      )}
                    </span>
                    <span>{list.name}</span>
                    <small>{list.list?.length ?? 0}</small>
                  </button>
                )
              })}
              {!userLists.length && (
                <button
                  type="button"
                  className="react-sidebar-playlist react-sidebar-playlist-empty"
                  onClick={() => setDialog('createList')}
                >
                  <Icon name="plus" />
                  <span>创建第一张歌单</span>
                </button>
              )}
            </div>
          </nav>
        </div>
        <div
          ref={accountRef}
          className="react-sidebar-account"
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setAccountMenuOpen(false)
          }}
        >
          <div
            id="react-sidebar-account-menu"
            className="react-account-menu"
            role="group"
            aria-label="账户菜单"
            hidden={!accountMenuOpen}
          >
            {userName ? (
              <button type="button" onClick={() => selectAccountAction('home')}>
                <Icon name="user" />
                <span>我的主页</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setAccountMenuOpen(false)
                  setDialog('userLogin')
                }}
              >
                <Icon name="circle-user" />
                <span>登录账户</span>
              </button>
            )}
            <button type="button" onClick={() => selectAccountAction('settings')}>
              <Icon name="gear" />
              <span>设置</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAccountMenuOpen(false)
                setDrawer('cache')
              }}
            >
              <Icon name="cloud-arrow-down" />
              <span>缓存与下载</span>
            </button>
            {userName && (
              <>
                <div className="react-account-menu-divider" role="separator" />
                <button type="button" className="react-account-menu-logout" onClick={() => void logoutAccount()}>
                  <Icon name="right-from-bracket" />
                  <span>退出登录</span>
                </button>
              </>
            )}
          </div>
          <button
            ref={accountTriggerRef}
            type="button"
            className={`react-sidebar-account-trigger ${accountMenuOpen ? 'is-open' : ''}`}
            aria-label={userName ? `账户菜单：${userName}` : '账户与工具菜单'}
            aria-expanded={accountMenuOpen}
            aria-controls="react-sidebar-account-menu"
            onClick={() => setAccountMenuOpen(value => !value)}
          >
            <strong>{userName || '登录账户'}</strong>
            <span className="react-sidebar-account-chevron">
              <Icon name="chevron-down" />
            </span>
          </button>
        </div>
      </aside>
    </>
  )
}

const MOBILE_NAV_ITEMS: { id: PlayerTab | 'queue'; label: string; icon: string; activeTabs?: PlayerTab[] }[] = [
  { id: 'home', label: '首页', icon: 'house', activeTabs: ['home'] },
  { id: 'songlist', label: '发现', icon: 'compass', activeTabs: ['songlist', 'leaderboard', 'genres'] },
  { id: 'queue', label: '播放列表', icon: 'list' },
  {
    id: 'library',
    label: '资料库',
    icon: 'folder-open',
    activeTabs: ['library', 'playlists', 'favorites', 'albums', 'artists', 'localmusic'],
  },
  { id: 'search', label: '搜索', icon: 'search', activeTabs: ['search'] },
]

export function MobileNavigation() {
  const tab = usePlayerUiStore(state => state.tab)
  const drawer = usePlayerUiStore(state => state.drawer)
  const setTab = usePlayerUiStore(state => state.setTab)
  const setDrawer = usePlayerUiStore(state => state.setDrawer)
  return (
    <nav className="react-mobile-navigation" aria-label="移动端主导航">
      {MOBILE_NAV_ITEMS.map(item => {
        const active =
          item.id === 'queue' ? drawer === 'queue' : drawer !== 'queue' && (item.activeTabs?.includes(tab) ?? false)
        return (
          <button
            key={item.id}
            type="button"
            className={`react-mobile-navigation-item${active ? ' is-active' : ''}`}
            aria-current={item.id !== 'queue' && active ? 'page' : undefined}
            aria-expanded={item.id === 'queue' ? active : undefined}
            onClick={() => {
              if (item.id === 'queue') {
                setDrawer(drawer === 'queue' ? null : 'queue')
                return
              }
              setDrawer(null)
              setTab(item.id)
            }}
          >
            <Icon name={item.icon} />
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
}

export function FloatingNavigation() {
  const tab = usePlayerUiStore(state => state.tab)
  const favoriteListId = usePlayerUiStore(state => state.favoriteListId)
  const sidebarOpen = usePlayerUiStore(state => state.sidebarOpen)
  const toggleSidebar = usePlayerUiStore(state => state.toggleSidebar)
  const userLists = useLibraryStore(selectUserLists)
  const currentPlaylist = favoriteListId === 'love' ? null : userLists.find(list => String(list.id) === favoriteListId)
  const title =
    tab === 'favorites' && currentPlaylist
      ? currentPlaylist.name
      : (ALL_NAV_ITEMS.find(item => item.id === tab)?.label ?? (tab === 'favorites' ? '收藏' : '云鹿音乐'))
  useEffect(() => {
    document.title = `${title} - 云鹿音乐`
  }, [title])
  return (
    <nav className="react-floating-navigation" aria-label="页面导航">
      <div className="react-floating-history" role="group" aria-label="页面历史">
        <button type="button" id="player-history-back" aria-label="后退" onClick={goBack}>
          <Icon name="chevron-left" />
          <span>后退</span>
        </button>
        <button type="button" id="player-history-forward" aria-label="前进" onClick={goForward}>
          <span>前进</span>
          <Icon name="chevron-right" />
        </button>
      </div>
      <button
        type="button"
        className="react-floating-menu-button"
        aria-label={sidebarOpen ? '关闭主导航' : '打开主导航'}
        aria-controls="main-sidebar"
        aria-expanded={sidebarOpen}
        onClick={toggleSidebar}
      >
        <Icon name={sidebarOpen ? 'xmark' : 'bars'} />
      </button>
    </nav>
  )
}
