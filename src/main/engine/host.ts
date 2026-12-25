/** Main-process owner of one engine instance and its authenticated transport. */
import { app } from 'electron'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertUpdateAdmission } from '../updates/admission'
import { leaseAdminWindow } from './admin-lease'
import { parseSseBlock } from './sse'
import type { EngineRequestInput, EngineRequestResult, EngineSnapshot, StreamEvent } from '../../shared/ipc'
import { formatEngineStartupStage } from '../../shared/ipc'
import type { EngineRpcNotification } from '../../shared/engine-rpc'
import { isExplicitRequestRejection } from '../../shared/stream-event'
import type { EngineHealthDiagnostics, EngineHealthProbe } from '../../shared/engine-diagnostics'
import { getSettings } from '../settings-store'
import { logger } from './logger'
import { recordNativeDiagnostic } from '../native-diagnostics'
import { ensureEncryptionKey } from './secrets'
import { getEnvironmentRemoteInstanceToken, getRemoteInstanceToken } from './remote-token'
import { ConnectionProbeError, probeEngineMeta, probeEngineTools, probeRemoteConnection, recoverCommittedAccount, remoteProofCurrent, type RemoteConnectionProof } from './remote-probe'
import { authenticationIdentity, getRemoteAuth } from './remote-auth'
import { remoteAuthHeaders } from './remote-auth-contract'
import { remoteAuthTarget } from './remote-auth-contract'
import { readAccountCredential } from '../account/credential-store'
import { ensureAccountSession, type AccountTarget } from '../account/service'
import { assertTrustedCredentialTransport, CredentialTransportError } from '../account/transport-trust'
import { prepareRemoteChatBody, validateRemoteWorkspaceRoot } from './remote-workspace'
import { clearRemoteAttachments } from './remote-attachments'
import { verifyChatImageEditBase } from './read-workspace-attachment'
import { verifyChatMediaTurnOverrides } from './verify-media-turn-overrides'
import { verifyChatDirectMedia } from './verify-direct-media'
import { embeddedStartupStage } from './startup-diagnostics'
import { reserveAvailablePort } from './sdk/port-finder'
import { startProcess, type ProcessHandle } from './sdk/process-manager'
import {
  createLocalRpcCredentials,
  EngineRpcClient,
  isLocalRpcDisabled,
  type LocalRpcCredentials
} from './rpc-client'
import { OwnedProcessLedger } from './sdk/process-lifecycle'
import { waitUntilReady } from './sdk/readiness-probe'
import { isHealthProbeCurrent } from './health-probe'
import { engineDataFile, requireLocalRuntime, runtimeEnvironment } from './runtime'
import { getActiveRuntimeId } from './local-runtime-store'
import { ensureBundledEngineReady, needsBundledEngineExtraction, pinBundledRuntime } from './bundled-archive'
import {
  assertEngineHealth,
  engineIdentityOf,
  engineHeaders,
  engineTargetError,
  normalizeEnginePath,
  isAccountRequestPath,
  isChatSubmission,
  parseEngineMeta,
  remoteRequestError,
  remoteWorkspacePathError,
  subagentProtocolHeaders,
  type EngineMeta
} from './protocol'
import type { ToolProfile } from './tool-profile'
import type { NativeBrowserHostTransport } from '../browser/native-host-manager'

const PREFERRED_PORT = 12323
const STARTUP_TIMEOUT_MS = 60_000
const HEALTH_INTERVAL_MS = 5_000
/** Local embedded engines share host CPU/disk with builds; tolerate transient stalls. */
const EMBEDDED_HEALTH_TIMEOUT_MS = 10_000
const EMBEDDED_HEALTH_FAILURE_THRESHOLD = 6
const REMOTE_HEALTH_TIMEOUT_MS = 3_000
const REMOTE_HEALTH_FAILURE_THRESHOLD = 3

/** Remote links should survive short network flaps and service restarts. */
const REMOTE_RECONNECT_INITIAL_MS = 1_000
const REMOTE_RECONNECT_MAX_MS = 30_000

export interface EngineHostEvents {
  snapshot: (snapshot: EngineSnapshot) => void
  stream: (event: StreamEvent) => void
}

export class EngineHost extends EventEmitter {
  private handle: ProcessHandle | null = null
  private readonly ownedProcesses = new OwnedProcessLedger<ProcessHandle>()
  private stopping: Promise<EngineSnapshot> | null = null
  private snapshot: EngineSnapshot = {
    mode: 'embedded',
    phase: 'idle',
    installProgress: null,
    baseUrl: '',
    port: null,
    pid: null,
    adopted: false,
    entryPath: null,
    runtimeSource: null,
    version: null,
    dataDir: null,
    error: null, connectionIssue: null, reconnectAttempt: 0, checkingConnection: false,
    updatedAt: Date.now()
  }
  private healthTimer: ReturnType<typeof setInterval> | null = null
  private healthFailures = 0
  private healthLastSuccessAt: number | null = null
  private healthLastCheckedAt: number | null = null
  private healthLastLatencyMs: number | null = null
  private healthHistory: EngineHealthProbe[] = []
  private healthCheckOwner: AbortController | null = null
  private remoteReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private remoteReconnectAttempt = 0
  private remoteRetryReason: string | null = null
  /** Explicitly disabled by stop(); enabled while a remote target is selected. */
  private remoteReconnectEnabled = false
  private remoteTarget: { url: string; workspaceRoot: string } | null = null
  private starting: Promise<EngineSnapshot> | null = null
  private generation = 0
  private startupController: AbortController | null = null
  private transportController = new AbortController()
  // Credentials never enter snapshots, logs, or persisted settings. Token IPC is
  // handled only by dedicated main-process handlers and never returned to the renderer.
  private instanceToken = ''
  private activeRemoteWorkspaceRoot = ''
  private rpcClient: EngineRpcClient | null = null
  private rpcNotificationUnsubscribe: (() => void) | null = null
  private readonly rpcNotificationListeners = new Set<(notification: EngineRpcNotification) => void>()

  getSnapshot(): EngineSnapshot {
    return this.snapshot
  }

  isRpcReady(): boolean {
    return this.snapshot.mode === 'embedded' && this.rpcClient !== null && this.rpcClient.isReady()
  }

  getRpcClient(): EngineRpcClient | null {
    return this.snapshot.mode === 'embedded' ? this.rpcClient : null
  }

  onNotification(listener: (notification: EngineRpcNotification) => void): () => void {
    this.rpcNotificationListeners.add(listener)
    return () => {
      this.rpcNotificationListeners.delete(listener)
    }
  }

  async request<T = unknown>(
    input: EngineRequestInput,
    ownedSignal?: AbortSignal
  ): Promise<EngineRequestResult<T>> {
    const { executeEngineRequest } = await import('./client')
    return executeEngineRequest<T>(this, input, ownedSignal)
  }

  /** Diagnostics reuse the existing probes, so opening a monitor adds no HTTP heartbeat. */
  getHealthDiagnostics(): Omit<EngineHealthDiagnostics, 'activeStreams'> {
    return {
      source: 'desktop-http-probe',
      history: this.healthHistory.map(probe => ({ ...probe })),
      lastSuccessAt: this.healthLastSuccessAt,
      lastCheckedAt: this.healthLastCheckedAt,
      lastLatencyMs: this.healthLastLatencyMs,
      consecutiveFailures: this.healthFailures,
      checkIntervalMs: HEALTH_INTERVAL_MS,
      failureThreshold: this.snapshot.mode === 'embedded' ? EMBEDDED_HEALTH_FAILURE_THRESHOLD : REMOTE_HEALTH_FAILURE_THRESHOLD,
      timeoutMs: this.snapshot.mode === 'embedded' ? EMBEDDED_HEALTH_TIMEOUT_MS : REMOTE_HEALTH_TIMEOUT_MS,
      checking: (this.snapshot.phase === 'ready' || this.snapshot.phase === 'error') && this.healthCheckOwner === this.transportController
    }
  }

  on<K extends keyof EngineHostEvents>(event: K, listener: EngineHostEvents[K]): this {
    return super.on(event, listener)
  }

  private patch(next: Partial<EngineSnapshot>): EngineSnapshot {
    if (next.phase === 'ready') {
      const scope = this.snapshot.mode === 'remote' ? remoteAuthTarget(this.remoteTarget?.url || next.baseUrl || this.snapshot.baseUrl) : 'embedded'
      next.accountId = authenticationIdentity(scope)
    }
    this.snapshot = { ...this.snapshot, ...next, updatedAt: Date.now() }
    this.emit('snapshot', this.snapshot)
    return this.snapshot
  }

  setCheckingConnection(checkingConnection: boolean): void {
    if (Boolean(this.snapshot.checkingConnection) !== checkingConnection) this.patch({ checkingConnection })
  }

  get baseUrl(): string {
    return this.snapshot.phase === 'ready' ? this.snapshot.baseUrl : ''
  }
  /** Bound to this child and epoch; account-based sessions must never acquire the local owner role. */
  ownedUpdateChild() {
    if (this.starting || this.stopping || !this.ownedAdminAccess()?.token()) return undefined
    return this.handle?.process
  }
  ownedAdminAccess() {
    const state = this.snapshot, handle = this.handle, epoch = this.transportController
    if (!handle?.pid || !this.instanceToken || state.phase !== 'ready' || state.mode !== 'embedded' || state.adopted) return undefined
    const token = () => this.handle === handle && this.transportController === epoch && !epoch.signal.aborted &&
      this.snapshot.phase === 'ready' && this.snapshot.instanceId === state.instanceId && !handle.lifecycle.observation().exitObserved && !handle.lifecycle.observation().closeObserved
      ? this.instanceToken : undefined
    return { token, grant: () => token() && !readAccountCredential('embedded').managed
      ? leaseAdminWindow(handle.process, epoch.signal) : Promise.resolve(undefined) }
  }
  /** Saved connection preferences apply only when a new connection is started. */
  get remoteWorkspaceRoot(): string {
    return this.snapshot.phase === 'ready' && this.snapshot.mode === 'remote' ? this.activeRemoteWorkspaceRoot : ''
  }
  get requestSignal(): AbortSignal {
    return this.transportController.signal
  }
  accountTarget(baseUrl?: string, toolProfile: ToolProfile = 'general'): AccountTarget {
    // Discovery must be able to identify an untrusted service so the account UI
    // can request consent; HTTP dispatch itself always checks transport trust.
    const active = !!baseUrl || this.snapshot.phase === 'ready'
    const settings = active ? null : getSettings()
    const remote = active ? this.snapshot.mode === 'remote' : settings?.engineMode === 'remote'
    const url = remote ? remoteAuthTarget(baseUrl || (active ? this.snapshot.baseUrl : settings!.remoteBaseUrl)) : (baseUrl || this.snapshot.baseUrl)
    const activeToken = remote && this.snapshot.mode === 'remote' && this.remoteTarget?.url === url ? this.instanceToken : ''
    const token = remote ? (activeToken || getRemoteInstanceToken(url) || getEnvironmentRemoteInstanceToken(url)) : this.instanceToken
    return { scope: remote ? url : 'embedded', url, headers: engineHeaders(token, toolProfile) }
  }

  async prepareRequestHeaders(baseUrl?: string, _toolProfile?: string): Promise<Record<string, string>> {
    const epoch = this.transportController, target = this.accountTarget(baseUrl || this.baseUrl, 'general')
    const active = this.snapshot.mode === 'remote' ? this.remoteTarget?.url : this.snapshot.baseUrl
    if (target.url && active && target.url !== active) throw new Error('连接已切换，本次请求已取消。')
    if (target.url) await ensureAccountSession(target, epoch.signal)
    // A delayed account refresh must not hand a caller bound to A the credentials of B.
    if (epoch !== this.transportController || epoch.signal.aborted) throw new Error('连接已切换，本次请求已取消。')
    return this.requestHeaders('general')
  }

  /** Account changes invalidate in-flight requests before the UI can select new data. */
  accountIdentityChanged(): void {
    this.transportController.abort()
    this.transportController = new AbortController()
    clearRemoteAttachments()
    this.patch({ accountId: authenticationIdentity(this.accountTarget().scope) })
  }

  /** An explicit legacy credential save changes authority without replacing the URL. */
  refreshAuthenticationIdentity(): boolean {
    if (this.snapshot.phase !== 'ready') return false
    if ((this.snapshot.accountId ?? null) === authenticationIdentity(this.accountTarget().scope)) return false
    this.accountIdentityChanged()
    return true
  }

  requestHeaders(toolProfile: ToolProfile = 'general'): Record<string, string> {
    const headers = engineHeaders(this.instanceToken, toolProfile)
    // User credentials are scoped to the exact remote service URL and are kept
    // separate from the instance token. Use remoteTarget during the handshake
    // because the public snapshot has no baseUrl until authentication succeeds.
    const target = this.snapshot.mode === 'remote' ? this.remoteTarget?.url ?? this.snapshot.baseUrl : ''
    const account = readAccountCredential(this.snapshot.mode === 'remote' && target ? remoteAuthTarget(target) : 'embedded')
    if (account.credential) {
      headers.Authorization = `Bearer ${account.credential.accessToken}`
    }
    else if (target && !account.managed) Object.assign(headers, remoteAuthHeaders(getRemoteAuth(target).credential))
    if (target) assertTrustedCredentialTransport(target, !!(this.instanceToken || headers.Authorization || headers['X-API-Key']))
    return headers
  }

  /** Main-only authority sources. An embedded snapshot alone never proves process ownership. */
  async nativeBrowserHostTransports(): Promise<NativeBrowserHostTransport[]> {
    const snapshot = this.snapshot, epoch = this.transportController, generation = this.generation
    if (snapshot.phase !== 'ready' || !snapshot.baseUrl || !snapshot.instanceId || epoch.signal.aborted) return []
    const headers = await this.prepareRequestHeaders(snapshot.baseUrl)
    const current = (): boolean => this.snapshot.phase === 'ready' && this.snapshot.baseUrl === snapshot.baseUrl &&
      this.snapshot.instanceId === snapshot.instanceId && this.generation === generation && this.transportController === epoch && !epoch.signal.aborted
    if (!current()) return []
    const transports: NativeBrowserHostTransport[] = []
    const engineId = (accountId: string | null | undefined) => JSON.stringify([snapshot.mode, snapshot.baseUrl.replace(/\/+$/, ''), snapshot.instanceId, accountId ?? null])
    if (headers.Authorization || headers['X-API-Key'] || headers['x-api-key']) {
      transports.push({ baseUrl: snapshot.baseUrl, engineId: engineId(snapshot.accountId), authorityKind: 'account', signal: epoch.signal,
        headers: async () => {
          if (!current()) throw new Error('浏览器账户或引擎已变化')
          const refreshed = await this.prepareRequestHeaders(snapshot.baseUrl)
          if (!current()) throw new Error('浏览器账户或引擎已变化')
          if (!refreshed.Authorization && !refreshed['X-API-Key'] && !refreshed['x-api-key']) throw new Error('浏览器账户认证已失效')
          return refreshed
        } })
    }
    const handle = this.handle, token = this.instanceToken
    const owned = (): boolean => current() && this.handle === handle && !!handle?.pid && !!token &&
      !handle.lifecycle.observation().exitObserved && !handle.lifecycle.observation().closeObserved
    if (snapshot.mode === 'embedded' && !snapshot.adopted && owned()) {
      transports.push({ baseUrl: snapshot.baseUrl, engineId: engineId(null), authorityKind: 'instance', signal: epoch.signal,
        headers: async () => {
          if (!owned()) throw new Error('本机引擎进程所有权已结束')
          // Cron default/none requests must never borrow a logged-in user's credentials.
          return engineHeaders(token, 'general')
        } })
    }
    return transports
  }

  /** A candidate was checked without touching the live connection. Only a committed
   * preference change may retire it and adopt this main-process-only proof. */
  async startVerifiedRemote(
    proof: RemoteConnectionProof,
    root: string,
    signal?: AbortSignal,
    meshPeer?: { nodeId: string; displayName: string } | null
  ): Promise<EngineSnapshot> {
    assertUpdateAdmission()
    signal?.throwIfAborted()
    // Only abort an in-flight start here; any pending or failed this.stopping is
    // awaited and recovered by this.start() once owned processes confirm closure.
    if (this.starting) await this.stop()
    signal?.throwIfAborted()
    return this.start('remote', proof.url, root, false, proof, signal, meshPeer)
  }

  async start(mode: 'embedded' | 'remote', remoteBaseUrl = '', remoteWorkspaceRoot = '', autoReconnect = false,
    proof?: RemoteConnectionProof, owner?: AbortSignal, meshPeer?: { nodeId: string; displayName: string } | null): Promise<EngineSnapshot> {
    if (this.stopping) {
      const stopping = this.stopping
      try { await stopping } catch (error) {
        // A late close can remove the live-process hazard, but the previous
        // failure remains in logs/snapshot rather than becoming a clean stop.
        this.ownedProcesses.assertNoUnclosed()
        logger.warn(`上次引擎关闭未验证：${error instanceof Error ? error.message : String(error)}`)
        if (this.stopping === stopping) {
          this.stopping = null
        }
      }
    }
    owner?.throwIfAborted()
    assertUpdateAdmission()
    if (this.starting) return this.starting
    const normalizedRemote = mode === 'remote' && remoteBaseUrl.trim() ? remoteAuthTarget(remoteBaseUrl) : ''
    const configuredRoot = mode === 'remote' ? validateRemoteWorkspaceRoot(remoteWorkspaceRoot) : ''
    // A direct start is an explicit user action. It supersedes a pending
    // reconnect attempt and starts the backoff from the beginning.
    if (!autoReconnect) this.cancelRemoteReconnect()
    this.remoteReconnectEnabled = mode === 'remote'
    this.remoteTarget = mode === 'remote'
      ? { url: normalizedRemote, workspaceRoot: configuredRoot }
      : null
    if (
      !proof && this.snapshot.phase === 'ready' &&
      this.snapshot.mode === mode &&
      (mode === 'embedded' || this.snapshot.baseUrl === normalizedRemote)
    )
      return this.snapshot

    const generation = ++this.generation
    this.startupController?.abort()
    const controller = new AbortController()
    this.startupController = controller
    const signal = owner ? AbortSignal.any([controller.signal, owner]) : controller.signal
    this.remoteRetryReason = null
    const task = this.doStart(mode, normalizedRemote, configuredRoot, generation, signal, !autoReconnect, proof, meshPeer).finally(() => {
      if (this.starting === task) this.starting = null
      if (this.startupController === controller) this.startupController = null
      if (this.current(generation, signal) && this.remoteRetryReason) this.scheduleRemoteReconnect(this.remoteRetryReason)
    }).then(() => this.snapshot)
    this.starting = task
    return task
  }

  private current(generation: number, signal?: AbortSignal): boolean {
    return generation === this.generation && !signal?.aborted
  }

  private async doStart(
    mode: 'embedded' | 'remote',
    remoteBaseUrl: string,
    remoteWorkspaceRoot: string,
    generation: number,
    signal: AbortSignal,
    recoverClosedFailure: boolean,
    proof?: RemoteConnectionProof,
    meshPeer?: { nodeId: string; displayName: string } | null
  ): Promise<EngineSnapshot> {
    try {
      this.healthLastSuccessAt = null
      this.healthLastCheckedAt = null
      this.healthLastLatencyMs = null
      this.healthFailures = 0
      try { await this.releaseResources() }
      catch (error) {
        // An explicit start may replace a failed process only after its exact
        // owned handle closes. Its failed stop receipt remains an error, rather
        // than forcing the user to repeat start just to consume that receipt.
        this.ownedProcesses.assertNoUnclosed()
        if (!recoverClosedFailure) throw error
        logger.warn(`上次引擎关闭未验证，旧进程已确认关闭，继续启动：${error instanceof Error ? error.message : String(error)}`)
      }
      this.ownedProcesses.assertNoUnclosed()
      if (!this.current(generation, signal)) return this.snapshot
      this.patch({
        mode,
        phase: 'starting', installProgress: null, connectionIssue: null, reconnectAttempt: this.remoteReconnectAttempt, accountId: null,
        baseUrl: '',
        port: null,
        preferredPort: null,
        attemptedPort: null,
        portFallbackReason: null,
        startupStage: null,
        pid: null,
        adopted: false,
        entryPath: null,
        runtimeSource: null,
        version: null,
        dataDir: null,
        error: null,
        buildId: undefined,
        protocolVersion: undefined,
        instanceId: undefined,
        meshPeer: mode === 'remote' ? (meshPeer ?? null) : null
      })
      this.transportController = new AbortController()
      this.activeRemoteWorkspaceRoot = remoteWorkspaceRoot
      if (mode === 'remote') await this.startRemote(remoteBaseUrl, generation, signal, proof, meshPeer)
      else await this.startEmbedded(generation, signal)
    } catch (err) {
      if (!this.current(generation, signal)) return this.snapshot
      let error = err instanceof Error ? err.message : String(err)
      let stage = this.snapshot.startupStage ?? null
      if (mode === 'embedded') {
        const detail = embeddedStartupStage(err, stage ?? 'runtime')
        const port = this.snapshot.attemptedPort
        const portLabel = port ? `端口 ${port}` : this.snapshot.preferredPort ? `首选端口 ${this.snapshot.preferredPort}` : '本机端口'
        error = `本机引擎在${formatEngineStartupStage(detail)}时失败（${portLabel}）：${error}`
        if (stage !== 'cleanup') stage = detail
      }
      try { await this.releaseResources() } catch (cleanupError) {
        error += `；关闭失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
        if (mode === 'embedded') stage = 'cleanup'
      }
      if (this.current(generation, signal)) {
        const issue = err instanceof ConnectionProbeError ? err.issue : err instanceof CredentialTransportError ? 'http-trust-required' : null
        this.patch({ phase: 'error', installProgress: null, baseUrl: '', port: null, pid: this.handle?.pid ?? null, connectionIssue: issue, startupStage: stage, reconnectAttempt: 0, error })
        if (mode === 'remote' && err instanceof ConnectionProbeError && err.retryable && this.remoteReconnectEnabled) this.remoteRetryReason = error
      }
    }
    return this.snapshot
  }

  private async startRemote(
    url: string,
    generation: number,
    signal: AbortSignal,
    verified?: RemoteConnectionProof,
    meshPeer?: { nodeId: string; displayName: string } | null
  ): Promise<void> {
    if (!url) throw new Error('未配置外部服务地址')
    const candidate = verified && remoteProofCurrent(verified) ? verified : await probeRemoteConnection(url, {}, signal)
    const proof = await recoverCommittedAccount(candidate, signal)
    if (!this.current(generation, signal)) return
    if (proof.issue) throw new ConnectionProbeError(proof.issue, proof.message!)
    if (!remoteProofCurrent(proof)) throw new ConnectionProbeError(null, '连接设置或账号已变化，请重新连接。')
    const { meta } = proof
    this.instanceToken = proof.instanceToken
    this.remoteReconnectAttempt = 0
    this.patch({
      phase: 'ready', baseUrl: url, port: portOf(url), pid: null, adopted: false,
      entryPath: null, runtimeSource: null, dataDir: null, error: null, connectionIssue: null, reconnectAttempt: 0,
      version: meta.version, buildId: meta.buildId, protocolVersion: meta.protocolVersion, instanceId: meta.instanceId,
      meshPeer: meshPeer ?? null
    })
    this.startHealthWatch()
  }

  private async startEmbedded(generation: number, signal: AbortSignal): Promise<void> {
    this.ownedProcesses.assertNoUnclosed()
    if (app.isPackaged && !getActiveRuntimeId(app.getPath('userData'))) {
      const platform = `${process.platform}-${process.arch}`
      if (needsBundledEngineExtraction(process.resourcesPath, platform)) {
        this.patch({
          phase: 'installing',
          startupStage: 'runtime',
          installProgress: { phase: 'preparing', percent: 0, message: '正在准备初始化内置引擎…' }
        })
        await ensureBundledEngineReady({
          resourcesPath: process.resourcesPath,
          platform,
          signal,
          onProgress: (installProgress) => {
            if (!this.current(generation, signal)) return
            this.patch({ phase: 'installing', startupStage: 'runtime', installProgress })
          }
        })
        if (!this.current(generation, signal)) return
        this.patch({ phase: 'starting', installProgress: null })
      }
    }
    const pin = app.isPackaged && !getActiveRuntimeId(app.getPath('userData'))
      ? pinBundledRuntime(process.resourcesPath, `${process.platform}-${process.arch}`) : null
    try {
      await this.launchEmbedded(generation, signal, pin)
    } finally {
      pin?.release()
    }
  }

  private async launchEmbedded(generation: number, signal: AbortSignal, pin: ReturnType<typeof pinBundledRuntime>): Promise<void> {
    const runtime = requireLocalRuntime()
    this.patch({
      entryPath: runtime.entryPath,
      runtimeSource: runtime.source,
      version: runtime.version,
      buildId: runtime.manifest.buildId
    })
    logger.info(`使用引擎运行时（来源：${runtime.source}）：${runtime.entryPath}`)
    this.patch({ startupStage: 'port' })
    const devPort = Number(process.env.AETHER_DEV_PREFERRED_PORT)
    const defaultPort = Number.isInteger(devPort) && devPort >= 1 && devPort <= 65535 ? devPort : PREFERRED_PORT
    const preferredPort = getSettings().preferredPort || defaultPort
    this.patch({ preferredPort })
    // Restoring the project selects its configuration; the engine keeps session
    // storage under userData and binds the selected folder per conversation.
    const runtimeConfig = await runtimeEnvironment(runtime, getSettings().lastFolder)
    const secret = ensureEncryptionKey()
    // Legacy model databases are never opened during normal Engine startup.
    // Model configuration is file-backed in the shared ~/.aether contract;
    // explicit migration remains an operator action outside this launch path.
    if (!this.current(generation, signal)) return
    // Keep a cross-process lease until the child has completed its handshake.
    // A probe that closes its socket immediately can otherwise let two desktop
    // instances select the same port before either child binds it.
    const reservation = await reserveAvailablePort(
      preferredPort,
      100,
      // Keep the lease directory outside userData so separate --user-data-dir
      // profiles still coordinate when they launch embedded engines together.
      join(tmpdir(), 'aether-engine-ports'),
      (port, reason) => {
        this.patch({ attemptedPort: port, portFallbackReason: this.snapshot.portFallbackReason ?? reason })
        logger.info(`本机引擎端口回退：${preferredPort} → ${port}（${reason === 'occupied' ? '端口被占用' : reason === 'restricted' ? '端口无法使用' : '已有 Aether 端口预留'}）`)
      }
    )
    try {
      const port = reservation.port
      this.patch({ attemptedPort: port, startupStage: 'process' })
      if (!this.current(generation, signal)) return
      const dataDir = engineDataFile()
      this.instanceToken = randomBytes(32).toString('hex')
      const rpcCredentials: LocalRpcCredentials | null = isLocalRpcDisabled()
        ? null
        : createLocalRpcCredentials()
      const handle = startProcess({
        binPath: runtime.entryPath,
        nodePath: runtime.nodePath,
        adminWindowIpc: true,
        cwd: runtimeConfig.cwd,
        port,
        dataDir,
        rpc: rpcCredentials ?? undefined,
        env: {
          ...runtimeConfig.env,
          AETHER_ENGINE_HOST: '127.0.0.1',
          // Only a process started here receives the desktop-owner capability;
          // adopted and remote transports keep their existing account boundary.
          // AETHER_DESKTOP_OWNED also protects the preserved credential key
          // from a workspace .env while loading the Engine launch contract.
          AETHER_DESKTOP_OWNED: '1',
          // Embedded instances are owned by this desktop process and protected
          // by the random instance token. Preserve an explicit operator setting.
          AUTH_ENABLED: process.env.AUTH_ENABLED ?? 'false',
          ENCRYPTION_KEY: secret.key,
          AETHER_INSTANCE_TOKEN: this.instanceToken
        },
        onExit: (code, exitSignal) => this.onProcessExit(generation, handle, code, exitSignal)
      })
      this.handle = handle
      this.ownedProcesses.register(handle, generation)
      pin?.bind(handle.pid, handle.lifecycle.closed)
      void handle.lifecycle.closed.then((receipt) => {
        if (this.handle === handle) this.handle = null
        // Records with a failed stop remain available until a later explicit
        // retry observes this close; no stale PID lookup is used for recovery.
        logger.info(`引擎进程关闭观测（pid=${receipt.pid ?? '-'} code=${receipt.exitCode ?? '-'} signal=${receipt.signal ?? '-'} outcome=${receipt.outcome} cleanupVerified=false）`)
        if (receipt.outcome === 'spawn-failed' && this.current(generation)) {
          ++this.generation
          this.startupController?.abort()
          this.patch({ phase: 'error', baseUrl: '', port: null, pid: null, startupStage: 'process', error: `本机引擎在创建引擎进程时失败（端口 ${port}）：${receipt.spawnError}` })
        }
      })
      const baseUrl = `http://127.0.0.1:${port}`
      // The child must own the listener, while the lease remains held so a
      // second desktop cannot probe and reuse this port during startup.
      await reservation.releaseSocket()
      this.patch({ startupStage: 'health' })
      await waitUntilReady({ baseUrl, timeoutMs: STARTUP_TIMEOUT_MS, signal })
      if (!this.current(generation, signal)) return
      const meta = await this.handshake(baseUrl, signal, runtime.manifest.buildId)
      if (!this.current(generation, signal)) return
      this.patch({
        phase: 'ready',
        installProgress: null,
        baseUrl,
        port,
        pid: handle.pid ?? null,
        adopted: false,
        version: meta.version,
        buildId: meta.buildId,
        protocolVersion: meta.protocolVersion,
        instanceId: meta.instanceId,
        dataDir,
        startupStage: null,
        error: null
      })
      logger.info(`引擎已就绪 ${baseUrl}（pid ${handle.pid ?? '未知'}）`)
      this.startHealthWatch()
      if (rpcCredentials) {
        this.connectLocalRpc(generation, rpcCredentials)
      }
    } finally {
      await reservation.release()
    }
  }

  private async handshake(
    baseUrl: string,
    signal: AbortSignal,
    buildId?: string
  ): Promise<EngineMeta> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    const meta = await probeEngineMeta(baseUrl, requestSignal, buildId, startupStage => this.patch({ startupStage }))
    let headers: Record<string, string>
    try {
      headers = await this.prepareRequestHeaders(baseUrl)
    } catch (error) {
      // 账号会话续期是可选叠加：离线、账号服务异常或登录已过期都不能让本机引擎
      // 起不来，否则一次过期登录会永久卡死本机引擎。账号状态已由账号服务发布为
      // expired/offline，用户可稍后重新登录；这里退回仅带实例令牌的握手。
      logger.warn(`账号会话校验失败，改用实例令牌继续握手：${error instanceof Error ? error.message : String(error)}`)
      headers = engineHeaders(this.instanceToken)
    }
    await probeEngineTools(baseUrl, requestSignal, headers, false, () => this.patch({ startupStage: 'tools' }))
    return meta
  }

  private onProcessExit(generation: number, handle: ProcessHandle, code: number | null, signal: string | null): void {
    if (this.ownedProcesses.wasStopRequested(handle)) return
    if (!this.current(generation) || this.handle !== handle) return
    ++this.generation
    this.startupController?.abort()
    this.starting = null
    this.stopHealthWatch()
    this.disposeLocalRpc()
    this.transportController.abort()
    this.instanceToken = ''
    clearRemoteAttachments()
    const error = `引擎进程意外退出（code=${code ?? '-'} signal=${signal ?? '-'}）`
    logger.error(error)
    const startupFailure = this.snapshot.phase === 'starting'
    const stage = startupFailure ? this.snapshot.startupStage ?? 'health' : undefined
    this.patch({ phase: 'error', baseUrl: '', port: null, pid: null, startupStage: stage, error: startupFailure
      ? `本机引擎在${formatEngineStartupStage(stage ?? 'health')}时失败（${this.snapshot.attemptedPort ? `端口 ${this.snapshot.attemptedPort}` : '本机端口'}）：${error}` : error })
  }

  /** Invalidate transport immediately; retain exact owned handles until actual close. */
  private releaseResources(): Promise<void> {
    this.stopHealthWatch()
    this.disposeLocalRpc()
    this.transportController.abort()
    this.instanceToken = ''
    this.activeRemoteWorkspaceRoot = ''
    clearRemoteAttachments()
    return this.ownedProcesses.stopAll()
  }

  private connectLocalRpc(generation: number, credentials: LocalRpcCredentials): void {
    this.disposeLocalRpc()
    if (this.snapshot.mode !== 'embedded' || !this.current(generation)) return
    const client = new EngineRpcClient({
      pipePath: credentials.pipePath,
      token: credentials.token,
      onLog: (level, message) => {
        if (level === 'error') logger.error(message)
        else if (level === 'warn') logger.warn(message)
      }
    })
    this.rpcClient = client
    this.rpcNotificationUnsubscribe = client.onNotification((notification) => {
      if (this.rpcClient !== client || !this.current(generation)) return
      this.dispatchRpcNotification(notification)
    })
    void client.connect().then(
      (auth) => {
        if (this.rpcClient !== client || !this.current(generation)) return
        logger.info(`本地引擎 RPC 控制面已连接（instanceId=${auth.instanceId || '-'} protocol=${auth.protocolVersion}）`)
      },
      (error) => {
        if (this.rpcClient !== client || !this.current(generation)) return
        logger.warn(`本地引擎 RPC 控制面连接未就绪，继续使用 HTTP：${error instanceof Error ? error.message : String(error)}`)
      }
    )
  }

  private disposeLocalRpc(): void {
    if (this.rpcNotificationUnsubscribe) {
      this.rpcNotificationUnsubscribe()
      this.rpcNotificationUnsubscribe = null
    }
    if (this.rpcClient) {
      const client = this.rpcClient
      this.rpcClient = null
      client.dispose()
    }
  }

  private dispatchRpcNotification(notification: EngineRpcNotification): void {
    for (const listener of this.rpcNotificationListeners) {
      try {
        listener(notification)
      } catch (error) {
        logger.warn(`引擎 RPC 通知监听异常（${notification.method}）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  stop(): Promise<EngineSnapshot> {
    if (this.stopping) return this.stopping
    const task = this.doStop()
    this.stopping = task
    void task.then(
      () => { if (this.stopping === task) this.stopping = null },
      () => { /* Only an explicit start after actual close may recover this failure. */ }
    )
    return task
  }

  private async doStop(): Promise<EngineSnapshot> {
    const generation = ++this.generation
    // stop() is explicit: never let a health check or pending timer reconnect
    // after the user has shut the engine down.
    this.remoteReconnectEnabled = false
    this.remoteTarget = null
    this.cancelRemoteReconnect()
    this.startupController?.abort()
    this.startupController = null
    const startup = this.starting
    this.patch({ phase: 'stopping', installProgress: null, baseUrl: '', connectionIssue: null, reconnectAttempt: 0 })
    try {
      // Signal already-spawned children before waiting for aborted readiness.
      await this.releaseResources()
      await startup
      await this.releaseResources()
      this.ownedProcesses.assertNoUnclosed()
    } catch (error) {
      if (this.current(generation)) this.patch({
        phase: 'error', baseUrl: '', pid: this.handle?.pid ?? null,
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    if (!this.current(generation)) return this.snapshot
    return this.patch({
      phase: 'idle', installProgress: null, connectionIssue: null, reconnectAttempt: 0, accountId: null,
      version: null, instanceId: undefined, buildId: undefined, protocolVersion: undefined,
      entryPath: null, runtimeSource: null, dataDir: null,
      baseUrl: '',
      port: null,
      preferredPort: null,
      attemptedPort: null,
      portFallbackReason: null,
      startupStage: null,
      pid: null,
      adopted: false,
      error: null
    })
  }

  private startHealthWatch(): void {
    this.stopHealthWatch()
    this.healthFailures = 0
    this.healthHistory = []
    this.healthLastSuccessAt = Date.now()
    // A successful handshake already checked /health and the instance id.
    // Keep the initial freshness truthful before the first interval fires.
    this.healthLastCheckedAt = this.healthLastSuccessAt
    this.healthTimer = setInterval(() => {
      void this.checkHealth()
    }, HEALTH_INTERVAL_MS)
  }

  private stopHealthWatch(): void {
    if (this.healthTimer) clearInterval(this.healthTimer)
    this.healthTimer = null
  }

  private cancelRemoteReconnect(): void {
    if (this.remoteReconnectTimer) clearTimeout(this.remoteReconnectTimer)
    this.remoteReconnectTimer = null
    this.remoteReconnectAttempt = 0
  }

  /**
   * Keep a remote connection alive through transient network failures and a
   * remote service restart. The loop is owned by the main process so all
   * renderer requests observe one connection state. It intentionally has no
   * retry ceiling; stop() disables it for an explicit user shutdown.
   */
  private scheduleRemoteReconnect(reason: string): void {
    if (!this.remoteReconnectEnabled || this.snapshot.mode !== 'remote' || !this.remoteTarget) return
    if (this.remoteReconnectTimer || this.starting) return
    const attempt = ++this.remoteReconnectAttempt
    const delay = Math.min(
      REMOTE_RECONNECT_MAX_MS,
      REMOTE_RECONNECT_INITIAL_MS * 2 ** Math.min(attempt - 1, 10)
    )
    this.stopHealthWatch()
    this.transportController.abort()
    this.patch({
      phase: 'starting',
      baseUrl: '',
      port: null,
      pid: null,
      connectionIssue: null, reconnectAttempt: attempt,
      error: `${reason}；将在 ${Math.ceil(delay / 1000)} 秒后重试`
    })
    this.remoteReconnectTimer = setTimeout(() => {
      this.remoteReconnectTimer = null
      const target = this.remoteTarget
      if (!target || !this.remoteReconnectEnabled) return
      void this.start('remote', target.url, target.workspaceRoot, true)
    }, delay)
  }

  private async checkHealth(): Promise<void> {
    const snapshot = this.snapshot
    const { baseUrl, instanceId } = snapshot
    const generation = this.generation
    const transport = this.transportController
    // A local health outage keeps the last known URL so the same watcher can
    // recover the connection once the engine responds again. Startup and
    // process-exit errors clear baseUrl and therefore stop here.
    if (!baseUrl || (this.snapshot.phase !== 'ready' && !(this.snapshot.phase === 'error' && this.snapshot.mode === 'embedded'))) return
    if (this.healthCheckOwner === transport) return
    this.healthCheckOwner = transport
    const lease = { snapshot, generation, transport }
    const current = (): boolean => isHealthProbeCurrent(lease, this.generation, this.transportController, this.snapshot)
    const startedAt = performance.now()
    let endpoint: 'health' | 'meta' = 'health'
    let recordProbe = false
    try {
      const timeoutMs = snapshot.mode === 'embedded' ? EMBEDDED_HEALTH_TIMEOUT_MS : REMOTE_HEALTH_TIMEOUT_MS
      const signal = AbortSignal.any([transport.signal, AbortSignal.timeout(timeoutMs)])
      let healthVerifiedViaRpc = false
      if (snapshot.mode === 'embedded' && this.rpcClient?.isReady()) {
        try {
          const rpcHealth = await this.rpcClient.call('engine.health', undefined, { timeoutMs, signal })
          if (rpcHealth && (rpcHealth.ok === true || rpcHealth.status === 'ok' || rpcHealth.status === 'healthy')) {
            if (typeof rpcHealth.instanceId === 'string' && rpcHealth.instanceId && instanceId && rpcHealth.instanceId !== instanceId) {
              throw new Error('引擎实例已变化')
            }
            healthVerifiedViaRpc = true
          }
        } catch (rpcError) {
          if (rpcError instanceof Error && rpcError.message === '引擎实例已变化') throw rpcError
          // RPC 健康检查失败时透明回落本地 HTTP /health
        }
      }
      if (!healthVerifiedViaRpc) {
        const health = await fetch(`${baseUrl}/health`, { signal, redirect: 'error' })
        if (!health.ok) throw new Error(`HTTP ${health.status}`)
        assertEngineHealth(await health.json())
        endpoint = 'meta'
        const response = await fetch(`${baseUrl}/meta`, { signal, redirect: 'error' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const meta = parseEngineMeta(await response.json(), snapshot.buildId ?? undefined)
        if (meta.instanceId !== instanceId) throw new Error('引擎实例已变化')
      }
      if (current()) {
        recordProbe = true
        const previousFailures = this.healthFailures
        this.healthFailures = 0
        this.healthLastSuccessAt = Date.now()
        this.healthLastCheckedAt = this.healthLastSuccessAt
        this.healthLastLatencyMs = performance.now() - startedAt
        if (previousFailures > 0) {
          recordNativeDiagnostic('engine-health-recovered', {
            mode: snapshot.mode,
            previousFailures,
            latencyMs: Math.round(this.healthLastLatencyMs),
            pid: snapshot.pid ?? undefined
          })
        }
        if (this.snapshot.phase === 'error' && this.snapshot.baseUrl === baseUrl && this.snapshot.mode === 'embedded') {
          this.patch({ phase: 'ready', error: null, connectionIssue: null })
        } else if (this.snapshot.connectionIssue && this.snapshot.mode === 'embedded') {
          this.patch({ connectionIssue: null })
        }
      }
    } catch (error) {
      // Account changes abort the old transport without changing generation.
      // Its abort/late response must never make the new identity look unhealthy.
      if (!current()) return
      recordProbe = true
      this.healthLastCheckedAt = Date.now()
      this.healthLastLatencyMs = performance.now() - startedAt
      const reason = error instanceof Error ? error.message : String(error)
      const errorName = error instanceof Error ? error.name : typeof error
      const failureCount = ++this.healthFailures
      // Keep a durable record with the stage and timing. Do not write the URL,
      // request body, or remote credentials to the local diagnostic journal.
      recordNativeDiagnostic('engine-health-failure', {
        mode: snapshot.mode,
        endpoint,
        reason: reason.slice(0, 256),
        errorName,
        consecutiveFailures: failureCount,
        latencyMs: Math.round(this.healthLastLatencyMs),
        pid: snapshot.pid ?? undefined,
        instanceId: snapshot.instanceId ?? undefined
      })
      logger.warn(`[engine-health] ${endpoint} 检查失败（第 ${failureCount} 次，${Math.round(this.healthLastLatencyMs)}ms）：${reason.slice(0, 256)}`)
      const failureThreshold = snapshot.mode === 'embedded' ? EMBEDDED_HEALTH_FAILURE_THRESHOLD : REMOTE_HEALTH_FAILURE_THRESHOLD
      if (failureCount >= failureThreshold) {
        if (this.snapshot.mode === 'remote') {
          this.scheduleRemoteReconnect(
            `远端引擎失去响应或已重启（连续 ${this.healthFailures} 次检查失败）`
          )
        } else if (this.snapshot.phase !== 'error') {
          // Keep the last known URL, transport and watcher alive. A busy local
          // event loop can miss several probes without the process being dead;
          // clearing them here turned a transient stall into a permanent error
          // until the user manually restarted the engine.
          const processAlive = Boolean(
            this.handle
            && !this.handle.lifecycle.observation().exitObserved
            && !this.handle.lifecycle.observation().closeObserved
          )
          if (processAlive) {
            logger.warn(`[engine-health] 本机引擎响应较慢（连续 ${this.healthFailures} 次探活超时），进程仍在运行，保持就绪态`)
          } else {
            this.patch({
              phase: 'error',
              error: `引擎暂时失去响应（连续 ${this.healthFailures} 次检查失败），正在自动恢复`
            })
          }
        }
      }
    } finally {
      if (recordProbe && this.healthLastCheckedAt !== null) {
        const ok = this.healthFailures === 0
        this.healthHistory.push({
          checkedAt: this.healthLastCheckedAt,
          latencyMs: ok ? this.healthLastLatencyMs : null,
          ok,
          consecutiveFailures: this.healthFailures
        })
        if (this.healthHistory.length > 60) this.healthHistory.splice(0, this.healthHistory.length - 60)
      }
      if (this.healthCheckOwner === transport) this.healthCheckOwner = null
    }
  }
  // ==================== 流式请求 ====================

  /**
   * 主进程流式安全控制面预检：执行账号路径拦截、目标引擎与远端工作区校验、
   * 鉴权头注入以及聊天媒体/附件预检，返回可直接交给 `utilityProcess` 执行的 HTTP 参数。
   */
  async prepareSubagentWatchEndpoint(
    toolProfile: ToolProfile = 'general'
  ): Promise<{ baseUrl: string; headers: Record<string, string>; protocol: 1 | 2 } | null> {
    const baseUrl = this.baseUrl
    if (!baseUrl || this.snapshot.phase !== 'ready') return null
    try {
      const headers = {
        ...subagentProtocolHeaders(2),
        ...(await this.prepareRequestHeaders(baseUrl, toolProfile))
      }
      return { baseUrl, headers, protocol: 2 }
    } catch {
      return null
    }
  }

  async prepareStreamRequest(
    streamId: string,
    path: string,
    body: unknown,
    signal: AbortSignal,
    method: 'GET' | 'POST' = 'POST',
    query?: Record<string, string>,
    expectedEngine?: Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>,
    toolProfile: ToolProfile = 'general',
    subagentProtocol?: 2
  ): Promise<
    | {
        ok: true
        url: string
        method: 'GET' | 'POST'
        headers: Record<string, string>
        body?: string
        mode: EngineSnapshot['mode']
        requestSignal: AbortSignal
      }
    | {
        ok: false
        aborted?: boolean
        errorEvent?: StreamEvent
      }
  > {
    if (isAccountRequestPath(path)) {
      return {
        ok: false,
        errorEvent: {
          streamId,
          type: 'error',
          message: '请通过账号入口操作认证。',
          requestRejected: true
        }
      }
    }
    const snapshot = this.snapshot
    const boundExpectedEngine = expectedEngine ?? engineIdentityOf(snapshot)
    const targetError =
      engineTargetError(snapshot, boundExpectedEngine) ??
      remoteRequestError(snapshot.mode, method, path, body) ??
      remoteWorkspacePathError(snapshot.mode, method, path, body)
    if (targetError) {
      return {
        ok: false,
        errorEvent: { streamId, type: 'error', message: targetError, requestRejected: true }
      }
    }
    const baseUrl = this.baseUrl
    const requestSignal = AbortSignal.any([signal, this.requestSignal])
    if (!baseUrl) {
      return {
        ok: false,
        errorEvent: { streamId, type: 'error', message: '引擎未就绪', requestRejected: true }
      }
    }
    try {
      let url = `${baseUrl}${normalizeEnginePath(path)}`
      if (query && Object.keys(query).length > 0) {
        url += `?${new URLSearchParams(query).toString()}`
      }
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...subagentProtocolHeaders(subagentProtocol),
        ...(await this.prepareRequestHeaders(baseUrl, toolProfile))
      }
      const chat = isChatSubmission(method, url, baseUrl, body)
      const prepared =
        chat && snapshot.mode === 'remote'
          ? await prepareRemoteChatBody(body, {
              baseUrl,
              headers,
              signal: requestSignal,
              configuredRoot: this.remoteWorkspaceRoot,
              target: snapshot
            })
          : body
      const withVerifiedBase = chat
        ? await verifyChatImageEditBase(prepared, { baseUrl, headers, signal: requestSignal })
        : prepared
      const requestBody = chat
        ? await verifyChatDirectMedia(
            await verifyChatMediaTurnOverrides(withVerifiedBase, {
              baseUrl,
              headers,
              signal: requestSignal,
              assertCurrent: () => {
                const stale = engineTargetError(this.snapshot, boundExpectedEngine)
                if (stale) throw new Error(stale)
              }
            }),
            {
              baseUrl,
              headers,
              signal: requestSignal,
              assertCurrent: () => {
                const stale = engineTargetError(this.snapshot, boundExpectedEngine)
                if (stale) throw new Error(stale)
              }
            }
          )
        : withVerifiedBase
      requestSignal.throwIfAborted()
      return {
        ok: true,
        url,
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(requestBody ?? {}) : undefined,
        mode: snapshot.mode,
        requestSignal
      }
    } catch (error) {
      if (requestSignal.aborted) {
        return {
          ok: false,
          aborted: true,
          errorEvent: {
            streamId,
            type: 'error',
            message: '发送已取消，消息尚未发出',
            requestRejected: true
          }
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        errorEvent: {
          streamId,
          type: 'error',
          message,
          requestRejected: true
        }
      }
    }
  }

  /**
   * 发起 SSE 请求并把事件转发给渲染进程。
   *
   * 放在主进程的原因：引擎未启用 CORS，渲染进程直接 fetch 会被浏览器拦截；
   * 同时这样能统一注入鉴权头、统一处理错误契约。
   */
  async stream(
    streamId: string,
    path: string,
    body: unknown,
    signal: AbortSignal,
    method: 'GET' | 'POST' = 'POST',
    query?: Record<string, string>,
    expectedEngine?: Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>,
    toolProfile: ToolProfile = 'general',
    subagentProtocol?: 2,
    consumePayload?: (event: StreamEvent, signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    const snapshot = this.snapshot
    const boundExpectedEngine = expectedEngine ?? engineIdentityOf(snapshot)
    if (isAccountRequestPath(path)) {
      this.emit('stream', { streamId, type: 'error', message: '请通过账号入口操作认证。', requestRejected: true } satisfies StreamEvent)
      return
    }
    const unsupported = engineTargetError(snapshot, boundExpectedEngine) ?? remoteRequestError(snapshot.mode, method, path, body) ?? remoteWorkspacePathError(snapshot.mode, method, path, body)
    if (unsupported) {
      this.emit('stream', { streamId, type: 'error', message: unsupported, requestRejected: true } satisfies StreamEvent)
      return
    }
    const baseUrl = this.baseUrl
    const requestSignal = AbortSignal.any([signal, this.requestSignal])
    if (!baseUrl) {
      this.emit('stream', { streamId, type: 'error', message: '引擎未就绪', requestRejected: true } satisfies StreamEvent)
      return
    }

    let dispatched = false
    try {
      let url = `${baseUrl}${normalizeEnginePath(path)}`
      if (query && Object.keys(query).length > 0) {
        url += `?${new URLSearchParams(query).toString()}`
      }
      const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...subagentProtocolHeaders(subagentProtocol), ...await this.prepareRequestHeaders(baseUrl, toolProfile) }
      const chat = isChatSubmission(method, url, baseUrl, body)
      const prepared = chat && snapshot.mode === 'remote'
        ? await prepareRemoteChatBody(body, { baseUrl, headers, signal: requestSignal, configuredRoot: this.remoteWorkspaceRoot, target: snapshot })
        : body
      const withVerifiedBase = chat ? await verifyChatImageEditBase(prepared, { baseUrl, headers, signal: requestSignal }) : prepared
      const requestBody = chat ? await verifyChatDirectMedia(await verifyChatMediaTurnOverrides(withVerifiedBase, { baseUrl, headers, signal: requestSignal, assertCurrent: () => {
        const stale = engineTargetError(this.snapshot, boundExpectedEngine)
        if (stale) throw new Error(stale)
      } }), { baseUrl, headers, signal: requestSignal, assertCurrent: () => {
        const stale = engineTargetError(this.snapshot, boundExpectedEngine)
        if (stale) throw new Error(stale)
      } }) : withVerifiedBase
      requestSignal.throwIfAborted()
      dispatched = true
      const res = await fetch(url, {
        redirect: 'error',
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(requestBody ?? {}) : undefined,
        signal: requestSignal
      })

      if (!res.ok || !res.body) {
        const envelope = await res.json().catch(() => ({})) as { code?: number; message?: string }
        if (res.status === 409 && envelope.code === 40902) {
          this.emit('stream', { streamId, type: 'snapshot-required', reason: 'retention-gap' } satisfies StreamEvent)
          return
        }
        const requestId = res.headers.get('x-request-id')
        const safeRequestId = requestId && /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:req|request)[_-][a-z0-9_-]{8,64})$/i.test(requestId) ? requestId : undefined
        recordNativeDiagnostic('engine-stream-http-rejected', { mode: snapshot.mode, status: res.status, requestId: safeRequestId })
        const message = envelope.message || `引擎流式请求失败：HTTP ${res.status}`
        this.emit('stream', { streamId, type: 'error', status: res.status, code: envelope.code,
          message: safeRequestId ? `${message}\n引擎响应请求 ID：${safeRequestId}` : message,
          requestRejected: isExplicitRequestRejection(res.status, envelope.code) } satisfies StreamEvent)
        return
      }

      // 引擎在部分错误路径（如鉴权失败）会返回标准 JSON 信封而不是 SSE。
      // 若不判别就按 SSE 解析，会得到一条空回复且没有任何错误提示 —— 必须显式拦截。
      const contentType = res.headers.get('content-type') ?? ''
      if (!contentType.includes('text/event-stream')) {
        const text = await res.text()
        let message = `引擎返回了非流式响应（HTTP ${res.status}）`
        let code: number | undefined
        try {
          const envelope = JSON.parse(text) as { code?: number; message?: string }
          if (envelope.message) message = envelope.message
          if (typeof envelope.code === 'number') code = envelope.code
        } catch {
          if (text) message = text.slice(0, 500)
        }
        this.emit('stream', { streamId, type: 'error', status: res.status, code, message,
          requestRejected: isExplicitRequestRejection(res.status, code) } satisfies StreamEvent)
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        requestSignal.throwIfAborted()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        // SSE 以空行分隔事件；最后一段可能不完整，留在缓冲区
        const blocks = buffer.split(/\r?\n\r?\n/)
        buffer = blocks.pop() ?? ''

        for (const block of blocks) {
          const parsed = parseSseBlock(block)
          if (parsed) {
            if (parsed.type === 'payload' && consumePayload) await consumePayload({ streamId, ...parsed }, requestSignal)
            else this.emit('stream', { streamId, ...parsed } satisfies StreamEvent)
            if (parsed.type === 'snapshot-required') {
              // A protocol fault closes this viewer only. Leaving its reader
              // open would retain an unconsumed connection during recovery.
              void reader.cancel().catch(() => {})
              return
            }
            if (parsed.type === 'done') return
          }
        }
      }

      this.emit('stream', { streamId, type: 'error', message: '连接在终止帧之前结束，正在恢复会话' } satisfies StreamEvent)
    } catch (err) {
      // 用户主动中断不算错误
      if (requestSignal.aborted) {
        if (!dispatched) {
          this.emit('stream', { streamId, type: 'error', message: '发送已取消，消息尚未发出', requestRejected: true } satisfies StreamEvent)
          return
        }
        this.emit('stream', { streamId, type: 'done' } satisfies StreamEvent)
        return
      }
      logger.error(`SSE 请求失败：${err instanceof Error ? err.message : String(err)}`)
      const raw = err instanceof Error ? err.message : String(err)
      const message = /terminated/i.test(raw)
        ? '生成中断：与引擎的连接被意外断开，请点击「继续」恢复'
        : raw
      this.emit('stream', {
        streamId,
        type: 'error',
        message,
        requestRejected: !dispatched
      } satisfies StreamEvent)
    }
  }
}

function portOf(baseUrl: string): number | null {
  const parsed = new URL(baseUrl)
  return parsed.port ? Number(parsed.port) : null
}

/** 全局单例 */
export const engineHost = new EngineHost()
