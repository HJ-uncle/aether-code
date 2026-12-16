import { errorSummary } from '@renderer/core/errors/localized-error'
import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { MaterialMedia } from '@shared/project-material-contract'
import { Icon } from '@renderer/ui/icons'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { createResultImageThumbnail } from '../artifacts/result-image-thumbnail'
import { readMaterialBlob, type MaterialScope } from './material-store'
import { assertMaterialTarget, materialError, type MaterialTarget } from './material-ui-scope'

interface PreviewProps { scope: MaterialScope; target: MaterialTarget; media: MaterialMedia; blob?: Blob }
/** Keep compressed thumbnails, never a gallery's originals. Each mounted consumer owns and releases its own object URL. */
const thumbnails = new WeakMap<MaterialScope, Map<string, Blob>>()
async function thumbnail(blob: Blob, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return (await createResultImageThumbnail(bytes, blob.type, signal)).blob
}
async function savedThumbnail({ scope, media, target }: PreviewProps, signal: AbortSignal): Promise<Blob> {
  assertMaterialTarget(target); signal.throwIfAborted()
  let cache = thumbnails.get(scope)
  if (!cache) { cache = new Map(); thumbnails.set(scope, cache) }
  const cached = cache.get(media.sha256)
  if (cached) return cached
  const original = await readMaterialBlob(scope, media)
  assertMaterialTarget(target)
  const small = await thumbnail(original, signal)
  signal.throwIfAborted(); cache.set(media.sha256, small)
  if (cache.size > 40) { const oldest = cache.keys().next().value; if (oldest) cache.delete(oldest) }
  return small
}
function usePreviewUrl({ scope, target, media, blob }: PreviewProps, enabled: boolean, miniature: boolean) {
  // Never render a revoked URL when a scrolled-away row re-enters before its next effect has loaded.
  const request = useMemo(() => enabled ? {} : null, [scope, target, media.sha256, blob, enabled, miniature])
  const [state, setState] = useState<{ request: object; url?: string; error?: string }>()
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    let url: string | undefined
    void (async () => {
      assertMaterialTarget(target)
      const content = miniature ? await (blob ? thumbnail(blob, controller.signal) : savedThumbnail({ scope, media, target }, controller.signal)) : blob ?? await readMaterialBlob(scope, media)
      controller.signal.throwIfAborted()
      assertMaterialTarget(target)
      url = URL.createObjectURL(content)
      setState({ request, url })
    })().catch(error => { if (!controller.signal.aborted) setState({ request, error: materialError(error) }) })
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url) }
    // Editing the view label does not change the bytes or invalidate a thumbnail.
  }, [request])
  return state?.request === request ? state : undefined
}
export function MaterialThumbnail({ alt = '', className = 'material-thumb', ...props }: PreviewProps & { alt?: string; className?: string }): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null), [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!ref.current) return
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)))
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  const preview = usePreviewUrl(props, visible, true)
  return <span ref={ref} className={className} title={preview?.error ? errorSummary(preview.error, '缩略图加载失败') : undefined}>
    {preview?.url ? <img src={preview.url} alt={alt} draggable={false} /> : <Icon name="image" size={18} aria-hidden="true" />}
  </span>
}
export function MaterialStageImage({ alt, className = 'material-stage__img', miniature = false, ...props }: PreviewProps & { alt?: string; className?: string; miniature?: boolean }): JSX.Element {
  const preview = usePreviewUrl(props, true, miniature)
  if (preview?.url) return <img className={className} src={preview.url} alt={alt ?? (props.media.label || props.media.name)} draggable={false} />
  return <span className="material-stage__placeholder" role={preview?.error ? 'alert' : 'status'}>
    <Icon name="image" size={24} aria-hidden="true" />
    <span>{preview?.error ? <ErrorText message={preview.error} /> : '正在加载图片…'}</span>
  </span>
}
export function MaterialVoice(props: PreviewProps): JSX.Element {
  const [play, setPlay] = useState(false)
  const preview = usePreviewUrl(props, play, false)
  return <div className="material-voice"><span>{props.media.name}</span>
    {preview?.url ? <audio controls preload="metadata" src={preview.url} aria-label="参考音频试听" /> : <button type="button" className="btn btn--sm" disabled={play && !preview?.error} onClick={() => setPlay(value => !value)}>{!play ? '试听音频' : preview?.error ? '关闭试听' : '正在读取音频…'}</button>}
    {preview?.error && <p className="material-error" role="alert"><ErrorText message={preview.error} /></p>}
  </div>
}
export function MaterialImagePreview(props: PreviewProps): JSX.Element {
  const preview = usePreviewUrl(props, true, false)
  return preview?.url ? <img className="material-full-image" src={preview.url} alt={props.media.label || props.media.name} /> :
    <p role={preview?.error ? 'alert' : 'status'}>{preview?.error ? <ErrorText message={preview.error} /> : '正在读取所选参考图…'}</p>
}
export function OriginPrompt({ media }: { media: MaterialMedia }): JSX.Element | null {
  return media.origin ? <details className="material-origin"><summary>查看生成提示词</summary>
    <p>{media.origin.prompt || '这张图没有保存可核对的生成提示词。'}</p></details> : null
}

function AlternateImageTile({ scope, target, media, blob, index, editable, disabled, onPromote, onRemove }: PreviewProps & {
  index: number; editable?: boolean; disabled?: boolean; onPromote: () => void; onRemove?: () => void
}): JSX.Element {
  const caption = media.label || media.name
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: !disabled,
    label: `备用图 ${index + 1} 预览`,
    placement: 'side',
    sideAnchor: '.material-subject-stage',
    openDelay: 180,
    panelClassName: 'material-alt-hover-panel',
    content: (
      <div className="material-alt-hover">
        <div className="material-alt-hover__frame">
          <MaterialStageImage scope={scope} target={target} media={media} blob={blob} className="material-alt-hover__img" />
        </div>
        <div className="material-alt-hover__foot">
          <span className="material-alt-hover__name" title={caption}>{caption}</span>
          <button type="button" className="btn btn--sm btn--primary" disabled={disabled} onClick={onPromote}>设为主图</button>
        </div>
      </div>
    )
  })
  return (
    <div {...triggerProps} className="material-alt-tile" data-material-image-id={media.id}>
      <button
        type="button"
        className="material-alt-tile__btn"
        disabled={disabled}
        aria-label={`将备用图 ${index + 1} 设为主图：${caption}`}
        title={`点击设为主图：${caption}`}
        onClick={onPromote}
      >
        <MaterialThumbnail scope={scope} target={target} media={media} blob={blob} className="material-alt-tile__thumb" />
      </button>
      {editable && onRemove && (
        <button
          type="button"
          className="material-tile-remove"
          disabled={disabled}
          aria-label={`移除备用图 ${index + 1}`}
          title="移除此备用图"
          onClick={event => { event.stopPropagation(); onRemove() }}
        >
          <Icon name="close" size={11} />
        </button>
      )}
      {tooltip}
    </div>
  )
}

export function MaterialSubjectGallery({ scope, target, images, primaryId, pendingBlobs, editable, disabled, addTrigger, onSelectPrimary, onRemove, onPreview }: {
  scope: MaterialScope
  target: MaterialTarget
  images: readonly MaterialMedia[]
  primaryId: string
  pendingBlobs?: ReadonlyMap<string, Blob>
  editable?: boolean
  disabled?: boolean
  addTrigger?: ReactNode
  onSelectPrimary: (id: string) => void
  onRemove?: (id: string) => void
  onPreview?: (media: MaterialMedia) => void
}): JSX.Element | null {
  const primary = images.find(image => image.id === primaryId) ?? images[0]
  if (!primary) return null
  const alternates = images.filter(image => image.id !== primary.id)
  const showRail = Boolean(alternates.length || addTrigger)
  return (
    <div className={`material-subject-stage${showRail ? '' : ' material-subject-stage--single'}`}>
      <div className="material-primary-box" data-material-image-id={primary.id} data-material-primary="true">
        {onPreview ? (
          <button
            type="button"
            className="material-primary-box__preview"
            aria-label={`查看主图：${primary.label || primary.name}`}
            onClick={() => onPreview(primary)}
          >
            <MaterialStageImage scope={scope} target={target} media={primary} blob={pendingBlobs?.get(primary.id)} />
          </button>
        ) : (
          <div className="material-primary-box__frame">
            <MaterialStageImage scope={scope} target={target} media={primary} blob={pendingBlobs?.get(primary.id)} />
          </div>
        )}
        <span className="material-primary-badge">主图</span>
        {editable && onRemove && (
          <button
            type="button"
            className="material-tile-remove material-tile-remove--primary"
            disabled={disabled}
            aria-label="移除主图"
            title="移除主图"
            onClick={() => onRemove(primary.id)}
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
      {showRail && (
        <div className="material-alt-rail" aria-label="备用参考图">
          {alternates.map((image, index) => (
            <AlternateImageTile
              key={image.id}
              scope={scope}
              target={target}
              media={image}
              blob={pendingBlobs?.get(image.id)}
              index={index}
              editable={editable}
              disabled={disabled}
              onPromote={() => onSelectPrimary(image.id)}
              onRemove={onRemove ? () => onRemove(image.id) : undefined}
            />
          ))}
          {addTrigger}
        </div>
      )}
    </div>
  )
}
