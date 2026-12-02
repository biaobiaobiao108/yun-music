import { safeImageUrl } from '../../../../shared/src/runtime'
import { songImage, type Song } from '../types'

export const LOCAL_MUSIC_PAGE_SIZE = 100
export const LEADERBOARD_PAGE_SIZE = 100

export function extractSongs(payload: unknown): Song[] {
  if (Array.isArray(payload)) return payload as Song[]
  if (!payload || typeof payload !== 'object') return []
  const record = payload as Record<string, unknown>
  for (const key of ['list', 'songs', 'data', 'result']) if (Array.isArray(record[key])) return record[key] as Song[]
  return []
}

export function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export type LeaderboardBoard = { id: string; name: string; image: string }

export function leaderboardBoardMeta(board: unknown, index: number): LeaderboardBoard {
  const record = recordOf(board)
  const id = String(record.bangid ?? record.id ?? record.value ?? index)
  return {
    id,
    name: String(record.name ?? record.title ?? id),
    image: safeImageUrl(record.img ?? record.coverImgUrl ?? record.picUrl, ''),
  }
}

export type LeaderboardPage = { songs: Song[]; total: number; limit: number; page: number }

export function extractLeaderboardPage(payload: unknown, fallbackPage = 1): LeaderboardPage {
  const record = recordOf(payload)
  const songs = extractSongs(payload)
  const pageValue = Number(record.page)
  const limitValue = Number(record.limit)
  const totalValue = Number(record.total ?? record.totalCount ?? record.count)
  const page = Number.isFinite(pageValue) && pageValue > 0 ? pageValue : fallbackPage
  const limit = Number.isFinite(limitValue) && limitValue > 0 ? limitValue : LEADERBOARD_PAGE_SIZE
  const total = Number.isFinite(totalValue) && totalValue >= 0 ? totalValue : songs.length
  return { songs, total, limit, page }
}

export function extractListItems(payload: unknown): Song[] {
  if (Array.isArray(payload)) return payload as Song[]
  if (!payload || typeof payload !== 'object') return []
  const record = payload as Record<string, unknown>
  for (const key of ['list', 'playlists', 'data', 'result'])
    if (Array.isArray(record[key])) return record[key] as Song[]
  return []
}

export function listItemId(item: Song, index: number): string {
  return String(item.id ?? item.listId ?? item.dissid ?? item.uid ?? item.songmid ?? index)
}

export function listItemImage(item: Song, fallback?: unknown): string {
  const candidate = songImage(item)
  const resolved = safeImageUrl(candidate, '')
  return resolved || safeImageUrl(fallback)
}
