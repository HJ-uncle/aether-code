import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { ImageAssetLocator, ImageSourceAttachment } from '@shared/final-result'
import { Dialog } from '@renderer/ui/Dialog'
import { getTopOverlayId } from '@renderer/ui/overlay'
import { Icon } from '@renderer/ui/icons'
import { OUTLINE_ICON_PATHS, OUTLINE_ICON_STROKE } from '@renderer/ui/outline-icons'
import { writeClipboardImage } from '@renderer/core/clipboard'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { toast } from '@renderer/core/toast'
import { cssColor } from '@renderer/core/theme/palette'
import { useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { useImageConversation } from './image-conversation'
import { ImageStrokePicker } from './ImageStrokePicker'
import { ImageColorPicker } from './ImageColorPicker'
import { commitSnapshotHistory, createSnapshotHistory, drawImageAnnotations, hitTestAnnotation, redoSnapshotHistory,
  undoSnapshotHistory, type ImageAnnotation, type Point, type SnapshotHistory } from './image-annotations'
import './image-viewer.css'

type Tool = 'move' | ImageAnnotation['kind'] | 'eraser'
type FitMode = 'automatic' | 'window'
type Edit = { annotations: readonly ImageAnnotation[]; rotation: number }
type History = SnapshotHistory<Edit> & { exported?: Edit }
const EMPTY: Edit = { annotations: [], rotation: 0 }
const INITIAL: History = createSnapshotHistory(EMPTY)
const hasUnexportedEdits = (history: History): boolean => history.snapshots[history.index] !== EMPTY && history.snapshots[history.index] !== history.exported
const TOOLS: { id: Tool; label: string }[] = [
  { id: 'move', label: '移动' }, { id: 'pen', label: '画笔' }, { id: 'arrow', label: '箭头' },
  { id: 'rectangle', label: '矩形' }, { id: 'ellipse', label: '椭圆' }, { id: 'text', label: '文字' }, { id: 'eraser', label: '橡皮擦' }
]

function MarkupIcon({ name }: { name: Tool | 'undo' | 'redo' }): JSX.Element {
  const shapes: Record<typeof name, JSX.Element> = {
    move: <><path d="m5 3 14 9-7 1-3 7Z" /></>,
    pen: <><path d="M4 18c3-8 4-14 7-14 4 0-6 15-1 15 2 0 3-8 5-8 2 0-1 7 1 7 1 0 2-2 4-3" /></>,
    arrow: <><path d="M4 20 20 4M9 4h11v11" /></>,
    rectangle: <rect x="4" y="5" width="16" height="14" rx="1.5" />,
    ellipse: <ellipse cx="12" cy="12" rx="9" ry="7" />,
    text: <><path d="M5 6V4h14v2M12 4v16M8 20h8" /></>,
    eraser: <><path d="m4 13 9-9a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H7l-3-3a3 3 0 0 1 0-4ZM9 8l8 8M11 20h10" /></>,
    undo: <><path d={OUTLINE_ICON_PATHS.undo} /></>,
    redo: <><path d={OUTLINE_ICON_PATHS.redo} /></>
  }
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={OUTLINE_ICON_STROKE} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{shapes[name]}</svg>
}

function pngName(title: string): string {
  const base = title.replace(/\.[a-z\d]{2,5}$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 100)
  return `${base || '图片'}-标注.png`
}

/** All preview entrances export the same full-resolution pixels. Zoom and pan
 * stay outside edit history; annotations and rotation are reversible edits. */
export function ImageViewerDialog({ src, placeholderSrc, title, onClose, open = true, className = '', onPrevious, onNext,
  canPrevious = false, canNext = false, onApply, root = null, filePath, loadError, onRetry, imageIdentity, immutableAssetKey, positionLabel, relatedControl, originalReference }: {
  src: string | null; placeholderSrc?: string | null; title: string; onClose: () => void; open?: boolean; className?: string
  onPrevious?: () => void; onNext?: () => void; canPrevious?: boolean; canNext?: boolean
  onApply?: (file: File) => Promise<void>; root?: string | null; filePath?: string; loadError?: string; onRetry?: () => void
  imageIdentity?: string; immutableAssetKey?: string; positionLabel?: string; relatedControl?: ReactNode
  originalReference?: { bytes: ArrayBuffer; mimeType: string; source?: ImageAssetLocator; sourceAttachment?: ImageSourceAttachment }
}): JSX.Element {
  const conversation = useImageConversation()
  // Keep an export attached to the conversation that opened this viewer, even
  // if another tab becomes active while PNG encoding/upload is in progress.
  const receiver = useRef(conversation)
  const wasOpen = useRef(false)
  if (open && !wasOpen.current) receiver.current = conversation
  wasOpen.current = open
  // A reloaded blob URL may change even though this is the very same immutable original.
  const identity = useMemo(() => immutableAssetKey || (src && (imageIdentity || filePath ? JSON.stringify([imageIdentity ?? filePath, src]) : src)), [immutableAssetKey, imageIdentity, filePath, src])
  const [histories, setHistories] = useState<Map<string, History>>(() => new Map())
  const history = identity ? histories.get(identity) ?? INITIAL : INITIAL
  const edit = history.snapshots[history.index]
  const [image, setImage] = useState<{ src: string; element: HTMLImageElement } | null>(null)
  const [failure, setFailure] = useState('')
  const [tool, setTool] = useState<Tool>('move')
  const [color, setColor] = useState(() => cssColor('--danger').slice(0, 7))
  const [width, setWidth] = useState(4)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 })
  const [draft, setDraft] = useState<readonly ImageAnnotation[] | null>(null)
  const [textEdit, setTextEdit] = useState<{ point: Point; text: string; fontSize: number } | null>(null)
  const textEditRef = useRef(textEdit)
  textEditRef.current = textEdit
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const busyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [confirmClose, setConfirmClose] = useState(false)
  const [dragging, setDragging] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const previousOriginal = useRef(immutableAssetKey)
  useLayoutEffect(() => {
    const previous = previousOriginal.current
    previousOriginal.current = open ? immutableAssetKey : undefined
    if (!open || !previous || previous === immutableAssetKey) return
    // A branch selection may remove its own menu button. Move focus to the surviving stage
    // as the new original is committed, before the user can press the next arrow.
    const element = stage.current
    if (element && element.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId === getTopOverlayId())
      element.focus({ preventScroll: true })
  }, [open, immutableAssetKey])
  const dock = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const canvasDrawn = useRef(false)
  const moveFrame = useRef<number | null>(null)
  const pendingMove = useRef<{ offset?: Point; draft?: readonly ImageAnnotation[] } | null>(null)
  const textInput = useRef<HTMLTextAreaElement>(null)
  const fitMode = useRef<FitMode | null>('automatic')
  const gesture = useRef<{ pointerId: number; start: Point; origin: Point; annotations: readonly ImageAnnotation[]; item?: ImageAnnotation } | null>(null)
  const blankPress = useRef<{ pointerId: number; start: Point; moved: boolean; released: boolean } | null>(null)
  const natural = image?.src === src ? image.element : null
  const ready = Boolean(natural && !failure && !loadError)
  const dirty = hasUnexportedEdits(history)

  const cancelPendingMove = useCallback((): void => {
    if (moveFrame.current !== null) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    pendingMove.current = null
  }, [])

  const flushPendingMove = useCallback((): void => {
    if (moveFrame.current !== null) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    const next = pendingMove.current
    pendingMove.current = null
    if (!next) return
    if (next.offset) setOffset(next.offset)
    if (next.draft) setDraft(next.draft)
  }, [])

  const updateHistory = useCallback((change: (previous: History) => History): void => {
    if (!identity || !open) return
    setHistories(previous => { const next = new Map(previous); next.set(identity, change(previous.get(identity) ?? INITIAL)); return next })
  }, [identity, open])
  const commit = (next: Edit): void => updateHistory(previous => ({ ...previous, ...commitSnapshotHistory(previous, next) }))
  const undo = (): void => { setTextEdit(null); setDraft(null); updateHistory(previous => ({ ...previous, ...undoSnapshotHistory(previous) })) }
  const redo = (): void => { setTextEdit(null); setDraft(null); updateHistory(previous => ({ ...previous, ...redoSnapshotHistory(previous) })) }

  useLayoutEffect(() => {
    if (!open) return
    fitMode.current = 'automatic'
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [identity, open])

  useEffect(() => {
    cancelPendingMove()
    if (!open) {
      setFailure(''); setImage(null); setDraft(null); setTextEdit(null); setConfirmClose(false)
      setDragging(false); gesture.current = null; blankPress.current = null
      setHistories(previous => previous.size ? new Map() : previous)
      const element = canvas.current
      if (element && (element.width || element.height)) { element.width = 0; element.height = 0 }
      canvasDrawn.current = false
      return
    }
    setFailure(''); setImage(null); setDraft(null); setTextEdit(null)
    gesture.current = null; blankPress.current = null; setDragging(false); canvasDrawn.current = false
    if (!src) return
    let current = true
    const element = new Image()
    element.decoding = 'async'
    element.onload = () => { if (current) setImage({ src, element }) }
    element.onerror = () => { if (current) setFailure('图片无法加载，请关闭后重试') }
    element.src = src
    return () => {
      current = false
      element.onload = null
      element.onerror = null
    }
  }, [src, identity, open, cancelPendingMove])

  useEffect(() => () => {
    cancelPendingMove()
    if (busyTimerRef.current) { clearTimeout(busyTimerRef.current); busyTimerRef.current = null }
    const element = canvas.current
    if (element && (element.width || element.height)) { element.width = 0; element.height = 0 }
    canvasDrawn.current = false
  }, [cancelPendingMove])

  useEffect(() => {
    const clearPress = (): void => { blankPress.current = null }
    window.addEventListener('blur', clearPress)
    return () => { clearPress(); window.removeEventListener('blur', clearPress) }
  }, [open])

  const hasNavigation = Boolean(onPrevious || onNext)
  const fit = useCallback((mode = fitMode.current): void => {
    const element = stage.current
    if (!mode || !natural || !element?.clientWidth || !element.clientHeight) return
    const sideways = edit.rotation % 180 !== 0
    const w = sideways ? natural.naturalHeight : natural.naturalWidth
    const h = sideways ? natural.naturalWidth : natural.naturalHeight
    const gutter = hasNavigation ? 112 : 32
    const stageHeight = element.clientHeight
    // The canvas extends behind the floating toolbar, but a fitted image needs to clear it.
    const visibleHeight = dock.current ? Math.max(1, dock.current.getBoundingClientRect().top - element.getBoundingClientRect().top - 8) : stageHeight
    const fittedScale = Math.max(0.01, Math.min((element.clientWidth - gutter) / w, (visibleHeight - 24) / h))
    const nextScale = mode === 'automatic' ? Math.min(1, fittedScale) : fittedScale
    const staysCentered = mode === 'automatic' && nextScale === 1 && (stageHeight + h) / 2 <= visibleHeight
    const y = staysCentered ? 0 : (visibleHeight - stageHeight) / 2
    fitMode.current = mode
    setScale(nextScale)
    setOffset(previous => previous.x === 0 && previous.y === y ? previous : { x: 0, y })
  }, [natural, edit.rotation, hasNavigation])
  const fitWindow = (): void => fit('window')
  useLayoutEffect(() => { if (open) fit() }, [fit, identity, open])
  useEffect(() => {
    const element = stage.current
    if (!element || !open) return
    const observer = new ResizeObserver(() => fit())
    observer.observe(element)
    if (dock.current) observer.observe(dock.current)
    return () => observer.disconnect()
  }, [fit, open])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !natural || !open) return
    const items = draft ?? edit.annotations
    const hasContent = items.length > 0 || Boolean(textEdit?.text)
    if (!hasContent) {
      if (canvasDrawn.current) {
        // Reassigning width drops the 2D backing bitmap instead of keeping a
        // full-resolution RGBA surface alive once all annotations are cleared.
        element.width = natural.naturalWidth
        canvasDrawn.current = false
      }
      return
    }
    const ctx = element.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, element.width, element.height)
    drawImageAnnotations(ctx, items)
    if (textEdit?.text) drawImageAnnotations(ctx, [{ id: 'pending-text', kind: 'text', ...textEdit, color, width }])
    canvasDrawn.current = true
  }, [natural, draft, edit, open, textEdit, color, width])

  const zoom = useCallback((factor: number): void => {
    if (!ready) return
    fitMode.current = null
    setScale(previous => Math.max(0.01, Math.min(10, previous * factor)))
  }, [ready])
  useEffect(() => {
    const element = stage.current
    if (!element || !open) return
    const wheel = (event: WheelEvent): void => { event.preventDefault(); if (!gesture.current) zoom(event.deltaY > 0 ? 1 / 1.15 : 1.15) }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [zoom, open])

  const position = (event: { clientX: number; clientY: number }): Point => {
    const box = stage.current!.getBoundingClientRect(), angle = edit.rotation * Math.PI / 180
    const x = event.clientX - box.left - box.width / 2 - offset.x
    const y = event.clientY - box.top - box.height / 2 - offset.y
    return { x: Math.max(0, Math.min(natural!.naturalWidth, (x * Math.cos(angle) + y * Math.sin(angle)) / scale + natural!.naturalWidth / 2)),
      y: Math.max(0, Math.min(natural!.naturalHeight, (-x * Math.sin(angle) + y * Math.cos(angle)) / scale + natural!.naturalHeight / 2)) }
  }
  const finishText = (): void => {
    // Keyboard completion also blurs the field; consume this edit only once.
    const value = textEditRef.current
    textEditRef.current = null
    if (value?.text.trim()) commit({ ...edit, annotations: [...edit.annotations, { id: crypto.randomUUID(), kind: 'text', point: value.point, text: value.text, fontSize: value.fontSize, color, width }] })
    setTextEdit(null)
  }
  const eraseAt = (annotations: readonly ImageAnnotation[], point: Point): readonly ImageAnnotation[] => {
    const index = annotations.findLastIndex(item => hitTestAnnotation(item, point, 8 / scale))
    return index < 0 ? annotations : annotations.filter((_, i) => i !== index)
  }
  const pointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!natural || busy || event.button !== 0 || textEdit) return
    event.preventDefault()
    const point = position(event)
    if (tool === 'text') { setTextEdit({ point, text: '', fontSize: Math.max(18, width * 6) }); return }
    event.currentTarget.setPointerCapture(event.pointerId)
    const common = { id: crypto.randomUUID(), color, width }
    const item: ImageAnnotation | undefined = tool === 'pen' ? { ...common, kind: 'pen', points: [point] }
      : tool === 'arrow' || tool === 'rectangle' || tool === 'ellipse' ? { ...common, kind: tool, start: point, end: point } : undefined
    const annotations = tool === 'eraser' ? eraseAt(edit.annotations, point) : edit.annotations
    gesture.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: offset, annotations, item }
    setDragging(tool === 'move')
    if (tool !== 'move') setDraft(item ? [...annotations, item] : annotations)
  }
  const scheduleMoveUpdate = (next: { offset?: Point; draft?: readonly ImageAnnotation[] }): void => {
    pendingMove.current = { ...(pendingMove.current ?? {}), ...next }
    if (moveFrame.current !== null) return
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = null
      const batch = pendingMove.current
      pendingMove.current = null
      if (!batch) return
      if (batch.offset) setOffset(batch.offset)
      if (batch.draft) setDraft(batch.draft)
    })
  }
  const pointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId) return
    if (tool === 'move') {
      fitMode.current = null
      scheduleMoveUpdate({ offset: { x: current.origin.x + event.clientX - current.start.x, y: current.origin.y + event.clientY - current.start.y } })
      return
    }
    const point = position(event)
    if (tool === 'eraser') current.annotations = eraseAt(current.annotations, point)
    else if (current.item?.kind === 'pen') {
      const last = current.item.points[current.item.points.length - 1]
      if (Math.hypot(point.x - last.x, point.y - last.y) < 1 / scale) return
      current.item = { ...current.item, points: [...current.item.points, point] }
    } else if (current.item && current.item.kind !== 'text') current.item = { ...current.item, end: point }
    scheduleMoveUpdate({ draft: current.item ? [...current.annotations, current.item] : current.annotations })
  }
  const pointerEnd = (event: React.PointerEvent<HTMLCanvasElement>, cancelled = false): void => {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId) return
    flushPendingMove()
    if (!cancelled && tool !== 'move') {
      const annotations = current.item ? [...current.annotations, current.item] : current.annotations
      if (current.item || annotations !== edit.annotations) commit({ ...edit, annotations })
    }
    gesture.current = null; setDraft(null); setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  useEffect(() => { textInput.current?.focus() }, [Boolean(textEdit)])

  const exportPng = async (): Promise<Blob> => {
    if (!natural) throw new Error('请等待图片加载完成')
    const output = document.createElement('canvas'), sideways = edit.rotation % 180 !== 0
    output.width = sideways ? natural.naturalHeight : natural.naturalWidth
    output.height = sideways ? natural.naturalWidth : natural.naturalHeight
    try {
      const ctx = output.getContext('2d')
      if (!ctx) throw new Error('无法创建图片画布')
      ctx.translate(output.width / 2, output.height / 2); ctx.rotate(edit.rotation * Math.PI / 180)
      ctx.translate(-natural.naturalWidth / 2, -natural.naturalHeight / 2)
      ctx.drawImage(natural, 0, 0); drawImageAnnotations(ctx, edit.annotations)
      return await new Promise((resolve, reject) => output.toBlob(blob => blob ? resolve(blob) : reject(new Error('图片导出失败')), 'image/png'))
    } finally {
      output.width = 0
      output.height = 0
    }
  }
  const uneditedOriginal = !edit.annotations.length && edit.rotation === 0 ? originalReference : undefined
  const exportImage = async (action: 'copy' | 'save' | 'reference' | 'apply'): Promise<void> => {
    if (busyRef.current || !natural) return
    busyRef.current = true
    // Delay the full-dock disabled state so instant actions like copying an image
    // do not flash every toolbar button to 35% opacity and jump the footer text.
    if (busyTimerRef.current) clearTimeout(busyTimerRef.current)
    busyTimerRef.current = setTimeout(() => { busyTimerRef.current = null; setBusy(true) }, 150)
    try {
      const original = action === 'reference' || action === 'save'
        ? uneditedOriginal
        : action === 'copy' && uneditedOriginal?.mimeType === 'image/png' ? uneditedOriginal : undefined
      const file = original ? new File([original.bytes], title, { type: original.mimeType })
        : new File([await exportPng()], pngName(title), { type: 'image/png' })
      if (action === 'copy') { await writeClipboardImage(file); toast.success('已复制图片') }
      else if (action === 'save') {
        const url = URL.createObjectURL(file), link = document.createElement('a')
        link.href = url; link.download = file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000)
      } else if (action === 'apply' && onApply) { await onApply(file); toast.success('已应用到待发送图片') }
      else if (action === 'reference' && receiver.current) { await receiver.current.addImage(file, undefined, original?.source, original?.sourceAttachment); toast.success('已添加到当前会话') }
      else throw new Error('当前没有可接收图片的会话')
      // A native save dialog can still be cancelled after download starts.
      if (action !== 'save') updateHistory(previous => ({ ...previous, exported: edit }))
      if (action === 'apply' || action === 'reference') {
        if ([...histories].some(([key, value]) => key !== identity && hasUnexportedEdits(value))) setConfirmClose(true)
        else onClose()
      }
    } catch (error) {
      const detail = ipcErrorMessage(error).trim()
      if (action === 'copy') {
        const friendly = detail && /\p{Script=Han}/u.test(detail) ? detail : '复制图片失败，请重试或改用“保存图片”。'
        toast.error(friendly)
      } else {
        toast.error(detail || '图片导出失败，请重试')
      }
    }
    finally {
      if (busyTimerRef.current) { clearTimeout(busyTimerRef.current); busyTimerRef.current = null }
      busyRef.current = false
      setBusy(false)
    }
  }
  const close = (): void => { if (busyRef.current) return; if ([...histories.values()].some(hasUnexportedEdits) || textEdit?.text.trim()) setConfirmClose(true); else onClose() }
  const blankPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    blankPress.current = null
    const owner = event.currentTarget.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
    // A click dismissing an open color/width menu belongs only to that menu.
    if (event.target !== event.currentTarget || event.button !== 0 || !event.isPrimary || busyRef.current || textEdit || getTopOverlayId() !== owner) return
    blankPress.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, moved: false, released: false }
  }
  const blankPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const press = blankPress.current
    // Remember any drag, including one that returns to its starting point.
    if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.start.x, event.clientY - press.start.y) > 4) press.moved = true
  }
  const blankPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    blankPointerMove(event)
    const press = blankPress.current
    if (!press || press.pointerId !== event.pointerId || event.button !== 0 || event.target !== event.currentTarget ||
      document.elementFromPoint(event.clientX, event.clientY) !== event.currentTarget || press.moved) { blankPress.current = null; return }
    press.released = true
  }
  const blankClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const press = blankPress.current
    blankPress.current = null
    // Wait for click so dismissal cannot send a trailing click to the app below.
    if (event.target === event.currentTarget && event.button === 0 && press?.released && !press.moved) close()
  }
  const navigate = (direction: 'previous' | 'next'): void => {
    if (busyRef.current || textEdit || confirmClose || gesture.current) return
    if (direction === 'previous' && canPrevious) onPrevious?.()
    if (direction === 'next' && canNext) onNext?.()
    // A boundary button becomes disabled after navigation; keep keyboard focus
    // on the canvas so the opposite arrow still works immediately.
    stage.current?.focus()
  }
  const keydownHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  keydownHandlerRef.current = (event: KeyboardEvent): void => {
    if (event.isComposing) return
    if (event.key === 'Escape' && textEdit && event.target === textInput.current) {
      event.preventDefault(); event.stopImmediatePropagation(); textEditRef.current = null; setTextEdit(null); stage.current?.focus(); return
    }
    const panel = stage.current?.closest<HTMLElement>('.modal')
    const owner = panel?.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
    if (!panel || !owner || getTopOverlayId() !== owner) return
    // Removing the focused branch trigger can briefly send the next key to body. Only the
    // active viewer may handle an unclaimed arrow; nested menus and text controls keep theirs.
    const unclaimedArrow = (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      (event.target === document.body || event.target === document.documentElement)
    if (!unclaimedArrow && !(event.target instanceof Node && panel.contains(event.target))) return
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.defaultPrevented || busyRef.current || gesture.current || confirmClose) return
    const command = event.ctrlKey || event.metaKey, lower = event.key.toLowerCase()
    if (command && lower === 'z') { event.preventDefault(); event.stopPropagation(); if (event.shiftKey) redo(); else undo() }
    else if (command && lower === 'y') { event.preventDefault(); event.stopPropagation(); redo() }
    else if (command && lower === 'c') { event.preventDefault(); event.stopPropagation(); void exportImage('copy') }
    else if (command && lower === 's') { event.preventDefault(); event.stopPropagation(); void exportImage('save') }
    else if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.15) }
    else if (event.key === '-') { event.preventDefault(); zoom(1 / 1.15) }
    else if (event.key === '0') { event.preventDefault(); fitWindow() }
    else if (event.key === 'ArrowLeft' && canPrevious) { event.preventDefault(); navigate('previous') }
    else if (event.key === 'ArrowRight' && canNext) { event.preventDefault(); navigate('next') }
  }
  useEffect(() => {
    if (!open) return
    const key = (event: KeyboardEvent): void => keydownHandlerRef.current(event)
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [open])
  const { menu } = useDocumentContextMenu(stage, { identity: src ?? title, path: filePath, root, active: open && ready && !busy && !textEdit,
    hasContent: false, getExtraItems: () => [
      { id: 'copy-image', label: '复制图片', onSelect: () => void exportImage('copy') },
      { id: 'save-image', label: '另存为', onSelect: () => void exportImage('save') }
    ] })

  const disabled = !ready || busy || Boolean(textEdit)
  const textPlacement = (): { left: number; top: number; width: number } => {
    const box = stage.current
    if (!box || !natural || !textEdit) return { left: 12, top: 12, width: 260 }
    const angle = edit.rotation * Math.PI / 180, x = textEdit.point.x - natural.naturalWidth / 2, y = textEdit.point.y - natural.naturalHeight / 2
    const inputWidth = Math.min(280, box.clientWidth - 24)
    const left = Math.max(12, Math.min(box.clientWidth - inputWidth - 12, box.clientWidth / 2 + offset.x + (x * Math.cos(angle) - y * Math.sin(angle)) * scale))
    let top = Math.max(12, Math.min(box.clientHeight - 100, box.clientHeight / 2 + offset.y + (x * Math.sin(angle) + y * Math.cos(angle)) * scale))
    if (dock.current) {
      const stageBox = box.getBoundingClientRect(), toolbar = dock.current.getBoundingClientRect()
      if (left + inputWidth > toolbar.left - stageBox.left && left < toolbar.right - stageBox.left && top + 100 > toolbar.top - stageBox.top)
        top = Math.max(12, toolbar.top - stageBox.top - 100)
    }
    return { left, top, width: inputWidth }
  }
  return <Dialog title={title} hideHeader className={`modal--image-preview modal--image-editor ${className}`} open={open} closeDisabled={busy} onClose={close}>
    <div className="image-editor" aria-busy={busy} onClick={event => event.stopPropagation()}>
      <div ref={stage} className={`image-editor__stage${dragging ? ' is-dragging' : ''}`} tabIndex={0} aria-label="图片画布" onDoubleClick={() => { if (tool === 'move') fitWindow() }}
        onPointerDown={blankPointerDown} onPointerMove={blankPointerMove} onPointerUp={blankPointerUp} onClick={blankClick}
        onPointerLeave={() => { blankPress.current = null }} onPointerCancel={() => { blankPress.current = null }}
        onLostPointerCapture={() => { if (!blankPress.current?.released) blankPress.current = null }}>
        {natural ? <div className="image-editor__surface" style={{ width: natural.naturalWidth, height: natural.naturalHeight,
          transform: `translate(${offset.x}px, ${offset.y}px) rotate(${edit.rotation}deg) scale(${scale})` }}>
          <img src={src!} alt={title} draggable={false} decoding="async" />
          <canvas key={identity ?? src ?? 'canvas'} ref={canvas} className="image-editor__canvas" width={natural.naturalWidth} height={natural.naturalHeight}
            aria-label="图片标注画布" style={{ cursor: tool === 'move' ? dragging ? 'grabbing' : 'grab' : tool === 'text' ? 'text' : 'crosshair' }}
            onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event => pointerEnd(event)} onPointerCancel={event => pointerEnd(event, true)} onLostPointerCapture={event => pointerEnd(event, true)} />
        </div> : !failure && !loadError && placeholderSrc ? <div className="image-editor__placeholder" aria-busy="true">
          <img src={placeholderSrc} alt={title} draggable={false} decoding="async" />
          <span className="image-editor__placeholder-badge" role="status">正在加载原图…</span>
        </div> : <div className="image-editor__status" role={failure || loadError ? 'alert' : 'status'}>{failure || loadError || '正在加载图片…'}{loadError && onRetry && <button type="button" className="btn" onClick={onRetry}>重新加载原图</button>}</div>}
          {textEdit ? <textarea ref={textInput} className="image-editor__text" aria-label="标注文字" placeholder="输入文字" value={textEdit.text} wrap="off"
            style={textPlacement()}
            onChange={event => setTextEdit({ ...textEdit, text: event.target.value })} onBlur={finishText}
            onKeyDown={event => { event.stopPropagation(); if (event.key === 'Escape') { event.preventDefault(); textEditRef.current = null; setTextEdit(null) }
              else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); finishText(); stage.current?.focus() } }} /> : null}
        {onPrevious ? <button type="button" className="image-editor__nav image-editor__nav--previous" aria-label="上一张" title="上一张（←）" disabled={!canPrevious || busy || Boolean(textEdit) || confirmClose} onClick={() => navigate('previous')}><Icon name="chevron-left" size={20} /></button> : null}
        {onNext ? <button type="button" className="image-editor__nav image-editor__nav--next" aria-label="下一张" title="下一张（→）" disabled={!canNext || busy || Boolean(textEdit) || confirmClose} onClick={() => navigate('next')}><Icon name="chevron-right" size={20} /></button> : null}
      </div>
      <div ref={dock} className="image-editor__dock">
      {confirmClose ? <div className="image-editor__notice" role="alert"><span>标注尚未导出，要放弃这些编辑吗？</span>
        <button type="button" onClick={() => setConfirmClose(false)}>继续编辑</button><button type="button" onClick={() => { setHistories(new Map()); setTextEdit(null); setConfirmClose(false); onClose() }}>放弃标注</button></div> : null}
      <div className="image-editor__toolbar" role="toolbar" aria-label="图片标注工具">
        <div className="image-editor__group" role="group" aria-label="标注工具">
          {TOOLS.map(item => <button key={item.id} type="button" className="image-editor__tool" title={item.label} aria-label={item.label}
            aria-pressed={tool === item.id} disabled={disabled} onClick={() => setTool(item.id)}><MarkupIcon name={item.id} /></button>)}
        </div>
        <div className="image-editor__group image-editor__style" role="group" aria-label="标注样式">
          <ImageColorPicker value={color} onChange={setColor} disabled={disabled || !open} />
          <ImageStrokePicker value={width} onChange={setWidth} disabled={disabled} />
        </div>
        <div className="image-editor__group" role="group" aria-label="编辑历史">
          <button type="button" className="image-editor__tool" aria-label="撤销" title="撤销（Ctrl/⌘+Z）" disabled={disabled || history.index === 0} onClick={undo}><MarkupIcon name="undo" /></button>
          <button type="button" className="image-editor__tool" aria-label="重做" title="重做（Ctrl/⌘+Shift+Z）" disabled={disabled || history.index === history.snapshots.length - 1} onClick={redo}><MarkupIcon name="redo" /></button>
        </div>
        <div className="image-editor__actions">
          <button type="button" className="image-editor__action" disabled={disabled} onClick={() => void exportImage('copy')}><Icon name="copy" size={15} />复制图片</button>
          {receiver.current ? <button type="button" className="image-editor__action" disabled={disabled} onClick={() => void exportImage('reference')}><Icon name="chat-outline" size={15} />引用到会话</button> : null}
          {onApply ? <button type="button" className="image-editor__action image-editor__action--primary" disabled={disabled || !dirty} onClick={() => void exportImage('apply')}><Icon name="check" size={15} />应用编辑</button> : null}
        </div>
      </div>
      <footer className="image-editor__footer">
        <div className="image-editor__details">
          <span className="image-editor__title" title={title}>{title}</span>
          {positionLabel ? <span className="image-editor__position" aria-label={`图片位置 ${positionLabel}`}>{positionLabel}</span> : null}
          {relatedControl}
          <span className="image-editor__hint" role="status">{busy ? '正在导出图片…' : textEdit ? 'Ctrl/⌘+Enter 完成文字' : `${natural ? `${natural.naturalWidth} × ${natural.naturalHeight}` : ''}${dirty ? ' · 已编辑' : ''}`}</span>
        </div>
        <div className="image-editor__view-tools" role="group" aria-label="图片视图">
          <button type="button" className="image-editor__tool" aria-label="缩小" title="缩小（−）" disabled={!ready} onClick={() => zoom(1 / 1.15)}><Icon name="minus" size={16} /></button>
          <button type="button" className="image-editor__zoom" aria-label="实际大小" title="实际大小（100%）" disabled={!ready} onClick={() => { fitMode.current = null; setScale(1); setOffset({ x: 0, y: 0 }) }}>{Math.round(scale * 100)}%</button>
          <button type="button" className="image-editor__tool" aria-label="放大" title="放大（+）" disabled={!ready} onClick={() => zoom(1.15)}><Icon name="plus" size={16} /></button>
          <button type="button" className="image-editor__tool" aria-label="适应窗口" title="适应窗口（0）" disabled={!ready} onClick={fitWindow}><Icon name="fit-screen" size={16} /></button>
          <button type="button" className="image-editor__tool" aria-label="旋转 90°" title="顺时针旋转 90°" disabled={disabled} onClick={() => commit({ ...edit, rotation: (edit.rotation + 90) % 360 })}><Icon name="rotate-clockwise" size={18} /></button>
          <button type="button" className="image-editor__tool" aria-label="另存为" title={uneditedOriginal ? '另存原图（Ctrl/⌘+S）' : '另存为 PNG（Ctrl/⌘+S）'} disabled={disabled} onClick={() => void exportImage('save')}><Icon name="download" size={18} /></button>
        </div>
        <button type="button" className="image-editor__tool image-editor__close" aria-label="关闭" title="关闭（Esc）" disabled={busy} onClick={close}><Icon name="close" size={18} /></button>
      </footer>
      </div>
    </div>{menu}
  </Dialog>
}
