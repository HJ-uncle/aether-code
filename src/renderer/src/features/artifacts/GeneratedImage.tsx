import { useEffect, useRef, useState, type JSX, type KeyboardEvent, type RefObject } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { formatSize } from '@renderer/core/editor/preview'
import { CanvasImageViewer } from '../canvas/CanvasImageViewer'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { formatElapsedDuration } from '../conversation/shared/usage'
import { useFinalAssetUrl, useFinalResultAsset, useFinalResultThumbnail } from './useFinalResultAsset'

type Size = { width: number; height: number }
interface Props { result: FinalResult; item: FinalResultItem; active: boolean; deliveryItems?: FinalResultItem[] }

function useImageInView(target: RefObject<HTMLElement | null>, active: boolean, rootMargin = '0px'): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active || !target.current) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin })
    observer.observe(target.current)
    return () => observer.disconnect()
  }, [active, rootMargin, target])
  return active && visible
}

export function GeneratedImageGallery({ result, items, active }: { result: FinalResult; items: FinalResultItem[]; active: boolean }): JSX.Element | null {
  const [selectedId, setSelectedId] = useState<string>()
  const selectedIndex = items.findIndex(item => item.assetId === selectedId)
  const index = selectedIndex < 0 ? items.length - 1 : selectedIndex
  const selected = items[index]
  const rail = useRef<HTMLDivElement>(null)
  if (!selected) return null
  const batch = items.length > 1
  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !active) return
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : ['ArrowRight', 'ArrowDown'].includes(event.key) ? Math.min(items.length - 1, index + 1)
      : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? Math.max(0, index - 1) : -1
    if (next < 0) return
    event.preventDefault()
    event.stopPropagation()
    setSelectedId(items[next].assetId)
    const container = rail.current, button = container?.querySelectorAll('button')[next]
    if (!container || !button) return
    button.focus({ preventScroll: true })
    const outer = container.getBoundingClientRect(), inner = button.getBoundingClientRect()
    const left = inner.left < outer.left ? inner.left - outer.left : Math.max(0, inner.right - outer.left - container.clientWidth)
    const top = inner.top < outer.top ? inner.top - outer.top : Math.max(0, inner.bottom - outer.top - container.clientHeight)
    container.scrollBy(left, top)
  }
  return <div className={`work-image-gallery${batch ? ' work-image-gallery--batch' : ''}`}>
    <GeneratedImage key={JSON.stringify([selected.assetId, selected.sha256])} result={result} item={selected} active={active}
      deliveryItems={items} selectedIndex={index}
      position={batch ? `${index + 1} / ${items.length}` : undefined} />
    {batch ? <div ref={rail} className="work-image-gallery__rail" role="group" aria-label="批量图片缩略图" onKeyDown={move}>
      {items.map((item, offset) => <GalleryThumbnail key={JSON.stringify([item.assetId, item.sha256])} result={result} item={item} active={active}
        index={offset + 1} selected={item.assetId === selected.assetId} onSelect={() => setSelectedId(item.assetId)} />)}
    </div> : null}
  </div>
}

function GalleryThumbnail({ result, item, active, index, selected, onSelect }: Props & { index: number; selected: boolean; onSelect: () => void }): JSX.Element {
  const button = useRef<HTMLButtonElement>(null)
  const visible = useImageInView(button, active)
  const { url: src, current } = useFinalResultThumbnail(result, item, visible)
  const [failed, setFailed] = useState('')
  return <button ref={button} type="button" className="work-image-gallery__thumb" aria-pressed={selected}
    aria-label={`查看第 ${index} 张：${item.name}`} title={item.name} tabIndex={selected ? 0 : -1} disabled={!active || !current} onClick={onSelect}>
    {src && src !== failed ? <img src={src} draggable={false} alt="" decoding="async" onError={() => setFailed(src)} /> : <Icon name="image" size={20} />}
    <small aria-hidden="true">{index}</small>
  </button>
}

function StandaloneOriginalViewer({ result, item, deliveryItems = [item], selectedIndex = 0, placeholderSrc, onClose }: {
  result: FinalResult
  item: FinalResultItem
  deliveryItems?: FinalResultItem[]
  selectedIndex?: number
  placeholderSrc?: string
  onClose: () => void
}): JSX.Element {
  const [index, setIndex] = useState(selectedIndex)
  item = deliveryItems[index] ?? item
  const { asset, error, retry, current } = useFinalResultAsset(result, item, true)
  const src = useFinalAssetUrl(asset)
  return <ImageViewerDialog
    src={src ?? null}
    placeholderSrc={placeholderSrc ?? null}
    title={item.name}
    filePath={item.path}
    immutableAssetKey={JSON.stringify([result.sessionId, result.runId, item.assetId, item.sha256])}
    imageIdentity={`${result.sessionId}:${result.runId}:${item.assetId}`}
    loadError={error}
    onRetry={current && error ? retry : undefined}
    originalReference={asset && current ? { bytes: asset.bytes, mimeType: asset.mimeType, source: { runId: result.runId, assetId: item.assetId } } : undefined}
    canPrevious={index > 0}
    canNext={index + 1 < deliveryItems.length}
    onPrevious={deliveryItems.length > 1 ? () => { if (index > 0) setIndex(index - 1) } : undefined}
    onNext={deliveryItems.length > 1 ? () => { if (index + 1 < deliveryItems.length) setIndex(index + 1) } : undefined}
    positionLabel={deliveryItems.length > 1 ? `${index + 1} / ${deliveryItems.length}` : undefined}
    onClose={onClose}
  />
}

function GeneratedImage({ result, item, active, deliveryItems, selectedIndex = 0, position }: Props & { selectedIndex?: number; position?: string }): JSX.Element {
  const canvas = useSessionCanvas()
  const frame = useRef<HTMLElement>(null)
  const near = useImageInView(frame, active, '320px')
  const [focused, setFocused] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState('')
  const visible = active && (near || focused)
  const { url: src, width, height, current, error, retry } = useFinalResultThumbnail(result, item, visible)
  const size: Size | undefined = width && height ? { width, height } : undefined
  const frameDuration = formatElapsedDuration(item.imageFrame?.durationMs)
  const failure = error || (src && failed === src ? '缩略图暂时无法显示' : '')
  const openOriginal = (): void => {
    if (!current) return
    setExpanded(true)
  }
  const retryThumbnail = (): void => {
    if (!current) return
    setFailed('')
    retry()
  }
  return <figure ref={frame} className="work-generated-image" data-final-result-item={item.id} data-final-result-kind="image" data-frame-index={item.imageFrame?.index}>
    {active ? (failure ? <div className="work-generated-image__open work-generated-image__open--failed" role="status">
      <span className="work-generated-image__state">
        <span>{failure}</span>
        {current ? <span className="work-generated-image__actions">
          <button type="button" className="work-generated-image__retry" onClick={retryThumbnail}>重新加载图片</button>
          <button type="button" className="work-generated-image__retry" onClick={openOriginal}>查看原图</button>
        </span> : null}
      </span>
    </div> : <button type="button" className="work-generated-image__open" disabled={!current} title="查看原图"
      aria-label={`查看原图：${item.name}`}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={openOriginal}>
      {src ? <img src={src} alt={`生成的图片：${item.name}`} data-image-quality="thumbnail" decoding="async" onError={() => setFailed(src)} />
        : <ImageSpace size={size} loading={visible} />}
    </button>) : <ImageSpace size={size} />}
    <figcaption title={item.path}><span>{item.mimeType === 'image/jpeg' ? 'JPEG' : item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()} 原图</span>{size ? <span>{size.width} × {size.height}</span> : null}
      {position ? <span aria-label={`第 ${position.replace(' / ', ' 张，共 ')} 张`}>{position}</span> : null}
      <span title={`原图文件大小：${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span>
      {frameDuration ? <span title="从发起本帧出图请求到收齐原图并完成格式校验，不含参考图准备与写盘。">本帧请求耗时 {frameDuration}</span> : null}
      {active && current && canvas?.sessionId === result.sessionId ? <button className="work-generated-image__pin" type="button" aria-label="在画布中查看" title="在当前会话的 AI 画布中定位这张图" onClick={() => canvas.pin(result, item, size)}><Icon name="canvas-board" size={14} />在画布中查看</button> : null}</figcaption>
    {expanded && active && current && canvas?.sessionId === result.sessionId ? <CanvasImageViewer board={canvas.board} sessionId={result.sessionId}
      initialRef={{ runId: result.runId, assetId: item.assetId }}
      delivery={deliveryItems ? { result, items: deliveryItems, selectedIndex } : undefined}
      onClose={() => setExpanded(false)} />
      : expanded && active && current ? <StandaloneOriginalViewer result={result} item={item}
        deliveryItems={deliveryItems} selectedIndex={selectedIndex} placeholderSrc={src} onClose={() => setExpanded(false)} /> : null}
  </figure>
}

function ImageSpace({ size, loading }: { size?: Size; loading?: boolean }): JSX.Element {
  return <span className="work-generated-image__state" style={size ? {
    width: `min(${size.width}px, 100cqw, ${480 * size.width / size.height}px, ${60 * size.width / size.height}vh)`,
    aspectRatio: `${size.width}/${size.height}`, minHeight: 0
  } : undefined}>{loading ? <><Spinner size={16} />正在加载图片…</> : null}</span>
}
