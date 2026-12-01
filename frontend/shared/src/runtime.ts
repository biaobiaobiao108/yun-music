export type RuntimeConfig = Record<string, unknown> & {
  'player.enableAuth'?: boolean
  'player.path'?: string
  'admin.path'?: string
  buildHash?: string
}

declare global {
  interface Window {
    CONFIG?: RuntimeConfig
  }
}

export function runtimeConfig(): RuntimeConfig {
  return window.CONFIG ?? {}
}

export function assetUrl(path: string): string {
  if (/^(?:https?:|data:|blob:|\/)/i.test(path)) return path
  const base = document.querySelector('base')?.href
  return new URL(path, base || window.location.href).toString()
}

export function safeImageUrl(value: unknown, fallback = '/music/assets/yun-yin.png'): string {
  const source = (() => {
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>
      for (const key of ['url', 'src', 'picUrl', 'img', 'cover', 'picture', 'avatar']) {
        const candidate = record[key]
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
      }
    }
    return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
  })()
  if (!source) return fallback
  if ((source.startsWith('/') && !source.startsWith('//')) || source.startsWith('./')) return source
  if (/^(?:blob:|data:image\/)/i.test(source)) return source
  try {
    const base = typeof window === 'undefined' ? 'http://localhost/' : window.location.href
    const parsed = new URL(source, base)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const neteaseArtwork = parsed.hostname === 'music.126.net' || parsed.hostname.endsWith('.music.126.net')
      const securePage = typeof window !== 'undefined' && window.location.protocol === 'https:'
      // NetEase returns legacy HTTP artwork URLs even though the CDN also serves them over HTTPS.
      if (parsed.protocol === 'http:' && (neteaseArtwork || securePage)) {
        parsed.protocol = 'https:'
      }
      return parsed.href
    }
  } catch {
    // Invalid remote image URLs use the local placeholder below.
  }
  return fallback
}

/**
 * Format a track/position duration as `mm:ss`.
 *
 * Sources disagree on the unit (some send seconds, some milliseconds), so the
 * default `auto` mode only treats a value as milliseconds when it cannot be a
 * plausible number of seconds (> 24h). The old `> 1000` threshold turned every
 * 16:41–49:59 track into `00:01`–`00:02`.
 */
export function formatDuration(value: unknown, unit: 'auto' | 'seconds' | 'milliseconds' = 'auto'): string {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric < 0) return '00:00'
  const totalSeconds =
    unit === 'milliseconds'
      ? Math.floor(numeric / 1000)
      : unit === 'seconds'
        ? Math.floor(numeric)
        : Math.floor(numeric > 86_400 ? numeric / 1000 : numeric)
  return `${Math.floor(totalSeconds / 60)
    .toString()
    .padStart(2, '0')}:${(totalSeconds % 60).toString().padStart(2, '0')}`
}

export function formatBytes(value: unknown): string {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`
}

/**
 * Normalize byte counts coming from cache indexes and source-shaped metadata.
 * The API historically returned both numbers and labels such as `52 MB`.
 */
export function parseByteSize(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim().replaceAll(',', '')
  if (!text) return undefined
  const plain = Number(text)
  if (Number.isFinite(plain) && plain > 0) return plain
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(B|K|KB|KIB|M|MB|MIB|G|GB|GIB|T|TB|TIB)$/i)
  if (!match) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = match[2].toUpperCase()
  const exponent = unit.endsWith('IB')
    ? ({ B: 0, KIB: 1, MIB: 2, GIB: 3, TIB: 4 }[unit as 'B' | 'KIB' | 'MIB' | 'GIB' | 'TIB'] ?? 0)
    : ({ B: 0, K: 1, KB: 1, M: 2, MB: 2, G: 3, GB: 3, T: 4, TB: 4 }[
        unit as 'B' | 'K' | 'KB' | 'M' | 'MB' | 'G' | 'GB' | 'T' | 'TB'
      ] ?? 0)
  return amount * 1024 ** exponent
}

export function parseDate(value: unknown): Date | null {
  if (value == null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    const ms = value < 1e11 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date
  }
  const str = String(value).trim()
  if (!str) return null
  if (/^\d+$/.test(str)) {
    const num = Number(str)
    if (Number.isFinite(num)) {
      const ms = num < 1e11 ? num * 1000 : num
      const date = new Date(ms)
      if (!Number.isNaN(date.getTime())) return date
    }
  }
  let date = new Date(str)
  if (!Number.isNaN(date.getTime())) return date
  if (str.includes(' ') && !str.includes('T')) {
    date = new Date(str.replace(' ', 'T'))
    if (!Number.isNaN(date.getTime())) return date
  }
  date = new Date(str.replace(/-/g, '/'))
  if (!Number.isNaN(date.getTime())) return date
  return null
}

export function formatDate(value: unknown): string {
  const date = parseDate(value)
  return !date ? '—' : date.toLocaleString('zh-CN', { hour12: false })
}
