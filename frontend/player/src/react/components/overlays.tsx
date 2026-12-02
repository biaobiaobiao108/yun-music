import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { usePlayerUiStore } from '../store'
import { Button, Icon } from './controls'

export function Modal({
  open,
  title,
  onClose,
  children,
  className,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      dialog.showModal()
      const initialFocus =
        dialog.querySelector<HTMLElement>('[autofocus]:not(:disabled)') ??
        dialog.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)') ??
        dialog.querySelector<HTMLElement>('button:not(:disabled)')
      initialFocus?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
      const focusTarget = lastFocus.current
      const restoreFallback = () => {
        if (document.querySelector('dialog[open]')) return
        ;(document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
      }
      if (
        focusTarget?.isConnected &&
        focusTarget !== document.body &&
        !dialog.contains(focusTarget) &&
        !focusTarget.matches(':disabled')
      )
        focusTarget.focus()
      else window.requestAnimationFrame(restoreFallback)
      lastFocus.current = null
    }
  }, [open])
  useEffect(
    () => () => {
      const dialog = ref.current
      if (dialog?.open) dialog.close()
      const focusTarget = lastFocus.current
      const restoreFallback = () => {
        if (document.querySelector('dialog[open]')) return
        ;(document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
      }
      if (focusTarget?.isConnected && focusTarget !== document.body && !focusTarget.matches(':disabled'))
        focusTarget.focus()
      else window.requestAnimationFrame(restoreFallback)
      lastFocus.current = null
    },
    [],
  )
  return (
    <dialog
      ref={ref}
      className={`react-dialog${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onClick={event => {
        if (event.target === ref.current) onClose()
      }}
    >
      <div className="react-dialog-content">
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="react-icon-button" aria-label="关闭" onClick={onClose}>
            <Icon name="xmark" />
          </button>
        </header>
        <div className="react-dialog-body">{children}</div>
      </div>
    </dialog>
  )
}

let drawerFocusTarget: HTMLElement | null = null
let drawerFocusRestoreFrame: number | null = null

function cancelDrawerFocusRestore(): void {
  if (drawerFocusRestoreFrame === null) return
  window.cancelAnimationFrame(drawerFocusRestoreFrame)
  drawerFocusRestoreFrame = null
}

function scheduleDrawerFocusRestore(): void {
  cancelDrawerFocusRestore()
  drawerFocusRestoreFrame = window.requestAnimationFrame(() => {
    drawerFocusRestoreFrame = null
    const target = drawerFocusTarget
    if (target?.isConnected && !target.matches(':disabled')) target.focus()
    else (document.getElementById('admin-main') ?? document.getElementById('player-main-content'))?.focus()
    drawerFocusTarget = null
  })
}

export function Drawer({
  open,
  title,
  titleSuffix,
  onClose,
  children,
  labelledBy,
  className = '',
  headerActions,
}: {
  open: boolean
  title: string
  titleSuffix?: ReactNode
  onClose: () => void
  children: ReactNode
  labelledBy?: string
  className?: string
  headerActions?: ReactNode
}) {
  const drawerRef = useRef<HTMLElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useLayoutEffect(() => {
    if (!open) {
      if (drawerFocusTarget) scheduleDrawerFocusRestore()
      return undefined
    }

    cancelDrawerFocusRestore()
    if (!drawerFocusTarget || !drawerFocusTarget.isConnected || drawerFocusTarget.closest('.react-player-drawer')) {
      const activeElement = document.activeElement
      drawerFocusTarget =
        activeElement instanceof HTMLElement &&
        activeElement !== document.body &&
        !activeElement.closest('.react-player-drawer')
          ? activeElement
          : null
    }
    headingRef.current?.focus()

    {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onCloseRef.current()
          return
        }
        if (event.key !== 'Tab') return

        const drawer = drawerRef.current
        if (!drawer) return
        const focusable = Array.from(
          drawer.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter(element => !element.closest('[inert], [aria-hidden="true"]') && element.getClientRects().length > 0)
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (!first || !last) {
          event.preventDefault()
          drawer.focus()
        } else if (!focusable.includes(document.activeElement as HTMLElement)) {
          event.preventDefault()
          const target = event.shiftKey ? last : first
          target.focus()
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
      const onPointerDown = (event: PointerEvent) => {
        if (!drawerRef.current?.contains(event.target as Node)) {
          onCloseRef.current()
        }
      }
      window.addEventListener('keydown', onKeyDown, true)
      const timer = setTimeout(() => {
        window.addEventListener('pointerdown', onPointerDown)
      }, 0)
      return () => {
        clearTimeout(timer)
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('pointerdown', onPointerDown)
        scheduleDrawerFocusRestore()
      }
    }
  }, [open])

  return (
    <>
      {open && <div className="react-drawer-backdrop" onClick={onClose} aria-hidden="true" />}
      <aside
        ref={drawerRef}
        className={'react-player-drawer ' + className + (open ? ' is-open' : '')}
        role="dialog"
        aria-modal={open ? true : undefined}
        aria-hidden={!open}
        aria-labelledby={labelledBy}
        inert={!open ? true : undefined}
        tabIndex={-1}
      >
        <div className="react-drawer-header">
          <h2 ref={headingRef} id={labelledBy} tabIndex={-1}>
            {title}
            {titleSuffix}
          </h2>
          <div className="react-drawer-actions">
            {headerActions}
            <button type="button" className="react-icon-button" onClick={onClose} aria-label={'关闭' + title}>
              <Icon name="xmark" />
            </button>
          </div>
        </div>
        <div className="react-drawer-body">{children}</div>
      </aside>
    </>
  )
}

export function DrawerState({
  kind,
  title,
  description,
  icon = 'music',
  actionLabel,
  onAction,
}: {
  kind: 'loading' | 'empty' | 'error'
  title: string
  description?: string
  icon?: string
  actionLabel?: string
  onAction?: () => void
}) {
  const statusIcon = kind === 'loading' ? 'spinner' : kind === 'error' ? 'triangle-exclamation' : icon
  return (
    <div
      className={`react-drawer-state is-${kind}`}
      role={kind === 'loading' ? 'status' : kind === 'error' ? 'alert' : undefined}
      aria-live={kind === 'empty' ? undefined : 'polite'}
    >
      <span className="react-drawer-state-icon">
        <Icon name={statusIcon} />
      </span>
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {actionLabel && onAction && (
        <Button className="react-drawer-state-action" onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  )
}

export function ToastRegion() {
  const notice = usePlayerUiStore(state => state.notice)
  const clear = usePlayerUiStore(state => state.clearNotice)
  const [phase, setPhase] = useState<'entering' | 'visible' | 'leaving'>('entering')
  const noticeId = notice?.id
  const noticeDurationMs = notice?.durationMs ?? 0
  useEffect(() => {
    if (noticeId === undefined) return undefined
    setPhase('entering')
    const frame = window.requestAnimationFrame(() => setPhase('visible'))
    const leaveTimer = window.setTimeout(() => setPhase('leaving'), Math.max(0, noticeDurationMs - 120))
    const clearTimer = window.setTimeout(clear, noticeDurationMs)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(leaveTimer)
      window.clearTimeout(clearTimer)
    }
  }, [clear, noticeDurationMs, noticeId])
  if (!notice) return null
  const icon =
    notice.kind === 'success'
      ? 'circle-check'
      : notice.kind === 'warning'
        ? 'triangle-exclamation'
        : notice.kind === 'error'
          ? 'circle-xmark'
          : 'circle-info'
  return (
    <div className={`react-player-toast is-${phase}`} role="status" aria-live="polite">
      <Icon name={icon} />
      <span>{notice.message}</span>
    </div>
  )
}

/** Keep long entity introductions compact while leaving the complete text one click away. */
export function DescriptionDisclosure({ text }: { text: string }) {
  const value = text.trim()
  const paragraphRef = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [canExpand, setCanExpand] = useState(false)
  const likelyLong = value.length > 96 || value.split(/\r?\n/).length > 3

  useLayoutEffect(() => {
    const paragraph = paragraphRef.current
    if (!paragraph) return undefined
    const measure = () => setCanExpand(likelyLong || paragraph.scrollHeight > paragraph.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(paragraph)
    return () => observer.disconnect()
  }, [likelyLong, value])

  if (!value) return null
  return (
    <div className={`react-description-disclosure${expanded ? ' is-expanded' : ''}`}>
      <p ref={paragraphRef} className={expanded ? undefined : 'is-collapsed'}>
        {value}
      </p>
      {canExpand && (
        <button
          type="button"
          className="react-description-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}
        >
          {expanded ? '收起简介' : '展开简介'}
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
        </button>
      )}
    </div>
  )
}
