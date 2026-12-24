import { create } from 'zustand'
import { emitPlayerNavigation } from '../route_state'
import type { DrawerName, PlayerDetail, PlayerTab, Song } from '../types'

export type DialogName = 'login' | 'userLogin' | 'createList' | 'addToList' | 'sleep' | 'lyrics' | 'comments' | null
export type PlayerNoticeKind = 'info' | 'success' | 'warning' | 'error'

export type PlayerNotice = {
  id: number
  message: string
  kind: PlayerNoticeKind
  durationMs: number
}

export type UiState = {
  tab: PlayerTab
  detail: PlayerDetail | null
  favoriteListId: string
  leaderboardBoardId: string
  sidebarOpen: boolean
  drawer: DrawerName
  dialog: DialogName
  playlistSong: Song | null
  immersiveLyrics: boolean
  notice: PlayerNotice | null
  setTab: (tab: PlayerTab) => void
  openLeaderboard: (boardId?: string) => void
  selectLeaderboardBoard: (boardId: string) => void
  setDetail: (detail: PlayerDetail | null) => void
  openLibraryDetail: (tab: 'albums' | 'artists', detail: PlayerDetail) => void
  setFavoriteListId: (listId: string) => void
  openFavoriteList: (listId: string) => void
  setTabFromHistory: (tab: PlayerTab, detail?: PlayerDetail | null, listId?: string) => void
  toggleSidebar: () => void
  closeSidebar: () => void
  setDrawer: (drawer: DrawerName) => void
  setDialog: (dialog: DialogName) => void
  openAddToList: (song: Song) => void
  closeAddToList: () => void
  closeOverlays: () => void
  setImmersiveLyrics: (open: boolean) => void
  notify: (notice: string) => void
  notifyPlayback: (notice: string, kind?: PlayerNoticeKind) => void
  clearNotice: () => void
}

let noticeId = 0

function createNotice(message: string, kind: PlayerNoticeKind, durationMs: number): PlayerNotice {
  return { id: ++noticeId, message, kind, durationMs }
}

export const usePlayerUiStore = create<UiState>((set, get) => ({
  tab: 'home',
  detail: null,
  favoriteListId: 'love',
  leaderboardBoardId: '',
  sidebarOpen: false,
  drawer: null,
  dialog: null,
  playlistSong: null,
  immersiveLyrics: false,
  notice: null,
  setTab: tab => {
    const state = get()
    const listId = tab === 'favorites' ? 'love' : undefined
    if (state.tab === tab && !state.detail && (tab !== 'favorites' || state.favoriteListId === 'love')) return
    set({
      tab,
      detail: null,
      dialog: null,
      playlistSong: null,
      favoriteListId: tab === 'favorites' ? 'love' : state.favoriteListId,
      leaderboardBoardId: tab === 'leaderboard' ? '' : state.leaderboardBoardId,
      sidebarOpen: false,
    })
    emitPlayerNavigation({ tab, detail: null, listId })
  },
  openLeaderboard: boardId => {
    set({
      tab: 'leaderboard',
      detail: null,
      dialog: null,
      playlistSong: null,
      leaderboardBoardId: boardId ?? '',
      sidebarOpen: false,
    })
    emitPlayerNavigation({ tab: 'leaderboard', detail: null })
  },
  selectLeaderboardBoard: boardId => set({ leaderboardBoardId: String(boardId || '') }),
  setDetail: detail => {
    set({ detail })
    emitPlayerNavigation({
      tab: get().tab,
      detail,
      listId: get().tab === 'favorites' ? get().favoriteListId : undefined,
    })
  },
  openLibraryDetail: (tab, detail) => {
    set({ tab, detail, dialog: null, playlistSong: null, sidebarOpen: false })
    emitPlayerNavigation({ tab, detail })
  },
  setFavoriteListId: favoriteListId => set({ favoriteListId: String(favoriteListId || 'love') }),
  openFavoriteList: favoriteListId => {
    const listId = String(favoriteListId || 'love')
    const state = get()
    if (state.tab === 'favorites' && state.favoriteListId === listId && !state.detail) return
    set({
      tab: 'favorites',
      detail: null,
      dialog: null,
      playlistSong: null,
      favoriteListId: listId,
      sidebarOpen: false,
    })
    emitPlayerNavigation({ tab: 'favorites', detail: null, listId })
  },
  setTabFromHistory: (tab, detail = null, favoriteListId = 'love') =>
    set({
      tab,
      detail,
      dialog: null,
      playlistSong: null,
      favoriteListId: tab === 'favorites' ? String(favoriteListId || 'love') : get().favoriteListId,
      sidebarOpen: false,
    }),
  toggleSidebar: () => set(state => ({ sidebarOpen: !state.sidebarOpen })),
  closeSidebar: () => set({ sidebarOpen: false }),
  setDrawer: drawer => set({ drawer }),
  setDialog: dialog => set(dialog === null ? { dialog, playlistSong: null } : { dialog }),
  openAddToList: playlistSong => set({ playlistSong, dialog: 'addToList' }),
  closeAddToList: () => set({ playlistSong: null, dialog: null }),
  closeOverlays: () =>
    set({ immersiveLyrics: false, dialog: null, drawer: null, sidebarOpen: false, playlistSong: null }),
  setImmersiveLyrics: open => set({ immersiveLyrics: open }),
  notify: notice => set({ notice: createNotice(notice, 'info', 4000) }),
  notifyPlayback: (notice, kind = 'info') =>
    set({ notice: createNotice(notice, kind, kind === 'error' ? 6000 : 3000) }),
  clearNotice: () => set({ notice: null }),
}))

export const getPlayerUiActions = () => usePlayerUiStore.getState()
