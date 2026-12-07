import type { CacheItem } from './api'
import { songAlbum, songArtist, songImage, songSizeValue, type Song } from './types'

export function localCacheItemKey(item: CacheItem, fallbackUsername?: string | null): string {
  return `${String(item.rawUsername || fallbackUsername || '_open')}:${String(item.location || '')}:${String(item.folder)}:${String(item.filename)}`
}

export function localCacheFileUrl(item: CacheItem, fallbackUsername?: string | null): string {
  const params = new URLSearchParams({ folder: String(item.folder || 'cache') })
  if (item.location === 'data' || item.location === 'root') params.set('location', item.location)
  const username = String(item.rawUsername || item.username || fallbackUsername || '_open').trim()
  const encodedFilename = encodeURIComponent(String(item.filename))
  const isPublic = username === '_open' || username === 'open' || username === 'default'
  const target = isPublic ? encodedFilename : `${encodeURIComponent(username)}/${encodedFilename}`
  return `/api/music/cache/file/${target}?${params.toString()}`
}

export function localCacheCoverUrl(item: CacheItem, fallbackUsername?: string | null): string | undefined {
  if (item.coverType !== 'embedded' && item.coverType !== 'cached') return undefined
  const params = new URLSearchParams({
    filename: String(item.filename),
    folder: String(item.folder || 'cache'),
  })
  const username = String(item.rawUsername || item.username || fallbackUsername || '_open').trim()
  if (username) params.set('user', username)
  if (item.location === 'data' || item.location === 'root') params.set('location', item.location)
  return `/api/music/cache/cover?${params.toString()}`
}

export function localCacheSong(item: CacheItem, fallbackUsername?: string | null): Song {
  const metadata = item.songInfo ?? {}
  const image = [
    localCacheCoverUrl(item, fallbackUsername),
    item.img,
    songImage(metadata),
    metadata.img,
    metadata.pic,
    metadata.picUrl,
  ].find((value): value is string => typeof value === 'string' && Boolean(value.trim()))
  return {
    ...metadata,
    id: item.id ?? metadata.id,
    songmid: item.songmid ?? metadata.songmid ?? metadata.id,
    name: item.name || metadata.name,
    singer: item.singer || songArtist(metadata),
    albumName: item.albumName || songAlbum(metadata),
    source: item.source || metadata.source,
    img: image,
    size: item.size ?? songSizeValue(metadata),
    quality: item.quality || metadata.quality,
    url: localCacheFileUrl(item, fallbackUsername),
    cacheItem: item,
  }
}
