export type UnsavedPreviewGuardKind = 'switch-session' | 'close-panel'

export interface DirtyPreviewFile {
  key: string
  path: string
  name: string
  conflict: 'modified' | 'deleted' | null
}

export interface UnsavedPreviewSaveAllResult {
  ok: boolean
  conflictPath?: string
  conflictName?: string
  error?: string
}

export interface UnsavedPreviewHandler {
  getDirtyFiles: () => DirtyPreviewFile[]
  saveAll: () => Promise<UnsavedPreviewSaveAllResult>
  discardAll: () => void
}

export interface UnsavedPreviewDialogState {
  kind: UnsavedPreviewGuardKind
  files: DirtyPreviewFile[]
  saving: boolean
  error: string
}

export function formatUnsavedFileSummary(
  names: readonly string[],
  maxVisible = 5
): { visible: string[]; extraCount: number; summary: string } {
  const visible = names.slice(0, maxVisible)
  const extraCount = Math.max(0, names.length - maxVisible)
  const summary = extraCount > 0 ? `${visible.join('、')} 等 ${names.length} 个文件` : visible.join('、')
  return { visible, extraCount, summary }
}

const handlers = new Set<UnsavedPreviewHandler>()
const listeners = new Set<() => void>()
let dialogState: UnsavedPreviewDialogState | null = null
let pendingResolve: ((proceed: boolean) => void) | null = null

function notify(): void {
  for (const listener of listeners) listener()
}

export function registerUnsavedPreviewHandler(handler: UnsavedPreviewHandler): () => void {
  handlers.add(handler)
  return () => { handlers.delete(handler) }
}

export function collectDirtyPreviewFiles(): DirtyPreviewFile[] {
  const result: DirtyPreviewFile[] = []
  const seen = new Set<string>()
  for (const handler of handlers) {
    for (const file of handler.getDirtyFiles()) {
      if (seen.has(file.key)) continue
      seen.add(file.key)
      result.push(file)
    }
  }
  return result
}

export function subscribeUnsavedPreviewDialog(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getUnsavedPreviewDialogState(): UnsavedPreviewDialogState | null {
  return dialogState
}

export function confirmUnsavedPreviewChanges(kind: UnsavedPreviewGuardKind): Promise<boolean> {
  const files = collectDirtyPreviewFiles()
  if (files.length === 0) return Promise.resolve(true)
  if (pendingResolve) {
    pendingResolve(false)
    pendingResolve = null
  }
  dialogState = { kind, files, saving: false, error: '' }
  notify()
  return new Promise<boolean>(resolve => {
    pendingResolve = resolve
  })
}

export async function resolveUnsavedPreviewDialog(action: 'save' | 'discard' | 'cancel'): Promise<void> {
  if (!dialogState || !pendingResolve) return
  const finish = pendingResolve
  if (action === 'cancel') {
    dialogState = null
    pendingResolve = null
    notify()
    finish(false)
    return
  }
  if (action === 'discard') {
    for (const handler of handlers) handler.discardAll()
    dialogState = null
    pendingResolve = null
    notify()
    finish(true)
    return
  }
  dialogState = { ...dialogState, saving: true, error: '' }
  notify()
  for (const handler of handlers) {
    const result = await handler.saveAll()
    if (!result.ok) {
      const files = collectDirtyPreviewFiles()
      const message = result.conflictName
        ? `「${result.conflictName}」存在外部修改冲突，已中止操作，请先处理冲突或选择放弃更改。`
        : (result.error || '保存失败，请检查文件权限后重试。')
      dialogState = { ...dialogState, files, saving: false, error: message }
      notify()
      return
    }
  }
  dialogState = null
  pendingResolve = null
  notify()
  finish(true)
}
