import { formatUnsavedFileSummary, UNSAVED_FILE_SUMMARY_LIMIT } from '@renderer/core/editor/close-confirmation'

export { formatUnsavedFileSummary, UNSAVED_FILE_SUMMARY_LIMIT }

export type UnsavedPreviewGuardKind = 'switch-session' | 'close-panel' | 'close-tab'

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
  saveAll: (paths?: readonly string[]) => Promise<UnsavedPreviewSaveAllResult>
  discardAll: (paths?: readonly string[]) => void
}

export interface UnsavedPreviewDialogState {
  kind: UnsavedPreviewGuardKind
  files: DirtyPreviewFile[]
  targetPaths?: readonly string[]
  saving: boolean
  error: string
}

function normalizePathKey(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase()
}

function matchesTargetPaths(filePath: string, targetPaths?: readonly string[]): boolean {
  if (!targetPaths) return true
  const normalized = normalizePathKey(filePath)
  return targetPaths.some(item => normalizePathKey(item) === normalized)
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

export function collectDirtyPreviewFiles(targetPaths?: readonly string[]): DirtyPreviewFile[] {
  const result: DirtyPreviewFile[] = []
  const seen = new Set<string>()
  for (const handler of handlers) {
    for (const file of handler.getDirtyFiles()) {
      if (!matchesTargetPaths(file.path, targetPaths)) continue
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

export function confirmUnsavedPreviewChanges(
  kind: UnsavedPreviewGuardKind,
  options?: { paths?: readonly string[] }
): Promise<boolean> {
  const targetPaths = options?.paths
  const files = collectDirtyPreviewFiles(targetPaths)
  if (files.length === 0) return Promise.resolve(true)
  if (pendingResolve) {
    pendingResolve(false)
    pendingResolve = null
  }
  dialogState = { kind, files, targetPaths, saving: false, error: '' }
  notify()
  return new Promise<boolean>(resolve => {
    pendingResolve = resolve
  })
}

export async function resolveUnsavedPreviewDialog(action: 'save' | 'discard' | 'cancel'): Promise<void> {
  if (!dialogState || !pendingResolve) return
  const finish = pendingResolve
  const targetPaths = dialogState.targetPaths
  if (action === 'cancel') {
    dialogState = null
    pendingResolve = null
    notify()
    finish(false)
    return
  }
  if (action === 'discard') {
    for (const handler of handlers) handler.discardAll(targetPaths)
    dialogState = null
    pendingResolve = null
    notify()
    finish(true)
    return
  }
  dialogState = { ...dialogState, saving: true, error: '' }
  notify()
  for (const handler of handlers) {
    const result = await handler.saveAll(targetPaths)
    if (!result.ok) {
      const files = collectDirtyPreviewFiles(targetPaths)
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
