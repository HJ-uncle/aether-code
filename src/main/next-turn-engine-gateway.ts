import { IMAGE_ENGINE_UPDATE_REQUIRED, imageEditBaseForChat, imageFeatureUnavailable, INVALID_IMAGE_EDIT_BASE, isImageConnectionRef, isImageHostId, isImageReferenceMime, type ImageEngineFeature, requireImageEditBaseAttachment, requireImageEditBaseRoute, requiresImageEngineUpgrade, sameImageEditBase, storedImageEditBase, audioModelRole, type MediaModelConfig, type ModelKind } from '../shared/model-kind'
import { matchCatalogConnection, selectionValue } from '../shared/model-catalog-identity'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { DEFAULT_NEXT_TURN_QUEUE_LIMITS, NextTurnQueueError, type NextTurnQueueEnvelope, type NextTurnQueueScope, type QueueAttachmentReceipt, type QueueContinuationTarget } from '../shared/next-turn-queue'
import { assertQueueEnvelope, assertQueueJsonValue, assertQueueMaterialAttachment, queueMaterialProjectKey, queueResourcesAfterDraftEdit, queueDraftRemovesToolkit } from '../shared/next-turn-queue-state'
import { parseSessionToolkits } from '../shared/toolkits'
import type { SessionQueueDraft, SessionQueueTarget } from '../shared/session-next-turn-api'
import type { EngineSnapshot } from '../shared/ipc'
import type { TrustedQueueAuthorityLease } from './next-turn-queue-service'
import type { QueueDispatchGateway } from './next-turn-dispatcher'
import { engineHost } from './engine/host'
import { engineRequest } from './engine/client'
import { engineTargetError, subagentProtocolHeaders } from './engine/protocol'
import { prepareRemoteChatBody } from './engine/remote-workspace'
import { verifyChatImageEditBase } from './engine/read-workspace-attachment'
import { assertAllowed } from './fs/file-service'
import { ATTACHMENTS_DIRECTORY, isManagedAttachmentPath } from '../shared/attachments'
import { buildAgentMentionMessage } from '../renderer/src/features/conversation/shared/agent-references'
import { collaboratorIdentity } from '../shared/builtin-agents'
import { canonicalAdmissionJson, parseAdmissionContext, parseExactAdmission, parseExactContinuation, isFrozenContinuation, ContinuationRejectedError, QueueDispatchNotSentError, type AdmissionContext } from './next-turn-admission-protocol'
import { labelQueueAttachments, remapQueueAttachmentReferences } from '../shared/queue-attachment-references'
import { withMaterialBindings, MATERIAL_MAX_FILE_BYTES } from '../shared/project-material-contract'
import { withOriginalDeliveryGuidance } from '../shared/delivery-fallback-contract'
import { engineStorageKey } from '../renderer/src/core/engine/source'
import { MEDIA_TURN_CAPABILITY, MEDIA_TURN_CONNECTION_CHANGED, MEDIA_TURN_UNAVAILABLE, mediaTurnOverridesForChat, readMediaTurnOverrides, sameMediaTurnOverrides } from '../shared/media-turn-overrides-contract'
import { DIRECT_MEDIA_CAPABILITY, DIRECT_MEDIA_UNAVAILABLE, directMediaForChat, readDirectMedia, sameDirectMedia, type DirectMediaRequest } from '../shared/direct-media-contract'

interface LeaseFacts { target: SessionQueueTarget; signal: AbortSignal }
interface QueueWorkspaceBinding { expectedRoot: string; bindingEpoch: string }
export interface QueueEnginePort {
  snapshot(): EngineSnapshot
  signal(): AbortSignal
  headers(baseUrl: string, profile: 'general' | 'code'): Promise<Record<string, string>>
  request: typeof engineRequest
  fetch: typeof fetch
  remoteBody: typeof prepareRemoteChatBody
  allowed: typeof assertAllowed
}
const enginePort: QueueEnginePort = {
  snapshot: () => engineHost.getSnapshot(), signal: () => engineHost.requestSignal,
  headers: (baseUrl, profile) => engineHost.prepareRequestHeaders(baseUrl, profile),
  request: engineRequest, fetch: (input, init) => fetch(input, init), remoteBody: prepareRemoteChatBody, allowed: assertAllowed
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const sourceOf = (target: SessionQueueTarget): NextTurnQueueScope['source'] => ({ mode: target.mode,
  endpoint: target.mode === 'embedded' ? '' : new URL(target.baseUrl).href.replace(/\/+$/, ''), accountId: target.accountId ?? null })
const sameSource = (scope: NextTurnQueueScope, target: SessionQueueTarget): boolean => canonicalAdmissionJson(scope.source) === canonicalAdmissionJson(sourceOf(target))
// Group upload selectors under the server's path rules. Slash aliases, or an absolute and a relative spelling
// of the same local file, cannot stand for independent material selections.
function materialUploadPathKey(root: string, path: string): string {
  const windows = /^(?:[a-z]:[\\/]|[/\\]{2})/i.test(root)
  const dialect = windows ? win32 : posix
  const key = dialect.resolve(root, path.replace(/\\/g, '/')).replace(/\\/g, '/')
  return windows ? key.toLowerCase() : key
}
// A material is already verified against the primary workspace and needs no absolute client path in model-visible references.
const requestAttachmentName = (workspace: NextTurnQueueEnvelope['workspace'], file: QueueAttachmentReceipt): string =>
  file.kind === 'local-workspace' && !file.material ? join(workspace.identity, file.path) : file.path
function fail(message: string): never { throw new NextTurnQueueError('AUTHORITY', message) }
const relativeFile = (value: string): string => {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || /[\x00-\x1f\x7f]/.test(normalized)
    || normalized.split('/').some(part => !part || part === '..' || part === '.')) fail('附件必须属于当前会话，不能跨工作区读取')
  return normalized
}
/** Actual authenticated transport authority. Renderer scope, tenant and permission claims never enter it. */
export class EngineQueueGateway implements QueueDispatchGateway {
  constructor(private readonly port: QueueEnginePort = enginePort) {}
  private readonly owner = 'work' as const
  private get profile(): 'general' { return 'general' }
  private readonly leases = new WeakMap<TrustedQueueAuthorityLease, LeaseFacts>()
  private readonly controller = new AbortController()
  private readonly lastSubmitDiag = new Map<string, { status: number; contentType: string; preview: string; at: number }>()
  private readonly lastSubmitReceipt = new Map<string, unknown>()
  close(): void { this.controller.abort() }
  private target(): LeaseFacts {
    const snapshot = this.port.snapshot()
    if (this.controller.signal.aborted) fail('队列所有者已关闭')
    if (snapshot.phase !== 'ready' || !snapshot.baseUrl || !snapshot.instanceId || this.port.signal().aborted) fail('引擎连接尚未就绪')
    return { target: { mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId ?? null }, signal: this.port.signal() }
  }
  private assertFacts(facts: LeaseFacts): void {
    if (this.controller.signal.aborted || facts.signal.aborted || facts.signal !== this.port.signal() || engineTargetError(this.port.snapshot(), facts.target)) fail('引擎或账号已变化，未发送消息')
  }
  private async request<T>(facts: LeaseFacts, method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    this.assertFacts(facts)
    const result = await this.port.request<T>({ method, path, ...(body === undefined ? {} : { body }), ...(query ? { query } : {}),
      expectedEngine: facts.target, toolProfile: this.profile, subagentProtocol: 2 }, this.controller.signal)
    this.assertFacts(facts)
    if (!result.ok || result.data === null) fail(result.message || '引擎未提供准确的队列接纳回执')
    return result.data
  }
  async capture(taskId: string): Promise<TrustedQueueAuthorityLease> {
    const facts = this.target(), context = parseAdmissionContext(await this.request(facts, 'GET', '/chat/admission/context', undefined, { sessionId: taskId }), taskId, this.owner)
    const lease = { scope: { source: sourceOf(facts.target), tenantId: context.tenantId, namespace: context.namespace, owner: this.owner, taskId }, generation: facts.target.instanceId! }
    this.leases.set(lease, facts); this.assertCurrent(lease); return lease
  }
  assertCurrent(lease: TrustedQueueAuthorityLease): void {
    const facts = this.leases.get(lease)
    if (!facts) fail('Queue authority lease is not owned by main')
    this.assertFacts(facts)
  }
  private async scoped(scope: NextTurnQueueScope): Promise<{ facts: LeaseFacts; context: AdmissionContext }> {
    const facts = this.target()
    if (scope.owner !== this.owner || !sameSource(scope, facts.target)) fail('此队列属于另一个模式、引擎或账号')
    const context = parseAdmissionContext(await this.request(facts, 'GET', '/chat/admission/context', undefined, { sessionId: scope.taskId }), scope.taskId, this.owner)
    if (context.tenantId !== scope.tenantId || canonicalAdmissionJson(context.namespace) !== canonicalAdmissionJson(scope.namespace)) fail('引擎数据库或任务所属空间已变化，旧队列保留且不会自动投递')
    return { facts, context }
  }
  async context(scope: NextTurnQueueScope): Promise<AdmissionContext> { return (await this.scoped(scope)).context }
  async recoveryEnvelope(scope: NextTurnQueueScope, target: QueueContinuationTarget): Promise<NextTurnQueueEnvelope> {
    const { runId } = target
    const { facts, context } = await this.scoped(scope)
    if (scope.owner !== 'work' || !context.root || context.root.runId !== runId || context.root.attemptId !== target.attemptId ||
      context.root.version !== target.version || context.root.turnId !== target.turnId || !['cancelled', 'failed', 'interrupted', ...(target.childRunId ? ['succeeded'] : [])].includes(context.root.status))
      fail('只能继续当前已停止、失败或中断的任务，请先同步任务状态')
    const value = await this.request<unknown>(facts, 'GET', '/chat/runs', undefined, { sessionId: scope.taskId })
    const runs = value && typeof value === 'object' && 'runs' in value ? value.runs : undefined
    if (!Array.isArray(runs)) fail('未取得原任务的运行配置，请同步后重试')
    const matches = runs.filter(item => item && typeof item === 'object' && item.runId === runId)
    if (matches.length !== 1) fail('原任务的运行记录不存在或不唯一')
    const run = matches[0] as Record<string, unknown>
    if (!Array.isArray(run.workspacePaths) || run.workspacePaths.some(path => typeof path !== 'string')) fail('原任务的工作区配置无效')
    if (run.sessionId !== scope.taskId || run.version !== context.root.version || run.status !== context.root.status
      || run.modelId !== context.root.modelId || canonicalAdmissionJson(run.workspacePaths) !== canonicalAdmissionJson(context.root.workspacePaths))
      fail('原任务的运行配置已变化，请同步后重试')
    const rawConfig = run.requestConfig
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) fail('引擎未保留原任务配置，未猜测恢复设置')
    const config = rawConfig as Record<string, unknown>
    if ((config.agentId ?? null) !== (context.root.agentId ?? null)) fail('原任务的 Agent 绑定已变化')
    const resource = (name: string): NextTurnQueueEnvelope['resources']['skills'] => {
      const selection = config[name]
      if (selection === undefined) return { kind: 'inherit' }
      if (!Array.isArray(selection) || selection.some(id => typeof id !== 'string')) fail('原任务的资源配置无效')
      return selection.length ? { kind: 'override', ids: [...selection] } : { kind: 'none' }
    }
    const thinking = config.thinkingMode
    const normalizedThinkingEffort = typeof thinking === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(thinking.trim())
      ? thinking.trim()
      : undefined
    if (thinking !== undefined && typeof thinking !== 'boolean' && !normalizedThinkingEffort) fail('原任务的思考配置无效')
    const memory = config.memoryScope
    if (memory !== undefined && !['off', 'session', 'global'].includes(String(memory))) fail('原任务的记忆配置无效')
    const originalMedia = readMediaTurnOverrides(config.mediaTurnOverrides)
    if (originalMedia) await this.requireMediaTurnCapability(facts)
    const originalDirectMedia = config.directMedia === undefined ? undefined : readDirectMedia(config.directMedia)
    if (originalDirectMedia) await this.requireDirectMediaCapability(facts)
    const root = context.root.workspacePaths[0]
    const { attemptId, version, turnId, childRunId } = target
    const envelope: NextTurnQueueEnvelope = {
      recovery: { runId, attemptId, version, turnId, ...(target.model ? { model: target.model } : {}), ...(childRunId ? { childRunId } : {}),
        ...(originalMedia ? { mediaTurnOverridesVersion: originalMedia.version } : {}),
        ...(originalDirectMedia ? { directMediaVersion: originalDirectMedia.version } : {}) },
      draft: { revision: 1, mentions: [], text: '' },
      model: target.model ? { kind: 'explicit', modelId: target.model } : context.root.modelId ? { kind: 'explicit', modelId: context.root.modelId } : { kind: 'engine-default' },
      workspace: { kind: scope.source.mode === 'remote' ? 'remote-session' : root ? 'local-workspace' : 'local-scratch', identity: root || 'session:' + scope.taskId },
      agent: { primaryAgentId: context.root.agentId ?? null, collaborators: [] },
      resources: { skills: resource('skills'), mcpServers: resource('mcpServers'), knowledgeBases: resource('knowledgeBases'), toolkits: resource('toolkits') },
      thinking: thinking === undefined ? { kind: 'inherit' }
        : thinking === false ? { kind: 'off' }
        : thinking === true ? { kind: 'on' }
        : normalizedThinkingEffort && ['none', 'disabled'].includes(normalizedThinkingEffort.toLowerCase()) ? { kind: 'off' }
        : { kind: 'effort', effort: normalizedThinkingEffort! },
      memory: memory === undefined ? { kind: 'inherit' } : { kind: 'override', scope: memory as 'off' | 'session' | 'global', version: 'work-recovery-v1' },
      security: { policy: 'engine-session' }, attachments: [],
    }
    for (const key of ['subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef'] as const) {
      if (config[key] !== undefined && typeof config[key] !== 'string') fail('原任务的模型配置无效')
      if (typeof config[key] === 'string' && config[key]) envelope[key] = config[key]
    }
    assertQueueEnvelope(envelope, scope)
    const current = await this.scoped(scope)
    if (canonicalAdmissionJson(current.context.predecessor) !== canonicalAdmissionJson(context.predecessor)) fail('当前任务已变化，未创建恢复请求')
    this.assertFacts(facts)
    return envelope
  }
  /** The last admitted run can predate a project rebind. Only the authenticated session directory
   * can attest the live root, including for a frozen claim being retried. */
  private async materialWorkspace(scope: NextTurnQueueScope, workspace: NextTurnQueueEnvelope['workspace'], files: readonly { material?: QueueAttachmentReceipt['material'] }[], facts: LeaseFacts, previous?: QueueWorkspaceBinding): Promise<QueueWorkspaceBinding | undefined> {
    if (!files.some(file => file.material)) return undefined
    const source = engineStorageKey(facts.target), expected = queueMaterialProjectKey(source, workspace.identity)
    if (files.some(file => file.material && file.material.projectKey !== expected))
      throw new NextTurnQueueError('SCOPE', '所选素材不属于本轮任务的引擎、账号或工作区。')
    const directory = await this.request<{ root?: unknown; bindingEpoch?: unknown }>(facts, 'GET', '/workspace/directory', undefined, { sessionId: scope.taskId, path: '.' })
    if (typeof directory.root !== 'string' || !directory.root ||
      typeof directory.bindingEpoch !== 'string' || !directory.bindingEpoch.trim() || directory.bindingEpoch.length > 512 ||
      queueMaterialProjectKey(source, directory.root, directory.bindingEpoch) !== expected ||
      previous && previous.bindingEpoch !== directory.bindingEpoch)
      throw new NextTurnQueueError('SCOPE', '任务的素材工作区或绑定版本已变化，请重新选择素材。')
    return { expectedRoot: directory.root, bindingEpoch: directory.bindingEpoch }
  }
  private async fileBytes(scope: NextTurnQueueScope, path: string, maximum: number, paths?: string[], binding?: QueueWorkspaceBinding, allowSessionUpload = false): Promise<Buffer> {
    const { facts, context } = await this.scoped(scope), roots = paths ?? context.root?.workspacePaths ?? [], root = roots[0]
    let localUploadBinding: QueueWorkspaceBinding | undefined
    if (scope.source.mode === 'embedded' && root) {
      const localPath = isAbsolute(path) ? path : join(root, relativeFile(path))
      const safePath = await fs.realpath(this.port.allowed(localPath)).catch((error: unknown) => {
        if (allowSessionUpload && isManagedAttachmentPath(path) && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (safePath) {
        let inside = false
        for (const candidate of roots) {
          const safeRoot = await fs.realpath(this.port.allowed(candidate)), rel = relative(safeRoot, safePath)
          if (rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) && resolve(safeRoot, rel) === safePath) { inside = true; break }
        }
        if (!inside) fail('附件不属于任务的固定工作区')
        const handle = await fs.open(safePath, 'r')
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || stat.size > maximum) fail('附件不存在、不是普通文件或超过容量限制')
          const bytes = await handle.readFile()
          if (bytes.length > maximum) fail('附件超过容量限制')
          this.assertFacts(facts); return bytes
        } finally { await handle.close() }
      }
      if (!binding) {
        const directory = await this.request<{ root?: string; bindingEpoch?: string }>(facts, 'GET', '/workspace/directory', undefined, { sessionId: scope.taskId, path: '.' })
        if (typeof directory.root !== 'string' || !isAbsolute(directory.root) ||
            materialUploadPathKey(root, directory.root) !== materialUploadPathKey(root, root) ||
            typeof directory.bindingEpoch !== 'string' || !directory.bindingEpoch.trim() || directory.bindingEpoch.length > 512) {
          fail('附件工作区或绑定版本已变化，请重新选择文件')
        }
        binding = { expectedRoot: directory.root, bindingEpoch: directory.bindingEpoch }
      }
      localUploadBinding = binding
    }
    const name = relativeFile(path), headers = await this.port.headers(facts.target.baseUrl, this.profile)
    this.assertFacts(facts)
    const response = await this.port.fetch(`${facts.target.baseUrl}/api/v1/workspace/file/download?${new URLSearchParams({ sessionId: scope.taskId, path: name, ...binding })}`,
      { headers, signal: AbortSignal.any([facts.signal, this.controller.signal, AbortSignal.timeout(30000)]), redirect: 'error' })
    if (!response.ok || !response.body) fail('无法读取已上传附件，请重新选择文件')
    const chunks: Buffer[] = []; let size = 0
    const reader = response.body.getReader()
    try {
      while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength
        if (size > maximum) fail('附件超过容量限制'); chunks.push(Buffer.from(part.value)) }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    if (localUploadBinding) {
      const directory = await this.request<{ root?: unknown; bindingEpoch?: unknown }>(facts, 'GET', '/workspace/directory', undefined, { sessionId: scope.taskId, path: '.' })
      if (directory.root !== localUploadBinding.expectedRoot || directory.bindingEpoch !== localUploadBinding.bindingEpoch)
        fail('附件工作区或绑定版本已变化，请重新选择文件')
    }
    this.assertFacts(facts); return Buffer.concat(chunks)
  }
  private async stageAttachment(scope: NextTurnQueueScope, file: SessionQueueDraft['attachments'][number], budget: number, paths: string[], expectedSha256?: string, binding?: QueueWorkspaceBinding): Promise<QueueAttachmentReceipt> {
    const { facts } = await this.scoped(scope)
    const source = file.path
    if (!source) fail('远端附件回执无效，请重新上传')
    // A material is one selected image of the primary project, not any other granted workspace root.
    const bytes = await this.fileBytes(scope, source, file.material ? Math.min(budget, MATERIAL_MAX_FILE_BYTES) : budget, file.material ? paths.slice(0, 1) : paths, binding, true)
    if (bytes.length !== file.size) fail('附件大小已改变，请重新选择文件')
    const sha256 = hash(bytes)
    if (file.material && sha256 !== file.material.sha256) throw new NextTurnQueueError('INVALID', '所选素材与实际附件的 SHA-256 不一致，未加入队列。')
    if (expectedSha256 !== undefined && (bytes.length === 0 || sha256 !== expectedSha256)) fail(INVALID_IMAGE_EDIT_BASE)
    const extension = extname(basename(file.name)).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 16)
    const name = `${ATTACHMENTS_DIRECTORY}/next-turn-${randomUUID()}${extension}`, root = paths[0]
    if (scope.source.mode === 'embedded' && root) {
      const path = join(this.port.allowed(root), name)
      // A grant for another open project must not let a redirected .ae directory escape this task's fixed workspace.
      for (const part of ['.ae', ATTACHMENTS_DIRECTORY]) {
        const directory = this.port.allowed(join(root, part))
        await fs.mkdir(directory, { recursive: false }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
        const stat = await fs.lstat(directory)
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail('队列附件目录必须是当前工作区内的普通目录')
      }
      const target = await fs.open(this.port.allowed(path), 'wx')
      try { await target.writeFile(bytes); await target.sync() } finally { await target.close() }
    } else {
      await this.request(facts, 'POST', '/workspace/file', { sessionId: scope.taskId, path: name, content: bytes.toString('base64'), encoding: 'base64', ...binding })
    }
    this.assertFacts(facts)
    const kind = scope.source.mode === 'remote' ? 'remote-session' : root ? 'local-workspace' : 'local-scratch'
    return { scope: structuredClone(scope), kind, path: name, name: file.name, mime: file.type, bytes: bytes.length, receiptId: randomUUID(), sha256,
      ...(file.material ? { material: structuredClone(file.material) } : {}),
      ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
      ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}),
      ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}) }
  }
  async editDraft(envelope: NextTurnQueueEnvelope, draft: SessionQueueDraft['draft'], scope?: NextTurnQueueScope): Promise<NextTurnQueueEnvelope> {
    let inheritedToolkits: string[] | undefined
    const selected = envelope.resources.toolkits
    if ((!selected || selected.kind === 'inherit') && queueDraftRemovesToolkit(envelope.draft, draft)) {
      if (!scope) fail('读取继承的工具包需要可信会话范围')
      const { facts } = await this.scoped(scope)
      inheritedToolkits = parseSessionToolkits(await this.request(facts, 'GET', `/sessions/${encodeURIComponent(scope.taskId)}/toolkits`))
    }
    const resources = queueResourcesAfterDraftEdit(envelope.draft, draft, envelope.resources, inheritedToolkits)
    const prepared = buildAgentMentionMessage(draft.text, draft.mentions)
    const collaborators = structuredClone(envelope.agent.collaborators)
    for (const selector of prepared.collaborators) if (!collaborators.some(item => collaboratorIdentity(item) === collaboratorIdentity(selector))) collaborators.push(selector)
    return { ...structuredClone(envelope), draft: structuredClone(draft), resources: structuredClone(resources), agent: { ...envelope.agent, collaborators } }
  }
  private async requireMediaTurnCapability(facts: LeaseFacts, signal = this.controller.signal): Promise<void> {
    this.assertFacts(facts)
    const capability = await this.port.request<Partial<Record<typeof MEDIA_TURN_CAPABILITY, unknown>>>({
      method: 'GET', path: '/model-gateways/capabilities', expectedEngine: facts.target, toolProfile: this.profile
    }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
    this.assertFacts(facts)
    if (!capability.ok || capability.data?.[MEDIA_TURN_CAPABILITY] !== true) fail(MEDIA_TURN_UNAVAILABLE)
  }
  private async requireDirectMediaCapability(facts: LeaseFacts, signal = this.controller.signal): Promise<void> {
    this.assertFacts(facts)
    const capability = await this.port.request<Partial<Record<typeof DIRECT_MEDIA_CAPABILITY, unknown>>>({
      method: 'GET', path: '/model-gateways/capabilities', expectedEngine: facts.target, toolProfile: this.profile
    }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
    this.assertFacts(facts)
    if (!capability.ok || capability.data?.[DIRECT_MEDIA_CAPABILITY] !== true) fail(DIRECT_MEDIA_UNAVAILABLE)
  }
  async envelope(scope: NextTurnQueueScope, submission: SessionQueueDraft): Promise<NextTurnQueueEnvelope> {
    assertQueueJsonValue(submission)
    const { facts, context } = await this.scoped(scope)
    if (!context.root) fail('先启动任务，再排下一轮；首页草稿不会被自动启动')
    const paths = context.root.workspacePaths
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path)) fail('工作区路径无效')
    if (scope.source.mode === 'embedded') for (const path of paths) this.port.allowed(path)
    else if (canonicalAdmissionJson(paths) !== canonicalAdmissionJson(context.root.workspacePaths)) fail('远端工作区必须与会话已绑定的完整路径一致')
    const root = paths[0], kind = scope.source.mode === 'remote' ? 'remote-session' : root ? 'local-workspace' : 'local-scratch'
    const envelope: NextTurnQueueEnvelope = await this.editDraft({ draft: submission.draft, model: submission.model,
      workspace: { kind, identity: root || 'session:' + scope.taskId }, agent: { primaryAgentId: submission.directMedia ? null : context.root.agentId ?? null, collaborators: [] },
      resources: submission.resources, thinking: submission.thinking, memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: [],
      ...(submission.imageGenerationModelRef !== undefined ? { imageGenerationModelRef: submission.imageGenerationModelRef } : {}),
      ...(submission.videoGenerationModelRef !== undefined ? { videoGenerationModelRef: submission.videoGenerationModelRef } : {}),
      ...(submission.audioTtsModelRef !== undefined ? { audioTtsModelRef: submission.audioTtsModelRef } : {}),
      ...(submission.audioTranscriptionModelRef !== undefined ? { audioTranscriptionModelRef: submission.audioTranscriptionModelRef } : {}),
      ...(submission.audioMusicModelRef !== undefined ? { audioMusicModelRef: submission.audioMusicModelRef } : {}),
      ...(submission.mediaTurnOverrides !== undefined ? { mediaTurnOverrides: submission.mediaTurnOverrides } : {}),
      ...(submission.directMedia !== undefined ? { directMedia: submission.directMedia } : {}),
      ...(submission.subagentModel ? { subagentModel: submission.subagentModel } : {}), ...(submission.utilityModel ? { utilityModel: submission.utilityModel } : {}) }, submission.draft, scope)
    // Validate text/options before creating any immutable attachment snapshots.
    if (envelope.model.kind !== 'explicit' && !envelope.model.observedModelId && context.root.modelId) envelope.model.observedModelId = context.root.modelId
    const preflight = !envelope.draft.text.trim() && Array.isArray(submission.attachments) && submission.attachments.length
      ? { ...envelope, draft: { ...envelope.draft, text: 'attachment validation', mentions: [] } } : envelope
    if (!envelope.draft.text.trim() && envelope.draft.mentions.length) fail('空正文不能保留引用标签')
    assertQueueEnvelope(preflight, scope)
    if (envelope.mediaTurnOverrides) await this.requireMediaTurnCapability(facts)
    if (envelope.directMedia) await this.requireDirectMediaCapability(facts)
    if (!Array.isArray(submission.attachments) || submission.attachments.length > DEFAULT_NEXT_TURN_QUEUE_LIMITS.maxAttachments) fail('最多添加 32 个队列附件')
    const imageEditBase = storedImageEditBase(submission.imageEditBase)
    if (imageEditBase === null) fail(INVALID_IMAGE_EDIT_BASE)
    const baseFile = imageEditBase ? requireImageEditBaseAttachment(imageEditBase, submission.attachments) : undefined
    if (imageEditBase && baseFile) {
      requireImageEditBaseRoute(envelope.model.kind === 'explicit' ? envelope.model.requiredModelKind : undefined, envelope.imageGenerationModelRef)
      if (!isImageReferenceMime(baseFile.type) || !Number.isSafeInteger(baseFile.size) || baseFile.size <= 0 || baseFile.size > 20 * 1024 * 1024) fail(INVALID_IMAGE_EDIT_BASE)
      const capability = await this.port.request<{ imageEditBase?: unknown }>({ method: 'GET', path: '/model-gateways/capabilities', expectedEngine: facts.target, toolProfile: this.profile }, this.controller.signal)
      this.assertFacts(facts)
      if (!capability.ok || capability.data?.imageEditBase !== true) fail(imageFeatureUnavailable.imageEditBase)
      envelope.imageEditBase = imageEditBase
    }
    let budget = DEFAULT_NEXT_TURN_QUEUE_LIMITS.maxAttachmentBytes
    const frozenPaths = new Map<string, string>()
    for (const file of submission.attachments) {
      if (!file || typeof file.path !== 'string' || typeof file.name !== 'string' || typeof file.type !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0) fail('附件选择无效')
      if (file.material !== undefined) assertQueueMaterialAttachment(file.material, { attachmentId: file.attachmentId, mime: file.type, bytes: file.size }, envelope.workspace.identity)
    }
    const binding = await this.materialWorkspace(scope, envelope.workspace, submission.attachments, facts)
    if (binding) {
      const uploadKeys = submission.attachments.map(file => materialUploadPathKey(binding.expectedRoot, file.path))
      for (const [index, file] of submission.attachments.entries()) {
        if (file.material && submission.attachments.some((other, i) => i !== index && (other.attachmentId === file.attachmentId || uploadKeys[i] === uploadKeys[index])))
          throw new NextTurnQueueError('INVALID', '每项素材选择必须具有独立的附件标识和上传路径。')
      }
    }
    for (const file of submission.attachments) {
      const receipt = await this.stageAttachment(scope, file, budget, paths, file === baseFile ? imageEditBase?.sha256 : undefined, binding); budget -= receipt.bytes; envelope.attachments.push(receipt)
      frozenPaths.set(file.path, requestAttachmentName(envelope.workspace, receipt))
    }
    envelope.draft = remapQueueAttachmentReferences(envelope.draft, frozenPaths)
    if (binding) {
      await this.materialWorkspace(scope, envelope.workspace, envelope.attachments, facts, binding)
      Object.assign(envelope, labelQueueAttachments(envelope.draft, envelope.attachments, true))
    }
    assertQueueEnvelope(envelope, scope); return envelope
  }
  private async queueRequestModel(facts: LeaseFacts, selected: string, requiredKind?: 'image', requiredHost?: string, feature?: ImageEngineFeature): Promise<{ model: string; modelRef?: string }> {
    const data = await this.request<unknown>(facts, 'GET', '/models')
    const list = Array.isArray(data) ? data : data && typeof data === 'object' && 'models' in data ? data.models : null
    const unavailable = '排队时选择的模型已不可用，请删除该消息并重新选择模型后排队'
    if (!Array.isArray(list)) fail(unavailable)
    type Row = { id?: unknown; modelId?: unknown; provider?: unknown; modelKind?: unknown; imageHostModel?: unknown; isEnabled?: unknown; credentialStatus?: unknown }
    const rows: Row[] = list.filter((item): item is Row => item !== null && typeof item === 'object')
    const gateway = (row: Row): boolean => typeof row.provider === 'string' && row.provider.startsWith('gateway:')
    if (requiredKind === 'image') {
      // Slugs can belong to several accounts. Only the exact saved record can attest its output kind.
      const records = rows.filter(item => item.id === selected)
      const item = records[0]
      if (records.length !== 1 || !item || item.isEnabled === false || item.credentialStatus === 'unavailable') fail(unavailable)
      if (item.modelKind !== 'image') fail(item.modelKind === 'chat' ? '原先选择的连接已改为对话模型。请重新选择图像模型，消息尚未发送。' : IMAGE_ENGINE_UPDATE_REQUIRED)
      if (requiredHost !== undefined && item.imageHostModel !== requiredHost) fail('出图接口或调用模型已变更，排队消息尚未发送。请重新选择图像模型。')
      if (typeof item.modelId !== 'string' || !item.modelId || typeof item.provider !== 'string' || !item.provider) fail(unavailable)
      // A file-backed older engine can echo newer catalog fields without implementing the transport.
      const capability = await this.port.request<{ standaloneImageGeneration?: boolean; responsesImageGeneration?: boolean } & Partial<Record<ImageEngineFeature, boolean>>>({
        method: 'GET', path: '/model-gateways/capabilities', expectedEngine: facts.target, toolProfile: this.profile
      }, this.controller.signal)
      this.assertFacts(facts)
      if (!capability.ok && ![404, 40400, 405, 40500, 501, 50100].includes(capability.code)) fail('未能确认出图能力，请检查引擎连接。排队消息尚未发送。')
      if (!capability.ok || capability.data?.standaloneImageGeneration !== true) fail(IMAGE_ENGINE_UPDATE_REQUIRED)
      if (feature && capability.data[feature] !== true) fail(imageFeatureUnavailable[feature])
      if ((requiredHost || item.imageHostModel) && capability.data.responsesImageGeneration !== true) fail('当前引擎不支持 Responses 出图工具，请更新配套引擎后再试。')
      return gateway(item) ? { model: item.modelId, modelRef: selected } : { model: selected }
    }
    // Historical text queues can contain a bare name; never let a newer image connection inherit that message.
    const identities = rows.flatMap(item => {
      if (typeof item.id !== 'string' || !item.id || typeof item.modelId !== 'string' || !item.modelId || typeof item.provider !== 'string' || !item.provider) {
        if (item.id === selected || item.modelId === selected) fail(unavailable)
        return []
      }
      const modelKind: ModelKind | undefined = item.modelKind === 'image' || item.modelKind === 'chat' ? item.modelKind : undefined
      return [{ id: item.id, provider: item.provider, modelId: item.modelId, modelKind, enabled: item.isEnabled !== false, credential: item.credentialStatus }]
    })
    const { model, needsSelection } = matchCatalogConnection(identities, selected)
    if (needsSelection) fail('仅凭排队时的模型名称无法确认连接，请重新选择模型后排队。消息尚未发送。')
    if (!model || !model.enabled || model.credential === 'unavailable') fail(unavailable)
    if (requiresImageEngineUpgrade(model)) fail(IMAGE_ENGINE_UPDATE_REQUIRED)
    if (model.modelKind === 'image') fail('原排队消息没有指定出图用途，请重新选择图像模型后排队。消息尚未发送。')
    if (gateway(model)) {
      // Before configuration IDs were recorded, queues only addressed ordinary chat providers by bare name.
      if (model.id !== selected) fail(unavailable)
      return { model: model.modelId, modelRef: model.id }
    }
    return { model: model.id === selected ? model.id : selectionValue(model, identities) }
  }
  private async queueDirectMediaModel(facts: LeaseFacts, request: DirectMediaRequest, body: Record<string, unknown>): Promise<{ model: string; modelRef?: string }> {
    const data = await this.request<unknown>(facts, 'GET', '/models')
    const list = Array.isArray(data) ? data : data && typeof data === 'object' && 'models' in data ? data.models : null
    if (!Array.isArray(list)) fail('直接媒体模型列表不可用，消息尚未发送。')
    const records = list.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && item.id === request.connectionId)
    const item = records[0]
    if (records.length !== 1 || item.isEnabled === false || item.credentialStatus === 'unavailable' ||
      typeof item.modelId !== 'string' || !item.modelId || typeof item.provider !== 'string' || !item.provider)
      fail('原先选择的直接媒体模型已不可用，请重新选择，消息尚未发送。')
    const mediaConfig = item.mediaConfig && typeof item.mediaConfig === 'object' && !Array.isArray(item.mediaConfig) ? item.mediaConfig as MediaModelConfig : undefined
    const role = audioModelRole({ modelKind: 'audio', modelId: item.modelId, provider: item.provider, mediaConfig })
    const kindMatches = request.slot === 'video' ? item.modelKind === 'video'
      : item.modelKind === 'audio' && role === (request.slot === 'audioTts' ? 'tts' : 'music')
    if (!kindMatches) fail('原先选择的直接媒体模型连接类型已变更，消息尚未发送。')
    const expectedModel = item.provider.startsWith('gateway:') ? item.modelId : request.connectionId
    const expectedModelRef = item.provider.startsWith('gateway:') ? request.connectionId : undefined
    try {
      readDirectMedia(request, { ...body, model: body.model ?? expectedModel, modelRef: body.modelRef ?? expectedModelRef, expectedModel, expectedModelRef,
        mediaConfig: mediaConfig ? { ...('operation' in mediaConfig ? { operation: mediaConfig.operation } : {}), ...('voiceId' in mediaConfig ? { voiceId: mediaConfig.voiceId } : {}) } : undefined })
    } catch (error) { fail(error instanceof Error ? error.message : '直接媒体请求已失效，消息尚未发送。') }
    if (body.model !== undefined && body.model !== expectedModel ||
      body.modelRef !== undefined && body.modelRef !== expectedModelRef) fail('直接媒体模型连接已变化，请重新选择，消息尚未发送。')
    return { model: expectedModel, ...(expectedModelRef ? { modelRef: expectedModelRef } : {}) }
  }
  private async queueDelegatedMediaModel(
    facts: LeaseFacts,
    selected: string,
    slot: 'video' | 'audio-tts' | 'audio-transcription' | 'audio-music'
  ): Promise<void> {
    const data = await this.request<unknown>(facts, 'GET', '/models')
    const list = Array.isArray(data) ? data : data && typeof data === 'object' && 'models' in data ? data.models : null
    const label = slot === 'video' ? '视频' : slot === 'audio-tts' ? '配音' : slot === 'audio-music' ? '音乐' : '音频转写'
    const unavailable = `排队时选择的${label}模型已不可用，请删除该消息并重新选择后排队`
    if (!Array.isArray(list)) fail(unavailable)
    type Row = { id?: unknown; modelKind?: unknown; mediaConfig?: unknown; isEnabled?: unknown; credentialStatus?: unknown }
    const records = list.filter((item): item is Row => item !== null && typeof item === 'object' && (item as Row).id === selected)
    const item = records[0]
    if (records.length !== 1 || !item || item.isEnabled === false || item.credentialStatus === 'unavailable') fail(unavailable)
    const cfg = item.mediaConfig && typeof item.mediaConfig === 'object' && !Array.isArray(item.mediaConfig)
      ? (item.mediaConfig as Record<string, unknown>) : undefined
    const protocol = cfg?.protocol
    const operation = cfg?.operation
    const isTranscription = protocol === 'openai-audio-transcription' || operation === 'audio-transcription'
    const isMusic = protocol === 'fal-queue' || operation === 'text-to-music'
    const kindMatch = slot === 'video'
      ? item.modelKind === 'video'
      : slot === 'audio-tts'
        ? item.modelKind === 'audio' && !isTranscription && !isMusic
        : slot === 'audio-music'
          ? item.modelKind === 'audio' && isMusic
          : item.modelKind === 'audio' && isTranscription
    if (!kindMatch) fail(`原先选择的${label}模型连接类型已变更，消息尚未发送。`)
    const feature: ImageEngineFeature = slot === 'video'
      ? 'delegatedVideoGeneration'
      : slot === 'audio-tts'
        ? 'delegatedAudioGeneration'
        : slot === 'audio-music'
          ? 'delegatedAudioMusicGeneration'
          : 'delegatedAudioTranscription'
    const capability = await this.port.request<Partial<Record<ImageEngineFeature, boolean>>>({
      method: 'GET', path: '/model-gateways/capabilities', expectedEngine: facts.target, toolProfile: this.profile
    }, this.controller.signal)
    this.assertFacts(facts)
    if (!capability.ok && ![404, 40400, 405, 40500, 501, 50100].includes(capability.code)) fail(`未能确认${label}能力，请检查引擎连接。排队消息尚未发送。`)
    if (!capability.ok || capability.data?.[feature] !== true) fail(imageFeatureUnavailable[feature])
  }
  async prepare(scope: NextTurnQueueScope, envelope: NextTurnQueueEnvelope, context: AdmissionContext): Promise<Record<string, unknown>> {
    assertQueueEnvelope(envelope, scope)
    const { facts, context: current } = await this.scoped(scope)
    if (!current.root || canonicalAdmissionJson(current.predecessor) !== canonicalAdmissionJson(context.predecessor)) fail('上一轮状态已变化，稍后重试')
    if (envelope.recovery) {
      const target = envelope.recovery
      if (!target.attemptId || !target.turnId || current.root.runId !== target.runId || current.root.attemptId !== target.attemptId ||
        current.root.version !== target.version || current.root.turnId !== target.turnId || !['cancelled', 'failed', 'interrupted', ...(target.childRunId ? ['succeeded'] : [])].includes(current.root.status))
        fail('待继续的执行已变化，请同步当前任务后重试')
      if (target.mediaTurnOverridesVersion) await this.requireMediaTurnCapability(facts)
      if (target.directMediaVersion) await this.requireDirectMediaCapability(facts)
      // Only an explicit model choice may override the stored request. Never replay user content.
      return { sessionId: scope.taskId, continuation: { protocolVersion: 1, namespace: scope.namespace,
        owner: scope.owner, predecessor: current.predecessor, turnId: target.turnId,
        ...(target.model ? { model: target.model } : {}),
        ...(target.childRunId ? { childRunId: target.childRunId } : {}) } }
    }
    if (scope.owner === 'work' && ((!envelope.directMedia && (current.root.agentId ?? null) !== envelope.agent.primaryAgentId) || (current.root.workspacePaths[0] || 'session:' + scope.taskId) !== envelope.workspace.identity)) fail('任务的 Agent 或工作区绑定已变化，未投递队列消息')
    const paths = current.root.workspacePaths
    if (scope.source.mode === 'embedded') for (const path of paths) this.port.allowed(path)
    if (envelope.mediaTurnOverrides) await this.requireMediaTurnCapability(facts)
    if (envelope.directMedia) await this.requireDirectMediaCapability(facts)
    const directMedia = envelope.directMedia ? readDirectMedia(envelope.directMedia) : undefined
    const selectedModel = envelope.model.kind === 'explicit' ? envelope.model.modelId : envelope.model.observedModelId
    const requiredKind = envelope.model.kind === 'explicit' ? envelope.model.requiredModelKind : undefined
    const requiredHost = envelope.model.kind === 'explicit' ? envelope.model.requiredImageHostModel : undefined
    const modelFields = selectedModel && !envelope.directMedia
      ? await this.queueRequestModel(facts, selectedModel, requiredKind, requiredHost, requiredKind && envelope.attachments.length ? 'imageReferenceEditing' : undefined) : {}
    if (envelope.imageGenerationModelRef) await this.queueRequestModel(facts, envelope.imageGenerationModelRef, 'image', undefined, 'delegatedImageGeneration')
    if (envelope.videoGenerationModelRef) await this.queueDelegatedMediaModel(facts, envelope.videoGenerationModelRef, 'video')
    if (envelope.audioTtsModelRef) await this.queueDelegatedMediaModel(facts, envelope.audioTtsModelRef, 'audio-tts')
    if (envelope.audioTranscriptionModelRef) await this.queueDelegatedMediaModel(facts, envelope.audioTranscriptionModelRef, 'audio-transcription')
    if (envelope.audioMusicModelRef) await this.queueDelegatedMediaModel(facts, envelope.audioMusicModelRef, 'audio-music')

    const binding = await this.materialWorkspace(scope, envelope.workspace, envelope.attachments, facts)
    for (const file of envelope.attachments) {
      const bytes = await this.fileBytes(scope, file.path, file.bytes, file.material ? paths.slice(0, 1) : paths, binding)
      if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) fail('队列附件丢失或已改变，未发送消息')
    }
    const prepared = buildAgentMentionMessage(envelope.draft.text, envelope.draft.mentions)
    const message = withMaterialBindings(prepared.message, envelope.attachments)
    const body: Record<string, unknown> = { sessionId: scope.taskId,
      message: scope.owner === 'work' && !directMedia && requiredKind !== 'image' ? withOriginalDeliveryGuidance(message) : message, ...modelFields,
      ...(requiredKind ? { requiredModelKind: requiredKind } : {}), ...(requiredHost ? { requiredImageHostModel: requiredHost } : {}) }
    if (envelope.agent.primaryAgentId) body.agentId = envelope.agent.primaryAgentId
    if (envelope.agent.collaborators.length) body.collaborators = structuredClone(envelope.agent.collaborators)
    if (paths.length) body.workspacePaths = [...paths]
    for (const key of ['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const) {
      const selection = envelope.resources[key]
      if (!selection) continue
      // Direct media V1 rejects concrete resources and every toolkit field in its chat contract.
      if (!directMedia && selection.kind !== 'inherit') body[key] = selection.kind === 'none' ? [] : [...selection.ids]
    }
    if (!directMedia) {
      if (envelope.thinking.kind === 'off') body.thinkingMode = false
      else if (envelope.thinking.kind === 'on') body.thinkingMode = true
      else if (envelope.thinking.kind === 'effort') body.thinkingMode = envelope.thinking.effort
      if (envelope.memory.kind === 'override') body.memoryScope = envelope.memory.scope
    }
    if (envelope.imageGenerationModelRef) body.imageGenerationModelRef = envelope.imageGenerationModelRef
    if (envelope.videoGenerationModelRef) body.videoGenerationModelRef = envelope.videoGenerationModelRef
    if (envelope.audioTtsModelRef) body.audioTtsModelRef = envelope.audioTtsModelRef
    if (envelope.audioTranscriptionModelRef) body.audioTranscriptionModelRef = envelope.audioTranscriptionModelRef
    if (envelope.audioMusicModelRef) body.audioMusicModelRef = envelope.audioMusicModelRef
    if (envelope.imageEditBase) body.imageEditBase = envelope.imageEditBase
    if (envelope.mediaTurnOverrides) body.mediaTurnOverrides = envelope.mediaTurnOverrides
    if (directMedia) {
      Object.assign(body, await this.queueDirectMediaModel(facts, directMedia, body))
      body.directMedia = directMedia
    }
    if (!directMedia) {
      if (envelope.subagentModel) body.subagentModel = envelope.subagentModel
      if (envelope.utilityModel) body.utilityModel = envelope.utilityModel
    }
    if (envelope.attachments.length) body.attachments = envelope.attachments.map(file => ({
      name: requestAttachmentName(envelope.workspace, file), type: file.mime,
      displayName: file.name, size: file.bytes,
      ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
      ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}),
      ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {})
    }))
    const final = scope.source.mode === 'remote' ? await this.port.remoteBody(body, { baseUrl: facts.target.baseUrl,
      headers: await this.port.headers(facts.target.baseUrl, this.profile), signal: AbortSignal.any([facts.signal, this.controller.signal]), configuredRoot: '', target: facts.target }) : body
    if (canonicalAdmissionJson(final.workspacePaths ?? []) !== canonicalAdmissionJson(paths)) fail('远端工作区已变化，未发送排队消息')
    if (!sameImageEditBase(envelope.imageEditBase, imageEditBaseForChat(final))) fail(INVALID_IMAGE_EDIT_BASE)
    if (!sameMediaTurnOverrides(envelope.mediaTurnOverrides, mediaTurnOverridesForChat(final))) fail(MEDIA_TURN_CONNECTION_CHANGED)
    if (!sameDirectMedia(envelope.directMedia, directMediaForChat(final))) fail('远端直接媒体请求已变化，未发送。')
    const verified = envelope.imageEditBase ? await this.verifyBase(facts, final) : final
    this.assertFacts(facts); return verified
  }
  private async verifyBase(facts: LeaseFacts, body: Record<string, unknown>, ownedSignal?: AbortSignal): Promise<Record<string, unknown>> {
    const headers = await this.port.headers(facts.target.baseUrl, this.profile)
    this.assertFacts(facts)
    return verifyChatImageEditBase(body, { baseUrl: facts.target.baseUrl, headers, fetch: this.port.fetch,
      signal: AbortSignal.any([facts.signal, this.controller.signal, ...(ownedSignal ? [ownedSignal] : [])]) })
  }
  private async submissionTarget(scope: NextTurnQueueScope, wireBody: string, body: Record<string, unknown>, signal: AbortSignal, envelope?: NextTurnQueueEnvelope) {
    const { facts, context } = await this.scoped(scope)
    const overrides = mediaTurnOverridesForChat(body)
    if (envelope && !sameMediaTurnOverrides(envelope.mediaTurnOverrides, overrides)) fail(MEDIA_TURN_CONNECTION_CHANGED)
    const directMedia = directMediaForChat(body)
    if (envelope && !sameDirectMedia(envelope.directMedia, directMedia)) fail('待发直接媒体身份或参数已变化，未发送。')
    if (directMedia) await this.queueDirectMediaModel(facts, directMedia, body)
    if (!directMedia && body.requiredModelKind === 'image') {
      // A frozen request may be explicitly retried on a different engine. Inspect it without changing its digest.
      const id = body.modelRef ?? body.model
      if (typeof id !== 'string' || !id) fail('排队的图像消息缺少所选连接，未发送。')
      if (body.requiredImageHostModel !== undefined && !isImageHostId(body.requiredImageHostModel)) fail('排队的出图调用模型无效，未发送。')
      const current = await this.queueRequestModel(facts, id, 'image', body.requiredImageHostModel, Array.isArray(body.attachments) && body.attachments.length ? 'imageReferenceEditing' : undefined)
      if (current.model !== body.model || current.modelRef !== body.modelRef) fail('出图连接已变化，请重新选择图像模型。')
    } else if (!directMedia) {
      // A frozen legacy text request must not turn into a paid image request after a reconnect or catalog edit.
      const id = body.modelRef ?? body.model
      if (typeof id === 'string' && id) {
        const current = await this.queueRequestModel(facts, id)
        if (current.model !== body.model || current.modelRef !== body.modelRef) fail('排队消息的模型连接已变化，请重新选择模型。消息尚未发送。')
      }
    }
    if (body.imageGenerationModelRef !== undefined) {
      if (body.requiredModelKind === 'image' || !isImageConnectionRef(body.imageGenerationModelRef)) fail('排队消息的出图连接无效，消息尚未发送。')
      await this.queueRequestModel(facts, body.imageGenerationModelRef, 'image', undefined, 'delegatedImageGeneration')
    }
    for (const [field, slot, label] of [
      ['videoGenerationModelRef', 'video', '视频'],
      ['audioTtsModelRef', 'audio-tts', '配音'],
      ['audioTranscriptionModelRef', 'audio-transcription', '音频转写'],
      ['audioMusicModelRef', 'audio-music', '音乐']
    ] as const) {
      if (body[field] !== undefined) {
        if (body.requiredModelKind === 'image' || !isImageConnectionRef(body[field])) fail(`排队消息的${label}连接无效，消息尚未发送。`)
        await this.queueDelegatedMediaModel(facts, body[field], slot)
      }
    }
    if (body.imageEditBase !== undefined) {
      const verified = await this.verifyBase(facts, body, signal)
      if (canonicalAdmissionJson(verified) !== wireBody) fail('待发底图的工作区已变化，未发送排队消息。')
    }
    if (envelope?.attachments.some(file => file.material)) {
      assertQueueEnvelope(envelope, scope)
      const paths = context.root?.workspacePaths
      if (!paths || (paths[0] || 'session:' + scope.taskId) !== envelope.workspace.identity || !Array.isArray(body.attachments) || body.attachments.length !== envelope.attachments.length)
        fail('队列素材的工作区或附件已变化，未发送消息。')
      const binding = await this.materialWorkspace(scope, envelope.workspace, envelope.attachments, facts)
      for (const [index, file] of envelope.attachments.entries()) {
        if (!file.material) continue
        const sent = body.attachments[index], name = requestAttachmentName(envelope.workspace, file)
        if (!sent || sent.attachmentId !== file.attachmentId || sent.name !== name || sent.type !== file.mime || sent.size !== file.bytes)
          fail('冻结请求中的素材附件已变化，未发送消息。')
        const bytes = await this.fileBytes(scope, file.path, file.bytes, paths.slice(0, 1), binding)
        if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) fail('队列素材附件丢失或已改变，未发送消息。')
      }
      await this.materialWorkspace(scope, envelope.workspace, envelope.attachments, facts, binding)
    }
    const headers = await this.port.headers(facts.target.baseUrl, this.profile)
    this.assertFacts(facts)
    const requestSignal = AbortSignal.any([facts.signal, this.controller.signal, signal, AbortSignal.timeout(30000)])
    if (overrides || envelope?.recovery?.mediaTurnOverridesVersion) await this.requireMediaTurnCapability(facts, requestSignal)
    if (directMedia || envelope?.recovery?.directMediaVersion) await this.requireDirectMediaCapability(facts, requestSignal)
    requestSignal.throwIfAborted()
    return { facts, headers, requestSignal }
  }
  async submit(scope: NextTurnQueueScope, wireBody: string, signal: AbortSignal, envelope?: NextTurnQueueEnvelope): Promise<void> {
    const body: Record<string, unknown> = JSON.parse(wireBody)
    const { facts, headers, requestSignal } = await this.submissionTarget(scope, wireBody, body, signal, envelope).catch((error: unknown) => {
      if (body.imageEditBase !== undefined || body.mediaTurnOverrides !== undefined || body.directMedia !== undefined ||
        envelope?.mediaTurnOverrides || envelope?.directMedia || envelope?.recovery?.mediaTurnOverridesVersion ||
        envelope?.recovery?.directMediaVersion || envelope?.attachments.some(file => file.material))
        throw new QueueDispatchNotSentError(error instanceof Error ? error.message : '未能核实本轮参数或附件，消息尚未发送。', { cause: error })
      throw error
    })
    // Body is already authenticated, adapted, and frozen. Never pass this through the generic remote sanitizer again.
    const response = await this.port.fetch(`${facts.target.baseUrl}/api/v1/chat`, { method: 'POST', redirect: 'error', body: wireBody,
      headers: { ...headers, ...subagentProtocolHeaders(2), 'Content-Type': 'application/json', Accept: 'application/json' }, signal: requestSignal })
    if (body.continuation && [400, 403, 404, 409, 422].includes(response.status)) {
      const detail = await response.json().catch(() => null)
      this.assertFacts(facts)
      const message = detail?.message ?? detail?.error?.message
      throw new ContinuationRejectedError(typeof message === 'string' && message.trim() ? message.slice(0, 512) : '无法继续：请检查模型是否可用、能力是否兼容，并确认引擎已更新。')
    }
    const contentType = response.headers.get('content-type') || ''
    const requestKey = typeof (body.continuation as { requestKey?: unknown } | undefined)?.requestKey === 'string'
      ? (body.continuation as { requestKey: string }).requestKey
      : typeof (body.admission as { requestKey?: unknown } | undefined)?.requestKey === 'string'
        ? (body.admission as { requestKey: string }).requestKey
        : undefined
    let preview = ''
    if (response.ok && contentType.includes('application/json')) {
      const payload = await response.json().catch(() => null) as { ok?: boolean; data?: unknown; message?: string; error?: { message?: string } } | null
      if (requestKey && payload?.ok && payload.data && typeof payload.data === 'object') {
        const inlineData = payload.data as Record<string, unknown>
        // Current engine JSON admission responses omit `projection` for normal user
        // admissions. Only cache inline receipts that carry the required shape;
        // otherwise receipt() queries the authoritative receipt endpoint cleanly.
        const cacheable = Boolean(body.continuation) || (inlineData.projection !== null && typeof inlineData.projection === 'object')
        if (cacheable) {
          if (this.lastSubmitReceipt.size >= 16) {
            const oldest = this.lastSubmitReceipt.keys().next().value
            if (oldest !== undefined) this.lastSubmitReceipt.delete(oldest)
          }
          this.lastSubmitReceipt.set(requestKey, payload.data)
        }
      } else {
        const msg = payload?.message ?? payload?.error?.message
        fail(typeof msg === 'string' && msg.trim()
          ? msg.slice(0, 512)
          : `接纳返回异常 JSON (HTTP ${response.status}): ${JSON.stringify(payload).slice(0, 300)}`)
      }
    } else if (response.ok && response.body) {
      const reader = response.body.getReader()
      try {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>(resolve => setTimeout(() => resolve({ done: true, value: undefined }), 200)),
        ])
        if (!chunk.done && chunk.value) preview = new TextDecoder().decode(chunk.value.slice(0, 512))
      } catch {} finally {
        await reader.cancel().catch(() => {})
      }
    } else {
      await response.body?.cancel().catch(() => {})
    }
    if (requestKey) {
      if (this.lastSubmitDiag.size >= 16) {
        const oldest = this.lastSubmitDiag.keys().next().value
        if (oldest !== undefined) this.lastSubmitDiag.delete(oldest)
      }
      this.lastSubmitDiag.set(requestKey, { status: response.status, contentType, preview, at: Date.now() })
    }
    this.assertFacts(facts)
    if (!response.ok) fail(`接纳请求返回 HTTP ${response.status}；必须核对准确回执`)
  }
  async receipt(scope: NextTurnQueueScope, entry: Exclude<import('../shared/next-turn-queue').NextTurnQueueEntry, { phase: 'pending' }>) {
    const continuation = isFrozenContinuation(entry.frozen)
    const direct = this.lastSubmitReceipt.get(entry.frozen.requestKey)
    if (direct !== undefined) {
      this.lastSubmitReceipt.delete(entry.frozen.requestKey)
      this.lastSubmitDiag.delete(entry.frozen.requestKey)
      try {
        return (continuation ? parseExactContinuation : parseExactAdmission)(direct, scope, entry.frozen)
      } catch (error) {
        // An incomplete or incompatible inline POST response must not falsely pause
        // an already-accepted run; always verify via the authoritative receipt route.
        console.warn('[next-turn-gateway] inline submit receipt rejected, falling back to authoritative receipt', {
          taskId: scope.taskId,
          continuation,
          requestKey: entry.frozen.requestKey,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const { facts } = await this.scoped(scope)
    const parsed = (continuation ? parseExactContinuation : parseExactAdmission)(await this.request(facts, 'POST', continuation ? '/chat/continuation/receipt' : '/chat/admission/receipt', { sessionId: scope.taskId, namespace: scope.namespace,
      requestKey: entry.frozen.requestKey, bodyDigest: entry.frozen.bodyDigest }), scope, entry.frozen)
    if (parsed.status === 'absent') {
      const diag = this.lastSubmitDiag.get(entry.frozen.requestKey)
      if (diag) {
        this.lastSubmitDiag.delete(entry.frozen.requestKey)
        console.warn('[next-turn-gateway] receipt absent after submit', {
          taskId: scope.taskId,
          continuation,
          requestKey: entry.frozen.requestKey,
          status: diag.status,
          contentType: diag.contentType,
          preview: diag.preview,
          elapsedMs: Date.now() - diag.at,
        })
      }
    } else {
      this.lastSubmitDiag.delete(entry.frozen.requestKey)
    }
    return parsed
  }
}
