import { supportsRuntime, type DataCompatibility } from './compatibility'
import { freezeAdmissions } from './admission'
import { engineHost } from '../engine/host'
import { engineHeaders } from '../engine/protocol'
import { inspectQueueIdle } from '../session-next-turn-ipc'
import { hasLocalTerminals } from '../terminal/pty-service'
import { remoteTerminalService } from '../terminal/remote-terminal'

const unknown = '无法确认引擎及任务已空闲，已推迟更新。'
const terminal = '终端仍在运行或正在关闭，请关闭终端后再更新。'
const queue = '消息队列尚未清空或正在核对，已推迟更新。'
const terminalBusy = (): boolean => hasLocalTerminals() || remoteTerminalService.hasActivity()

// Acquisition has a deadline. A successful gate has no timer: the caller owns
// it through shutdown, including engineHost.stop() invalidating the transport.
export async function acquireUpdateGate(signal: AbortSignal): Promise<() => void> {
  const child = engineHost.ownedUpdateChild()
  if (!child || !child.connected) throw new Error(unknown)
  const attempt = AbortSignal.any([signal, engineHost.requestSignal, AbortSignal.timeout(8000)])
  const release = await freezeAdmissions(child, attempt)
  try {
    if (attempt.aborted) throw new Error(unknown)
    const blocker = await inspect(attempt)
    if (blocker || attempt.aborted || !child.connected || child !== engineHost.ownedUpdateChild())
      throw new Error(blocker || unknown)
    return release
  } catch (error) {
    release()
    throw error
  }
}

export async function inspectUpdateBlocker(contract?: DataCompatibility): Promise<string | null> {
  return inspect(undefined, contract)
}

async function inspect(
  attempt?: AbortSignal,
  contract?: DataCompatibility
): Promise<string | null> {
  try {
    if (terminalBusy()) return terminal
    const state = engineHost.getSnapshot(),
      epoch = engineHost.requestSignal
    if (
      state.mode !== 'embedded' ||
      state.adopted ||
      state.phase !== 'ready' ||
      !state.instanceId ||
      state.checkingConnection ||
      epoch.aborted
    )
      return unknown
    const url = new URL(state.baseUrl)
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      !url.port ||
      url.username ||
      url.password
    )
      return unknown
    const owner = engineHost.ownedAdminAccess()
    if (!owner) return unknown
    const deadline = AbortSignal.timeout(5000)
    const signal = AbortSignal.any(attempt ? [epoch, deadline, attempt] : [epoch, deadline])
    const idleQueue = await Promise.race([
      inspectQueueIdle(),
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    ])
    if (!idleQueue()) return queue
    const token = owner.token()
    if (!token || signal.aborted) return unknown
    const response = await fetch(`${url.origin}/desktop/update-readiness`, {
      headers: engineHeaders(token),
      signal,
      redirect: 'error',
      cache: 'no-store'
    })
    if (response.status !== 200) return unknown
    const envelope = (await response.json()) as {
      code?: number
      data?: {
        version?: number
        instanceId?: string
        idle?: boolean
        engineProfile?: unknown
        engineSchema?: unknown
      }
    }
    const data = envelope?.data,
      current = engineHost.getSnapshot()
    if (
      signal.aborted ||
      epoch !== engineHost.requestSignal ||
      !owner.token() ||
      current.checkingConnection ||
      current.phase !== 'ready' ||
      current.baseUrl !== state.baseUrl ||
      current.instanceId !== state.instanceId ||
      current.accountId !== state.accountId ||
      envelope?.code !== 200 ||
      data?.version !== 1 ||
      data.instanceId !== state.instanceId ||
      typeof data.idle !== 'boolean'
    )
      return unknown
    if (contract && !supportsRuntime(contract, data.engineProfile, data.engineSchema))
      return '引擎数据格式不兼容或迁移未完成，已推迟更新。'
    if (!data.idle) return '仍有任务、审批、后台作业或终端未结束，已推迟更新。'
    if (terminalBusy()) return terminal
    return idleQueue() ? null : queue
  } catch {
    return unknown
  }
}
