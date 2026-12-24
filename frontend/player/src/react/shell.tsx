import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react'
import { AudioRuntime } from './audio_runtime'
import { Button, Icon, ToastRegion } from './components'
import { CacheDrawer } from './cache_drawer'
import { FirefoxContentScrollbar } from './firefox_content_scrollbar'
import { FloatingNavigation, MobileNavigation, Sidebar } from './player_navigation'
import { PlayerView } from './player_view'
import { QueueDrawer } from './queue_drawer'
import { SleepTimerDialog } from './sleep_timer_dialog'
import {
  connectPlaybackServiceStore,
  useLibraryStore,
  useMediaLibraryStore,
  usePlaybackStore,
  usePlayerUiStore,
  useRecentStore,
  useSettingsStore,
} from './store'
import type { PlayerDetail, PlayerTab } from './types'
import { createPlayerHistoryController, type PlayerHistoryPayload } from './player_history'
import {
  connectHistoryNavigation,
  connectPlayerNavigation,
  hasUnknownPlayerTab,
  parsePlayerHash,
  VALID_PLAYER_TABS,
} from './route_state'
import { PlayerFooterBar } from './player_footer'

const AddToListDialog = lazy(() => import('./player_dialogs').then(module => ({ default: module.AddToListDialog })))
const CommentsDialog = lazy(() => import('./player_dialogs').then(module => ({ default: module.CommentsDialog })))
const CreateListDialog = lazy(() => import('./player_dialogs').then(module => ({ default: module.CreateListDialog })))
const ImmersiveLyricsView = lazy(() =>
  import('./immersive_lyrics_view').then(module => ({ default: module.ImmersiveLyricsView })),
)
const LoginDialog = lazy(() => import('./player_dialogs').then(module => ({ default: module.LoginDialog })))
const UserLoginDialog = lazy(() => import('./player_dialogs').then(module => ({ default: module.UserLoginDialog })))

class PlayerErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Player] 页面渲染失败', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <section className="react-error-view" role="alert">
        <Icon name="triangle-exclamation" />
        <h2>页面加载失败</h2>
        <p>刚才的页面遇到异常，播放器的其他功能仍可继续使用。</p>
        <Button variant="primary" onClick={() => this.setState({ error: null })}>
          重新加载页面
        </Button>
      </section>
    )
  }
}

function PlayerFooter({ hidden = false }: { hidden?: boolean }) {
  // Keep the ordinary footer mounted while immersive lyrics is open. The
  // active footer swaps the stable public id, so the same CSS geometry is
  // reused without duplicate ids or a mount/unmount flash.
  return <PlayerFooterBar isActive={!hidden} />
}

export function PlayerShell() {
  const mainContentRef = useRef<HTMLElement>(null)
  const tab = usePlayerUiStore(state => state.tab)
  const detail = usePlayerUiStore(state => state.detail)
  const drawer = usePlayerUiStore(state => state.drawer)
  const setDrawer = usePlayerUiStore(state => state.setDrawer)
  const closeSidebar = usePlayerUiStore(state => state.closeSidebar)
  const sidebarOpen = usePlayerUiStore(state => state.sidebarOpen)
  const setTabFromHistory = usePlayerUiStore(state => state.setTabFromHistory)
  const dialog = usePlayerUiStore(state => state.dialog)
  const setDialog = usePlayerUiStore(state => state.setDialog)
  const immersiveLyrics = usePlayerUiStore(state => state.immersiveLyrics)
  const setImmersiveLyrics = usePlayerUiStore(state => state.setImmersiveLyrics)
  const closeAddToList = usePlayerUiStore(state => state.closeAddToList)
  const togglePlayback = usePlaybackStore(state => state.toggle)
  const seekPlayback = usePlaybackStore(state => state.seek)
  const toggleMute = usePlaybackStore(state => state.toggleMute)
  const nextPlayback = usePlaybackStore(state => state.next)
  const hydratePlayback = usePlaybackStore(state => state.hydrate)
  const hydrateSettings = useSettingsStore(state => state.hydrate)
  const hydrateLibrary = useLibraryStore(state => state.hydrate)
  const hydrateRecent = useRecentStore(state => state.hydrate)
  const hydrateMediaLibrary = useMediaLibraryStore(state => state.hydrate)
  const keyboardShortcuts = useSettingsStore(state => Boolean(state.settings.enableKeyboardShortcuts))
  const [immersiveFooterHost, setImmersiveFooterHost] = useState<'normal' | 'immersive'>('normal')
  const [immersiveLyricsMounted, setImmersiveLyricsMounted] = useState(false)
  const closeImmersiveLyrics = useCallback(() => {
    setImmersiveLyricsMounted(true)
    setImmersiveLyrics(false)
  }, [setImmersiveLyrics])
  const unmountImmersiveLyrics = useCallback(() => setImmersiveLyricsMounted(false), [])
  useEffect(() => {
    if (immersiveLyrics) setImmersiveLyricsMounted(true)
  }, [immersiveLyrics])
  useEffect(() => {
    hydratePlayback()
    hydrateRecent()
    void hydrateSettings()
    void hydrateLibrary()
    void hydrateMediaLibrary()
  }, [hydrateLibrary, hydrateMediaLibrary, hydratePlayback, hydrateRecent, hydrateSettings])
  useEffect(() => connectPlaybackServiceStore(), [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editing = Boolean(
        target?.closest(
          'input, textarea, select, [contenteditable="true"], button, a, [role="button"], [role="tab"], [role="option"], summary',
        ),
      )
      if (event.key === 'Escape') {
        // Native dialogs own Escape. In particular, comments may be opened on
        // top of immersive lyrics and closing the comments dialog must not
        // close the underlying lyrics surface as well.
        if (dialog) return
        if (drawer) {
          event.preventDefault()
          setDrawer(null)
          return
        }
        if (sidebarOpen) {
          event.preventDefault()
          closeSidebar()
          return
        }
        if (immersiveLyrics) {
          event.preventDefault()
          setImmersiveLyrics(false)
        }
        return
      }
      if (dialog || drawer) return
      if (
        !keyboardShortcuts ||
        editing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.keyCode === 229
      )
        return
      if (event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault()
        togglePlayback()
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        const time = usePlaybackStore.getState().currentTime
        seekPlayback(Math.max(0, time - 5))
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        const state = usePlaybackStore.getState()
        seekPlayback(Math.min(state.duration || Infinity, state.currentTime + 5))
      } else if (event.key.toLowerCase() === 'm') {
        event.preventDefault()
        toggleMute()
      } else if (event.key.toLowerCase() === 'n') {
        event.preventDefault()
        nextPlayback()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    closeSidebar,
    dialog,
    drawer,
    immersiveLyrics,
    keyboardShortcuts,
    nextPlayback,
    seekPlayback,
    setDrawer,
    setImmersiveLyrics,
    sidebarOpen,
    toggleMute,
    togglePlayback,
  ])
  useEffect(() => {
    const initialRoute = parsePlayerHash(window.location.hash)
    const initialTab = initialRoute.tab
    const historyController = createPlayerHistoryController()
    const savedState = window.history.state
    const isSavedDetail =
      savedState?.tabId === initialTab &&
      (savedState.page === 'search-detail' || savedState.page === 'songlist-detail') &&
      savedState.kind &&
      savedState.id
    const initialDetail = isSavedDetail
      ? ({
          page: savedState.page,
          kind: savedState.kind,
          id: savedState.id,
          source: savedState.source || 'wy',
          name: savedState.name,
          image: savedState.image,
        } as PlayerDetail)
      : null
    const targetTab = initialTab
    const targetListId = initialRoute.listId

    const initialPayload: PlayerHistoryPayload = initialDetail
      ? {
          page: initialDetail.page,
          tabId: targetTab,
          kind: initialDetail.kind,
          id: initialDetail.id,
          source: initialDetail.source,
          name: initialDetail.name,
          image: initialDetail.image,
          listId: targetListId,
        }
      : {
          page: 'tab',
          tabId: targetTab,
          ...(targetTab === 'favorites' ? { listId: targetListId } : {}),
        }

    historyController.initialize(initialPayload)
    const disconnectHistory = connectHistoryNavigation({
      back: () => historyController.back(),
      forward: () => historyController.forward(),
    })
    setTabFromHistory(targetTab, initialDetail, targetListId)
    if (hasUnknownPlayerTab(window.location.hash)) usePlayerUiStore.getState().notify('页面不存在，已返回首页')
    const disconnect = connectPlayerNavigation(navigation => {
      const detail = navigation.detail
      historyController.push(
        detail
          ? {
              page: detail.page,
              tabId: navigation.tab,
              kind: detail.kind,
              id: detail.id,
              source: detail.source,
              name: detail.name,
              image: detail.image,
              listId: navigation.listId,
            }
          : { page: 'tab', tabId: navigation.tab, listId: navigation.listId },
      )
    })
    const onPop = () => {
      const restored = historyController.handlePopState(window.history.state)
      const parsed = parsePlayerHash(window.location.hash)
      const tabName = (restored?.state.tabId || parsed.tab) as PlayerTab
      if (!VALID_PLAYER_TABS.includes(tabName)) {
        if (hasUnknownPlayerTab(window.location.hash)) usePlayerUiStore.getState().notify('页面不存在，已返回首页')
        setTabFromHistory('home', null, 'love')
      } else {
        const isDetail = restored?.state.page === 'search-detail' || restored?.state.page === 'songlist-detail'
        const restoredDetail =
          isDetail && restored?.state.kind && restored.state.id
            ? ({
                page: restored.state.page,
                kind: restored.state.kind,
                id: restored.state.id,
                source: restored.state.source || 'wy',
                name: restored.state.name,
                image: restored.state.image,
              } as PlayerDetail)
            : null
        setTabFromHistory(tabName, restoredDetail, restored?.state.listId || parsed.listId || 'love')
      }
    }
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onPop)
    return () => {
      disconnect()
      disconnectHistory()
      historyController.destroy()
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('hashchange', onPop)
    }
  }, [setTabFromHistory])
  return (
    <div className="react-player-shell">
      <AudioRuntime />
      <Sidebar />
      <FloatingNavigation />
      <div className="react-player-main">
        <main ref={mainContentRef} id="player-main-content" className="react-player-content" tabIndex={-1}>
          <PlayerErrorBoundary>
            <PlayerView tab={tab} detail={detail} />
          </PlayerErrorBoundary>
        </main>
        <FirefoxContentScrollbar scrollRef={mainContentRef} />
        <PlayerFooter hidden={immersiveFooterHost !== 'normal'} />
      </div>
      <MobileNavigation />
      <PlayerErrorBoundary>
        {drawer === 'queue' && <QueueDrawer open onClose={() => setDrawer(null)} />}
        {(drawer === 'cache' || drawer === 'download') && <CacheDrawer open onClose={() => setDrawer(null)} />}
        <Suspense fallback={null}>
          {dialog === 'login' && <LoginDialog open onClose={() => setDialog(null)} />}
          {dialog === 'userLogin' && <UserLoginDialog open onClose={() => setDialog(null)} />}
          {dialog === 'createList' && <CreateListDialog open onClose={() => setDialog(null)} />}
          {dialog === 'addToList' && <AddToListDialog open onClose={closeAddToList} />}
          {dialog === 'sleep' && <SleepTimerDialog open onClose={() => setDialog(null)} />}
          {(immersiveLyricsMounted || immersiveLyrics) && (
            <ImmersiveLyricsView
              open={immersiveLyrics}
              footerHost={immersiveFooterHost}
              onFooterHostChange={setImmersiveFooterHost}
              onClose={closeImmersiveLyrics}
              onClosed={unmountImmersiveLyrics}
            />
          )}
          {dialog === 'comments' && <CommentsDialog open onClose={() => setDialog(null)} />}
        </Suspense>
      </PlayerErrorBoundary>
      <ToastRegion />
    </div>
  )
}
