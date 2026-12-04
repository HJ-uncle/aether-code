import { useEffect, useRef, useState, type JSX } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { CanvasImageViewer } from '../canvas/CanvasImageViewer'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { useFinalAssetUrl, useFinalResultAsset } from './useFinalResultAsset'

type Size = { width: number; height: number }
interface Props { result: FinalResult; item: FinalResultItem; active: boolean }

/** Keep the action tabbable even outside the viewport. Only the expensive pixel buffers are lazy. */
export function GeneratedImage({ result, item, active }: Props): JSX.Element {
  const canvas = useSessionCanvas()
  const frame = useRef<HTMLElement>(null)
  const [near, setNear] = useState(false), [focused, setFocused] = useState(false)
  const [expanded, setExpanded] = useState(false), [size, setSize] = useState<Size>()
  const [failed, setFailed] = useState('')
  useEffect(() => {
    if (!active || !frame.current) return
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { rootMargin: '320px' })
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [active])
  const visible = active && (near || focused || expanded)
  const { asset, current, error, retry } = useFinalResultAsset(result, item, visible)
  const src = useFinalAssetUrl(asset)
  const failure = error || (src && failed === src ? '图片暂时无法显示' : '')
  const open = (): void => {
    if (!current) return
    if (failure) { setFailed(''); retry() }
    setExpanded(true)
  }
  return <figure ref={frame} className="work-generated-image" data-final-result-item={item.id} data-final-result-kind="image" data-frame-index={item.imageFrame?.index}>
    {active ? <button type="button" className="work-generated-image__open" disabled={!current} title={failure && current ? '重新加载图片' : '查看原图'}
      aria-label={`${failure && current ? '重新加载图片' : '查看原图'}：${item.name}`}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={open}>
      {failure ? <span className="work-generated-image__state" role="status">{failure}{current && <span className="work-generated-image__retry">重新加载图片</span>}</span>
        : src ? <img src={src} alt={`生成的图片：${item.name}`} decoding="async" onError={() => setFailed(src)}
          onLoad={({ currentTarget }) => {
            if (currentTarget.naturalWidth !== size?.width || currentTarget.naturalHeight !== size.height)
              setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })
          }} /> : <ImageSpace size={size} loading={visible} />}
    </button> : <ImageSpace size={size} />}
    <figcaption title={item.path}><span>{item.mimeType === 'image/jpeg' ? 'JPEG' : item.mimeType === 'image/webp' ? 'WebP' : 'PNG'} 原图</span>{size ? <span>{size.width} × {size.height}</span> : null}
      {active && current && canvas?.sessionId === result.sessionId ? <button className="work-generated-image__pin" type="button" aria-label="在画布中查看" title="在当前会话的 AI 画布中定位这张图" onClick={() => canvas.pin(result, item, size)}><Icon name="canvas-board" size={14} />在画布中查看</button> : null}</figcaption>
    {expanded && active && current && canvas?.sessionId === result.sessionId ? <CanvasImageViewer board={canvas.board} sessionId={result.sessionId}
      initialRef={{ runId: result.runId, assetId: item.assetId }} onClose={() => setExpanded(false)} />
      : expanded && active && current && src && !failure ? <ImageViewerDialog src={src} title={item.name} filePath={item.path} imageIdentity={item.assetId} onClose={() => setExpanded(false)} /> : null}
  </figure>
}

function ImageSpace({ size, loading }: { size?: Size; loading?: boolean }): JSX.Element {
  return <span className="work-generated-image__state" style={size ? {
    width: `min(${size.width}px, 100cqw, ${480 * size.width / size.height}px, ${60 * size.width / size.height}vh)`,
    aspectRatio: `${size.width}/${size.height}`, minHeight: 0
  } : undefined}>{loading ? <><Spinner size={16} />正在加载图片…</> : null}</span>
}
