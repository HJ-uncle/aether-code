import { useRef, useState, type DragEvent, type JSX } from 'react'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { AttachmentChip } from './AttachmentChip'
import { ATTACHMENT_CHIP_DRAG_TYPE, inlineAttachmentDragId } from './attachment-editor-transfer'
import { ATTACHMENT_DRAG_TYPE, type AttachmentReference } from './attachment-references'
import './attachment-references.css'

export interface AttachmentStripDropTarget {
  id: string
  after: boolean
}

interface AttachmentStripProps {
  root: string | null
  sessionId?: string
  references: readonly AttachmentReference[]
  onRemove: (file: ChatAttachment) => void
  onReorder: (ids: string[]) => void
  onDropInlineAttachment?: (id: string, target?: AttachmentStripDropTarget) => void
  acceptingInlineAttachmentId?: string | null
  onDragStateChange?: (id: string | null) => void
  onPreview: (file: ChatAttachment, src: string | null) => void
  disabled?: boolean
}

function resolveInlineDropId(event: DragEvent, acceptingInlineAttachmentId?: string | null): string | null {
  if (!acceptingInlineAttachmentId || !event.dataTransfer.types.includes(ATTACHMENT_CHIP_DRAG_TYPE)) return null
  const parsedId = inlineAttachmentDragId(event.dataTransfer.getData(ATTACHMENT_CHIP_DRAG_TYPE))
  if (parsedId && parsedId !== acceptingInlineAttachmentId) return null
  return parsedId ?? acceptingInlineAttachmentId
}

/** A strip drop reorders or returns inline chips to the strip; an editor drop moves the card inline. */
export function AttachmentStrip({
  root,
  sessionId,
  references,
  onRemove,
  onReorder,
  onDropInlineAttachment,
  acceptingInlineAttachmentId,
  onDragStateChange,
  onPreview,
  disabled = false
}: AttachmentStripProps): JSX.Element {
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<AttachmentStripDropTarget | null>(null)
  const [dropAtEnd, setDropAtEnd] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const draggedAt = useRef(Number.NEGATIVE_INFINITY)

  const acceptsStripCard = (event: DragEvent): boolean => !disabled && event.dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE)
  const acceptsInlineChip = (event: DragEvent): boolean =>
    !disabled && Boolean(onDropInlineAttachment && acceptingInlineAttachmentId) && event.dataTransfer.types.includes(ATTACHMENT_CHIP_DRAG_TYPE)

  const move = (id: string, target: number): void => {
    const ids = references.map(reference => reference.id)
    const from = ids.indexOf(id)
    if (disabled || from < 0 || target < 0 || target >= ids.length || target === from) return
    ids.splice(from, 1)
    ids.splice(target, 0, id)
    onReorder(ids)
    setAnnouncement(`${references[from].file.name} 已移到第 ${target + 1} 位`)
  }

  const cardDragOver = (event: DragEvent<HTMLDivElement>, id: string): void => {
    if (!acceptsStripCard(event) && !acceptsInlineChip(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    const bounds = event.currentTarget.getBoundingClientRect()
    setDropAtEnd(false)
    setDropTarget({ id, after: event.clientX >= bounds.left + bounds.width / 2 })
  }

  const cardDrop = (event: DragEvent<HTMLDivElement>, targetId: string): void => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const after = event.clientX >= bounds.left + bounds.width / 2
    if (acceptsInlineChip(event)) {
      const id = resolveInlineDropId(event, acceptingInlineAttachmentId)
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      setDropTarget(null)
      setDropAtEnd(false)
      onDropInlineAttachment?.(id, { id: targetId, after })
      return
    }
    if (!acceptsStripCard(event)) return
    let payload: unknown
    try { payload = JSON.parse(event.dataTransfer.getData(ATTACHMENT_DRAG_TYPE)) } catch { return }
    if (!payload || typeof payload !== 'object' || !('id' in payload) || typeof payload.id !== 'string') return
    const id = payload.id
    if (!references.some(reference => reference.id === id)) return
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(null)
    setDropAtEnd(false)
    if (id === targetId) return
    const remaining = references.filter(reference => reference.id !== id)
    const target = remaining.findIndex(reference => reference.id === targetId)
    if (target >= 0) move(id, target + (after ? 1 : 0))
  }

  const stripDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!acceptsStripCard(event) && !acceptsInlineChip(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget(null)
    // Do not highlight the whole strip when dropping the already-last card at the end is a no-op.
    const isAlreadyLast = Boolean(draggingId && references[references.length - 1]?.id === draggingId)
    setDropAtEnd(acceptsInlineChip(event) || !isAlreadyLast)
  }

  const stripDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (acceptsInlineChip(event)) {
      const id = resolveInlineDropId(event, acceptingInlineAttachmentId)
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      setDropTarget(null)
      setDropAtEnd(false)
      onDropInlineAttachment?.(id)
      return
    }
    if (!acceptsStripCard(event)) return
    let payload: unknown
    try { payload = JSON.parse(event.dataTransfer.getData(ATTACHMENT_DRAG_TYPE)) } catch { return }
    if (!payload || typeof payload !== 'object' || !('id' in payload) || typeof payload.id !== 'string') return
    const id = payload.id
    if (!references.some(reference => reference.id === id)) return
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(null)
    setDropAtEnd(false)
    move(id, references.length - 1)
  }

  const dropReady = !disabled && Boolean(onDropInlineAttachment && acceptingInlineAttachmentId)

  return <div
    className={`attachment-strip${dropReady ? ' is-drop-ready' : ''}${dropAtEnd ? ' is-drop-end' : ''}`}
    role="list"
    aria-label="当前附件"
    onDragOver={stripDragOver}
    onDrop={stripDrop}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDropTarget(null)
        setDropAtEnd(false)
      }
    }}
  >
    {references.map(reference => <div key={reference.id} role="listitem"
      className={`attachment-strip__item${reference.file.type.startsWith('image/') ? '' : ' attachment-strip__item--file'}${draggingId === reference.id ? ' is-dragging' : ''}${dropTarget?.id === reference.id ? dropTarget.after ? ' is-drop-after' : ' is-drop-before' : ''}`}
      data-attachment-id={reference.id} data-attachment-label={reference.label} draggable={!disabled}
      onDragStart={event => {
        if (disabled) { event.preventDefault(); return }
        event.dataTransfer.setData(ATTACHMENT_DRAG_TYPE, JSON.stringify({ id: reference.id }))
        event.dataTransfer.effectAllowed = 'move'
        const preview = event.currentTarget.querySelector<HTMLElement>('.attach-chip__image-btn')
        if (preview && typeof event.dataTransfer.setDragImage === 'function') {
          event.dataTransfer.setDragImage(preview, preview.offsetWidth / 2, preview.offsetHeight / 2)
        }
        setDraggingId(reference.id)
        onDragStateChange?.(reference.id)
      }}
      onDragEnd={() => { draggedAt.current = performance.now(); setDraggingId(null); setDropTarget(null); setDropAtEnd(false); onDragStateChange?.(null) }}
      onPointerDown={() => { draggedAt.current = Number.NEGATIVE_INFINITY }}
      onClickCapture={event => {
        // Chromium normally omits click after a native drag; avoid preview/delete if a platform emits it.
        if (event.detail > 0 && performance.now() - draggedAt.current < 200) { event.preventDefault(); event.stopPropagation() }
      }}
      onDragOver={event => cardDragOver(event, reference.id)} onDrop={event => cardDrop(event, reference.id)}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
      }}>
      <AttachmentChip root={root} sessionId={sessionId} file={reference.file} disabled={disabled}
        onRemove={() => onRemove(reference.file)} onPreview={onPreview} />
    </div>)}
    <span className="attachment-strip__announcement" role="status">{announcement}</span>
  </div>
}

interface AttachmentStripDockProps {
  acceptingInlineAttachmentId: string
  onDropInlineAttachment: (id: string) => void
  disabled?: boolean
}

/** Floating drop target shown only while dragging an inline attachment chip when the strip is empty. */
export function AttachmentStripDock({ acceptingInlineAttachmentId, onDropInlineAttachment, disabled = false }: AttachmentStripDockProps): JSX.Element {
  const [active, setActive] = useState(false)
  const accepts = (event: DragEvent<HTMLDivElement>): boolean =>
    !disabled && Boolean(acceptingInlineAttachmentId) && event.dataTransfer.types.includes(ATTACHMENT_CHIP_DRAG_TYPE)
  return (
    <div
      className={`attachment-strip-dock${active ? ' is-drop-active' : ''}`}
      data-attachment-strip-dock="true"
      role="region"
      aria-label="放回顶部附件栏"
      onDragOver={event => {
        if (!accepts(event)) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        setActive(true)
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setActive(false)
      }}
      onDrop={event => {
        if (!accepts(event)) return
        const id = resolveInlineDropId(event, acceptingInlineAttachmentId)
        if (!id) return
        event.preventDefault()
        event.stopPropagation()
        setActive(false)
        onDropInlineAttachment(id)
      }}
    >
      放回顶部附件栏
    </div>
  )
}
