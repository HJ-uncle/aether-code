import { useRef, useState, type JSX } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { formatSize, previewKindFor, videoAspectRatio } from '@renderer/core/editor/preview'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { FilePreview } from '../editor/FilePreview'
import { FileGlyph } from '../explorer/FileGlyph'
import { PreviewHeaderTargets } from '../documents/preview-controls'
import { TextPreview } from '../workspace/TextPreview'
import { MediaAssetPlayer } from './MediaAssetPlayer'
import { finalResultPreviewFormat, streamMediaDeliverableKind } from './final-result-preview-format'
import { downloadFinalResultAsset, useFinalAssetUrl, useFinalResultAsset } from './useFinalResultAsset'
import './final-result.css'
import { DocumentMenuProvider, useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'

export interface FinalResultProps {
  result: FinalResult
  itemId?: string
  active?: boolean
}

/** This surface never opens the path on disk: the published asset remains the
 * same delivery after a later turn changes or deletes its original source. */
export function FinalResult({ result, itemId, active = true }: FinalResultProps): JSX.Element {
  const item = itemId ? result.items.find(candidate => candidate.id === itemId) : result.items[0]
  if (!item) return <div className="work-final-result__status" role="status">本轮没有文件交付物。</div>
  const streamKind = streamMediaDeliverableKind(item)
  if (streamKind && item.mediaAssetId) {
    return <section key={JSON.stringify([result.sessionId, result.runId, item.id, item.mediaAssetId])} className="work-final-result"
      aria-label="交付物预览" data-final-result-session={result.sessionId}
      data-final-result-run={result.runId} data-final-result-item={item.id} data-final-result-asset={item.assetId}>
      <div className="work-final-result__body work-final-result__body--media">
        <MediaAssetPlayer sessionId={result.sessionId} asset={{
          assetId: item.mediaAssetId,
          tenantId: '',
          sessionId: result.sessionId,
          kind: streamKind,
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
        }} />
      </div>
    </section>
  }
  return <FinalAssetPreview key={JSON.stringify([result.sessionId, result.runId, item.id, item.assetId])}
    result={result} item={item} active={active} />
}

function FinalAssetPreview({ result, item, active }: { result: FinalResult; item: FinalResultItem; active: boolean }): JSX.Element {
  const { asset, error, retry, current, source } = useFinalResultAsset(result, item, active)
  const formatName = finalResultPreviewFormat(item)
  const reserveVideo = active && item.kind !== 'image' && previewKindFor(formatName) === 'video' &&
    videoAspectRatio(item.width, item.height) !== undefined
  const src = useFinalAssetUrl(item.kind === 'image' ? asset : undefined)
  const [failedSource, setFailedSource] = useState('')
  const [actionError, setActionError] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [previewToolbar, setPreviewToolbar] = useState<HTMLDivElement | null>(null)
  const [previewTitle, setPreviewTitle] = useState<HTMLDivElement | null>(null)
  const failure = error || actionError || (src && failedSource === src ? '图片内容无法解码' : '')
  const reload = (): void => { setFailedSource(''); setActionError(''); retry() }
  const download = (): void => {
    if (!asset) return
    try { downloadFinalResultAsset(item, asset, source); setActionError('') }
    catch (reason) { setActionError(reason instanceof Error ? reason.message : '下载失败，请重试') }
  }
  return <DocumentMenuProvider value={{ identity: `${source}:${result.sessionId}:${result.runId}:${item.assetId}`, path: item.path, active: active && current,
    getExtraItems: () => [{ id: 'download', label: '下载', disabled: !asset || !current, onSelect: download }] }}>
    <PreviewHeaderTargets.Provider value={{ toolbar: active && current ? previewToolbar : null, title: active && current ? previewTitle : null, actions: null }}>
    <section className="work-final-result" aria-label="交付物预览" data-final-result-session={result.sessionId}
    data-final-result-run={result.runId} data-final-result-item={item.id} data-final-result-asset={item.assetId}>
    <header className="work-final-result__toolbar">
      <FileGlyph name={formatName} size={16} />
      <div className="work-final-result__title"><strong title={item.path}>{item.name}</strong><div ref={setPreviewTitle} className="work-final-result__page-count" /></div>
      <span className="work-final-result__size">{formatSize(item.size)}</span>
      <div ref={setPreviewToolbar} className="work-final-result__preview-tools file-preview-tools" />
      <button type="button" className="work-quiet-button" aria-label={`下载 ${item.name}`} disabled={!active || !asset || !current} onClick={download}>
        <Icon name="download" size={14} />下载
      </button>
    </header>
    <div className="work-final-result__body">
      {failure ? <div className="work-final-result__status work-final-result__status--error" role="alert">
        <span>{failure}</span>{current ? <button type="button" disabled={!active} onClick={reload}>重新加载</button> : null}
      </div> : !asset && !reserveVideo ? <div className="work-final-result__status" role="status"><Spinner size={16} />正在加载交付物…</div>
        : item.kind === 'image' ? src ? <FinalImage src={src} name={item.name} className="work-final-result__image"
          disabled={!active} onExpand={() => setExpanded(true)} onError={() => setFailedSource(src)} />
          : <span role="status">正在加载图片…</span> : asset?.text !== undefined ? <TextPreview content={asset.text} name={item.name} active={active} />
          : <FilePreview name={item.name} formatName={formatName} path={item.path} groupId={`${result.sessionId}:${result.runId}:${item.assetId}`}
            bytes={asset?.bytes} size={item.size} videoWidth={item.width} videoHeight={item.height} active={active} />}
    </div>
    <ImageViewerDialog src={src ?? null} title={item.name} filePath={item.path}
      originalReference={asset && current ? { bytes: asset.bytes, mimeType: asset.mimeType, source: { runId: result.runId, assetId: item.assetId } } : undefined}
      open={expanded && active && current && !!src && !failure} onClose={() => setExpanded(false)} />
  </section></PreviewHeaderTargets.Provider></DocumentMenuProvider>
}

function FinalImage({ src, name, className, disabled, onExpand, onError }: {
  src: string; name: string; className: string; disabled?: boolean; onExpand?: () => void; onError: () => void
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const { menu } = useDocumentContextMenu(host, { hasContent: false, allowButtons: true })
  const image = <img src={src} alt={name} decoding="async" onError={onError} />
  return <div ref={host} tabIndex={onExpand ? undefined : 0} className={className}>
    {onExpand ? <button type="button" aria-label={`放大查看 ${name}`} disabled={disabled} onClick={onExpand}>{image}</button> : image}
    {menu}
  </div>
}
