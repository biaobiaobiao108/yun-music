import { lazy, Suspense } from 'react'
import { Loading } from './components'
import {
  HomeView,
  LibraryAlbumsView,
  LibraryArtistsView,
  MobileLibraryView,
  MyPlaylistsView,
  RecentView,
} from './library_views'
import type { PlayerDetail, PlayerTab } from './types'

const SongListView = lazy(() => import('./heavy_views/song_list').then(module => ({ default: module.SongListView })))
const LeaderboardView = lazy(() =>
  import('./heavy_views/leaderboard').then(module => ({ default: module.LeaderboardView })),
)
const LocalMusicView = lazy(() =>
  import('./heavy_views/local_music').then(module => ({ default: module.LocalMusicView })),
)
const FavoritesView = lazy(() => import('./collection_views').then(module => ({ default: module.FavoritesView })))
const SearchDetailView = lazy(() => import('./search_views').then(module => ({ default: module.SearchDetailView })))
const SearchView = lazy(() => import('./search_views').then(module => ({ default: module.SearchView })))
const SettingsView = lazy(() => import('./collection_views').then(module => ({ default: module.SettingsView })))

export function PlayerView({ tab, detail }: { tab: PlayerTab; detail: PlayerDetail | null }) {
  const view = (() => {
    switch (tab) {
      case 'home':
        return <HomeView />
      case 'recent':
        return <RecentView />
      case 'albums':
        return detail?.page === 'search-detail' ? <SearchDetailView detail={detail} /> : <LibraryAlbumsView />
      case 'artists':
        return detail?.page === 'search-detail' ? <SearchDetailView detail={detail} /> : <LibraryArtistsView />
      // Route old category links into discovery after retiring the old page.
      case 'genres':
        return <SongListView detail={detail?.page === 'songlist-detail' ? detail : null} />
      case 'songlist':
        return <SongListView detail={detail?.page === 'songlist-detail' ? detail : null} />
      case 'leaderboard':
        return <LeaderboardView />
      case 'favorites':
        return <FavoritesView />
      case 'library':
        return <MobileLibraryView />
      case 'playlists':
        return <MyPlaylistsView />
      case 'localmusic':
        return <LocalMusicView />
      case 'settings':
        return <SettingsView />
      default:
        return <SearchView detail={detail?.page === 'search-detail' ? detail : null} />
    }
  })()
  return <Suspense fallback={<Loading label="正在加载页面…" />}>{view}</Suspense>
}
