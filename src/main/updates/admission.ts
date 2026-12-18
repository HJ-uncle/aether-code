import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'

let frozen = false
let runtimeBusy = (): boolean => false
export function observeRuntimeChanges(busy: () => boolean): void { runtimeBusy = busy }
export function updateFrozen(): boolean { return frozen }
export function assertUpdateAdmission(): void {
  if (frozen) throw new Error('正在准备安装更新，请稍后重试。')
}

// One ordered private IPC pipe: even a timeout while the child is stalled queues
// release behind freeze. Never release a newer attempt with a stale receipt.
export async function freezeAdmissions(child: ChildProcess, signal: AbortSignal): Promise<() => void> {
  assertUpdateAdmission()
  if (runtimeBusy()) throw new Error('正在切换或导入引擎，请稍后更新。')
  const channel = 'aether:update-gate:1', id = randomUUID()
  frozen = true
  return new Promise((resolve, reject) => {
    let released = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', fail)
      child.off('disconnect', fail); child.off('exit', fail); child.off('message', receive)
    }
    const release = (): void => {
      if (released) return
      released = true
      cleanup()
      frozen = false
      try { if (child.connected) child.send({ channel, action: 'release', id }, () => {}) } catch { /* child disconnected */ }
    }
    const fail = (): void => {
      release()
      reject(new Error('未能暂停引擎任务准入，已推迟更新。'))
    }
    const receive = (message: unknown): void => {
      if (!message || typeof message !== 'object') return
      const ack = message as Record<string, unknown>
      if (ack.channel !== channel || ack.action !== 'frozen' || ack.id !== id) return
      if (ack.accepted !== true || signal.aborted || !child.connected) return fail()
      cleanup()
      resolve(release)
    }
    if (!child.connected || signal.aborted) return fail()
    child.on('message', receive); child.once('disconnect', fail); child.once('exit', fail)
    signal.addEventListener('abort', fail, { once: true })
    try { child.send({ channel, action: 'freeze', id }, error => { if (error) fail() }) } catch { fail() }
  })
}
