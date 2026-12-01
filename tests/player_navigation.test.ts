import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { createPlayerHistoryController } from '../frontend/player/src/react/player_history'
import { parsePlayerHash } from '../frontend/player/src/react/route_state'
import { formatDuration } from '../frontend/shared/src/runtime'
import {
  formatSongDuration,
  songAlbum,
  songArtist,
  songDurationValue,
  songFormatValue,
  songSizeBytes,
  songSizeValue,
  songTitle,
} from '../frontend/player/src/react/types'
import { readPlayerStyleSource } from './player_style_source'

const root = path.join(import.meta.dir, '..')
const playerViewModules = [
  'search_views.tsx',
  'collection_views.tsx',
  'immersive_lyrics_view.tsx',
  'player_dialogs.tsx',
].map(file => `frontend/player/src/react/${file}`)
const read = (file: string) => {
  const source = fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n')
  if (file !== 'frontend/player/src/react/views.tsx') return source
  return [source, ...playerViewModules.map(module => fs.readFileSync(path.join(root, module), 'utf8'))]
    .join('\n')
    .replaceAll('\r\n', '\n')
}

describe('React player navigation and state restoration', () => {
  it('keeps the complete sidebar reachable between mobile and desktop breakpoints', () => {
    const shell = read('frontend/player/src/react/player_navigation.tsx')
    const css = readPlayerStyleSource()
    const sidebarStart = shell.indexOf('<nav className="react-sidebar-nav">')
    const sidebar = shell.slice(sidebarStart, shell.indexOf('</nav>', sidebarStart))
    expect(shell).toContain('className="react-floating-menu-button"')
    expect(shell).toContain('aria-controls="main-sidebar"')
    expect(shell).toContain('aria-expanded={sidebarOpen}')
    expect(css).toMatch(/@media \(max-width: 720px\) \{\s*\.react-floating-menu-button \{\s*display: none;/)
    expect(css).toMatch(
      /@media \(min-width: 721px\) and \(max-width: 900px\) \{\s*\.react-floating-menu-button \{\s*display: grid;/,
    )
    expect(sidebar.indexOf('SIDEBAR_HOME_ITEMS.map')).toBeLessThan(sidebar.indexOf('SIDEBAR_MY_MUSIC_ITEMS.map'))
    expect(read('frontend/player/src/react/shell.tsx')).toContain('const targetTab = initialTab')
    expect(parsePlayerHash('').tab).toBe('home')
    expect(parsePlayerHash('#recent').tab).toBe('recent')
  })

  it('selects the highlighted option with Enter or Space in player SelectMenu', () => {
    const components = read('frontend/player/src/react/components.tsx')
    expect(components).toContain("if (event.key === 'Enter' || event.key === ' ')")
    expect(components).toContain('const option = options[highlighted]')
    expect(components).toContain('if (option && !option.disabled) choose(option)')
  })

  it('keeps browser history boundaries and restores page payloads', () => {
    let currentState: unknown = null
    const stack: unknown[] = []
    let stackIndex = -1
    const history = {
      get state() {
        return currentState
      },
      replaceState(state: unknown) {
        currentState = state
        if (stackIndex < 0) {
          stack.push(state)
          stackIndex = 0
        } else stack[stackIndex] = state
      },
      pushState(state: unknown) {
        currentState = state
        stack.splice(stackIndex + 1)
        stack.push(state)
        stackIndex += 1
      },
      go(delta: number) {
        stackIndex = Math.max(0, Math.min(stack.length - 1, stackIndex + delta))
        currentState = stack[stackIndex]
      },
    }
    const documentRef = { getElementById: () => null }
    const controller = createPlayerHistoryController({ history, documentRef })
    controller.initialize({ page: 'tab', tabId: 'search' })
    controller.push({ page: 'search-detail', id: 'song-1', name: '测试歌手', image: '/cover.jpg' })
    controller.push({ page: 'songlist-detail', id: 'list-1' })
    expect(controller.canGoBack()).toBe(true)
    expect(controller.back()).toBe(true)
    expect(controller.handlePopState(currentState)?.state.page).toBe('search-detail')
    expect(controller.forward()).toBe(true)
    expect(controller.handlePopState(currentState)?.state.page).toBe('songlist-detail')
    expect(controller.forward()).toBe(false)
  })

  it('serializes the love list and custom playlist routes without losing history state', () => {
    let currentState: unknown = null
    let currentUrl = ''
    const stack: Array<{ state: unknown; url: string }> = []
    let stackIndex = -1
    const history = {
      get state() {
        return currentState
      },
      replaceState(state: unknown, _title: string, url?: string | URL | null) {
        currentState = state
        currentUrl = String(url ?? '')
        if (stackIndex < 0) {
          stack.push({ state, url: currentUrl })
          stackIndex = 0
        } else {
          stack[stackIndex] = { state, url: currentUrl }
        }
      },
      pushState(state: unknown, _title: string, url?: string | URL | null) {
        currentState = state
        currentUrl = String(url ?? '')
        stack.splice(stackIndex + 1)
        stack.push({ state, url: currentUrl })
        stackIndex += 1
      },
      go(delta: number) {
        stackIndex = Math.max(0, Math.min(stack.length - 1, stackIndex + delta))
        currentState = stack[stackIndex]?.state ?? null
        currentUrl = stack[stackIndex]?.url ?? ''
      },
    }
    const controller = createPlayerHistoryController({ history, documentRef: { getElementById: () => null } })
    controller.initialize({ page: 'tab', tabId: 'favorites', listId: 'love' })
    expect(currentUrl).toBe('#favorites')
    controller.push({ page: 'tab', tabId: 'favorites', listId: 'playlist 1' })
    expect(currentUrl).toBe('#favorites?listId=playlist%201')
    expect(controller.getState()?.listId).toBe('playlist 1')
    expect(controller.back()).toBe(true)
    expect(controller.handlePopState(currentState)?.state.listId).toBe('love')
    expect(controller.forward()).toBe(true)
    expect(controller.handlePopState(currentState)?.state.listId).toBe('playlist 1')
  })

  it('keeps detail presentation metadata across browser history restores', () => {
    let currentState: unknown = null
    const history = {
      get state() {
        return currentState
      },
      replaceState(state: unknown) {
        currentState = state
      },
      pushState(state: unknown) {
        currentState = state
      },
      go() {},
    }
    const controller = createPlayerHistoryController({ history, documentRef: { getElementById: () => null } })
    controller.initialize({ page: 'tab', tabId: 'search' })
    controller.push({
      page: 'search-detail',
      tabId: 'search',
      kind: 'artist',
      id: 'artist-1',
      source: 'wy',
      name: 'Aimer',
      image: '/aimer.jpg',
    })
    const restored = controller.handlePopState(currentState)
    expect(restored?.state.name).toBe('Aimer')
    expect(restored?.state.image).toBe('/aimer.jpg')
  })

  it('uses React-owned navigation, drawers and native dialog semantics', () => {
    const navigation = read('frontend/player/src/react/player_navigation.tsx')
    const shell = read('frontend/player/src/react/shell.tsx')
    const store = read('frontend/player/src/react/store.ts')
    const routeState = read('frontend/player/src/react/route_state.ts')
    const views = read('frontend/player/src/react/views.tsx')
    const components = read('frontend/player/src/react/components.tsx')
    const footer = read('frontend/player/src/react/player_footer.tsx')
    const css = readPlayerStyleSource()
    expect(store).not.toContain('window.history.pushState')
    expect(routeState).toContain('serializePlayerHash')
    expect(shell).toContain('createPlayerHistoryController')
    expect(navigation).toContain('react-sidebar')
    expect(shell).toContain('PlayerFooterBar')
    expect(footer).toContain('react-player-footer')
    expect(read('frontend/player/src/react/queue_drawer.tsx')).toContain('aria-label="播放队列"')
    expect(footer).toContain("setDrawer(drawer === 'queue' ? null : 'queue')")
    expect(footer).toContain("aria-label={drawer === 'queue' ? '关闭播放队列' : '打开播放队列'}")
    expect(footer).toContain("aria-expanded={drawer === 'queue'}")
    expect(views).toContain('LyricsDialog')
    expect(components).toContain('<dialog')
    expect(components).toContain('inert={!open ? true : undefined}')
    expect(components).toContain('dialog.showModal()')
    expect(components).toContain('lastFocus.current')
    expect(components).toContain('type="button"')
    expect(views).toContain('<PlayerFooterBar variant="immersive" isActive={footerHost === \'immersive\'} />')
    expect(views).not.toContain('{open && <PlayerFooterBar variant="immersive" />}')
    expect(footer).toContain('id={footerId}')
    expect(footer).toContain('player-footer-immersive-hidden')
    expect(shell).toContain('isActive={!hidden}')
    expect(footer).not.toContain('react-immersive-utility-actions')
    expect(views).not.toContain('react-immersive-header-label')
    expect(navigation).not.toContain('react-sidebar-brand-row')
    expect(navigation).not.toContain('react-sidebar-user')
    expect(css).toContain('width: 0 !important')
    expect(css).toContain('.react-immersive-lyrics-list::-webkit-scrollbar')
    expect(css).toMatch(
      /\.react-immersive-lyrics-list > button:focus:not\(:focus-visible\)\s*\{\s*outline: 0 !important;\s*box-shadow: none !important;/,
    )
    expect(css).toMatch(
      /\.react-immersive-lyrics-list > button:focus-visible\s*\{\s*outline: 0 !important;\s*box-shadow: inset 0 0 0 1px var\(--app-accent\) !important;/,
    )
    expect(views).toContain('onFooterHostChange')
    expect(views).toContain("onFooterHostChange('immersive')")
    expect(views).toContain("onFooterHostChange('normal')")
    expect(shell).toContain('immersiveFooterHost')
    expect(footer).toMatch(/<SongActionsPopover\s+song=\{currentSong\}/)
    expect(footer).not.toContain('if (immersive) setImmersiveLyrics(false)')
    expect(footer).toContain('preferredQuality')
    expect(footer).not.toMatch(/(?:^|[^-\w])react-immersive-footer(?:[^-\w]|$)/)
    expect(shell).toContain("<PlayerFooter hidden={immersiveFooterHost !== 'normal'} />")
    expect(views).toContain('consumeImmersiveLyricsTrigger')
    expect(views).toContain('#player-footer .react-footer-cover-button')
    expect(navigation).not.toContain('react-sidebar-close')
  })

  it('shows lyrics inline on mobile and gives home artists more space', () => {
    const views = read('frontend/player/src/react/views.tsx')
    const library = read('frontend/player/src/react/library_views.tsx')
    const css = readPlayerStyleSource()
    expect(views).toContain('className="react-immersive-lyrics-list"')
    expect(views).not.toContain('react-immersive-mobile-actions')
    expect(views).not.toContain('react-immersive-mobile-lyric-header')
    expect(views).not.toContain('is-mobile-lyrics')
    expect(css).toContain('flex-direction: column;')
    expect(css).toContain(
      '.react-immersive-lyrics-list {\n        order: 1;\n        display: block;\n        flex: 1 1 0;',
    )
    expect(library).toContain('favoriteSongs.slice(0, 18)')
    expect(library).toContain('const recentSongs = recent.slice(0, 18)')
    expect(library).toContain('artists.slice(0, 12)')
    expect(library).toContain('export function MobileLibraryView()')
    expect(library).toContain("title: '账户登录'")
    expect(library).toContain("setDialog('userLogin')")
    expect(read('frontend/player/src/react/player_view.tsx')).toMatch(/case 'library':\s*return <MobileLibraryView \/>/)
    expect(read('frontend/player/src/react/player_navigation.tsx')).toContain(
      "{ id: 'library', label: '资料库', icon: 'folder-open'",
    )
    expect(library.match(/react-home-fixed-grid/g)?.length).toBeGreaterThanOrEqual(2)
    expect(css).toMatch(/\.react-home-fixed-grid > \.react-artwork-card:nth-child\(n \+ 5\)\s*\{\s*display: none;\s*\}/)
    expect(css).toMatch(/\.react-home-fixed-grid > \.react-artwork-card:nth-child\(n \+ 7\)\s*\{\s*display: none;\s*\}/)
    expect(css).toContain('.react-artwork-grid.react-home-songs-grid {')
    expect(css).toMatch(
      /@media \(max-width: 720px\) \{\s*\.react-artwork-grid\.react-home-songs-grid\s*\{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);\s*grid-template-rows: repeat\(3, minmax\(0, auto\)\);/,
    )
    expect(css).toContain('grid-template-rows: repeat(3, minmax(0, auto));')
    expect(css).toContain('grid-template-columns: repeat(6, minmax(0, 1fr));')
    expect(css).toMatch(
      /\.react-artwork-grid\.react-home-songs-grid > \.react-artwork-card:nth-child\(n \+ 13\)\s*\{\s*display: block;\s*\}/,
    )
    expect(css).toMatch(
      /\.react-artwork-grid\.react-home-songs-grid > \.react-artwork-card:nth-child\(n \+ 19\)\s*\{\s*display: none;\s*\}/,
    )
    expect(css).toContain('.react-artwork-grid.react-home-artist-row {')
    expect(css).toContain('grid-auto-columns: clamp(6.25rem, 7.5vw, 8rem);')
    expect(css).toContain('.react-mobile-library-link {')
    expect(css).toContain('.react-mobile-library-link::after {')
    expect(library).not.toContain('react-mobile-library-playlists')
    expect(library).not.toContain('react-mobile-library-recent')
    expect(library).toContain("title: '歌单'")
    expect(library).toContain("setTab('playlists')")
    expect(library).toContain('export function MyPlaylistsView()')
    expect(css).toContain(
      '.react-library-grid,\n    .react-entity-grid {\n        grid-template-columns: minmax(0, 1fr);',
    )
    expect(css).toMatch(
      /\.react-song-table--without-file-metadata \.react-song-row\.is-selectable\s*\{\s*grid-template-columns: 1\.65rem minmax\(0, 1fr\) 2\.45rem auto;\s*\}/,
    )
    expect(css).toMatch(/\.react-song-actions button:first-child\s*\{\s*display: grid;\s*\}/)
  })

  it('keeps mobile account access in the library and uses a lyric-first mobile player layout', () => {
    const shell = read('frontend/player/src/react/shell.tsx')
    const library = read('frontend/player/src/react/library_views.tsx')
    const footer = read('frontend/player/src/react/player_footer.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const css = readPlayerStyleSource()
    expect(shell).not.toContain('react-player-topbar')
    expect(library).toContain("title: '账户登录'")
    expect(library).toContain("onClick: () => (userName ? setTab('settings') : setDialog('userLogin'))")
    expect(views).toContain('react-immersive-lyrics-track-meta')
    expect(footer).toContain('react-immersive-footer-art')
    expect(views).not.toContain('react-immersive-more-button')
    expect(views).not.toContain('songActionsAnchorRef')
    expect(views).not.toContain('scrollFrameRef')
    expect(footer).toContain('react-immersive-footer-time')
    expect(footer).toContain('aria-label="播放时间"')
    expect(footer).not.toContain('onSongActionsClose')
    expect(footer).toMatch(/<SongActionsPopover\s+song=\{currentSong\}/)
    expect(footer).toContain('react-song-menu-button')
    expect(css).toMatch(/\.react-immersive-volume-row\s*\{\s*display: none;\s*\}/)
    expect(css).not.toContain('filter: blur(1.25px);')
    expect(css).not.toContain('filter: blur(2.5px);')
    expect(css).toContain('-webkit-mask-image: none;')
    expect(css).toContain('font-size: clamp(1.6rem, 6.8vw, 2.35rem);')
  })

  it('removes redundant page header descriptions', () => {
    const library = read('frontend/player/src/react/library_views.tsx')
    const heavyViews = read('frontend/player/src/react/heavy_views.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const css = readPlayerStyleSource()
    expect(library).not.toContain('把喜欢的音乐，放在触手可及的地方')
    expect(library).not.toMatch(/<ViewFrame[^>]*subtitle=/)
    expect(heavyViews).not.toContain('subtitle=')
    expect(views).not.toContain('subtitle=')
    expect(views).not.toContain('{subtitle && <p>{subtitle}</p>}')
    expect(css).not.toContain('.react-view-header > div > p:last-child')
  })

  it('refreshes search results when source or type changes and keeps search controls aligned', () => {
    const searchStore = read('frontend/player/src/react/store/search.ts')
    const views = read('frontend/player/src/react/views.tsx')
    const css = readPlayerStyleSource()
    expect(searchStore).toContain('if (query) void get().search(query, 1, { force: true })')
    expect(views).not.toContain('<span>音源</span>')
    expect(views).not.toContain('<span>类型</span>')
    expect(css).toContain(
      'grid-template-columns: minmax(12rem, 1fr) minmax(8.75rem, 10rem) minmax(8.75rem, 10rem) auto',
    )
    expect(css).toContain('.react-search-filter .react-select-menu-trigger')
  })

  it('reads album names from the canonical React song field', () => {
    expect(songAlbum({ albumName: '顶层专辑' })).toBe('顶层专辑')
    expect(songAlbum({ meta: { albumName: '旧快照专辑' } })).toBe('旧快照专辑')
    expect(songAlbum({ album: { name: '对象专辑' } })).toBe('对象专辑')
    expect(songSizeValue({ meta: { sizeBytes: 5242880 } })).toBe(5242880)
    expect(songSizeValue({ meta: { qualitys: [{ type: 'flac', size: '5 MB' }] }, quality: 'flac' })).toBe('5 MB')
    expect(songSizeBytes({ meta: { qualitys: [{ type: 'flac', size: '5 MB' }] }, quality: 'flac' })).toBe(
      5 * 1024 * 1024,
    )
    expect(songSizeBytes({ meta: { qualitys: [{ type: 'flac', size: '3.56M' }] }, quality: 'flac' })).toBeCloseTo(
      3.56 * 1024 * 1024,
    )
    expect(songTitle({ meta: { title: '旧标题' } })).toBe('旧标题')
    expect(songArtist({ meta: { singerName: '旧歌手' } })).toBe('旧歌手')
    expect(songDurationValue({ meta: { interval: '03:21' } })).toBe('03:21')
    expect(songFormatValue({ meta: { ext: 'flac' } })).toBe('flac')
    expect(songAlbum({ name: '没有专辑' })).toBe('—')
  })

  it('formats source-shaped duration strings instead of rendering them as zero', () => {
    expect(formatSongDuration('04:15')).toBe('04:15')
    expect(formatSongDuration('4:5')).toBe('04:05')
    expect(formatSongDuration('1:02:03')).toBe('62:03')
    expect(formatSongDuration(251000)).toBe('04:11')
    expect(formatSongDuration('--/--')).toBe('—')
    expect(formatSongDuration(undefined)).toBe('—')
  })

  it('preserves explicit milliseconds in source metadata and seconds in audio positions', () => {
    for (const durationMs of [1000, 60000, 86000, 251000]) {
      const expected = formatDuration(durationMs, 'milliseconds')
      for (const song of [
        { durationMs },
        { meta: { durationMs } },
        { songInfo: { durationMs } },
        { info: { durationMs } },
        { data: { durationMs } },
      ]) {
        expect(formatSongDuration(songDurationValue(song))).toBe(expected)
      }
    }
    expect(formatSongDuration(songDurationValue({ durationMs: 60000 }))).toBe('01:00')
    expect(formatSongDuration(songDurationValue({ duration: 1200, durationMs: 60000 }))).toBe('20:00')
    expect(formatSongDuration(songDurationValue({ duration: 251000 }))).toBe('04:11')
    expect(formatDuration(90000, 'seconds')).toBe('1500:00')
    expect(read('frontend/player/src/react/components.tsx')).toContain("formatDuration(value, 'seconds')")
  })

  it('uses fixed queue columns and swaps duration for the remove control on hover', () => {
    const queueDrawer = read('frontend/player/src/react/queue_drawer.tsx')
    const css = readPlayerStyleSource()
    expect(queueDrawer).toContain('formatSongDuration(songDurationValue(song))')
    expect(queueDrawer).toContain('<span className="react-queue-actions">')
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) 5rem;')
    expect(css).toContain('grid-template-columns: 2.75rem minmax(0, 1fr)')
    expect(css).not.toContain('.react-queue-reorder')
    expect(css).toContain('background: color-mix(in srgb, var(--app-text) 13%, transparent);')
    expect(css).toContain('background: color-mix(in srgb, var(--app-text) 8%, transparent);')
    expect(css).toContain('border-color: transparent;')
    expect(css).toContain('text-align: right;')
    expect(css).toContain('.react-queue-actions > .react-queue-duration {')
    expect(css).toContain('.react-queue-play-next {')
    expect(css).toContain('.react-queue-drawer .react-queue-list li:hover .react-queue-duration')
    expect(css).toContain('visibility 0s linear var(--app-motion-fast, 140ms)')
    expect(css).toMatch(/padding-inline:\s*0\s+0?\.45rem;/)
    expect(css).toContain('.react-queue-remove:hover,')
    expect(css).toMatch(/\.react-queue-remove:focus-visible\s*\{\s*outline: 0;\s*box-shadow: none;/)
    expect(css).toContain('background: transparent;')
    expect(queueDrawer).toContain('transform: `translateY(${deltaY}px) scale(.995)`')
  })

  it('animates the queue and download drawers with a reduced-motion fallback', () => {
    const css = readPlayerStyleSource()
    expect(css).toContain('.react-player-drawer.react-glass-drawer:not(.is-open)')
    expect(css).toContain('.react-player-drawer.react-glass-drawer.is-open')
    expect(css).toMatch(/translate3d\(8px, 0, 0\) scale\(0?\.99\)/)
    expect(css).toMatch(
      /transition:\s*opacity var\(--app-motion-fast, 140ms\) ease,\s*transform var\(--app-motion, 220ms\)/,
    )
    const reducedMotion = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)]
      .map(match => match[1])
      .join('\n')
    expect(reducedMotion).toContain('.react-player-drawer.react-glass-drawer.is-open')
    expect(reducedMotion).toContain('.react-player-drawer.react-glass-drawer:not(.is-open)')
    expect(reducedMotion).toContain('transform: none;')
  })

  it('keeps the normal footer order and exposes the portal song action flow', () => {
    const footer = read('frontend/player/src/react/player_footer.tsx')
    const actions = read('frontend/player/src/react/song_actions.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const normalFooter = footer.slice(footer.indexOf('<div className="react-footer-song-section">'))
    const songSection = normalFooter.slice(0, normalFooter.indexOf('<div className="react-footer-center">'))
    const footerActions = normalFooter.slice(normalFooter.indexOf('<div className="react-footer-actions">'))
    expect(normalFooter.indexOf('react-footer-song-section')).toBeLessThan(normalFooter.indexOf('react-footer-center'))
    expect(normalFooter.indexOf('react-footer-center')).toBeLessThan(normalFooter.indexOf('react-footer-actions'))
    expect(songSection).not.toContain('react-like-button')
    expect(footerActions).not.toContain('react-like-button')
    expect(normalFooter.indexOf('{likeButton}')).toBeLessThan(normalFooter.indexOf('aria-label="上一首"'))
    expect(normalFooter.indexOf('{modeButton}')).toBeGreaterThan(normalFooter.indexOf('aria-label="下一首"'))
    expect(normalFooter.indexOf('打开播放队列')).toBeLessThan(normalFooter.indexOf('<VolumeControl'))
    expect(footer).toContain('react-volume-popover')
    expect(footer).not.toContain('react-volume-value')
    expect(footer).toContain("'--volume'")
    expect(footer).not.toContain("'repeat-1'")
    expect(footer).toContain("'--progress'")
    const css = readPlayerStyleSource()
    expect(css).toContain('width: min(56rem')
    expect(css).toContain('min-height: 4.05rem')
    expect(css).toContain('var(--progress, 0%)')
    expect(css).toContain('var(--volume, 0%)')
    expect(css).toContain('.react-volume-control.is-open')
    expect(css).toContain('.react-footer-controls .react-like-button span')
    expect(css).toContain('grid-template-columns: auto minmax(0, 1fr);')
    expect(css).toMatch(/\.react-player-footer#player-footer \.react-footer-actions\s*\{\s*display: none;\s*\}/)
    expect(actions).toContain('createPortal')
    expect(actions).toContain("anchorRef.current?.closest('dialog')")
    expect(actions).toContain('role="dialog"')
    for (const label of ['歌手详情', '专辑', '添加到歌单', '评论', '下载歌曲', '睡眠定时器'])
      expect(actions).toContain(label)
    expect(views).toContain('export function AddToListDialog')
    expect(views).toContain("name: '我的收藏'")
    expect(views).toContain('userList')
  })

  it('keeps entity favorites and filtering controls inside the React surface', () => {
    const view = read('frontend/player/src/react/player_view.tsx')
    const navigation = read('frontend/player/src/react/player_navigation.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const components = read('frontend/player/src/react/components.tsx')
    const heavyViews = read('frontend/player/src/react/heavy_views.tsx')
    const libraryViews = read('frontend/player/src/react/library_views.tsx')
    expect(views).toContain('toggleRemotePlaylist')
    expect(views).toContain('toggleMedia')
    expect(views).toContain('react-detail-favorite')
    expect(components).toContain('role="listbox"')
    expect(heavyViews).toContain('<SelectMenu')
    expect(navigation).not.toContain("{ id: 'genres', label: '风格'")
    expect(navigation).not.toContain("{ id: 'genres', label: '分类'")
    expect(view).toMatch(/case 'genres':\s*return <SongListView/)
    expect(view).not.toContain('GenresView')
    expect(libraryViews).not.toContain('GenresView')
    expect(heavyViews).not.toContain("setTab('genres')")
  })

  it('keeps the love page separate from custom playlists while preserving legacy list data', () => {
    const navigation = read('frontend/player/src/react/player_navigation.tsx')
    const api = read('frontend/player/src/react/api.ts')
    const library = read('frontend/player/src/react/store/library.ts')
    const views = read('frontend/player/src/react/views.tsx')
    expect(api).toContain('export type UserPlaylist')
    expect(library).toContain('defaultList')
    expect(library).toContain('userList')
    expect(library).toContain('Promise<UserPlaylist>')
    expect(library).toContain('removeSongs')
    expect(navigation).toContain("favoriteListId === 'love'")
    expect(navigation).toContain("aria-current={isActive ? 'page' : undefined}")
    expect(views).toContain('name="我喜欢的音乐"')
    expect(views).toContain('function UserPlaylistView')
    expect(views).toContain('react-playlist-page')
    expect(views).not.toContain('默认列表')
  })

  it('keeps stateful player icons in the generated Font Awesome subset', () => {
    const subset = read('public/music/assets/fontawesome/css/solid-subset.min.css')
    for (const icon of ['play', 'pause', 'shuffle', 'repeat', 'volume-high', 'volume-low', 'volume-xmark']) {
      expect(subset).toContain(`.fa-${icon}:before`)
    }
  })

  it('removes the home continuation card and persists custom playlist icons', () => {
    const api = read('frontend/player/src/react/api.ts')
    const libraryViews = read('frontend/player/src/react/library_views.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const viewFrame = read('frontend/player/src/react/view_frame.tsx')
    const css = readPlayerStyleSource()
    const playerManifest = read('frontend/player/manifest.json')
    const adminManifest = read('frontend/admin/manifest.json')
    const listTypes = read('src/types/list.d.ts')
    const listManage = read('src/modules/list/listDataManage.ts')
    expect(api).toContain('export type PlaylistIconKey')
    for (const icon of ['music', 'heart', 'moon', 'sun', 'cloud-rain', 'fire', 'leaf', 'bolt'])
      expect(api).toContain(`key: '${icon}'`)
    expect(libraryViews).not.toContain('react-home-shortcut')
    expect(libraryViews).not.toContain('react-home-feature')
    expect(libraryViews).not.toContain('继续聆听')
    const homeView = libraryViews.slice(
      libraryViews.indexOf('export function HomeView()'),
      libraryViews.indexOf('export function RecentView()'),
    )
    expect(homeView.indexOf('<HomeDiscovery />')).toBeGreaterThan(homeView.indexOf('react-home-playlists-section'))
    expect(libraryViews).toContain('.slice(0, 6))')
    expect(homeView).toContain('<ul className="react-playlist-catalog-list react-home-playlists">')
    expect(homeView).toContain('className="react-playlist-catalog-row"')
    expect(homeView).toContain('react-home-playlists-section')
    expect(css).toMatch(/\.react-home-playlists-section\s*\{\s*display: none;\s*\}/)
    expect(homeView.indexOf('<h2>艺人</h2>')).toBeLessThan(homeView.indexOf('<h2>我的歌单</h2>'))
    expect(libraryViews).toContain("react-artwork-cover ${kind === 'artist' ? 'is-artist' : ''}")
    expect(views).not.toContain('hideActionsOnMobile')
    expect(viewFrame).toContain('react-view-hide-actions-mobile')
    expect(views).toContain('type="radio"')
    expect(views).toContain('aria-label={option.label}')
    expect(views).not.toContain('<legend>选择歌单氛围</legend>')
    expect(views).not.toContain('<span>{option.label}</span>')
    expect(views).toContain('createList(name.trim(), icon)')
    const navigation = read('frontend/player/src/react/player_navigation.tsx')
    expect(navigation).toContain('playlistIcon(list.icon)')
    expect(css).toContain('border: 0;')
    expect(css).toMatch(/margin-top:\s*0?\.45rem;/)
    expect(css).toContain(
      'background: linear-gradient(90deg, var(--app-accent) 0 var(--volume, 0%), color-mix(in srgb, var(--app-text) 20%, transparent) var(--volume, 0%) 100%);',
    )
    expect(css).toContain(
      '.react-immersive-volume-row input[type="range"] {\n        width: 100%;\n        height: 1.4rem;',
    )
    expect(css).toContain('background: transparent;')
    expect(css).toContain(
      '.react-immersive-volume-row input[type="range"]::-webkit-slider-runnable-track {\n        height: 0.22rem;\n        border-radius: 999px;\n        background: linear-gradient(90deg, var(--app-accent) 0 var(--volume, 0%), color-mix(in srgb, var(--app-text) 20%, transparent) var(--volume, 0%) 100%);',
    )
    expect(css).toContain('-webkit-appearance: none;')
    expect(css).toMatch(/padding:\s*0?\.38rem\s+0?\.55rem\s*!important;/)
    expect(css).toMatch(
      /\.react-home-fixed-grid\.react-artist-grid\s*\{\s*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/,
    )
    expect(css).toMatch(
      /\.react-home-fixed-grid\.react-artist-grid > \.react-artwork-card:nth-child\(n \+ 9\)\s*\{\s*display: none;\s*\}/,
    )
    expect(playerManifest).toContain('"src": "./assets/yun-yin-favicon.png"')
    expect(playerManifest).toContain('"sizes": "256x256"')
    expect(adminManifest).toContain('"src": "assets/yun-yin-favicon.png"')
    expect(adminManifest).toContain('"sizes": "256x256"')
    const icon = fs.readFileSync(path.join(root, 'docs/assets/yun-yin.png'))
    expect(icon.readUInt32BE(16)).toBe(512)
    expect(icon.readUInt32BE(20)).toBe(512)
    const favicon = fs.readFileSync(path.join(root, 'docs/assets/yun-yin-favicon.png'))
    expect(favicon.readUInt32BE(16)).toBe(256)
    expect(favicon.readUInt32BE(20)).toBe(256)
    expect(css).toContain('@keyframes react-home-playlist-drift')
    expect(css).not.toContain('.react-home-shortcut')
    expect(css).not.toContain('.react-home-feature')
    expect(css).toMatch(/\.react-home-playlists\s*\{\s*display: block;\s*grid-template-columns: none;\s*gap: 0;\s*\}/)
    expect(css).toMatch(
      /\.react-playlist-catalog-row::after\s*\{\s*content: "";\s*position: absolute;\s*inset-inline: 4\.65rem 0;\s*bottom: 0;\s*height: 1px;\s*background: var\(--app-border\);\s*\}/,
    )
    const sidebarStart = navigation.indexOf('<nav className="react-sidebar-nav">')
    const sidebar = navigation.slice(sidebarStart, navigation.indexOf('</nav>', sidebarStart))
    const playlistHeading = sidebar.indexOf('>我的歌单</p>')
    expect(sidebar.indexOf('SIDEBAR_HOME_ITEMS.map')).toBeLessThan(sidebar.indexOf('SIDEBAR_MY_MUSIC_ITEMS.map'))
    expect(sidebar.indexOf('SIDEBAR_MY_MUSIC_ITEMS.map')).toBeLessThan(sidebar.indexOf('SIDEBAR_LIBRARY_ITEMS.map'))
    expect(sidebar.indexOf('SIDEBAR_LIBRARY_ITEMS.map')).toBeLessThan(sidebar.indexOf('SIDEBAR_DISCOVERY_ITEMS.map'))
    expect(sidebar.indexOf('SIDEBAR_DISCOVERY_ITEMS.map')).toBeLessThan(playlistHeading)
    expect(playlistHeading).toBeLessThan(sidebar.indexOf('userLists.map'))
    expect(navigation).toContain('id="react-sidebar-account-menu"')
    expect(navigation).toContain('缓存与下载')
    expect(sidebar).not.toContain('我的音乐</p>')
    expect(sidebar).not.toContain('react-sidebar-more-label">资料库')
    expect(sidebar).not.toContain('react-sidebar-more-label">发现')
    expect(navigation).toContain("{ id: 'recent', label: '最近播放', icon: 'clock' }")
    expect(navigation).toContain("{ id: 'favorites', label: '我的收藏', icon: 'heart' }")
    expect(navigation).toContain("{ id: 'localmusic', label: '本地音乐', icon: 'folder-open' }")
    expect(navigation).toContain("{ id: 'leaderboard', label: '排行榜', icon: 'chart-line' }")
    expect(css).toContain('.react-sidebar-playlists-heading .react-icon-button')
    expect(css).toContain('width: 1.75rem;')
    expect(navigation).toContain('className="react-floating-history"')
    expect(navigation).not.toContain('react-sidebar-search')
    expect(navigation).not.toContain('react-player-topbar')
    expect(navigation).toContain('id="player-history-back"')
    expect(navigation).toContain('id="player-history-forward"')
    expect(css).toContain('.react-floating-navigation')
    expect(css).toContain('.react-playlist-icon-option.is-selected .react-playlist-icon-option-visual')
    expect(css).toContain('overflow: hidden;')
    expect(css).toContain('background: var(--app-surface) !important;')
    expect(css).toContain('backdrop-filter: none !important;')
    expect(listTypes).toContain('icon?: string')
    expect(listManage).toContain('if (icon !== undefined) targetList.icon = icon')
  })

  it('supports single or multi-selection downloads for favorites and custom playlists', () => {
    const api = read('frontend/player/src/react/api.ts')
    const cacheStore = read('frontend/player/src/react/store/cache.ts')
    const views = read('frontend/player/src/react/views.tsx')
    const components = read('frontend/player/src/react/components.tsx')
    expect(api).toContain('enableOnlyDownloadMode: true')
    expect(cacheStore).toContain('enqueueDownloads: (songs: Song[], quality?: string) => Promise<number>')
    expect(cacheStore).toContain('for (let offset = 0; offset < uniqueSongs.length; offset += 100)')
    expect(cacheStore).toContain('enableOnlyDownloadMode: true')
    expect(views).toContain('const downloadBatch = async () =>')
    expect(views).toContain('批量下载')
    expect(views).toContain('enqueueDownloads(selectedListSongs, preferredQuality)')
    expect(components).toContain('checked={selected}')
    expect(components).toContain('aria-label={`选择 ${songTitle(song)}`}')
  })

  it('keeps local music rows and batch selection aligned with playlist pages', () => {
    const heavyViews = read('frontend/player/src/react/heavy_views.tsx')
    const css = readPlayerStyleSource()
    expect(heavyViews).toContain('const [batchMode, setBatchMode] = useState(false)')
    expect(heavyViews).toContain('aria-label="多选操作"')
    expect(heavyViews).not.toContain('react-local-cache-row is-selectable')
    expect(heavyViews).not.toContain('type="checkbox"')
    expect(css).toContain(
      '.react-local-song-table .react-local-cache-row {\n    grid-template-columns: 2.5rem minmax(15rem, 2.3fr)',
    )
  })

  it('renders one visible heading for playlist pages while retaining the browser title', () => {
    const navigation = read('frontend/player/src/react/player_navigation.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const components = read('frontend/player/src/react/components.tsx')
    const css = readPlayerStyleSource()
    expect(navigation).not.toContain('className="react-topbar-title"')
    expect(navigation).toContain('document.title = `${title} - 云鹿音乐`')
    expect(views).not.toContain(
      '<h2>歌曲</h2>{batchMode && selectedSongs.size > 0 && <p>已选择 {selectedSongs.size} 首</p>}',
    )
    expect(views).toContain('SelectionDock')
    expect(views).toContain('showFileMetadata={false}')
    expect(components).toContain('react-song-table--without-file-metadata')
    expect(components).not.toContain('react-song-head')
    expect(read('frontend/player/src/react/heavy_views.tsx')).not.toContain('react-song-head')
    expect(css).not.toContain('react-song-head')
    expect(css).toContain('.react-song-table--without-file-metadata .react-song-row')
    expect(views).not.toContain("listId === 'love' ? '我喜欢的音乐' : '歌单歌曲'")
  })

  it('preserves responsive, reduced-motion and long-list performance guards', () => {
    const html = read('public/music/index.html')
    const css = readPlayerStyleSource()
    const source = `${read('frontend/player/src/react/views.tsx')}\n${read('frontend/player/src/react/components.tsx')}`
    expect(html).toContain('viewport-fit=cover')
    expect(html).toContain('<div id="root"></div>')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('content-visibility: auto')
    expect(css).toContain('contain-intrinsic-size')
    expect(css).toContain('@media (max-width: 720px)')
    expect(css).toContain('React UI focus policy: quiet mouse focus, compact keyboard focus.')
    expect(css).toContain('box-shadow: inset 0 0 0 1px var(--app-accent) !important')
    expect(source).toContain('loading="lazy"')
    expect(source).toContain('react-song-album')
    expect(source).toContain('react-song-duration')
  })

  it('loads artist songs in 40-song pages and keeps requesting on the scroll sentinel', () => {
    const views = read('frontend/player/src/react/views.tsx')
    const api = read('frontend/player/src/react/api.ts')
    expect(api).toMatch(/artistSongs:\s*\(\s*source: string,\s*id: string,\s*order = 'hot',\s*page = 1,\s*limit = 40/)
    expect(views).toContain('artistSongs(detail.source, detail.id, order, 1, 40')
    expect(views).toContain('artistSongs(detail.source, detail.id, order, nextPage, 40')
    expect(views).toContain('new IntersectionObserver')
    expect(views).toContain('loadMoreIntersectionActive.current = false')
    expect(views).toContain('loadMoreController.current?.abort()')
    expect(views).toContain('react-load-more')
    expect(views).toContain('setSongs(current =>')
  })

  it('uses the reference artwork lyrics layout without the retired vinyl markup', () => {
    const views = read('frontend/player/src/react/views.tsx')
    const footer = read('frontend/player/src/react/player_footer.tsx')
    const css = readPlayerStyleSource()
    expect(views).toContain('react-immersive-lyrics-grid')
    expect(views).toContain('react-immersive-lyrics-list')
    expect(views).toContain('react-immersive-lyrics-track-meta')
    expect(footer).toContain('react-immersive-footer-art')
    expect(views).toContain('<PlayerFooterBar variant="immersive" isActive={footerHost === \'immersive\'} />')
    expect(footer).toContain('react-immersive-detail-controls')
    expect(footer).toContain('react-immersive-detail-transport')
    expect(views).not.toContain('<PlayerFooterBar embedded />')
    expect(views).not.toContain('react-vinyl-record')
    expect(css).toContain('--react-immersive-art')
    expect(css).toContain('.react-immersive-cover-panel')
    expect(css).toContain('.react-immersive-shared-footer#player-footer')
    expect(css).toContain('--react-immersive-footer-reserve')
    expect(css).toContain('background: color-mix(in srgb, var(--app-surface-solid) 42%, transparent) !important;')
    expect(css).toContain('--react-immersive-scrollbar-gutter')
    expect(css).toContain('var(--app-sidebar-width, 17.5rem)')
    expect(css).toContain('@keyframes react-immersive-dialog-enter')
    expect(css).toContain('.react-immersive-lyrics-dialog[open]::backdrop')
    expect(css).toContain('backdrop-filter: blur(12px) saturate(1.06) !important;')
    expect(css).toContain('border: 1px solid color-mix(in srgb, var(--app-border-strong) 58%, transparent) !important;')
    expect(css).toContain('border: 0 !important;')
    expect(css).toContain('box-shadow: 0 0.5rem 1.5rem rgb(0 0 0 / 14%) !important;')
    expect(css).toContain('.react-immersive-detail-controls#player-footer')
    expect(css).toContain('@keyframes react-immersive-detail-control-enter')
    expect(css).not.toContain('translate3d(0, .55rem, 0) scale(.992)')
    expect(css).not.toMatch(/(?:react-)?vinyl|visualizer|频谱/i)
  })

  it('keeps floating navigation, three-row recent grids and immersive footer geometry stable', () => {
    const shell = read('frontend/player/src/react/shell.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const css = readPlayerStyleSource()
    expect(css).toContain('.react-player-main {\n    display: block !important;')
    expect(css).toContain('height: 0 !important;\n    min-height: 0 !important;')
    expect(css).toContain('.react-home-rail {\n    display: grid;\n    grid-template-rows: repeat(2, minmax(0, auto));')
    expect(css).toContain('.react-home-rail > .react-artwork-card:nth-child(n + 13)')
    expect(css).toContain('.react-home-rail > .react-artwork-card:nth-child(n + 9)')
    expect(css).toContain('.react-home-rail > .react-artwork-card:nth-child(n + 5)')
    expect(css).toContain('background: var(--app-surface) !important;')
    expect(css).toContain('backdrop-filter: none !important;')
    expect(css).toContain('.react-player-footer.is-inactive')
    expect(css).toContain('inline-size: min(35rem, calc(100vw - 2rem));')
    expect(css).toContain('react-immersive-dialog-exit')
    expect(css).toContain('.react-immersive-lyrics-dialog.is-closing')
    expect(css).toContain('@keyframes react-immersive-content-enter')
    expect(css).toContain('@keyframes react-immersive-content-exit')
    expect(css).toMatch(/translate:\s*0\s+0?\.4rem/)
    expect(views).toContain('const closeTimer = useRef<number | null>(null)')
    expect(views).toContain('onClosed?: () => void')
    expect(views).toContain(
      "const closeDuration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 220",
    )
    expect(views).toContain("className={`react-immersive-lyrics-dialog ${isClosing ? 'is-closing' : ''}`}")
    expect(shell).toContain('(immersiveLyricsMounted || immersiveLyrics)')
    expect(shell).toContain('if (immersiveLyrics) setImmersiveLyricsMounted(true)')
    expect(shell).toContain('setImmersiveLyricsMounted(true)\n    setImmersiveLyrics(false)')
    expect(shell).toContain('onClosed={unmountImmersiveLyrics}')
  })

  it('uses the shared settings account and keeps source management in the admin app', () => {
    const views = read('frontend/player/src/react/views.tsx')
    const css = readPlayerStyleSource()
    expect(views).toContain('react-account-card')
    expect(views).toContain('react-account-badge')
    expect(views).not.toContain('自定义音源由管理员在管理后台配置')
    expect(views).not.toContain('AboutView')
    expect(views).not.toContain('react-source-form')
    expect(views).not.toContain('openCustomSourceModal')
    expect(css).toContain('.react-account-state {\n    display: flex;')
  })

  it('keeps the main player surface open instead of wrapping it in a card', () => {
    const css = readPlayerStyleSource()
    expect(css).toContain('#player-main-content.react-player-content {')
    expect(css).toContain('background: transparent !important')
    expect(css).toContain('border-radius: 0 !important')
    expect(css).toContain('box-shadow: none !important')
  })

  it('keeps playlist artwork through detail navigation and renders one entity heading', () => {
    const heavyViews = read('frontend/player/src/react/heavy_views.tsx')
    const views = read('frontend/player/src/react/views.tsx')
    const types = read('frontend/player/src/react/types.ts')
    const css = readPlayerStyleSource()
    expect(types).toContain("'info', 'playlist', 'diss'")
    expect(heavyViews).toContain('listItemImage(payload as Song, detail.image)')
    expect(heavyViews).toContain('info.name')
    expect(heavyViews).toContain('hideHeader')
    expect(views).toContain('hideHeader')
    expect(views).toContain('<h1>{name}</h1>')
    expect(heavyViews).not.toContain('<h2>{name}</h2>')
    expect(views).not.toContain('<h2>{name}</h2>')
    expect(css).toContain('@keyframes react-view-enter')
    expect(css).toContain('@keyframes react-grid-item-enter')
    expect(css).toContain('prefers-reduced-motion: reduce')
  })

  it('does not retain legacy HTML event bridges in the React source or release shell', () => {
    const files = [
      'frontend/player/src/react/index.tsx',
      'frontend/player/src/react/login.tsx',
      'frontend/player/src/react/shell.tsx',
      'frontend/player/src/react/player_app.tsx',
      'frontend/player/src/react/player_navigation.tsx',
      'frontend/player/src/react/player_view.tsx',
      'frontend/player/src/react/queue_drawer.tsx',
      'frontend/player/src/react/cache_drawer.tsx',
      'frontend/player/src/react/firefox_content_scrollbar.tsx',
      'frontend/player/src/react/views.tsx',
      'frontend/player/src/react/components.tsx',
      'public/music/index.html',
      'public/music/login.html',
    ]
    const source = files.map(read).join('\n')
    expect(source).not.toMatch(/data-(?:event-click|admin)-action/)
    expect(source).not.toMatch(/\bon(?:click|change|submit)\s*=/)
    expect(source).not.toMatch(/window\.(?:toggle|play|pause|selected|current)\w*\s*=/)
  })

  it('keeps page history controls floating and transfer controls in the sidebar', () => {
    const shellSource = read('frontend/player/src/react/player_navigation.tsx')
    const sidebar = shellSource.slice(
      shellSource.indexOf('function Sidebar()'),
      shellSource.indexOf('const MOBILE_NAV_ITEMS'),
    )
    const controlsStart = shellSource.indexOf('function FloatingNavigation()')
    const controls = shellSource.slice(controlsStart)
    expect(sidebar).not.toContain('player-history-')
    expect(sidebar).toContain("setDrawer('cache')")
    expect(sidebar).toContain('<span>缓存与下载</span>')
    expect(controls).toContain('id="player-history-back"')
    expect(controls).toContain('id="player-history-forward"')
    expect(controls).toContain('onClick={goBack}')
    expect(controls).toContain('onClick={goForward}')
    expect(controls).not.toContain('setDrawer')
  })
})
