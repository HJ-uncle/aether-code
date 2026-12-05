import { useState, type JSX, type ReactNode } from 'react'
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
/** This popover lives in screen space so the prompt stays readable at any canvas zoom. */
export function CanvasPromptInspector({
  text,
  planned = false,
  showPrompt = true,
  details,
  anchor,
  width,
  height,
  onClose
}: {
  text?: string
  planned?: boolean
  showPrompt?: boolean
  details: readonly ImageDetailRow[]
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
  const overlap = Math.max(below, above) < 95
  const flip = !overlap && below < 150 && above > below
  const top = Math.max(margin, anchor.y + anchor.height + gap)
  const bottom = Math.max(margin, height - anchor.y + gap)
  return (
    <section
      className="session-canvas__prompt"
      role="region"
      aria-label={showPrompt ? '出图提示词' : '图片详情'}
      style={{
        left,
        width: panelWidth,
        ...(overlap ? { bottom: margin } : flip ? { bottom } : { top }),
        maxHeight: Math.min(340, overlap ? Math.min(height - 2 * margin, Math.max(96, height * 0.45)) : flip ? above : below)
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
        <strong>{!showPrompt ? '图片详情' : planned ? '计划提示词' : '出图提示词'}</strong>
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
            <Icon name={copied === text ? 'check' : 'copy'} size={15} />
          </button>
        )}
      </header>
      <div className="session-canvas__prompt-body" tabIndex={0}>
        {showPrompt ? <div className="session-canvas__prompt-text">
          {text || '这张历史图片没有保存可核对的提示词。'}
        </div> : null}
        {details.length ? <dl className="session-canvas__prompt-data" aria-label="图片详情">
          {details.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl> : null}
      </div>
    </section>
  )
}
