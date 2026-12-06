import { randomUUID } from 'node:crypto'
import { indexManager, type CacheFolderFilter } from './cacheIndex'

const SNAPSHOT_TTL_MS = 10 * 60 * 1000
const MAX_SNAPSHOTS = 256
const PAGE_SIZE = 100

type LocalQueueFilter = {
  folder: CacheFolderFilter
  query: string
  sort: string
}

type LocalQueueSnapshot = {
  token: string
  username: string
  filter: LocalQueueFilter
  revision: number
  total: number
  expiresAt: number
}

const snapshots = new Map<string, LocalQueueSnapshot>()

const removeExpiredSnapshots = () => {
  const now = Date.now()
  for (const [token, snapshot] of snapshots) {
    if (snapshot.expiresAt <= now) snapshots.delete(token)
  }
  while (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value
    if (!oldest) break
    snapshots.delete(oldest)
  }
}

export const createLocalPlaybackQueueSnapshot = (input: {
  username: string
  folder: CacheFolderFilter
  query: string
  sort: string
  revision: number
}) => {
  removeExpiredSnapshots()
  const page = indexManager.getPage([input.username], {
    folder: input.folder,
    page: 0,
    pageSize: PAGE_SIZE,
    query: input.query,
    sort: input.sort,
  })
  if (page.revision !== input.revision) {
    return { ok: false as const, revision: page.revision }
  }
  const token = randomUUID()
  snapshots.set(token, {
    token,
    username: input.username,
    filter: { folder: input.folder, query: input.query, sort: input.sort },
    revision: page.revision,
    total: page.filtered,
    expiresAt: Date.now() + SNAPSHOT_TTL_MS,
  })
  return {
    ok: true as const,
    data: {
      token,
      total: page.filtered,
      pageSize: PAGE_SIZE,
      revision: page.revision,
      expiresAt: Date.now() + SNAPSHOT_TTL_MS,
    },
  }
}

export const getLocalPlaybackQueuePage = (input: { token: string; username: string; page: number }) => {
  removeExpiredSnapshots()
  const snapshot = snapshots.get(input.token)
  if (!snapshot || snapshot.username !== input.username) return { ok: false as const, reason: 'expired' as const }
  const page = indexManager.getPage([snapshot.username], {
    folder: snapshot.filter.folder,
    page: input.page,
    pageSize: PAGE_SIZE,
    query: snapshot.filter.query,
    sort: snapshot.filter.sort,
  })
  if (page.revision !== snapshot.revision) {
    snapshots.delete(input.token)
    return { ok: false as const, reason: 'stale' as const }
  }
  return {
    ok: true as const,
    data: {
      data: page.data,
      page: page.page,
      pageSize: page.pageSize,
      total: snapshot.total,
      revision: snapshot.revision,
    },
  }
}
