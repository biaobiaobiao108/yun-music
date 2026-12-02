import { useEffect, useState } from 'react'
import { playerApi } from '../api'
import { Icon, Loading, SafeImage, SelectMenu } from '../components'
import { normalizeMusicSource, usePlayerUiStore, useSettingsStore } from '../store'
import type { PlayerDetail, Song } from '../types'
import { ViewFrame } from '../view_frame'
import { extractListItems, listItemId, listItemImage } from './parsers'
import { PlaylistDetailView } from './playlist_detail'

function SongListGrid() {
  const setDetail = usePlayerUiStore(state => state.setDetail)
  const setTab = usePlayerUiStore(state => state.setTab)
  const source = useSettingsStore(state => normalizeMusicSource(state.settings.defaultSource))
  const [songs, setSongs] = useState<Song[]>([])
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(1)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void playerApi
      .songListTags(source, controller.signal, { cacheKey: `songlist:tags:${source}`, cacheTtlMs: 300_000 })
      .then(payload => {
        if (!active) return
        const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
        const values = Array.isArray(record.tags)
          ? record.tags
          : Array.isArray(record.categories)
            ? record.categories
            : []
        setCategories(
          values.map((item, index) => {
            if (typeof item === 'string') return { id: item, name: item }
            const value = item as Record<string, unknown>
            const id = String(value.id ?? value.tagId ?? value.value ?? index)
            return { id, name: String(value.name ?? value.title ?? id) }
          }),
        )
      })
      .catch(() => {
        if (active) setCategories([])
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [source])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void playerApi
      .songList(source, category, 'hot', page, controller.signal, {
        cacheKey: `songlist:${source}:${category}:hot:${page}`,
        cacheTtlMs: 60_000,
      })
      .then(payload => {
        if (!controller.signal.aborted) setSongs(extractListItems(payload))
      })
      .catch(error => {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : '歌单加载失败')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [category, page, source])

  return (
    <ViewFrame title="歌单广场" viewId="react-view-songlist">
      <nav className="react-mobile-discover-links" aria-label="发现更多音乐">
        <button type="button" onClick={() => setTab('leaderboard')}>
          <span>
            <Icon name="chart-line" />
          </span>
          <strong>排行榜</strong>
          <small>热门歌曲榜单</small>
          <Icon name="chevron-right" />
        </button>
      </nav>
      <section className="react-toolbar-card t-bg-panel">
        <div className="react-toolbar-field">
          <span>分类</span>
          <SelectMenu
            label="分类"
            value={category}
            options={[{ value: '', label: '全部' }, ...categories.map(item => ({ value: item.id, label: item.name }))]}
            onChange={value => {
              setCategory(value)
              setPage(1)
            }}
          />
        </div>
      </section>
      <section className="react-content-card t-bg-panel">
        {loading ? (
          <Loading />
        ) : error ? (
          <p className="react-error" role="alert">
            {error}
          </p>
        ) : songs.length ? (
          <div className="react-playlist-grid">
            {songs.map((item, index) => {
              const id = listItemId(item, index)
              const name = String(item.name ?? item.title ?? item.dissname ?? '未命名歌单')
              const sourceName = String(item.source || source)
              return (
                <article className="react-playlist-card" key={`${sourceName}:${id}:${index}`}>
                  <button
                    type="button"
                    onClick={() =>
                      setDetail({
                        page: 'songlist-detail',
                        kind: 'playlist',
                        id,
                        source: sourceName,
                        name,
                        image: listItemImage(item),
                      })
                    }
                  >
                    <SafeImage src={listItemImage(item)} width="180" height="180" loading="lazy" alt={`${name}封面`} />
                    <strong>{name}</strong>
                    <small>
                      {String(item.creator ?? item.author ?? '平台歌单')} ·{' '}
                      {String(item.songCount ?? item.trackCount ?? item.total ?? '歌曲')}
                    </small>
                  </button>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="react-empty">
            <Icon name="list" />
            <p>暂无歌单内容</p>
          </div>
        )}
        <div className="react-pagination react-pagination-bottom">
          <button
            type="button"
            aria-label="上一页"
            disabled={page <= 1 || loading}
            onClick={() => setPage(value => value - 1)}
          >
            <Icon name="chevron-left" />
          </button>
          <span>第 {page} 页</span>
          <button
            type="button"
            aria-label="下一页"
            disabled={loading || songs.length < 20}
            onClick={() => setPage(value => value + 1)}
          >
            <Icon name="chevron-right" />
          </button>
        </div>
      </section>
    </ViewFrame>
  )
}

export function SongListView({ detail = null }: { detail?: PlayerDetail | null } = {}) {
  return detail?.kind === 'playlist' ? (
    <PlaylistDetailView key={`${detail.source}:${detail.id}`} detail={detail} />
  ) : (
    <SongListGrid />
  )
}
