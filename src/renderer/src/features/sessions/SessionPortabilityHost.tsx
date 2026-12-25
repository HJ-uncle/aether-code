import { useEffect, useRef, useState, type JSX } from 'react'
import type { SessionImportPickResult } from '@shared/session-portability'
import { isEngineReady } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { SessionExportDialog } from './SessionExportDialog'
import { SessionImportDialog } from './SessionImportDialog'
import {
  subscribeSessionPortabilityRequests,
  type SessionPortabilityDialogRequest
} from './session-portability'
import './session-portability.css'

const BUNDLE_EXT = '.aether-session'

function findDroppedBundleFile(dataTransfer: DataTransfer | null): File | null {
  if (!dataTransfer?.files?.length) return null
  for (let i = 0; i < dataTransfer.files.length; i++) {
    const file = dataTransfer.files.item(i)
    if (file && file.name.toLowerCase().endsWith(BUNDLE_EXT)) return file
  }
  return null
}

function hasBundleDragItem(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  if (findDroppedBundleFile(dataTransfer)) return true
  if (dataTransfer.items) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i]
      if (item.kind === 'file') {
        const file = item.getAsFile()
        if (file?.name?.toLowerCase().endsWith(BUNDLE_EXT)) return true
      }
    }
  }
  return false
}

/**
 * Top-level host for session export/import dialogs and global `.aether-session` drag-and-drop.
 * Stays completely inert (zero DOM) until an export, import, or bundle drop is triggered.
 */
export function SessionPortabilityHost({
  onOpenSession
}: {
  onOpenSession: (sessionId: string) => void
}): JSX.Element | null {
  const [active, setActive] = useState<SessionPortabilityDialogRequest | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const dropMotion = useMotionPresence(dragActive)
  const dragDepth = useRef(0)

  useEffect(() => subscribeSessionPortabilityRequests(req => {
    if (!isEngineReady()) {
      toast.warning('请先等待引擎就绪后再导出或导入会话')
      return
    }
    setActive(req)
  }), [])

  useEffect(() => {
    const onDragEnter = (event: DragEvent): void => {
      if (!hasBundleDragItem(event.dataTransfer)) return
      event.preventDefault()
      dragDepth.current++
      setDragActive(true)
    }
    const onDragOver = (event: DragEvent): void => {
      if (!dragActive && !hasBundleDragItem(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (): void => {
      if (dragDepth.current <= 0) return
      dragDepth.current--
      if (dragDepth.current === 0) setDragActive(false)
    }
    const onDrop = (event: DragEvent): void => {
      const file = findDroppedBundleFile(event.dataTransfer)
      dragDepth.current = 0
      setDragActive(false)
      if (!file) return
      event.preventDefault()
      event.stopPropagation()
      if (!isEngineReady()) {
        toast.warning('请先等待引擎就绪后再导入会话包')
        return
      }
      void window.aether.sessionPortability.authorizeDroppedBundle(file)
        .then((picked: SessionImportPickResult) => {
          if (!picked.canceled && picked.filePath) {
            setActive({ kind: 'import', file: picked })
          }
        })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : String(err))
        })
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [dragActive])

  if (!active && !dropMotion.present) return null

  return (
    <>
      {dropMotion.present ? (
        <div className="session-portability-drop" {...dropMotion.motionProps} data-motion-axis="y" aria-hidden="true">
          <div className="session-portability-drop__card">
            <Icon name="download" size={28} />
            <div className="session-portability-drop__title">松开以导入 Aether 会话包</div>
            <div className="session-portability-drop__desc">支持完整上下文与工作空间预检，同会话覆盖支持一键撤回</div>
          </div>
        </div>
      ) : null}

      {active?.kind === 'export' ? (
        <SessionExportDialog
          sessionId={active.sessionId}
          onClose={() => setActive(null)}
        />
      ) : null}

      {active?.kind === 'import' ? (
        <SessionImportDialog
          initialFile={active.file}
          onOpenSession={onOpenSession}
          onClose={() => setActive(null)}
        />
      ) : null}
    </>
  )
}
