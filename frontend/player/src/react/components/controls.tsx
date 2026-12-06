import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { safeImageUrl } from '../../../../shared/src/runtime'

export function Icon({ name }: { name: string }) {
  return <i className={`fas fa-${name}`} aria-hidden="true" />
}

export function SongEqualizer({
  size = 'md',
  paused = false,
  className = '',
}: {
  size?: 'xs' | 'sm' | 'md'
  paused?: boolean
  className?: string
}) {
  return (
    <span
      className={`react-song-equalizer react-song-equalizer--${size} ${paused ? 'is-paused' : ''} ${className}`}
      aria-hidden="true"
    >
      <span />
      <span />
      <span />
      <span />
    </span>
  )
}

export function Button({
  children,
  variant = 'secondary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' }) {
  return (
    <button type="button" className={`react-player-button react-player-button-${variant} ${className}`} {...props}>
      {children}
    </button>
  )
}

export function SelectionDock({
  count,
  allSelected,
  canSelectAll,
  busy = false,
  onToggleAll,
  onClose,
  children,
  label = '已选歌曲操作',
  selectAllLabel = '全选',
}: {
  count: number
  allSelected: boolean
  canSelectAll: boolean
  busy?: boolean
  onToggleAll: () => void
  onClose: () => void
  children?: ReactNode
  label?: string
  selectAllLabel?: string
}) {
  return (
    <div className="react-selection-dock" role="toolbar" aria-label={label}>
      <span className="react-selection-count" aria-live="polite">
        <span>已选</span>
        <strong>{count}</strong>
        <span>首</span>
      </span>
      <span className="react-selection-divider" aria-hidden="true" />
      <button type="button" className="react-selection-action" onClick={onToggleAll} disabled={!canSelectAll || busy}>
        <Icon name={allSelected ? 'xmark' : 'check'} />
        <span>{allSelected ? '取消全选' : selectAllLabel}</span>
      </button>
      {children}
      <button type="button" className="react-selection-close" aria-label="退出多选" onClick={onClose} disabled={busy}>
        <Icon name="xmark" />
      </button>
    </div>
  )
}

export type SelectOption = { value: string; label: string; disabled?: boolean }

const firstEnabledOption = (options: SelectOption[]): number => options.findIndex(option => !option.disabled)
const lastEnabledOption = (options: SelectOption[]): number => {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index
  }
  return -1
}

/** A small semantic listbox used instead of browser-dependent native selects. */
export function SelectMenu({
  value,
  options,
  onChange,
  label,
  disabled = false,
  className = '',
  placeholder = '请选择',
}: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  label?: string
  disabled?: boolean
  className?: string
  placeholder?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxId = useId()
  const [open, setOpen] = useState(false)
  const selectedIndex = Math.max(
    0,
    options.findIndex(option => option.value === value),
  )
  const initialHighlighted =
    options[selectedIndex] && !options[selectedIndex].disabled ? selectedIndex : firstEnabledOption(options)
  const [highlighted, setHighlighted] = useState(initialHighlighted)
  const selected = options[selectedIndex]

  useEffect(() => {
    if (!open) {
      setHighlighted(initialHighlighted)
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      window.requestAnimationFrame(() => triggerRef.current?.focus())
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onEscape)
    }
  }, [initialHighlighted, open])

  useEffect(() => {
    if (!open) return
    document.getElementById(`${listboxId}-${highlighted}`)?.scrollIntoView({ block: 'nearest' })
  }, [highlighted, listboxId, open])

  const move = (direction: 1 | -1) => {
    if (!options.length || highlighted < 0) {
      setHighlighted(direction > 0 ? firstEnabledOption(options) : lastEnabledOption(options))
      return
    }
    let next = highlighted
    for (let count = 0; count < options.length; count += 1) {
      next = (next + direction + options.length) % options.length
      if (!options[next]?.disabled) {
        setHighlighted(next)
        return
      }
    }
  }

  const choose = (option: SelectOption) => {
    if (option.disabled) return
    onChange(option.value)
    setOpen(false)
    window.requestAnimationFrame(() => triggerRef.current?.focus())
  }

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      setOpen(true)
      move(1)
      return
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      setOpen(true)
      move(-1)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setOpen(true)
      setHighlighted(firstEnabledOption(options))
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setOpen(true)
      setHighlighted(lastEnabledOption(options))
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      const option = options[highlighted]
      if (option && !option.disabled) choose(option)
      return
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      setOpen(false)
      return
    }
  }

  return (
    <div ref={rootRef} className={`react-select-menu ${open ? 'is-open' : ''} ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        className="react-select-menu-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={open && highlighted >= 0 ? `${listboxId}-${highlighted}` : undefined}
        aria-autocomplete="none"
        disabled={disabled}
        onClick={() => setOpen(current => !current)}
        onKeyDown={onTriggerKeyDown}
      >
        <span>{selected?.label ?? placeholder}</span>
        <Icon name="chevron-down" />
      </button>
      {open && (
        <div id={listboxId} className="react-select-menu-list" role="listbox" aria-label={label}>
          {options.map((option, index) => (
            <button
              id={`${listboxId}-${index}`}
              key={`${option.value}-${index}`}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`react-select-menu-option ${option.value === value ? 'is-selected' : ''} ${index === highlighted ? 'is-highlighted' : ''}`}
              disabled={option.disabled}
              onMouseEnter={() => setHighlighted(index)}
              onClick={() => choose(option)}
            >
              <span>{option.label}</span>
              {option.value === value && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

type SafeImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & { src?: unknown; fallback?: string }

export function SafeImage({ src, fallback = '/music/assets/yun-yin.png', onError, ...props }: SafeImageProps) {
  const fallbackUrl = safeImageUrl(fallback)
  const imageSrc = safeImageUrl(src, fallback)
  return (
    <img
      {...props}
      key={`${imageSrc}\u0000${fallbackUrl}`}
      decoding={props.decoding ?? 'async'}
      src={imageSrc}
      onError={event => {
        onError?.(event)
        const target = event.currentTarget
        if (target.dataset.fallbackApplied === 'true') return
        target.dataset.fallbackApplied = 'true'
        target.src = fallbackUrl
      }}
    />
  )
}
