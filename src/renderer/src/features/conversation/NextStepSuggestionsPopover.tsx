import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { useOverlay } from '@renderer/ui/overlay'
import { NextStepRecommendationRow } from './NextStepRecommendations'
import type { NextStepRecommendation } from './next-step-recommendations'
import type { NextStepRecommendationSnapshot } from './next-step-store'
import './next-step-recommendations.css'

const GAP = 8
const MARGIN = 10

interface PopoverPosition {
  left: number
  top: number
  placement: 'up' | 'down'
}

export function NextStepSuggestionsPopover({
  open,
  anchor,
  snapshot,
  disabled = false,
  onClose,
  onRegenerate,
  onSend,
  onEdit
}: {
  open: boolean
  anchor: HTMLElement | null
  snapshot: NextStepRecommendationSnapshot
  disabled?: boolean
  onClose: () => void
  onRegenerate: () => void
  onSend: (item: NextStepRecommendation) => void
  onEdit: (item: NextStepRecommendation) => void
}): JSX.Element | null {
  const motion = useMotionPresence(open)
  const panelRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  triggerRef.current = anchor
  const displaySnapshot = useMotionValue(open ? snapshot : null)
  const displayAnchor = useMotionValue(open ? anchor : null)
  const [pos, setPos] = useState<PopoverPosition | null>(null)

  const overlay = useOverlay({
    open,
    present: motion.present,
    panelRef,
    triggerRef,
    restoreFocus: true,
    onClose
  })

  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setPos(null)
  }

  const reposition = useCallback((): void => {
    const target = displayAnchor
    const panel = panelRef.current
    if (!target || !target.isConnected || target.closest('[hidden]') || !target.getClientRects().length) {
      if (open) onClose()
      return
    }
    if (!panel) return

    const rect = target.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const panelRect = panel.getBoundingClientRect()

    const belowTop = rect.bottom + GAP
    const aboveBottom = rect.top - GAP
    const belowSpace = vh - MARGIN - belowTop
    const aboveSpace = aboveBottom - MARGIN

    let placement: 'up' | 'down' = 'down'
    if (panelRect.height > belowSpace && aboveSpace > belowSpace) {
      placement = 'up'
    }

    let top = placement === 'down' ? belowTop : aboveBottom - panelRect.height
    top = Math.max(MARGIN, Math.min(top, vh - panelRect.height - MARGIN))
    if (panelRect.height + MARGIN * 2 > vh) top = MARGIN

    let left = rect.right - panelRect.width
    left = Math.max(MARGIN, Math.min(left, vw - panelRect.width - MARGIN))

    setPos(previous => (
      previous && previous.left === left && previous.top === top && previous.placement === placement
        ? previous
        : { left, top, placement }
    ))
  }, [displayAnchor, onClose, open])

  useLayoutEffect(() => {
    if (!open) return
    reposition()
    const panel = panelRef.current
    if (!panel) return
    const observer = new ResizeObserver(() => reposition())
    observer.observe(panel)
    if (displayAnchor) observer.observe(displayAnchor)
    return () => observer.disconnect()
  }, [open, displayAnchor, reposition])

  useEffect(() => {
    if (!open) return
    const onReflow = (): void => reposition()
    const onScroll = (event: Event): void => {
      const target = event.target
      if (displayAnchor && (target === document || (target instanceof Element && target !== displayAnchor && target.contains(displayAnchor)))) {
        reposition()
      }
    }
    window.addEventListener('resize', onReflow)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', onReflow)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [open, displayAnchor, reposition])

  if (!motion.present || !displaySnapshot) return null

  const isLoading = displaySnapshot.phase === 'pending' || displaySnapshot.phase === 'idle'
  const isError = displaySnapshot.phase === 'error'
  const isReady = displaySnapshot.phase === 'ready' && displaySnapshot.items.length > 0

  return createPortal(
    <div
      ref={panelRef}
      {...motion.motionProps}
      {...overlay.layerProps}
      data-motion-axis="y"
      data-next-step-popover="true"
      data-next-step-phase={displaySnapshot.phase}
      className={`popover__panel next-step-popover popover__panel--${pos?.placement ?? 'down'}${pos ? ' is-positioned' : ''}`}
      role="dialog"
      aria-label="AI 建议"
      style={{
        zIndex: overlay.zIndex,
        left: pos?.left ?? 0,
        top: pos?.top ?? 0
      }}
    >
      <div className="next-step-popover__header">
        <span className="next-step-popover__title">
          <Icon name="sparkles" size={13} />
          <span>AI 建议</span>
        </span>
        <div className="next-step-popover__header-actions">
          <button
            type="button"
            className="next-step-popover__icon-btn"
            disabled={isLoading}
            title="重新生成"
            aria-label="重新生成 AI 建议"
            data-next-step-popover-refresh="true"
            onClick={onRegenerate}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            type="button"
            className="next-step-popover__icon-btn"
            title="关闭"
            aria-label="关闭 AI 建议"
            onClick={onClose}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      </div>

      <div className="next-step-popover__body">
        {isLoading ? (
          <div className="next-step-popover__status" role="status" aria-live="polite" data-next-step-popover-loading="true">
            <span className="next-step-status__shimmer">正在生成建议…</span>
          </div>
        ) : isReady ? (
          <div className="next-step-popover__list" role="list">
            {displaySnapshot.items.map((item, index) => (
              <NextStepRecommendationRow
                key={item.id}
                item={item}
                index={index}
                disabled={disabled}
                hoverSideAnchor=".next-step-popover"
                onSend={(selected) => {
                  onSend(selected)
                  onClose()
                }}
                onEdit={(selected) => {
                  onEdit(selected)
                  onClose()
                }}
              />
            ))}
          </div>
        ) : (
          <div className={`next-step-popover__status${isError ? ' next-step-popover__status--error' : ''}`} role="status">
            <span className="next-step-status__text">
              {displaySnapshot.notice || (isError ? 'AI 建议生成失败' : '暂未生成合适建议，可重新生成')}
            </span>
            <button
              type="button"
              className="next-step-status__retry"
              onClick={onRegenerate}
            >
              <span>{isError ? '重试' : '重新生成'}</span>
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}
