import { memo, useEffect, useState, type JSX } from 'react'
import { getCachedKatexHtml, renderKatexHtml } from './markdown-math'

export interface MathExpressionProps {
  tex: string
  raw: string
  displayMode: boolean
  /** 段落内的显示公式（如行内 `$$...$$`）需保持 `<span>` 标签以避免 `<p>` 内嵌套 `<div>` 警告。 */
  asBlock?: boolean
}

export const MathExpression = memo(function MathExpression({
  tex,
  raw,
  displayMode,
  asBlock = displayMode,
}: MathExpressionProps): JSX.Element {
  const [rendered, setRendered] = useState<{ key: string; html: string | null }>(() => {
    const html = getCachedKatexHtml(tex, displayMode)
    return { key: `${displayMode ? '1' : '0'}\0${tex}`, html }
  })

  const currentKey = `${displayMode ? '1' : '0'}\0${tex}`
  const syncHtml = rendered.key === currentKey ? rendered.html : getCachedKatexHtml(tex, displayMode)

  useEffect(() => {
    if (syncHtml !== null) return
    let cancelled = false
    void renderKatexHtml(tex, displayMode).then(html => {
      if (!cancelled) setRendered({ key: currentKey, html })
    })
    return () => {
      cancelled = true
    }
  }, [tex, displayMode, currentKey, syncHtml])

  if (syncHtml === null) {
    if (asBlock) {
      return (
        <div className="md-math-block md-math-block--fallback" data-scroll-axis="x">
          <code>{raw.trim()}</code>
        </div>
      )
    }
    return (
      <span
        className={displayMode ? 'md-math-block md-math-block--fallback' : 'md-math-inline md-math-inline--fallback'}
        data-scroll-axis={displayMode ? 'x' : undefined}
      >
        {raw}
      </span>
    )
  }

  if (asBlock) {
    return (
      <div
        className="md-math-block"
        data-math-display="block"
        data-scroll-axis="x"
        dangerouslySetInnerHTML={{ __html: syncHtml }}
      />
    )
  }

  return (
    <span
      className={displayMode ? 'md-math-block' : 'md-math-inline'}
      data-math-display={displayMode ? 'block' : 'inline'}
      data-scroll-axis={displayMode ? 'x' : undefined}
      dangerouslySetInnerHTML={{ __html: syncHtml }}
    />
  )
})
