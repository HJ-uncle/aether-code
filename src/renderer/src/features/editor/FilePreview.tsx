import { memo, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  DEFAULT_HEX_BYTES,
  base64ToBytes,
  formatSize,
  hexDump,
  mimeFor,
  previewKindFor,
  toDataUrl
} from '@renderer/core/editor/preview'
import { Icon } from '@renderer/ui/icons'
import { documentKindFor } from '../documents/document-kind'
import { DocumentPreview } from '../documents/DocumentPreview'
import { DocumentMenuProvider, useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { toast } from '@renderer/core/toast'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'

interface FilePreviewProps {
  /** 文件名（用于判定预览方式与 MIME） */
  name: string
  /** Immutable deliveries may have a display name without their real extension. */
  formatName?: string
  /** 绝对路径（展示与排错用） */
  path: string
  /** Work may keep a hidden preview alive without rebuilding its parser. */
  active?: boolean
  /** 编辑组内保持稳定的预览身份；分栏不能共享分页状态。 */
  groupId?: string
  /** 磁盘内容可直接传 bytes，兼容 base64。 */
  base64?: string
  bytes?: ArrayBuffer
  size: number
}

const MIN_SCALE = 0.1
const MAX_SCALE = 10
const ZOOM_STEP = 0.2

/**
 * 二进制文件预览
 *
 * 二进制按格式提供安全的预览/编辑入口。PDF 由文档预览器处理批注和另存为；
 * 其它二进制仍保持只读，避免用文本编辑器改写后损坏文件。
 *
 * 图片支持拖拽平移与缩放，交互对齐 wuzu-client 的预览：滚轮 / 按钮缩放、
 * 左键拖拽平移、双击或「适应窗口」复位。位移放在 transform 上，不占布局，
 * 因此可以拖出容器边界再拖回来。
 */
export const FilePreview = memo(function FilePreview(props: FilePreviewProps): JSX.Element {
  const formatName = props.formatName ?? props.name
  return <DocumentMenuProvider value={{ path: props.path, active: props.active }}>
    {documentKindFor(formatName) ? <DocumentPreview name={props.name} formatName={formatName} base64={props.base64} data={props.bytes} size={props.size} identityKey={`${props.path}:${props.groupId || ''}`} active={props.active ?? true} />
      : <BinaryFilePreview {...props} />}
  </DocumentMenuProvider>
})

function BinaryFilePreview({ name, formatName = name, path, base64 = '', bytes, size, active = true }: FilePreviewProps): JSX.Element {
  const kind = previewKindFor(formatName)

  // 十六进制视图只解码前 16 KB：见 preview.ts 的 base64ToBytes 说明
  const dump = useMemo(
    () => kind === 'hex' ? hexDump(bytes ? new Uint8Array(bytes) : base64ToBytes(base64, DEFAULT_HEX_BYTES)) : '',
    [kind, base64, bytes]
  )

  const mime = kind !== 'hex' && bytes ? mimeFor(formatName) ?? 'application/octet-stream' : undefined
  const [preview, setPreview] = useState<{ bytes: ArrayBuffer; mime: string; url: string }>()
  useEffect(() => {
    if (!bytes || !mime) return
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
    setPreview({ bytes, mime, url })
    return () => URL.revokeObjectURL(url)
  }, [bytes, mime])
  const src = useMemo(() => {
    if (kind === 'hex') return undefined
    if (!bytes) return toDataUrl(base64, formatName)
    if (preview?.bytes === bytes && preview.mime === mime) return preview.url
    return undefined
  }, [kind, base64, bytes, formatName, mime, preview])

  const isImage = kind === 'image'
  const [imageEditorOpen, setImageEditorOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [failedVideo, setFailedVideo] = useState<string>()
  const { menu } = useDocumentContextMenu(bodyRef, { hasContent: kind === 'hex', getText: kind === 'hex' ? () => dump : undefined,
    getExtraItems: () => {
      if (isImage) return [{ id: 'edit-image', label: '标注图片', onSelect: () => setImageEditorOpen(true) }]
      const media = videoRef.current
      return media ? [
        { id: 'media-play', label: media.paused ? '播放' : '暂停', onSelect: () => {
          if (media.paused) void media.play().catch(() => toast.error('暂时无法播放此视频。'))
          else media.pause()
        } },
        { id: 'media-mute', label: media.muted ? '取消静音' : '静音', onSelect: () => { media.muted = !media.muted } }
      ] : []
    } })
  const mediaRef = useRef<HTMLImageElement>(null)

  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  // 复位时跳过过渡：从放大的位置动画回原尺寸很晃眼
  const [animated, setAnimated] = useState(false)
  // 用户是否手动缩放过。手动缩放后容器尺寸变化不再自动重适配，
  // 否则拖一下面板就把辛苦放大的视角重置了
  const userAdjustedRef = useRef(false)

  const clampScale = (value: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))

  /** 缩到能完整放进容器；图片小于容器时保持 1:1，不放大 */
  const fitToContainer = useCallback((animate = false): void => {
    const el = mediaRef.current
    const box = bodyRef.current
    if (!el || !box) return
    const naturalW = el.naturalWidth
    const naturalH = el.naturalHeight
    if (!naturalW || !naturalH) return
    const next = clampScale(Math.min(box.clientWidth / naturalW, box.clientHeight / naturalH, 1))
    userAdjustedRef.current = false
    setAnimated(animate)
    setScale(next)
    setOffset({ x: 0, y: 0 })
  }, [])

  // 图片解码出真实尺寸后再算适应窗口；已缓存时 load 不会再触发，需直接算一次
  useEffect(() => {
    if (!isImage) return
    const el = mediaRef.current
    if (!(el instanceof HTMLImageElement)) return
    if (el.complete && el.naturalWidth) {
      fitToContainer()
      return
    }
    const onLoad = (): void => fitToContainer()
    el.addEventListener('load', onLoad)
    return () => el.removeEventListener('load', onLoad)
  }, [src, isImage, fitToContainer])

  // 容器尺寸变化（拖分隔条、缩放窗口）时重新适配
  useEffect(() => {
    if (!isImage) return
    const box = bodyRef.current
    if (!box) return
    const observer = new ResizeObserver((): void => {
      if (!userAdjustedRef.current) fitToContainer()
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [isImage, fitToContainer])

  const zoomBy = useCallback((delta: number): void => {
    userAdjustedRef.current = true
    setAnimated(true)
    setScale((prev) => clampScale(prev + delta))
  }, [])

  const resetView = useCallback((): void => {
    userAdjustedRef.current = false
    setAnimated(false)
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  const onWheel = useCallback(
    (event: React.WheelEvent): void => {
      if (!isImage) return
      // 固定步进加法：缩放幅度可预期，不受滚轮速度影响
      zoomBy(event.deltaY > 0 ? -ZOOM_STEP : ZOOM_STEP)
    },
    [isImage, zoomBy]
  )

  const onPointerDown = useCallback(
    (event: React.PointerEvent): void => {
      if (!isImage || event.button !== 0) return
      userAdjustedRef.current = true
      // 监听挂在 window 上而不是元素上：快速拖动时指针会离开元素，挂在元素上会丢事件
      setDragging(true)
      setAnimated(false)
      const startX = event.clientX
      const startY = event.clientY
      const origin = offset
      const onMove = (move: PointerEvent): void => {
        setOffset({
          x: origin.x + (move.clientX - startX),
          y: origin.y + (move.clientY - startY)
        })
      }
      const onUp = (): void => {
        setDragging(false)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [isImage, offset]
  )

  return (
    <div className="preview">
      <div
        className={isImage ? 'preview__body preview__body--interactive' : 'preview__body'}
        ref={bodyRef}
        tabIndex={0}
        onWheel={onWheel}
        onDoubleClick={isImage ? resetView : undefined}
      >
        {isImage ? (
          <img
            className={dragging ? 'preview__image preview__image--dragging' : 'preview__image'}
            ref={mediaRef}
            src={src}
            alt={name}
            title={path}
            draggable={false}
            onPointerDown={onPointerDown}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
              transformOrigin: 'center',
              cursor: dragging ? 'grabbing' : 'grab',
              transition: animated && !dragging ? 'transform 100ms ease-out' : 'none'
            }}
          />
        ) : kind === 'video' ? (
          !active || !src ? null : failedVideo === src ? (
            <p role="alert" className="notice notice--error">无法播放此视频。文件可能损坏，或编码格式不受支持。</p>
          ) : (
            <video ref={videoRef} className="preview__video" src={src} controls preload="metadata" title={path}
              aria-label={`播放视频：${name}`} onError={() => setFailedVideo(src)} />
          )
        ) : kind === 'audio' ? (
          active && src ? <AudioPreview key={path} name={name} src={src} /> : null
        ) : (
          <pre className="preview__hex" data-scroll-axis="x">{dump}</pre>
        )}
      </div>

      <footer className="preview__status">
        <span>{previewLabel(kind)}</span>
        <span>{formatSize(size)}</span>
        {kind === 'hex' ? <span>仅显示前 {formatSize(DEFAULT_HEX_BYTES)}</span> : null}
        {isImage ? (
          <span className="preview__zoom">
            <button type="button" className="preview__zoom-btn" title="标注图片" aria-label="标注图片" onClick={() => setImageEditorOpen(true)}><Icon name="pencil" /></button>
            <button
              type="button"
              className="preview__zoom-btn"
              onClick={() => zoomBy(-ZOOM_STEP)}
              disabled={scale <= MIN_SCALE}
              title="缩小"
              aria-label="缩小"
            >
              <Icon name="minus" />
            </button>
            <span className="preview__zoom-value">{Math.round(scale * 100)}%</span>
            <button
              type="button"
              className="preview__zoom-btn"
              onClick={() => zoomBy(ZOOM_STEP)}
              disabled={scale >= MAX_SCALE}
              title="放大"
              aria-label="放大"
            >
              <Icon name="plus" />
            </button>
            <button
              type="button"
              className="preview__zoom-btn"
              onClick={() => fitToContainer(true)}
              title="适应窗口"
              aria-label="适应窗口"
            >
              <Icon name="fit-screen" />
            </button>
          </span>
        ) : null}
        <span className="preview__path" title={path}>
          {path}
        </span>
      </footer>
      {menu}
      {isImage ? <ImageViewerDialog src={src ?? null} title={name} filePath={path} open={active && imageEditorOpen}
        onClose={() => setImageEditorOpen(false)} /> : null}
    </div>
  )
}

function AudioPreview({ name, src }: { name: string; src: string }): JSX.Element {
  const [failedSource, setFailedSource] = useState<string>()
  if (failedSource === src) {
    return <p role="alert" className="notice notice--error">无法播放此音频。文件可能损坏，或编码格式不受支持。</p>
  }
  return <audio className="preview__audio" src={src} controls preload="metadata"
    aria-label={`播放音频：${name}`} onError={() => setFailedSource(src)} />
}

function previewLabel(kind: string): string {
  if (kind === 'image') return '图片预览'
  if (kind === 'video') return '视频预览'
  if (kind === 'audio') return '音频预览'
  return '十六进制预览'
}
