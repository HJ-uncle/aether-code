export interface PendingUpload {
  id: string
  file: File
  sessionId: string
  path: string
  root: string | null | undefined
  independent?: boolean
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
  if (/SESSION_SCRATCH_BUSY/.test(message)) return '会话正在变更，请稍后重试。'
  if (/EACCES|EPERM|权限不足/.test(message)) return '无法写入附件，请检查工作区权限。'
  if (/ENOSPC|空间不足/.test(message)) return '存储空间不足，请清理后重试。'
  if (/超时|timeout/i.test(message)) return '附件上传超时，请重试。'
  if (/^(?:「.*」的格式暂不支持|「.*」超过 20 MB，请缩小文件后重试|远端引擎未提供工作区绑定版本，请升级远端引擎后重试)$/.test(message)) return message
  return '附件上传失败，请重试或移除。'
}

type Run = (item: PendingUpload, uploading: () => void) => Promise<unknown>

// The engine already waits up to 3s per lease. Only retry explicit busy
// rejections, never ambiguous transport failures or changed bindings.
const busyDelays = [200, 600, 1500]
function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

// One instance per engine connection. Keep File objects out of persisted drafts.
export class AttachmentUploadQueue {
  constructor(private readonly local = false) {}
  private jobs = new Map<string, { item: PendingUpload; controller: AbortController }>()
  private running = new Map<string, number>()
  private waiting = new Map<string, () => void>()
  // A slower card can finish after its successors, including after a manual retry.
  private order = new Map<string, Map<string, number>>()
  insertBefore(item: PendingUpload, attachments: { attachmentId?: string }[]): number {
    const order = this.order.get(item.sessionId)
    const rank = order?.get(item.id)
    if (!order || rank === undefined) return -1
    return attachments.findIndex(a => a.attachmentId && (order.get(a.attachmentId) ?? -1) > rank)
  }
  private forget(item: PendingUpload): void {
    this.jobs.delete(item.id)
    for (const job of this.jobs.values()) if (job.item.sessionId === item.sessionId) return
    this.order.delete(item.sessionId)
  }
  private drain(sessionId: string): void {
    let count = this.running.get(sessionId) ?? 0
    for (const [id, start] of this.waiting) {
      if (count >= (this.local ? 2 : 1)) break
      if (this.jobs.get(id)?.item.sessionId !== sessionId) continue
      this.waiting.delete(id)
      this.running.set(sessionId, ++count)
      start()
    }
  }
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
    const order = this.order.get(sessionId) ?? new Map<string, number>()
    order.set(item.id, order.size)
    this.order.set(sessionId, order)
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
    this.forget(job.item)
    job.controller.abort()
    const wake = this.waiting.get(id)
    this.waiting.delete(id)
    wake?.()
    this.publish()
  }
  retain(keep: (sessionId: string) => boolean): void {
    for (const { item } of this.jobs.values()) if (!keep(item.sessionId)) this.remove(item.id)
  }
  private schedule(item: PendingUpload, run: Run): Promise<void> {
    item.status = 'queued'
    item.error = undefined
    const { sessionId, signal } = item
    let started = false
    const ready = new Promise<void>(resolve => {
      this.waiting.set(item.id, () => { started = !signal.aborted; resolve() })
    })
    this.drain(sessionId)
    this.publish()
    return ready.then(async () => {
      if (signal.aborted) return
      for (let attempt = 0; !signal.aborted; attempt++) {
        item.status = 'waiting-workspace'
        this.publish()
        if (attempt) await waitForRetry(busyDelays[attempt - 1], signal)
        if (signal.aborted) return
        try {
          // Re-enter the normal owner and binding checks with the same file and path.
          await run(item, () => {
            signal.throwIfAborted()
            item.status = 'uploading'
            this.publish()
          })
          if (signal.aborted) return
          this.forget(item)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (this.local && !item.independent && attempt < busyDelays.length &&
            /\bWORKSPACE_LEASE_BUSY\b|Resource is busy: workspace session\b/i.test(message)) continue
          item.status = 'failed'
          item.error = uploadFailure(error)
        }
        break
      }
      if (!signal.aborted) this.publish()
    }).finally(() => {
      if (!started) return
      const remaining = this.running.get(sessionId)! - 1
      if (remaining) this.running.set(sessionId, remaining)
      else this.running.delete(sessionId)
      this.drain(sessionId)
    })
  }
}
