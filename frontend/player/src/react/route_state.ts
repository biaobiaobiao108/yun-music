import type { PlayerDetail, PlayerTab } from './types'

export type PlayerNavigation = { tab: PlayerTab; detail: PlayerDetail | null; listId?: string }

export const VALID_PLAYER_TABS: PlayerTab[] = [
  'home',
  'favorites',
  'playlists',
  'recent',
  'albums',
  'artists',
  'genres',
  'library',
  'search',
  'songlist',
  'leaderboard',
  'localmusic',
  'settings',
]

export function parsePlayerHash(hash: string): { tab: PlayerTab; listId: string } {
  const raw = hash.replace(/^#/, '')
  const [tabPart, queryPart = ''] = raw.split('?')
  let decodedTab = tabPart || ''
  try {
    decodedTab = decodeURIComponent(decodedTab)
  } catch {
    decodedTab = ''
  }
  const query = new URLSearchParams(queryPart)
  const tab = VALID_PLAYER_TABS.includes(decodedTab as PlayerTab) ? (decodedTab as PlayerTab) : 'home'
  return { tab, listId: query.get('listId') || 'love' }
}

export function hasUnknownPlayerTab(hash: string): boolean {
  const raw = hash.replace(/^#/, '').split('?')[0]
  if (!raw) return false
  try {
    return !VALID_PLAYER_TABS.includes(decodeURIComponent(raw) as PlayerTab)
  } catch {
    return true
  }
}

export function serializePlayerHash(route: Pick<PlayerNavigation, 'tab' | 'listId'>): string {
  if (route.tab === 'favorites' && route.listId && route.listId !== 'love') {
    return `#favorites?listId=${encodeURIComponent(route.listId)}`
  }
  return `#${encodeURIComponent(route.tab)}`
}

/** Desktop navigation has separate entries for the love list, playlists and charts. */
export function getSidebarActiveTab(tab: PlayerTab, listId = 'love'): PlayerTab | null {
  if (tab === 'favorites' && listId !== 'love') return null
  // Legacy category routes render the discovery page.
  return tab === 'genres' ? 'songlist' : tab
}

let routeWriter: ((navigation: PlayerNavigation) => void) | null = null

/**
 * UI actions emit a route intent through this adapter. The PlayerShell owns
 * History API writes; the store itself never mutates window.history.
 */
export function connectPlayerNavigation(navigate: (navigation: PlayerNavigation) => void): () => void {
  routeWriter = navigate
  return () => {
    if (routeWriter === navigate) routeWriter = null
  }
}

export function emitPlayerNavigation(navigation: PlayerNavigation): void {
  routeWriter?.(navigation)
}

let historyHandler: { back: () => void; forward: () => void } | null = null

export function connectHistoryNavigation(handler: { back: () => void; forward: () => void }): () => void {
  historyHandler = handler
  return () => {
    if (historyHandler === handler) historyHandler = null
  }
}

export function goBack(): void {
  if (historyHandler) {
    historyHandler.back()
    return
  }
  if (typeof window !== 'undefined') window.history.back()
}

export function goForward(): void {
  if (historyHandler) {
    historyHandler.forward()
    return
  }
  if (typeof window !== 'undefined') window.history.forward()
}
