import { formatDuration } from '../../../../shared/src/runtime'
import { Icon } from './controls'

export function Loading({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="react-loading" role="status">
      <Icon name="spinner" />
      <span>{label}</span>
    </div>
  )
}

/** Layout-matched placeholder rows for song lists; keeps row height stable. */
export function SongListSkeleton({ rows = 6, label = '加载中…' }: { rows?: number; label?: string }) {
  return (
    <div className="react-skeleton-list" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <div className="react-skeleton-row" key={index} aria-hidden="true">
          <span className="react-skeleton-cover" />
          <span className="react-skeleton-lines">
            <span className="react-skeleton-line is-title" />
            <span className="react-skeleton-line is-sub" />
          </span>
          <span className="react-skeleton-line is-album" />
          <span className="react-skeleton-line is-duration" />
        </div>
      ))}
    </div>
  )
}

export function Time({ value }: { value: number }) {
  return <span>{formatDuration(value, 'seconds')}</span>
}
