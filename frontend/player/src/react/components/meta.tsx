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

export function Time({ value }: { value: number }) {
  return <span>{formatDuration(value, 'seconds')}</span>
}
