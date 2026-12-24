import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { getEngineSource, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { copyIntoWorkspace, sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { cancelAttachmentUpload, uploadAttachment } from '@renderer/core/engine/client'
import { attachmentSha256 } from '@renderer/core/engine/chat-send-request'
import { attachmentIdentity, reorderAttachments } from './attachment-references'

/**
 * 聊天附件（图片 / 文本 / 文档）
 *
 * 上传链路：渲染层的 File / Blob 出于浏览器安全模型拿不到真实磁盘路径，
 * 因此把字节流经 IPC 落盘到工作区的 `.ae/attachments/`，再把**相对路径**
 * 交给引擎 —— 引擎的 `/workspace` 白名单只认工作区内的路径，这样它才能读回。
 *
 * 支持三种入口：回形针按钮选文件、拖拽到输入框、直接粘贴（截图/复制的文件）。
 */

/** 单文件上限：超大文件上传会长时间卡住，且几乎没有模型能消费 */
const MAX_FILE_BYTES = 20 * 1024 * 1024
const UPLOAD_TIMEOUT_MS = 120_000

/** Count Unicode characters only until the attachment threshold is crossed. */
export function shouldAttachPastedText(text: string): boolean {
  let count = 0
  for (const _character of text) if (++count > 1_000) return true
  return false
}

export type FoldedTextSource = 'paste' | 'note'

/** Keep the first meaningful line in the persisted name so folded text stays recognizable. */
export function createPastedTextFile(text: string, source: FoldedTextSource = 'paste'): File {
  let title = ''
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (!line.trim()) continue
    title = line.trim().replace(/^#+\s*/, '').replace(/[\\/:*?"<>|-]/g, '').trim()
    break
  }
  let excerpt = '', count = 0
  // A filename needs only its prefix; segmenting the whole attachment creates
  // unnecessary work and allocations for very long single-line documents.
  for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(title)) {
    excerpt += part.segment
    if (++count === 48) break
  }
  const prefix = source === 'note' ? '备忘录文本' : '粘贴的文本'
  return new File([text], `${prefix}${excerpt ? `-${excerpt}` : ''}.txt`, {
    type: 'text/plain;charset=utf-8'
  })
}

/** 图片类型：imageOnly 入口校验 */
const IMAGE_RE = /^image\//

/** 读取 File 的字节（结构化克隆经 IPC 传递，主进程侧是 Uint8Array） */
async function readBytes(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer())
}

/** File reads and local IPC have no abort contract; stop waiting and ignore their late results. */
function waitForUpload<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('附件上传已取消'))
    // Attach both handlers even if cancellation already won, so a late IPC
    // rejection is consumed instead of becoming an unhandled rejection.
    operation.then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) }
    )
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** Capture the Engine-owned session workspace immediately before a remote upload.
 * The server rejects the request if this root/epoch changes while the bytes are
 * in flight, so attachments cannot land in a newly selected workspace. */
async function remoteWorkspaceBinding(sessionId: string, root: string | null): Promise<{ workspaceRoot: string; bindingEpoch: string }> {
  const context = await sessionWorkspaceContext(sessionId, root)
  if (!context.epoch) throw new Error('远端引擎未提供工作区绑定版本，请升级远端引擎后重试')
  return { workspaceRoot: context.root, bindingEpoch: context.epoch }
}

interface PendingUpload {
  id: string
  file: File
  controller: AbortController
}

export interface UseAttachmentsResult {
  /** 已上传、待随下一条消息发出的附件 */
  attachments: ChatAttachment[]
  /** 是否有文件正在上传 */
  uploading: boolean
  /** 首个处理中或排队中的文件，用于定位等待项。 */
  uploadingFileName: string | null
  uploadingCount: number
  /** 取消所有未完成上传，保留已经成功添加的附件。 */
  cancelUpload: () => void
  /** 拖拽悬停在输入区（用于高亮） */
  dragging: boolean
  /** 隐藏的 <input type="file">，由 pick() 触发 */
  fileInputRef: RefObject<HTMLInputElement | null>
  /** 选择本地文件（回形针按钮） */
  pick: () => void
  /** 移除一个已上传附件 */
  remove: (path: string) => void
  reorder: (ids: readonly string[]) => void
  /** Move newly uploaded or legacy document receipts into the authored draft once. */
  inlinePendingFiles: (insert: (file: ChatAttachment) => boolean) => void
  removeSubmitted: (submitted: readonly ChatAttachment[]) => void
  /** 清空（发送后调用） */
  clear: () => void
  /** 明确拒收后恢复已上传附件；捕获的回调仅能恢复到原工作区与会话。 */
  restore: (files: readonly ChatAttachment[]) => void
  /** 接收来自拖拽 / 粘贴的 File 列表 */
  accept: (files: File[]) => void
  /** 图片编辑/引用等待实际上传；仅能替换仍在当前草稿中的原附件。 */
  addImage: (file: File, replacePath?: string) => Promise<void>
  /** Preserve the paste's captured insertion range until its TXT upload succeeds. */
  addPastedText: (text: string, source?: FoldedTextSource) => Promise<ChatAttachment>
  /** 拖拽进入 / 离开输入区 */
  setDragging: (value: boolean) => void
  /** 最近一次失败原因，保留到关闭、再次上传或切换会话。 */
  error: string | null
  clearError: () => void
}

export function useAttachments(root: string | null, sessionId = '', imageOptions: {
  active?: boolean
  onReplace?: (previous: ChatAttachment, next: ChatAttachment) => void
  loadDraft?: () => readonly ChatAttachment[]
  onChange?: (files: readonly ChatAttachment[]) => void
} = {}): UseAttachmentsResult {
  const [attachments, setAttachmentState] = useState<ChatAttachment[]>([])
  const attachmentsRef = useRef(attachments)
  const draftCallbacks = useRef(imageOptions)
  draftCallbacks.current = imageOptions
  // Upload completion and a same-frame send/remove must agree on which draft
  // objects still exist, before React commits the next render.
  const setAttachments = useCallback((next: ChatAttachment[] | ((previous: ChatAttachment[]) => ChatAttachment[]), notify = true): void => {
    const files = typeof next === 'function' ? next(attachmentsRef.current) : next
    attachmentsRef.current = files
    setAttachmentState(files)
    if (notify) draftCallbacks.current.onChange?.(files)
  }, [])
  const [pendingUploads, setPendingUploads] = useState<Array<{ id: string; fileName: string }>>([])
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const renderSource = getEngineSource()
  const generationRef = useRef(0)
  // Sending clears the upload generation, but rejection may still restore the
  // completed attachments in that same scope. Scope identity therefore has a
  // separate lifetime, including A→B→A navigation and unmounts.
  const scopeRef = useRef({ root, sessionId, source: renderSource, active: true })
  if (scopeRef.current.root !== root || scopeRef.current.sessionId !== sessionId || scopeRef.current.source !== renderSource) {
    scopeRef.current = { root, sessionId, source: renderSource, active: true }
  }
  const scope = scopeRef.current
  const imageLifetime = useRef({ scope, active: imageOptions.active !== false })
  if (imageLifetime.current.scope !== scope || imageLifetime.current.active !== (imageOptions.active !== false))
    imageLifetime.current = { scope, active: imageOptions.active !== false }
  const imageOwner = imageLifetime.current
  const imageReplacement = useRef(imageOptions.onReplace)
  imageReplacement.current = imageOptions.onReplace
  const pendingUploadsRef = useRef(new Map<string, PendingUpload>())

  useEffect(() => {
    scope.active = true
    return () => { scope.active = false }
  }, [scope])

  const syncPendingUploads = useCallback(() => {
    setPendingUploads([...pendingUploadsRef.current.values()].map(({ id, file }) => ({ id, fileName: file.name })))
  }, [])

  const abortUploads = useCallback((notify = true) => {
    for (const task of pendingUploadsRef.current.values()) {
      task.controller.abort(new DOMException('附件上传已取消', 'AbortError'))
    }
    pendingUploadsRef.current.clear()
    if (notify) setPendingUploads([])
  }, [])
  const cancelUpload = useCallback(() => abortUploads(), [abortUploads])

  const clear = useCallback((notify = true) => {
    generationRef.current++
    abortUploads()
    setAttachments([], notify)
    setDragging(false)
    setError(null)
  }, [abortUploads, setAttachments])

  const restore = useCallback((files: readonly ChatAttachment[]): void => {
    const isCurrent = (): boolean => scope.active && scope === scopeRef.current && scope.source === getEngineSource()
    if (!files.length || !isCurrent()) return
    setAttachments(previous => {
      if (!isCurrent()) return previous
      const paths = new Set(previous.map(file => file.path))
      const uploadIds = new Set(previous.flatMap(file => file.remoteUploadId ? [file.remoteUploadId] : []))
      const restored: ChatAttachment[] = []
      for (const file of files) {
        if (paths.has(file.path) || file.remoteUploadId && uploadIds.has(file.remoteUploadId)) continue
        paths.add(file.path)
        if (file.remoteUploadId) uploadIds.add(file.remoteUploadId)
        restored.push(file)
      }
      return restored.length ? [...previous, ...restored] : previous
    })
  }, [scope, setAttachments])

  useEffect(() => {
    // Restoring a scope must not persist the transient empty list over its draft.
    clear(false)
    setAttachments((draftCallbacks.current.loadDraft?.() ?? []).map(file => ({ ...file, attachmentId: attachmentIdentity(file) })), false)
    const off = subscribeEngineSource(() => clear(false))
    return () => { generationRef.current++; abortUploads(false); off() }
  }, [root, sessionId, renderSource, clear, abortUploads, setAttachments])

  const accept = useCallback(
    (files: File[]) => {
      if (files.length === 0 || renderSource !== getEngineSource()) return
      const remote = isRemoteEngine()
      if (remote && !sessionId) {
        setError('请先建立远端会话，再上传附件')
        return
      }
      if (!remote && !root) {
        setError('请先打开一个项目目录，附件需要落盘到工作区')
        return
      }

      const generation = generationRef.current
      const isCurrent = (): boolean => generation === generationRef.current && renderSource === getEngineSource()
      const tasks: PendingUpload[] = []
      setError(null)
      for (const file of files) {
        if (file.size > MAX_FILE_BYTES) {
          setError(`「${file.name}」超过 20MB，已跳过`)
          continue
        }
        const task: PendingUpload = { id: crypto.randomUUID(), file, controller: new AbortController() }
        pendingUploadsRef.current.set(task.id, task)
        tasks.push(task)
      }
      syncPendingUploads()
      void (async () => {
        // A batch remains sequential to avoid retaining many 20 MB buffers at once.
        // Separate paste/drop batches are independent and share the same pending registry.
        for (const task of tasks) {
          const { file, controller, id } = task
          const { signal } = controller
          let remoteRequestStarted = false
          let timer: number | undefined
          const cancelRemote = (): void => {
            if (!remoteRequestStarted) return
            // Cancellation must never strand the renderer if the bridge is already gone.
            try { void cancelAttachmentUpload(id).catch(() => undefined) } catch { /* transport closed */ }
          }
          signal.addEventListener('abort', cancelRemote, { once: true })
          try {
            if (!isCurrent() || signal.aborted) continue
            timer = window.setTimeout(() => controller.abort(new DOMException('附件上传超时，请重试', 'TimeoutError')), UPLOAD_TIMEOUT_MS)
            const binding = remote ? await waitForUpload(remoteWorkspaceBinding(sessionId, root), signal) : undefined
            const data = await waitForUpload(readBytes(file), signal)
            if (!isCurrent() || signal.aborted) continue
            const sha256 = await waitForUpload(attachmentSha256(data.slice().buffer), signal)
            if (!isCurrent() || signal.aborted) continue
            const existing = attachmentsRef.current.find(
              item => item.sha256 === sha256 && item.size === data.byteLength && (!remote || Boolean(item.remoteUploadId))
            )
            if (existing) continue
            remoteRequestStarted = remote
            const result = remote
              ? await waitForUpload(uploadAttachment({ requestId: id, sessionId, ...(binding ?? {}), fileName: file.name, type: file.type || 'application/octet-stream', data }), signal)
              : await waitForUpload(copyIntoWorkspace({ root: root as string, fileName: file.name, data }), signal)
            if (!isCurrent() || signal.aborted) continue
            const attachmentPath = 'relativePath' in result ? result.relativePath : result.path
            setAttachments((prev) => prev.some(item => item.path === attachmentPath || (item.sha256 === sha256 && item.size === result.size && (!remote || Boolean(item.remoteUploadId))))
              ? prev
              : [
                ...prev,
                {
                  attachmentId: id,
                  path: attachmentPath,
                  ...(remote && 'remoteUploadId' in result ? { remoteUploadId: result.remoteUploadId } : {}),
                  name: file.name,
                  type: file.type || 'application/octet-stream',
                  size: result.size,
                  sha256
                }
              ])
          } catch (e) {
            if (!isCurrent()) continue
            const reason: unknown = signal.aborted ? signal.reason : e
            if (reason instanceof Error && reason.name === 'AbortError') continue
            setError(`上传「${file.name}」失败：${ipcErrorMessage(reason)}`)
          } finally {
            window.clearTimeout(timer)
            signal.removeEventListener('abort', cancelRemote)
            // A cancelled/cleared task can finish after a new batch has started.
            // Only remove its own entry; never reset another batch's busy state.
            if (pendingUploadsRef.current.get(id) === task) {
              pendingUploadsRef.current.delete(id)
              if (isCurrent()) syncPendingUploads()
            }
          }
        }
      })()
    },
    [root, renderSource, sessionId, syncPendingUploads, setAttachments]
  )

  const addFile = useCallback(async (file: File, replacePath?: string, imageOnly = false): Promise<ChatAttachment> => {
    const generation = generationRef.current
    const isCurrent = (): boolean => scope.active && scope === scopeRef.current &&
      generation === generationRef.current && scope.source === getEngineSource() && imageOwner.active && imageOwner === imageLifetime.current
    const assertCurrent = (): void => { if (!isCurrent()) throw new Error(imageOnly ? '会话或工作区已变化，请重新打开图片' : '会话或工作区已变化，请重新粘贴文本') }
    assertCurrent()
    const remote = isRemoteEngine()
    if (imageOnly && !IMAGE_RE.test(file.type)) throw new Error('仅支持添加图片')
    if (file.size > MAX_FILE_BYTES) throw new Error(`「${file.name}」超过 20MB，${imageOnly ? '请缩小图片后重试' : '请缩小文件后重试'}`)
    if (remote && !sessionId) throw new Error('请先建立远端会话，再上传附件')
    if (!remote && !root) throw new Error('请先打开一个项目目录，附件需要落盘到工作区')
    const original = replacePath === undefined ? undefined : attachmentsRef.current.find(item => item.path === replacePath)
    if (replacePath !== undefined && !original) throw new Error('原附件已不在待发送列表中，请重新打开图片')

    const task: PendingUpload = { id: crypto.randomUUID(), file, controller: new AbortController() }
    const { id, controller } = task, { signal } = controller
    let remoteRequestStarted = false
    const cancelRemote = (): void => {
      if (!remoteRequestStarted) return
      try { void cancelAttachmentUpload(id).catch(() => undefined) } catch { /* transport closed */ }
    }
    pendingUploadsRef.current.set(id, task)
    syncPendingUploads()
    setError(null)
    signal.addEventListener('abort', cancelRemote, { once: true })
    const timer = window.setTimeout(() => controller.abort(new DOMException('附件上传超时，请重试', 'TimeoutError')), UPLOAD_TIMEOUT_MS)
    try {
      const binding = remote ? await waitForUpload(remoteWorkspaceBinding(sessionId, root), signal) : undefined
      const data = await waitForUpload(readBytes(file), signal)
      assertCurrent()
      signal.throwIfAborted()
      const sha256 = await waitForUpload(attachmentSha256(data.slice().buffer), signal)
      assertCurrent()
      signal.throwIfAborted()
      if (!original) {
        const existing = attachmentsRef.current.find(
          item => item.sha256 === sha256 && item.size === data.byteLength && (!remote || Boolean(item.remoteUploadId))
        )
        if (existing) return existing
      }
      remoteRequestStarted = remote
      const result = remote
        ? await waitForUpload(uploadAttachment({ requestId: id, sessionId, ...(binding ?? {}), fileName: file.name, type: file.type, data }), signal)
        : await waitForUpload(copyIntoWorkspace({ root: root!, fileName: file.name, data }), signal)
      assertCurrent()
      signal.throwIfAborted()
      // Removing or sending the original while editing must not silently turn
      // a replacement into a new attachment, or revive a submitted draft.
      if (original && !attachmentsRef.current.includes(original)) throw new Error('原附件已被移除或发送，请重新添加编辑后的图片')
      const attachment: ChatAttachment = {
        attachmentId: original ? attachmentIdentity(original) : id,
        ...(!imageOnly ? { inlineReference: true } : {}),
        path: 'relativePath' in result ? result.relativePath : result.path,
        ...('remoteUploadId' in result ? { remoteUploadId: result.remoteUploadId } : {}),
        name: file.name, type: file.type, size: result.size, sha256
      }
      if (original) imageReplacement.current?.(original, attachment)
      setAttachments(previous => original ? previous.map(item => item === original ? attachment : item) : previous.some(item => item.path === attachment.path) ? previous : [...previous, attachment])
      return attachment
    } catch (error) {
      const reason: unknown = signal.aborted ? signal.reason : error
      if (isCurrent() && !(reason instanceof Error && reason.name === 'AbortError')) {
        setError(`上传「${file.name}」失败：${ipcErrorMessage(reason)}`)
      }
      throw reason instanceof Error ? reason : new Error(ipcErrorMessage(reason))
    } finally {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', cancelRemote)
      if (pendingUploadsRef.current.get(id) === task) {
        pendingUploadsRef.current.delete(id)
        if (isCurrent()) syncPendingUploads()
      }
    }
  }, [root, sessionId, scope, imageOwner, setAttachments, syncPendingUploads])

  const addImage = useCallback(async (file: File, replacePath?: string): Promise<void> => {
    await addFile(file, replacePath, true)
  }, [addFile])
  const addPastedText = useCallback((text: string, source: FoldedTextSource = 'paste'): Promise<ChatAttachment> => addFile(createPastedTextFile(text, source)), [addFile])

  const pick = useCallback(() => {
    if (renderSource !== getEngineSource()) return
    if (isRemoteEngine() && !sessionId) {
      setError('请先建立远端会话，再上传附件')
      return
    }
    if (!isRemoteEngine() && !root) {
      setError('请先打开一个项目目录，附件需要落盘到工作区')
      return
    }
    inputRef.current?.click()
  }, [root, renderSource, sessionId])

  const remove = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((item) => item.path !== path))
  }, [setAttachments])
  const reorder = useCallback((ids: readonly string[]) => {
    setAttachments(previous => reorderAttachments(previous, ids))
  }, [setAttachments])
  const inlinePendingFiles = useCallback((insert: (file: ChatAttachment) => boolean): void => {
    if (!scope.active || scope !== scopeRef.current || scope.source !== getEngineSource()) return
    const files = attachmentsRef.current.filter(file => !file.type.startsWith('image/') && !file.inlineReference)
    if (!files.length) return
    // Read the live receipt list, since a scope-restoring effect can run before
    // React renders the new session's attachments. Persist only after the
    // inserted mentions have reached the owner's draft callbacks.
    const ids = new Set(files.filter(file => insert(file)).map(attachmentIdentity))
    if (!ids.size) return
    setAttachments(previous => previous.map(file => ids.has(attachmentIdentity(file)) ? { ...file, inlineReference: true } : file))
  }, [scope, setAttachments])
  const removeSubmitted = useCallback((submitted: readonly ChatAttachment[]) => {
    setAttachments(prev => prev.filter(item => !submitted.includes(item)))
  }, [setAttachments])
  const clearError = useCallback(() => setError(null), [])

  return {
    attachments,
    uploading: pendingUploads.length > 0,
    uploadingFileName: pendingUploads[0]?.fileName ?? null,
    uploadingCount: pendingUploads.length,
    cancelUpload,
    dragging,
    fileInputRef: inputRef,
    pick,
    remove,
    reorder,
    inlinePendingFiles,
    removeSubmitted,
    clear,
    restore,
    accept,
    addImage,
    addPastedText,
    setDragging,
    error,
    clearError
  }
}
