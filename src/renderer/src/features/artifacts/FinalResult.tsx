import { useRef, useState, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { extensionOf, formatSize, previewKindFor, videoAspectRatio } from '@renderer/core/editor/preview'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { AudioPlayer } from '@renderer/ui/AudioPlayer'
import { VideoPlayer } from '@renderer/ui/VideoPlayer'
import { toast } from '@renderer/core/toast'
import { FilePreview } from '../editor/FilePreview'
import { FileGlyph } from '../explorer/FileGlyph'
import { PreviewHeaderTargets } from '../documents/preview-controls'
import { TextPreview } from '../workspace/TextPreview'
import { MediaAssetPlayer } from './MediaAssetPlayer'
import { finalResultPreviewFormat, publishedMediaKind, streamMediaDeliverableKind } from './final-result-preview-format'
import { downloadFinalResultAsset, useFinalAssetUrl, useFinalResultAsset } from './useFinalResultAsset'
import './final-result.css'
import { DocumentMenuProvider, useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'

export interface FinalResultProps {
  result: FinalResult
  itemId?: string
  active?: boolean
  onCloseMediaPreview?: () => void
}

/** This surface never opens the path on disk: the published asset remains the
 * same delivery after a later turn changes or deletes its original source. */
export function FinalResult({ result, itemId, active = true, onCloseMediaPreview }: FinalResultProps): JSX.Element {
  const item = itemId ? result.items.find(candidate => candidate.id === itemId) : result.items[0]
  if (!item) return <div className="work-final-result__status" role="status">本轮没有文件交付物。</div>
  const streamKind = streamMediaDeliverableKind(item)
  const kind = streamKind ?? (item.kind === 'file' ? publishedMediaKind(item) ?? previewKindFor(finalResultPreviewFormat(item)) : undefined)
  const closeVideo = kind === 'video' ? onCloseMediaPreview : undefined
  const closeAudio = kind === 'audio' ? onCloseMediaPreview : undefined
  const previewAttributes = {
    'aria-label': '交付物预览',
    'data-final-result-session': result.sessionId,
    'data-final-result-run': result.runId,
    'data-final-result-item': item.id,
    'data-final-result-asset': item.assetId
  }
  const className = `work-final-result${closeVideo ? ' work-final-result--video-viewer' : kind === 'audio' ? ' work-final-result--audio-preview' : ''}`
  if (streamKind && item.mediaAssetId) {
    const player = <MediaAssetPlayer sessionId={result.sessionId} active={active} presentation="published" onCloseMediaPreview={closeVideo ?? closeAudio} asset={{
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
    return <section key={JSON.stringify([result.sessionId, result.runId, item.id, item.mediaAssetId])} className={className} {...previewAttributes}>
      {closeVideo || streamKind === 'audio' ? player : <div className="work-final-result__body work-final-result__body--media">{player}</div>}
    </section>
  }
  const key = JSON.stringify([result.sessionId, result.runId, item.id, item.assetId])
  if (closeVideo) return <section key={key} className={className} {...previewAttributes}>
    <FinalAssetVideoViewer result={result} item={item} active={active} onClose={closeVideo} />
  </section>
  if (kind === 'audio') return <section key={key} className={className} {...previewAttributes}>
    <FinalAssetAudioPreview result={result} item={item} active={active} onClose={closeAudio} />
  </section>
  return <FinalAssetPreview key={key} result={result} item={item} active={active} />
}

function FinalAssetAudioPreview({ result, item, active, onClose }: {
  result: FinalResult; item: FinalResultItem; active: boolean; onClose?: () => void
}): JSX.Element {
  const { asset, error, retry, current, source } = useFinalResultAsset(result, item, active)
  const src = useFinalAssetUrl(asset)
  const [failedSource, setFailedSource] = useState<string>()
  const playbackError = src && failedSource === src ? '无法播放此音频。文件可能损坏，或编码格式不受支持。' : ''
  const failure = error || playbackError
  const download = (): void => {
    if (!active || !current || !asset) return
    try { downloadFinalResultAsset(item, asset, source) }
    catch (reason) { toast.warning(reason instanceof Error ? reason.message : '另存失败，请重试。') }
  }
  return <AudioPlayer name={item.name} details={`${extensionOf(finalResultPreviewFormat(item)).toUpperCase()} · ${formatSize(item.size)}`}
    src={active && current && !failure ? src : undefined} visible={active && current} onClose={onClose}
    durationSec={item.durationMs === undefined ? undefined : item.durationMs / 1000}
    actions={<button type="button" className="audio-player__button audio-player__button--label" aria-label={`另存 ${item.name}`}
      disabled={!active || !current || !asset} onClick={download}><Icon name="download" size={13} /><span>另存原件</span></button>}
    fallback={failure ? <div className="media-asset-player__status" role="alert"><ErrorText message={failure} fallback="音频暂时无法播放。" />
      {active && current && <button type="button" className="btn btn--sm" onClick={() => { setFailedSource(undefined); retry() }}>重试</button>}
    </div> : !src ? <div className="media-asset-player__status" role="status"><Spinner size={14} />正在加载交付物…</div> : null}
    onError={() => setFailedSource(src)} />
}

function FinalAssetVideoViewer({ result, item, active, onClose }: { result: FinalResult; item: FinalResultItem; active: boolean; onClose: () => void }): JSX.Element {
  const { asset, error, retry, current, source } = useFinalResultAsset(result, item, active)
  const src = useFinalAssetUrl(asset)
  const [decodedRatio, setDecodedRatio] = useState<number>()
  const [playbackError, setPlaybackError] = useState('')
  const ratio = decodedRatio ?? videoAspectRatio(item.width, item.height)
  const failure = error || playbackError
  const download = (): void => {
    if (!asset || !current || !active) return
    try { downloadFinalResultAsset(item, asset, source) }
    catch (reason) { toast.warning(reason instanceof Error ? reason.message : '另存失败，请重试。') }
  }
  return <VideoPlayer name={item.name} details={`${item.mimeType.replace(/^video\//i, '').toUpperCase()} · ${formatSize(item.size)}`}
    src={active && current && !failure ? src : undefined} showVideo={ratio !== undefined} extendedControls
    viewer={{ aspectRatio: ratio, onClose }}
    actions={<button type="button" className="video-player__button video-player__button--label" aria-label={`另存 ${item.name}`}
      disabled={!active || !asset || !current} onClick={download}><Icon name="download" size={13} /><span>另存原件</span></button>}
    fallback={failure ? <div className="media-asset-player__status" role="alert"><ErrorText message={failure} fallback="视频暂时无法播放。" />
      {active && current && <button type="button" className="btn btn--sm" onClick={() => { setPlaybackError(''); retry() }}>重试</button>}
    </div> : <div className="media-asset-player__status" role="status"><Spinner size={14} />{src ? '正在读取视频尺寸…' : '正在加载交付物…'}</div>}
    onMetadata={video => {
      const nextRatio = videoAspectRatio(video.videoWidth, video.videoHeight)
      if (nextRatio === undefined) setPlaybackError('无法读取视频画面尺寸，请重试。')
      else setDecodedRatio(nextRatio)
    }}
    onError={() => setPlaybackError('无法播放此视频。文件可能损坏，或编码格式不受支持。')} />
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
        <ErrorText message={failure} fallback={actionError ? '图片下载失败。' : '图片暂时无法加载。'} />{current ? <button type="button" disabled={!active} onClick={reload}>重新加载</button> : null}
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
