export interface PendingUpload {
  id: string
  file: File
  sessionId: string
  path: string
  root: string | null | undefined
  binding?: { expectedRoot: string; bindingEpoch?: string }
  status: 'queued' | 'waiting-workspace' | 'uploading' | 'failed'
  error?: string
  signal: AbortSignal
}

export function uploadFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/WORKSPACE_RECOVERY_REQUIRED|无法安全恢复/.test(message)) return '工作区暂时无法恢复，附件已保留，请稍后重试。'
  if (/WORKSPACE_LEASE_BUSY|Resource is busy|工作区.*繁忙/i.test(message)) return '工作区暂时繁忙，附件已保留，请稍后重试。'
  if (/WORKSPACE_BINDING_CHANGED|binding changed|工作区.*变化/i.test(message)) return '工作区已变化，请确认位置后重新添加附件。'
  if (/EACCES|EPERM|权限不足/.test(message)) return '无法写入附件，请检查工作区权限。'
  if (/ENOSPC|空间不足/.test(message)) return '存储空间不足，请清理后重试。'
  if (/超时|timeout/i.test(message)) return '附件上传超时，请重试。'
  if (/^(?:「.*」的格式暂不支持|「.*」超过 20 MB，请缩小文件后重试|远端引擎未提供工作区绑定版本，请升级远端引擎后重试)$/.test(message)) return message
  return '附件上传失败，请重试或移除。'
}

type Run = (item: PendingUpload, uploading: () => void) => Promise<unknown>

// One instance per engine connection. Keep File objects out of persisted drafts.
export class AttachmentUploadQueue {
  private jobs = new Map<string, { item: PendingUpload; controller: AbortController }>()
  private tails = new Map<string, Promise<void>>()
  private listeners = new Set<() => void>()
  private snapshot: PendingUpload[] = []
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  read = () => this.snapshot
  private publish(): void {
    this.snapshot = Array.from(this.jobs.values(), ({ item }) => ({ ...item }))
    for (const listener of this.listeners) listener()
  }
  add(sessionId: string, root: PendingUpload['root'], file: File, path: string, run: Run): Promise<void> {
    const controller = new AbortController()
    const item: PendingUpload = { id: crypto.randomUUID(), file, sessionId, root, path, status: 'queued', signal: controller.signal }
    this.jobs.set(item.id, { item, controller })
    return this.schedule(item, run)
  }
  retry(id: string, run: Run): Promise<void> | undefined {
    const item = this.jobs.get(id)?.item
    if (item?.status === 'failed') return this.schedule(item, run)
    return undefined
  }
  remove = (id: string): void => {
    const job = this.jobs.get(id)
    if (!job) return
    this.jobs.delete(id)
    job.controller.abort()
    this.publish()
  }
  retain(keep: (sessionId: string) => boolean): void {
    for (const { item } of this.jobs.values()) if (!keep(item.sessionId)) this.remove(item.id)
  }
  private schedule(item: PendingUpload, run: Run): Promise<void> {
    item.status = 'queued'
    item.error = undefined
    this.publish()
    const { sessionId, signal } = item
    const next = (this.tails.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (signal.aborted) return
      item.status = 'waiting-workspace'
      this.publish()
      try {
        await run(item, () => {
          signal.throwIfAborted()
          item.status = 'uploading'
          this.publish()
        })
        this.jobs.delete(item.id)
      } catch (error) {
        item.status = 'failed'
        item.error = uploadFailure(error)
      }
      if (!signal.aborted) this.publish()
    }).finally(() => {
      if (this.tails.get(sessionId) === next) this.tails.delete(sessionId)
    })
    this.tails.set(sessionId, next)
    return next
  }
}
