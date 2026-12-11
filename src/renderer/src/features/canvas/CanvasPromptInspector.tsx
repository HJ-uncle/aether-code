import { useEffect, useState, type JSX, type ReactNode, type Ref } from 'react'
import { Icon } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'

export interface ImageDetailRow {
  label: string
  value: ReactNode
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

export function canvasInspectorPosition(anchor: Box, width: number, height: number, rightInset = 0, videoControlScale?: number, wideImage = false): {
  left: number; top?: number; bottom?: number; width: number; maxHeight: number
} | undefined {
  const usableWidth = Math.max(0, width - Math.max(0, rightInset))
  if (anchor.x + anchor.width <= 0 || anchor.x >= usableWidth || anchor.y + anchor.height <= 0 ||
      anchor.y >= height || usableWidth < 200 || height < 80) return undefined
  const gap = 10, margin = 12
  // The canvas tools stay clickable when an inspector overlaps its image card.
  const toolbarTop = 66
  const right = anchor.x + anchor.width, lower = anchor.y + anchor.height
  const below = height - lower - gap - margin, above = anchor.y - gap - toolbarTop
  const leftSpace = anchor.x - gap - margin, rightSpace = usableWidth - right - gap - margin
  const beside = videoControlScale !== undefined && Math.max(below, above) < 150 && Math.max(leftSpace, rightSpace) >= 200
  const overlap = !beside && Math.max(below, above) < 95
  const preferredHeight = wideImage ? 420 : 360
  const belowClearance = videoControlScale === undefined ? 54 : margin
  const usableBelow = height - lower - gap - belowClearance
  const flip = !beside && !overlap && (wideImage
    ? usableBelow < preferredHeight && above > usableBelow
    : below < 150 && above > below)
  const panelWidth = Math.min(wideImage ? 620 : 440, beside ? Math.max(leftSpace, rightSpace) : usableWidth - 2 * margin)
  const left = beside ? (rightSpace >= leftSpace ? right + gap : anchor.x - gap - panelWidth)
    : Math.max(margin, Math.min(usableWidth - panelWidth - margin, anchor.x + anchor.width / 2 - panelWidth / 2))
  const overlayTop = overlap && videoControlScale !== undefined ? Math.max(toolbarTop, anchor.y + 42 * videoControlScale + gap) : toolbarTop
  // The zoom toolbar owns the bottom-right corner even when a large card forces the inspector to overlap it.
  const toolbarClearance = belowClearance
  const overlayBottom = overlap ? Math.min(height - toolbarClearance,
    videoControlScale !== undefined ? Math.min(height - margin, lower - 54 * videoControlScale - gap) : height - margin) : height - margin
  const availableHeight = beside ? height - margin - toolbarClearance : overlap ? overlayBottom - overlayTop
    : flip ? above : height - lower - gap - toolbarClearance
  const maxHeight = Math.min(preferredHeight, availableHeight, overlap ? Math.max(96, height * 0.45) : height)
  if (maxHeight < 64) return undefined
  return {
    left, width: panelWidth, maxHeight,
    ...(beside ? { top: Math.max(toolbarTop, Math.min(anchor.y, height - maxHeight - margin)) }
      : overlap ? { bottom: height - overlayBottom }
        : flip ? { bottom: height - anchor.y + gap } : { top: Math.max(toolbarTop, lower + gap) })
  }
}

/** This popover lives in screen space so the prompt stays readable at any canvas zoom. */
export function CanvasPromptInspector({
  text,
  planned = false,
  showPrompt = true,
  wideImage = false,
  title,
  detailsLabel = '图片详情',
  emptyPromptText = '这张历史图片没有保存可核对的提示词。',
  loading = false,
  details,
  panelRef,
  onClose
}: {
  text?: string
  planned?: boolean
  showPrompt?: boolean
  wideImage?: boolean
  title?: string
  detailsLabel?: string
  emptyPromptText?: string
  loading?: boolean
  details: readonly ImageDetailRow[]
  panelRef: Ref<HTMLElement>
  onClose: () => void
}): JSX.Element {
  const [copied, setCopied] = useState('')

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(''), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  const heading = title ?? (!showPrompt ? detailsLabel : planned ? '计划提示词' : '出图提示词')
  return (
    <section
      ref={panelRef}
      hidden
      className="session-canvas__prompt"
      role="region"
      aria-label={heading}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <header>
        <strong>{heading}</strong>
        <div className="session-canvas__prompt-actions">
          {loading && <span className="session-canvas__prompt-loading" role="status">读取详情…</span>}
          {showPrompt && text && (
            <button
              type="button"
              aria-label="复制提示词"
              title={copied === text ? '已复制' : '复制提示词'}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(text)
                  setCopied(text)
                } catch {
                  toast.warning('没有复制成功，可直接选择提示词复制。')
                }
              }}
            >
              <Icon name={copied === text ? 'check' : 'copy'} size={14} />
            </button>
          )}
          <button
            type="button"
            aria-label="关闭详情"
            title="关闭详情（Esc）"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>
      <div className={`session-canvas__prompt-body${wideImage && showPrompt && details.length ? ' session-canvas__prompt-body--image' : ''}`} tabIndex={0}>
        {showPrompt ? (
          <div className="session-canvas__prompt-text">
            {text || (loading ? '正在读取提示词与生成详情…' : emptyPromptText)}
          </div>
        ) : null}
        {details.length ? (
          <dl className="session-canvas__prompt-data" aria-label={detailsLabel}>
            {details.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
        ) : null}
      </div>
    </section>
  )
}
