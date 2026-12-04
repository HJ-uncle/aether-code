import { useCallback, useMemo, useSyncExternalStore, type JSX } from 'react'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { CanvasImageViewer } from '../../canvas/CanvasImageViewer'
import { useSessionCanvas } from '../../canvas/CanvasSessionProvider'
import type { CanvasBoard } from '../../canvas/canvas-board'
import { AttachmentPreviewDialog, type AttachmentPreview } from './AttachmentChip'
import { attachmentPreviewOrigin } from './attachment-preview-origin'

interface Props {
  root: string | null
  sessionId?: string
  messageId: string
  runId?: string
  preview: AttachmentPreview
  images: ChatAttachment[]
  onNavigate: (file: ChatAttachment) => void
  onClose: () => void
}
/** Read the immutable relation graph only while a sent attachment is open; draft previews stay editable. */
export function SentAttachmentPreview(props: Props): JSX.Element | null {
  const canvas = useSessionCanvas()
  return props.sessionId &&
    canvas?.sessionId === props.sessionId &&
    props.preview.file.type.startsWith('image/') ? (
    <BoundAttachment {...props} sessionId={props.sessionId} board={canvas.board} />
  ) : (
    <AttachmentPreviewDialog {...props} />
  )
}
function BoundAttachment({
  board,
  ...props
}: Props & { sessionId: string; board: CanvasBoard }): JSX.Element | null {
  const {
    sessionId,
    messageId,
    runId,
    preview: { file }
  } = props
  const getImages = useCallback(() => board.previewImages(sessionId), [board, sessionId])
  const images = useSyncExternalStore(board.subscribe, getImages)
  const origin = useMemo(
    () => attachmentPreviewOrigin(images, { sessionId, messageId, runId }, file),
    [images, sessionId, messageId, runId, file]
  )
  return origin ? (
    <CanvasImageViewer
      board={board}
      sessionId={sessionId}
      initialRef={origin}
      onClose={props.onClose}
    />
  ) : (
    <AttachmentPreviewDialog {...props} />
  )
}
