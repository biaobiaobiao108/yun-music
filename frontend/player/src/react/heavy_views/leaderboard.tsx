import { useEffect, useRef, useState } from 'react'
import { playerApi } from '../api'
import { Button, Icon, Loading, SafeImage, SongList } from '../components'
import { musicSourceLabel, normalizeMusicSource, usePlayerUiStore, usePlaybackStore, useSettingsStore } from '../store'
import type { Song } from '../types'
import { ViewFrame } from '../view_frame'
import { LEADERBOARD_PAGE_SIZE, extractLeaderboardPage, leaderboardBoardMeta, type LeaderboardBoard } from './parsers'

export function LeaderboardView() {
  const [preferredBoardId] = useState(() => usePlayerUiStore.getState().leaderboardBoardId)
  const source = useSettingsStore(state => normalizeMusicSource(state.settings.defaultSource))
  const selectLeaderboardBoard = usePlayerUiStore(state => state.selectLeaderboardBoard)
  const playSong = usePlaybackStore(state => state.playSong)
  const [boards, setBoards] = useState<LeaderboardBoard[]>([])
  const [selected, setSelected] = useState('')
  const [songs, setSongs] = useState<Song[]>([])
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [limit, setLimit] = useState(LEADERBOARD_PAGE_SIZE)
  const [boardsLoading, setBoardsLoading] = useState(true)
  const [songsLoading, setSongsLoading] = useState(false)
  const [boardsError, setBoardsError] = useState('')
  const [songsError, setSongsError] = useState('')
  const loadedBoardRef = useRef('')
  const loadedPageRef = useRef(0)
  const songsScrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    setBoards([])
    setSongs([])
    setTotal(0)
    setSelected('')
    setPage(1)
    setBoardsLoading(true)
    setBoardsError('')
    setSongsError('')
    void playerApi
      .leaderboardBoards(source, controller.signal, { cacheKey: `leaderboard:boards:${source}`, cacheTtlMs: 60_000 })
      .then(result => {
        if (!active) return
        const nextBoards = result.map(leaderboardBoardMeta)
        setBoards(nextBoards)
        const requested = nextBoards.findIndex(board => board.id === preferredBoardId)
        const selectedIndex = requested >= 0 ? requested : 0
        const nextBoard = nextBoards[selectedIndex]
        setSelected(nextBoard?.id ?? '')
        if (nextBoard) selectLeaderboardBoard(nextBoard.id)
      })
      .catch(cause => {
        if (active) {
          setBoards([])
          setBoardsError(cause instanceof Error ? cause.message : '排行榜加载失败')
        }
      })
      .finally(() => {
        if (active) setBoardsLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [preferredBoardId, selectLeaderboardBoard, source])
  useEffect(() => {
    if (!selected) {
      setSongs([])
      setTotal(0)
      setSongsLoading(false)
      loadedBoardRef.current = ''
      loadedPageRef.current = 0
      return
    }
    const controller = new AbortController()
    const boardChanged = loadedBoardRef.current !== selected
    const pageChanged = loadedPageRef.current !== page
    if (boardChanged) setTotal(0)
    setSongsLoading(true)
    setSongsError('')
    void playerApi
      .leaderboard(
        source,
        selected,
        page,
        controller.signal,
        {
          cacheKey: `leaderboard:${source}:${selected}:${page}:${LEADERBOARD_PAGE_SIZE}`,
          cacheTtlMs: 30_000,
        },
        LEADERBOARD_PAGE_SIZE,
      )
      .then(payload => {
        if (controller.signal.aborted) return
        const result = extractLeaderboardPage(payload, page)
        setSongs(result.songs)
        setTotal(result.total)
        setLimit(result.limit)
        if (boardChanged || pageChanged) songsScrollRef.current?.scrollTo({ top: 0 })
        loadedBoardRef.current = selected
        loadedPageRef.current = page
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setTotal(0)
          setSongsError(cause instanceof Error ? cause.message : '排行榜歌曲加载失败')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSongsLoading(false)
      })
    return () => controller.abort()
  }, [page, selected, source])
  const selectedBoard = boards.find(board => board.id === selected)
  const pageCount = Math.max(1, Math.ceil(total / Math.max(1, limit)))
  const chooseBoard = (boardId: string) => {
    if (boardId === selected) return
    setSelected(boardId)
    setPage(1)
    selectLeaderboardBoard(boardId)
  }
  return (
    <ViewFrame title="排行榜" hideHeader viewId="react-view-leaderboard">
      <div className="react-leaderboard-layout">
        <aside className="react-leaderboard-index-region" aria-label="排行榜列表">
          <div className="react-leaderboard-index custom-scrollbar">
            {boardsError ? (
              <p className="react-error" role="alert">
                {boardsError}
              </p>
            ) : boardsLoading ? (
              <Loading label="正在加载榜单…" />
            ) : boards.length ? (
              boards.map(board => (
                <button
                  key={board.id}
                  type="button"
                  className={`react-leaderboard-board ${selected === board.id ? 'is-active' : ''}`}
                  aria-current={selected === board.id ? 'true' : undefined}
                  onClick={() => chooseBoard(board.id)}
                >
                  <span className="react-leaderboard-board-cover">
                    {board.image ? (
                      <SafeImage src={board.image} width="48" height="48" loading="lazy" alt="" />
                    ) : (
                      <Icon name="chart-line" />
                    )}
                  </span>
                  <span>{board.name}</span>
                </button>
              ))
            ) : (
              <div className="react-empty">
                <Icon name="chart-line" />
                <p>暂无排行榜</p>
              </div>
            )}
          </div>
        </aside>
        {selectedBoard ? (
          <section className="react-leaderboard-detail">
            <header className="react-leaderboard-header">
              <span className="react-leaderboard-cover">
                {selectedBoard.image ? (
                  <SafeImage src={selectedBoard.image} width="72" height="72" loading="lazy" alt="" />
                ) : (
                  <Icon name="chart-line" />
                )}
              </span>
              <div className="react-leaderboard-copy">
                <h2>{selectedBoard.name}</h2>
                <p>
                  {musicSourceLabel(source)}
                  {total > 0 ? ` · 共 ${total} 首` : ''}
                  {songsLoading && (
                    <span className="react-leaderboard-busy" role="status">
                      正在更新
                    </span>
                  )}
                </p>
              </div>
              {songs.length > 0 && !songsLoading && (
                <Button variant="primary" onClick={() => playSong(songs[0], songs, 0)}>
                  <Icon name="play" />
                  播放全部
                </Button>
              )}
            </header>
            <div className="react-leaderboard-songs-region">
              <div
                ref={songsScrollRef}
                className={`react-leaderboard-content custom-scrollbar ${songsLoading ? 'is-loading' : ''} ${songsError ? 'has-error' : ''}`}
                aria-busy={songsLoading}
              >
                {songsError && (
                  <div className="react-leaderboard-error" role="alert">
                    <Icon name="triangle-exclamation" />
                    <p>{songsError}</p>
                  </div>
                )}
                {songsLoading && !songs.length ? (
                  <Loading />
                ) : songs.length ? (
                  <div className="react-leaderboard-songs">
                    <SongList songs={songs} empty="暂无排行榜歌曲" />
                  </div>
                ) : !songsError ? (
                  <SongList songs={songs} empty="暂无排行榜歌曲" />
                ) : null}
                {total > limit && (
                  <div className="react-pagination react-pagination-bottom">
                    <button
                      type="button"
                      aria-label="上一页"
                      disabled={page <= 1 || songsLoading}
                      onClick={() => setPage(value => value - 1)}
                    >
                      <Icon name="chevron-left" />
                    </button>
                    <span>
                      第 {page} / {pageCount} 页
                    </span>
                    <button
                      type="button"
                      aria-label="下一页"
                      disabled={songsLoading || page >= pageCount}
                      onClick={() => setPage(value => value + 1)}
                    >
                      <Icon name="chevron-right" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          </section>
        ) : (
          <section className="react-leaderboard-empty">
            {boardsLoading ? (
              <Loading label="正在加载榜单…" />
            ) : (
              <div className="react-empty">
                <Icon name="chart-line" />
                <p>暂无可显示的榜单</p>
              </div>
            )}
          </section>
        )}
      </div>
    </ViewFrame>
  )
}
