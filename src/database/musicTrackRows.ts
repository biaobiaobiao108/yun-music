const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const textOrNull = (value: unknown): string | null => {
  if (value === undefined || value === null) return null
  return String(value)
}

export type TrackRowValues = {
  track_id: string
  id_present: number
  source: string
  song_id: string
  name: string
  singer: string
  interval: string | null
  interval_present: number
  album_name: string | null
  album_id: string | null
  album_mid: string | null
  pic_url: string | null
  img: string | null
  source_name: string | null
  platform: string | null
  songmid: string | null
  hash: string | null
  file_path: string | null
  ext: string | null
  str_media_mid: string | null
  meta_present: number
  meta_song_id: string | null
  meta_album_name: string | null
  meta_album_id: string | null
  meta_album_mid: string | null
  meta_pic_url: string | null
  meta_file_path: string | null
  meta_ext: string | null
  meta_str_media_mid: string | null
  meta_id: string | null
  extra: string
}

export const TRACK_COLUMNS = [
  'track_id',
  'id_present',
  'source',
  'song_id',
  'name',
  'singer',
  'interval',
  'interval_present',
  'album_name',
  'album_id',
  'album_mid',
  'pic_url',
  'img',
  'source_name',
  'platform',
  'songmid',
  'hash',
  'file_path',
  'ext',
  'str_media_mid',
  'meta_present',
  'meta_song_id',
  'meta_album_name',
  'meta_album_id',
  'meta_album_mid',
  'meta_pic_url',
  'meta_file_path',
  'meta_ext',
  'meta_str_media_mid',
  'meta_id',
  'extra',
] as const satisfies readonly (keyof TrackRowValues)[]

export const TRACK_COLUMN_SQL = `
  track_id TEXT NOT NULL,
  id_present INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  song_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  singer TEXT NOT NULL DEFAULT '',
  interval TEXT,
  interval_present INTEGER NOT NULL DEFAULT 0,
  album_name TEXT,
  album_id TEXT,
  album_mid TEXT,
  pic_url TEXT,
  img TEXT,
  source_name TEXT,
  platform TEXT,
  songmid TEXT,
  hash TEXT,
  file_path TEXT,
  ext TEXT,
  str_media_mid TEXT,
  meta_present INTEGER NOT NULL DEFAULT 0,
  meta_song_id TEXT,
  meta_album_name TEXT,
  meta_album_id TEXT,
  meta_album_mid TEXT,
  meta_pic_url TEXT,
  meta_file_path TEXT,
  meta_ext TEXT,
  meta_str_media_mid TEXT,
  meta_id TEXT,
  extra TEXT NOT NULL DEFAULT '{}'
`

const TOP_LEVEL_KEYS = new Set([
  'id',
  'name',
  'singer',
  'source',
  'interval',
  'albumName',
  'albumId',
  'albumMid',
  'picUrl',
  'img',
  'sourceName',
  'platform',
  'songmid',
  'hash',
  'filePath',
  'ext',
  'strMediaMid',
  'meta',
])

const META_KEYS = new Set([
  'songId',
  'albumName',
  'albumId',
  'albumMid',
  'picUrl',
  'filePath',
  'ext',
  'strMediaMid',
  'id',
])

/** Only source-specific fields belong here; core song fields must stay columnar. */
const buildExtra = (record: Record<string, unknown>, meta: Record<string, unknown>): string => {
  const extraTop: Record<string, unknown> = { ...record }
  for (const key of TOP_LEVEL_KEYS) delete extraTop[key]
  const extraMeta: Record<string, unknown> = { ...meta }
  for (const key of META_KEYS) delete extraMeta[key]
  if (Object.keys(extraMeta).length > 0) extraTop.meta = extraMeta
  return JSON.stringify(extraTop)
}

export const musicInfoId = (item: unknown): string => {
  const record = isRecord(item) ? item : {}
  const meta = isRecord(record.meta) ? record.meta : {}
  return String(record.id ?? record.songmid ?? record.hash ?? meta.songId ?? meta.songmid ?? '').trim()
}

export const encodeTrack = (value: unknown): TrackRowValues => {
  const record = isRecord(value) ? value : {}
  const meta = isRecord(record.meta) ? record.meta : {}

  return {
    track_id: musicInfoId(record),
    id_present:
      record.id !== undefined ||
      record.songmid !== undefined ||
      record.hash !== undefined ||
      meta.songId !== undefined ||
      meta.songmid !== undefined
        ? 1
        : 0,
    source: textOrNull(record.source) ?? '',
    song_id: String(record.id ?? meta.songId ?? ''),
    name: String(record.name ?? ''),
    singer: String(record.singer ?? ''),
    interval: textOrNull(record.interval),
    interval_present: Object.hasOwn(record, 'interval') ? 1 : 0,
    album_name: textOrNull(record.albumName),
    album_id: textOrNull(record.albumId),
    album_mid: textOrNull(record.albumMid),
    pic_url: textOrNull(record.picUrl),
    img: textOrNull(record.img),
    source_name: textOrNull(record.sourceName),
    platform: textOrNull(record.platform),
    songmid: textOrNull(record.songmid),
    hash: textOrNull(record.hash),
    file_path: textOrNull(record.filePath),
    ext: textOrNull(record.ext),
    str_media_mid: textOrNull(record.strMediaMid),
    meta_present: isRecord(record.meta) ? 1 : 0,
    meta_song_id: textOrNull(meta.songId),
    meta_album_name: textOrNull(meta.albumName),
    meta_album_id: textOrNull(meta.albumId),
    meta_album_mid: textOrNull(meta.albumMid),
    meta_pic_url: textOrNull(meta.picUrl),
    meta_file_path: textOrNull(meta.filePath),
    meta_ext: textOrNull(meta.ext),
    meta_str_media_mid: textOrNull(meta.strMediaMid),
    meta_id: textOrNull(meta.id),
    extra: buildExtra(record, meta),
  }
}

export const trackColumnValues = (row: TrackRowValues): (string | number | null)[] =>
  TRACK_COLUMNS.map(column => row[column])

export const trackInsertSql = (table: string, extraColumns: readonly string[]): string =>
  `INSERT INTO ${table} (${[...extraColumns, ...TRACK_COLUMNS].join(', ')}) VALUES (${[
    ...extraColumns.map(() => '?'),
    ...TRACK_COLUMNS.map(() => '?'),
  ].join(', ')})`

export const trackUpsertSql = (
  table: string,
  keyColumns: readonly string[],
  extraColumns: readonly string[],
  updateExtraColumns: readonly string[] = [],
): string => {
  const columns = [...extraColumns, ...TRACK_COLUMNS]
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT(${keyColumns.join(', ')}) DO UPDATE SET
      ${[...TRACK_COLUMNS, ...updateExtraColumns].map(column => `${column} = excluded.${column}`).join(', ')}`
}

export const decodeTrack = (row: Record<string, unknown>): LX.Music.MusicInfo => {
  let extra: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(String(row.extra ?? '{}'))
    if (isRecord(parsed)) extra = parsed
  } catch {
    // A malformed extension payload must not hide the relational track fields.
  }
  const extraMeta = isRecord(extra.meta) ? extra.meta : {}
  const { meta: _meta, ...extraTop } = extra
  const track: Record<string, unknown> = { ...extraTop }
  if (Number(row.id_present) === 1) track.id = String(row.song_id ?? '')
  if (row.name !== null && row.name !== undefined && String(row.name) !== '') track.name = String(row.name)
  if (row.singer !== null && row.singer !== undefined && String(row.singer) !== '') track.singer = String(row.singer)
  if (row.source !== null && row.source !== undefined && String(row.source) !== '') track.source = String(row.source)
  if (Number(row.interval_present) === 1) track.interval = row.interval === null ? null : String(row.interval)
  for (const [column, key] of [
    ['album_name', 'albumName'],
    ['album_id', 'albumId'],
    ['album_mid', 'albumMid'],
    ['pic_url', 'picUrl'],
    ['img', 'img'],
    ['source_name', 'sourceName'],
    ['platform', 'platform'],
    ['songmid', 'songmid'],
    ['hash', 'hash'],
    ['file_path', 'filePath'],
    ['ext', 'ext'],
    ['str_media_mid', 'strMediaMid'],
  ] as const) {
    const value = row[column]
    if (value !== null && value !== undefined) track[key] = String(value)
  }

  const meta: Record<string, unknown> = { ...extraMeta }
  if (Number(row.meta_present) === 1) {
    const metaSongId = row.meta_song_id ?? row.song_id
    if (metaSongId !== null && metaSongId !== undefined) meta.songId = String(metaSongId)
    const metaAlbumName = row.meta_album_name ?? row.album_name
    if (metaAlbumName !== null && metaAlbumName !== undefined) meta.albumName = String(metaAlbumName)
    for (const [column, key] of [
      ['meta_album_id', 'albumId'],
      ['meta_album_mid', 'albumMid'],
      ['meta_pic_url', 'picUrl'],
      ['meta_file_path', 'filePath'],
      ['meta_ext', 'ext'],
      ['meta_str_media_mid', 'strMediaMid'],
      ['meta_id', 'id'],
    ] as const) {
      const value = row[column]
      if (value !== null && value !== undefined) meta[key] = String(value)
    }
  }
  if (Number(row.meta_present) === 1 || Object.keys(meta).length > 0) track.meta = meta

  return track as unknown as LX.Music.MusicInfo
}
