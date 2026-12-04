import { useState, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'

interface Box {
  x: number
  y: number
  width: number
  height: number
}
/** This popover lives in screen space so the prompt stays readable at any canvas zoom. */
export function CanvasPromptInspector({
  text,
  planned = false,
  anchor,
  width,
  height,
  onClose
}: {
  text?: string
  planned?: boolean
  anchor: Box
  width: number
  height: number
  onClose: () => void
}): JSX.Element | null {
  const [copied, setCopied] = useState('')
  if (
    anchor.x + anchor.width <= 0 ||
    anchor.x >= width ||
    anchor.y + anchor.height <= 0 ||
    anchor.y >= height ||
    width < 48 ||
    height < 80
  )
    return null
  const gap = 9,
    margin = 10,
    panelWidth = Math.min(450, width - 2 * margin)
  const left = Math.max(
    margin,
    Math.min(width - panelWidth - margin, anchor.x + anchor.width / 2 - panelWidth / 2)
  )
  const below = height - anchor.y - anchor.height - gap - margin,
    above = anchor.y - gap - margin
  const flip = below < 115 && above > below
  const top = Math.max(margin, Math.min(height - 72, anchor.y + anchor.height + gap))
  const bottom = Math.max(margin, Math.min(height - 72, height - anchor.y + gap))
  return (
    <section
      className="session-canvas__prompt"
      role="region"
      aria-label="出图提示词"
      style={{
        left,
        width: panelWidth,
        ...(flip ? { bottom } : { top }),
        maxHeight: Math.max(
          62,
          Math.min(250, flip ? height - bottom - margin : height - top - margin)
        )
      }}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <header>
        <strong>{planned ? '计划提示词' : '出图提示词'}</strong>
        {text && (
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
            <Icon name={copied === text ? 'check' : 'copy'} size={15} />
          </button>
        )}
      </header>
      <div className="session-canvas__prompt-text" tabIndex={0}>
        {text || '这张历史图片没有保存可核对的提示词。'}
      </div>
    </section>
  )
}
