import type { UpdatePreferences, UpdateSnapshot, InstallRequest } from '../../shared/updates'
import type { Release, createProvider } from './provider'

import { parseCompatibility, type DataCompatibility } from './compatibility'

export const defaults: UpdatePreferences = {
  autoCheck: true,
  autoDownload: true,
  installOnExit: true,
  channel: 'stable'
}
export function preferences(base: UpdatePreferences, patch: unknown): UpdatePreferences {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('更新设置无效')
  for (const [key, value] of Object.entries(patch)) {
    if (
      key === 'channel'
        ? value !== 'stable' && value !== 'beta'
        : !['autoCheck', 'autoDownload', 'installOnExit'].includes(key) ||
          typeof value !== 'boolean'
    )
      throw new Error('更新设置无效')
  }
  return { ...base, ...patch }
}

interface Packages {
  target: string
  previous: string
  targetSha512: string
  previousSha512: string
  version: string
}
interface Dependencies {
  provider: ReturnType<typeof createProvider> | null
  publish: (state: UpdateSnapshot) => void
  save: (value: UpdatePreferences) => void
  blocked: (contract: DataCompatibility) => Promise<string | null>
  acquire: (signal: AbortSignal) => Promise<() => void>
  interrupted: () => Promise<string | null>
  quarantined: (version: string) => boolean
  prepare: (input: Packages & { restart: boolean }) => Promise<(clean: boolean) => void>
  quit: () => void
}

export class UpdateManager {
  private state: UpdateSnapshot
  private release?: Release
  private packages?: Packages
  private request?: AbortController
  private releaseGate?: () => void
  private recoveryRevision = 0
  private recoveryBlock: string | null = '正在核对上次更新。'
  private restart = false
  private closing = false
  private authorize?: (clean: boolean) => void
  constructor(
    currentVersion: string,
    prefs: UpdatePreferences,
    private readonly deps: Dependencies
  ) {
    this.state = {
      currentVersion,
      targetVersion: null,
      preferences: prefs,
      revision: 0,
      phase: deps.provider ? 'idle' : 'disabled',
      error: null,
      receivedBytes: 0,
      totalBytes: null
    }
  }
  snapshot(): UpdateSnapshot {
    return this.state
  }
  private update(patch: Partial<UpdateSnapshot>): UpdateSnapshot {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 }
    this.deps.publish(this.state)
    return this.state
  }
  configure(patch: unknown): UpdateSnapshot {
    if (this.closing || this.restart || !this.deps.provider) return this.state
    const next = preferences(this.state.preferences, patch)
    this.deps.save(next)
    if (next.channel === this.state.preferences.channel) return this.update({ preferences: next })
    this.request?.abort()
    this.request = undefined
    this.release = this.packages = undefined
    return this.update({
      preferences: next,
      phase: 'idle',
      targetVersion: null,
      receivedBytes: 0,
      totalBytes: null,
      error: null
    })
  }
  async reconcile(): Promise<string | null> {
    const revision = ++this.recoveryRevision
    const reason = await this.deps
      .interrupted()
      .catch(() => '无法核对上次安装结果，请先修复客户端。')
    if (revision !== this.recoveryRevision) return this.recoveryBlock
    const prior = this.recoveryBlock
    this.recoveryBlock = reason
    if (reason) {
      this.release = this.packages = undefined
      this.update({
        phase: 'failed',
        error: reason,
        targetVersion: null,
        totalBytes: null,
        receivedBytes: 0
      })
    } else if (prior && this.state.error === prior) this.update({ phase: 'idle', error: null })
    return reason
  }
  async check(automatic = false): Promise<UpdateSnapshot> {
    const { provider } = this.deps
    if (
      this.closing ||
      this.restart ||
      !provider ||
      this.request ||
      (automatic && !this.state.preferences.autoCheck)
    )
      return this.state
    const request = (this.request = new AbortController())
    this.update({ phase: 'checking', error: null })
    try {
      if ((await this.reconcile()) || request.signal.aborted) return this.state
      const release = await provider.check(
        this.state.preferences.channel,
        this.state.currentVersion,
        AbortSignal.any([request.signal, AbortSignal.timeout(30000)])
      )
      if (request.signal.aborted) return this.state
      this.release = this.packages = undefined
      if (!release)
        return this.update({
          phase: 'idle',
          targetVersion: null,
          receivedBytes: 0,
          totalBytes: null
        })
      if (
        this.deps.quarantined(release.version) ||
        release.rollback?.version !== this.state.currentVersion
      ) {
        return this.update({
          phase: 'failed',
          targetVersion: null,
          error: '版本已隔离或没有与当前版本兼容的回退包。'
        })
      }
      if (!parseCompatibility(release.compatibility))
        return this.update({
          phase: 'failed',
          targetVersion: null,
          error: '无法确认数据兼容性或迁移不可逆，已阻止自动更新。'
        })
      this.release = release
      this.update({
        phase: 'available',
        targetVersion: release.version,
        receivedBytes: 0,
        totalBytes: release.size + release.rollback.size
      })
      if (automatic && this.state.preferences.autoDownload) {
        this.request = undefined
        return this.download()
      }
    } catch {
      if (!request.signal.aborted)
        this.update({
          phase: this.packages ? 'ready' : 'failed',
          error: '更新检查失败，请稍后重试。'
        })
    } finally {
      if (this.request === request) this.request = undefined
    }
    return this.state
  }
  async download(): Promise<UpdateSnapshot> {
    const { provider } = this.deps
    const release = this.release
    if (
      !provider ||
      !release?.rollback ||
      this.closing ||
      this.restart ||
      this.request ||
      this.packages
    )
      return this.state
    const request = (this.request = new AbortController())
    const total = release.size + release.rollback.size
    this.update({ phase: 'downloading', error: null, receivedBytes: 0 })
    let last = 0
    const fetchPackage = async (item: Release, offset: number): Promise<string> => {
      request.signal.throwIfAborted()
      return provider.download(item, request.signal, (received) => {
        if (request.signal.aborted || (Date.now() - last < 200 && received < item.size)) return
        last = Date.now()
        this.update({
          receivedBytes: offset + received,
          phase: offset + received === total ? 'verifying' : 'downloading'
        })
      })
    }
    try {
      const previous = await fetchPackage(release.rollback, 0)
      const target = await fetchPackage(release, release.rollback.size)
      request.signal.throwIfAborted()
      this.packages = {
        previous,
        target,
        version: release.version,
        targetSha512: release.sha512,
        previousSha512: release.rollback.sha512
      }
      this.update({ phase: 'ready', receivedBytes: total })
    } catch {
      if (this.request === request)
        this.update(
          request.signal.aborted
            ? { phase: 'available' }
            : { phase: 'failed', error: '下载或校验失败，请检查网络和磁盘空间后重试。' }
        )
    } finally {
      if (this.request === request) this.request = undefined
    }
    return this.state
  }
  cancel(): UpdateSnapshot {
    if (['downloading', 'verifying'].includes(this.state.phase)) this.request?.abort()
    return this.state
  }
  async install(input: InstallRequest): Promise<UpdateSnapshot> {
    if (
      !this.packages ||
      this.request ||
      this.restart ||
      this.closing ||
      input?.expectedVersion !== this.packages.version
    )
      return this.state
    if (input.mode === 'on-exit') return this.configure({ installOnExit: true })
    if (input.mode !== 'restart') throw new Error('更新方式无效')
    this.restart = true
    this.update({ phase: 'preparing', error: null })
    const reason = await this.reserve().catch(() => '无法冻结新任务，已推迟更新。')
    if (this.closing) return this.state
    if (reason) {
      this.restart = false
      return this.update({ phase: 'deferred', error: reason })
    }
    this.deps.quit()
    return this.state
  }
  private async blocker(): Promise<string | null> {
    const contract = this.release?.compatibility
    return contract ? this.deps.blocked(contract) : '缺少数据兼容性声明。'
  }
  private async reserve(): Promise<string | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6000)
    try {
      const reason = (await this.reconcile()) || (await this.blocker())
      if (reason || this.closing) return reason
      controller.signal.throwIfAborted()
      const release = await this.deps.acquire(controller.signal)
      if (controller.signal.aborted || this.closing) {
        release()
        return '更新准备已取消。'
      }
      this.releaseGate = release
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  async prepareExit(): Promise<boolean> {
    if (this.closing) return false
    this.closing = true
    this.request?.abort()
    if (!this.packages || this.request || (!this.restart && !this.state.preferences.installOnExit))
      return false
    const packages = this.packages
    const controller = new AbortController()
    let accepted = false
    let timer: NodeJS.Timeout | undefined
    const prepare = async (): Promise<boolean> => {
      if (this.restart && !this.releaseGate) return false
      if (
        this.deps.quarantined(packages.version) ||
        (await this.reconcile()) ||
        controller.signal.aborted
      )
        return false
      if (!this.releaseGate) {
        const release = await this.deps.acquire(controller.signal)
        if (controller.signal.aborted) {
          release()
          return false
        }
        this.releaseGate = release
      }
      if ((await this.blocker()) || controller.signal.aborted) return false
      const finish = await this.deps.prepare({ ...packages, restart: this.restart })
      if (
        controller.signal.aborted ||
        (await this.blocker().catch(() => '无法确认任务状态')) ||
        controller.signal.aborted
      ) {
        finish(false)
        return false
      }
      this.authorize = finish
      return true
    }
    try {
      accepted = await Promise.race([
        prepare(),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 6000)
        })
      ])
      return accepted
    } finally {
      clearTimeout(timer)
      if (!accepted) {
        controller.abort()
        this.releaseGate?.()
        this.releaseGate = undefined
      }
    }
  }
  finishExit(clean: boolean): void {
    const finish = this.authorize
    this.authorize = undefined
    // A committed shutdown owns the lock until the process actually exits.
    try {
      finish?.(clean)
    } finally {
      if (!clean) this.releaseGate?.()
      this.releaseGate = undefined
    }
  }
}
