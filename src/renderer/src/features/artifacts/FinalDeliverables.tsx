import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import { isGeneratedImageOutput, type FinalResult, type FinalResultItem } from '@shared/final-result'
import { extensionOf, formatSize } from '@renderer/core/editor/preview'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { FileGlyph } from '../explorer/FileGlyph'
import { DeliveryCaption, DeliveryGallery, DeliveryStage, DeliveryThumbnail } from './DeliveryGallery'
import { GeneratedImageGallery } from './GeneratedImage'
import { FinalResult as FinalResultPreview } from './FinalResult'
import { MediaAssetPlayer } from './MediaAssetPlayer'
import { finalResultPreviewFormat, isOfficeDocument, publishedMediaFormat, streamMediaDeliverableKind } from './final-result-preview-format'
import type { MediaAssetRecord } from '@renderer/core/engine/media'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { downloadFinalResultAsset, readFinalResultAsset, useFinalResultThumbnail } from './useFinalResultAsset'
import './final-result.css'
import { useDocumentContextMenu, type DocumentMenuOptions } from '@renderer/core/editor/useDocumentContextMenu'

export interface FinalDeliverablesProps {
  result: FinalResult
  active?: boolean
  live?: boolean
  onOpenItem?: (result: FinalResult, item: FinalResultItem) => void
  positions?: Map<string, number>
}

function toStreamMediaAsset(result: FinalResult, item: FinalResultItem, kind: 'video' | 'audio'): MediaAssetRecord {
  return {
    assetId: item.mediaAssetId!,
    tenantId: '',
    sessionId: result.sessionId,
    kind,
    role: 'generated',
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: item.size,
    sha256: item.sha256,
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    ...(item.mediaJobId ? { sourceJobId: item.mediaJobId } : {}),
    createdAt: result.publishedAt
  }
}

function readVideoThumbnail(video: HTMLVideoElement): string | undefined {
  if (!video.isConnected || video.seeking || video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return
  const scale = Math.min(144 / video.videoWidth, 112 / video.videoHeight, 1)
  const frame = document.createElement('canvas')
  frame.width = Math.max(1, Math.round(video.videoWidth * scale))
  frame.height = Math.max(1, Math.round(video.videoHeight * scale))
  const context = frame.getContext('2d')
  if (!context) return
  try {
    context.drawImage(video, 0, 0, frame.width, frame.height)
    const pixels = context.getImageData(0, 0, frame.width, frame.height).data
    for (let alpha = 3; alpha < pixels.length; alpha += 4) {
      if (pixels[alpha] !== 0) return frame.toDataURL('image/webp', 0.8)
    }
  } catch {
    return undefined
  }
  return undefined
}

const MAX_VIDEO_THUMBNAILS = 32

function mediaThumbnailKey(source: number, item: FinalResultItem): string {
  return JSON.stringify([source, item.mediaAssetId, item.sha256])
}

function StreamMediaGallery({ result, items, active, positions }: { result: FinalResult; items: FinalResultItem[]; active: boolean; positions?: Map<string, number> }): JSX.Element | null {
  const canvas = useSessionCanvas()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const localPositions = useRef(new Map<string, number>()).current
  const [frames, setFrames] = useState(() => new Map<string, string>())
  const [selectedId, setSelectedId] = useState<string>()
  const explicitIndex = items.findIndex(candidate => candidate.assetId === selectedId)
  const index = explicitIndex === -1 ? items.length - 1 : explicitIndex
  const item = items[index]
  const key = item ? mediaThumbnailKey(source, item) : ''
  const capture = useCallback((video: HTMLVideoElement): boolean => {
    if (!key || source !== getEngineSource()) return true
    const frame = readVideoThumbnail(video)
    if (!frame) return false
    setFrames(current => {
      if (current.has(key)) return current
      const next = new Map(current)
      next.set(key, frame)
      const oldest = next.keys().next()
      if (next.size > MAX_VIDEO_THUMBNAILS && !oldest.done) next.delete(oldest.value)
      return next
    })
    return true
  }, [key, source])
  if (!item) return null
  const kind = streamMediaDeliverableKind(item)!
  const select = (next: number): void => setSelectedId(next === items.length - 1 ? undefined : items[next].assetId)
  return <DeliveryGallery count={items.length} selectedIndex={index} active={active} label="批量音视频缩略图" onSelect={select}
    thumbnails={items.length > 1 && items.map((candidate, offset) => {
      const frame = frames.get(mediaThumbnailKey(source, candidate))
      return <DeliveryThumbnail key={candidate.assetId} index={offset + 1} label={`查看第 ${offset + 1} 项：${candidate.name}`}
        name={candidate.name} selected={index === offset} disabled={!active} onSelect={() => select(offset)}>
        {frame ? <img src={frame} alt="" decoding="async" draggable={false} />
          : <Icon name={streamMediaDeliverableKind(candidate) === 'audio' ? 'music' : 'video'} size={20} />}
      </DeliveryThumbnail>
    })}>
    <figure className="work-delivery-gallery__figure work-final-deliverables__media" data-final-result-item={item.id}>
      <DeliveryStage>
        <MediaAssetPlayer key={key} className="work-delivery-gallery__player" sessionId={result.sessionId} asset={toStreamMediaAsset(result, item, kind)}
          active={active} positions={positions ?? localPositions} presentation="conversation"
          onVideoFrame={active && items.length > 1 && kind === 'video' && !frames.has(key) ? capture : undefined} />
      </DeliveryStage>
      <DeliveryCaption title={item.path} canvasAction={canvas?.sessionId === result.sessionId ? {
        label: `在画布中查看 ${item.name}`, title: '在当前会话的 AI 画布中定位这项媒体',
        disabled: !active, onClick: () => canvas.revealMedia(result, item)
      } : undefined}>
        <span>{extensionOf(finalResultPreviewFormat(item)).toUpperCase()} 原件</span>
        {items.length > 1 && <span aria-label={`第 ${index + 1} 项，共 ${items.length} 项`}>{index + 1} / {items.length}</span>}
        <span title={`原件文件大小：${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span>
      </DeliveryCaption>
    </figure>
  </DeliveryGallery>
}

type MediaFilterKind = 'all' | 'image' | 'video' | 'audio'

function deliverableMediaKind(result: FinalResult, item: FinalResultItem): 'image' | 'video' | 'audio' | undefined {
  if (isGeneratedImageOutput(result, item)) return 'image'
  return streamMediaDeliverableKind(item)
}

function UnifiedImageThumb({ result, item, active }: { result: FinalResult; item: FinalResultItem; active: boolean }): JSX.Element {
  const { url } = useFinalResultThumbnail(result, item, active)
  return url ? <img src={url} alt="" decoding="async" draggable={false} /> : <Icon name="image" size={20} />
}

function UnifiedImageStage({ result, item, active }: { result: FinalResult; item: FinalResultItem; active: boolean }): JSX.Element {
  const { url, loading, error, retry } = useFinalResultThumbnail(result, item, active)
  if (url) return <img className="work-delivery-gallery__image" src={url} alt={item.name} decoding="async" draggable={false} />
  if (error) return <div className="work-final-deliverable__placeholder"><span>图片加载失败</span><button type="button" onClick={retry}>重试</button></div>
  return <div className="work-final-deliverable__placeholder">{loading ? <Spinner size={16} /> : <Icon name="image" size={24} />}</div>
}

function UnifiedMediaGallery({ result, items, active, positions }: { result: FinalResult; items: FinalResultItem[]; active: boolean; positions?: Map<string, number> }): JSX.Element | null {
  const canvas = useSessionCanvas()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const localPositions = useRef(new Map<string, number>()).current
  const [frames, setFrames] = useState(() => new Map<string, string>())
  const [filter, setFilter] = useState<MediaFilterKind>('all')
  const [selectedId, setSelectedId] = useState<string>()
  const counts = { image: 0, video: 0, audio: 0 }
  for (const item of items) {
    const k = deliverableMediaKind(result, item)
    if (k) counts[k]++
  }
  const visible = filter === 'all' ? items : items.filter(item => deliverableMediaKind(result, item) === filter)
  const explicitIndex = visible.findIndex(candidate => candidate.assetId === selectedId)
  const index = explicitIndex === -1 ? visible.length - 1 : explicitIndex
  const item = visible[index]
  const key = item ? mediaThumbnailKey(source, item) : ''
  const capture = useCallback((video: HTMLVideoElement): boolean => {
    if (!key || source !== getEngineSource()) return true
    const frame = readVideoThumbnail(video)
    if (!frame) return false
    setFrames(current => {
      if (current.has(key)) return current
      const next = new Map(current)
      next.set(key, frame)
      const oldest = next.keys().next()
      if (next.size > MAX_VIDEO_THUMBNAILS && !oldest.done) next.delete(oldest.value)
      return next
    })
    return true
  }, [key, source])
  if (!item) return null
  const kind = deliverableMediaKind(result, item)!
  const select = (next: number): void => setSelectedId(next === visible.length - 1 ? undefined : visible[next].assetId)
  const filters: Array<{ id: MediaFilterKind; label: string }> = [
    { id: 'all', label: `全部 (${items.length})` },
    ...(counts.image > 0 ? [{ id: 'image' as const, label: `图片 (${counts.image})` }] : []),
    ...(counts.video > 0 ? [{ id: 'video' as const, label: `视频 (${counts.video})` }] : []),
    ...(counts.audio > 0 ? [{ id: 'audio' as const, label: `音频 (${counts.audio})` }] : [])
  ]
  return <div className="work-media-unified">
    <div className="work-media-filter" role="tablist" aria-label="媒体类型筛选">
      {filters.map(entry => (
        <button key={entry.id} type="button" role="tab" aria-selected={filter === entry.id}
          className={`work-media-filter__btn${filter === entry.id ? ' work-media-filter__btn--active' : ''}`}
          onClick={() => { setFilter(entry.id); setSelectedId(undefined) }}>
          {entry.label}
        </button>
      ))}
    </div>
    <DeliveryGallery count={visible.length} selectedIndex={index} active={active} label="融合媒体缩略图" onSelect={select}
      thumbnails={visible.length > 1 && visible.map((candidate, offset) => {
        const candidateKind = deliverableMediaKind(result, candidate)
        const frame = frames.get(mediaThumbnailKey(source, candidate))
        return <DeliveryThumbnail key={candidate.assetId} index={offset + 1} label={`查看第 ${offset + 1} 项：${candidate.name}`}
          name={candidate.name} selected={index === offset} disabled={!active} onSelect={() => select(offset)}>
          {candidateKind === 'image' ? <UnifiedImageThumb result={result} item={candidate} active={active} />
            : frame ? <img src={frame} alt="" decoding="async" draggable={false} />
              : <Icon name={candidateKind === 'audio' ? 'music' : 'video'} size={20} />}
        </DeliveryThumbnail>
      })}>
      <figure className="work-delivery-gallery__figure work-final-deliverables__media" data-final-result-item={item.id}>
        <DeliveryStage>
          {kind === 'image' ? <UnifiedImageStage key={item.assetId} result={result} item={item} active={active} />
            : <MediaAssetPlayer key={key} className="work-delivery-gallery__player" sessionId={result.sessionId} asset={toStreamMediaAsset(result, item, kind)}
              active={active} positions={positions ?? localPositions} presentation="conversation"
              onVideoFrame={active && visible.length > 1 && kind === 'video' && !frames.has(key) ? capture : undefined} />}
        </DeliveryStage>
        <DeliveryCaption title={item.path} canvasAction={canvas?.sessionId === result.sessionId ? {
          label: `在画布中查看 ${item.name}`, title: '在当前会话的 AI 画布中定位这项媒体',
          disabled: !active, onClick: () => canvas.revealMedia(result, item)
        } : undefined}>
          <span>{extensionOf(finalResultPreviewFormat(item)).toUpperCase()} {kind === 'image' ? '原图' : '原件'}</span>
          {visible.length > 1 && <span aria-label={`第 ${index + 1} 项，共 ${visible.length} 项`}>{index + 1} / {visible.length}</span>}
          <span title={`原件文件大小：${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span>
        </DeliveryCaption>
      </figure>
    </DeliveryGallery>
  </div>
}

export function FinalDeliverables({ result, active = true, live = false, onOpenItem, positions }: FinalDeliverablesProps): JSX.Element | null {
  const images = result.items.filter(item => isGeneratedImageOutput(result, item))
  const streamMedia = result.items.filter(item => !isGeneratedImageOutput(result, item) && Boolean(streamMediaDeliverableKind(item)))
  const files = result.items.filter(item => !isGeneratedImageOutput(result, item) && !streamMediaDeliverableKind(item) && (isOfficeDocument(item) || publishedMediaFormat(item)))
  if (!images.length && !streamMedia.length && !files.length) return null
  const mediaItems = result.items.filter(item => Boolean(deliverableMediaKind(result, item)))
  const mediaKinds = new Set(mediaItems.map(item => deliverableMediaKind(result, item)))
  const useUnifiedMedia = mediaKinds.size >= 2
  return <section className="work-final-deliverables" aria-label="最终交付物" data-final-result-session={result.sessionId} data-final-result-run={result.runId} data-live-media={live && (images.length > 0 || streamMedia.length > 0) ? [...images, ...streamMedia].map(item => item.assetId).join(' ') : undefined}>
    <div className="work-final-deliverables__grid">
      {useUnifiedMedia ? <UnifiedMediaGallery key={JSON.stringify([result.sessionId, result.runId, 'unified'])}
        result={result} items={mediaItems} active={active} positions={positions} /> : <>
        {images.length ? <GeneratedImageGallery key={JSON.stringify([result.sessionId, result.runId])}
          result={result} items={images} active={active} /> : null}
        {streamMedia.length ? <StreamMediaGallery key={JSON.stringify([result.sessionId, result.runId])}
          result={result} items={streamMedia} active={active} positions={positions} /> : null}
      </>}
      {files.map(item => <FinalDeliverable key={JSON.stringify([result.sessionId, result.runId, item.id, item.assetId])}
        result={result} item={item} active={active} onOpenItem={onOpenItem} />)}
    </div>
  </section>
}

function FinalDeliverable({ result, item, active, onOpenItem }: { result: FinalResult; item: FinalResultItem; active: boolean; onOpenItem?: FinalDeliverablesProps['onOpenItem'] }): JSX.Element {
  const image = item.kind === 'image'
  const canvas = useSessionCanvas()
  const cardRef = useRef<HTMLElement>(null)
  const [inView, setInView] = useState(false)
  useEffect(() => {
    if (!active || !image || !cardRef.current) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin: '240px' })
    observer.observe(cardRef.current)
    return () => observer.disconnect()
  }, [active, image])
  const { url: src, width, height, error, loading, retry, current, source } = useFinalResultThumbnail(result, item, active && image && inView)
  const [failedSource, setFailedSource] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [actionError, setActionError] = useState('')
  const infoRef = useRef<HTMLDivElement>(null)
  const metadataId = useId()
  const format = extensionOf(finalResultPreviewFormat(item)).toUpperCase()
  const dimensions = width && height && failedSource !== src ? `${width} × ${height}` : ''
  const failure = (image ? error : '') || actionError || (src && failedSource === src ? '图片内容无法解码' : '')
  const metadata = `${format === 'BIN' ? '文件' : format} · ${formatSize(item.size)}${dimensions ? ` · ${dimensions}` : ''}${item.producerChildSessionId ? ' · 子代理提交，已采用' : ''}`
  const download = async (): Promise<void> => {
    if (!active || !current || downloading) return
    setDownloading(true); setActionError('')
    try { downloadFinalResultAsset(item, await readFinalResultAsset(result, item, source), source) }
    catch (reason) { setActionError(reason instanceof Error ? reason.message : '下载失败，请重试') }
    finally { setDownloading(false) }
  }
  const open = (): void => { if (onOpenItem) onOpenItem(result, item); else setExpanded(true) }
  const documentMenu: DocumentMenuOptions = {
    identity: `${source}:${result.sessionId}:${result.runId}:${item.assetId}`, path: item.path,
    active: active && current, hasContent: false,
    getExtraItems: () => [{ id: 'download', label: '下载', disabled: downloading, onSelect: () => void download() }]
  }
  const { menu } = useDocumentContextMenu(infoRef, documentMenu)
  return <article ref={cardRef} className={`work-final-deliverable${image ? ' work-final-deliverable--image' : ''}`} data-final-result-item={item.id} data-final-result-kind={item.kind} data-producer-child-session={item.producerChildSessionId} data-producer-run={item.producerRunId}>
    <div ref={infoRef} className="work-final-deliverable__info" tabIndex={active && current ? 0 : -1} role="group" aria-label={item.name} aria-describedby={metadataId}>
        <span className={`work-final-deliverable__thumbnail${image ? ' work-final-deliverable__thumbnail--image' : ''}`} aria-hidden="true">
          {image && !failure && src ? <img src={src} alt="" decoding="async"
            onError={() => setFailedSource(src)} />
            : image && loading ? <Spinner size={18} /> : image ? <Icon name="image" size={24} /> : <FileGlyph name={finalResultPreviewFormat(item)} size={26} />}
        </span>
        <div className="work-final-deliverable__name"><strong title={item.name}>{item.name}</strong>
          {failure ? <div id={metadataId} className="work-final-deliverable__error" role="alert">
            <ErrorText message={failure} fallback={actionError ? '下载失败，请重试' : image ? '缩略图暂不可用' : '文件暂不可用'} />
            {image && !actionError && current ? <button type="button" className="work-final-deliverable__retry" disabled={!active}
              aria-label={`重新加载 ${item.name}`} onClick={() => { setFailedSource(''); retry() }}>重试</button> : null}
          </div> : <span id={metadataId} title={metadata}>{metadata}</span>}
        </div>
    </div>
    <div className="work-final-deliverable__actions">
      <button type="button" className="work-final-deliverable__action" aria-label={`预览 ${item.name}`} aria-describedby={metadataId}
        disabled={!active || !current} onClick={open}>预览</button>
      <button type="button" className="work-final-deliverable__action work-final-deliverable__download" aria-label={`下载 ${item.name}`}
        aria-busy={downloading} disabled={!active || !current || downloading} onClick={() => void download()}>
        {downloading ? <Spinner size={12} /> : null}下载
      </button>
      {publishedMediaFormat(item) && canvas?.sessionId === result.sessionId ? <button type="button"
        className="work-final-deliverable__action" aria-label={`在画布中查看 ${item.name}`} title="在画布中查看"
        disabled={!active || !current} onClick={() => canvas.revealMedia(result, item)}>画布</button> : null}
    </div>
    <Dialog title={item.name} width={960} className="modal--final-result-file"
      open={expanded && active && current} onClose={() => setExpanded(false)}>
      <FinalResultPreview result={result} itemId={item.id} active={expanded && active} />
    </Dialog>
    {menu}
  </article>
}
