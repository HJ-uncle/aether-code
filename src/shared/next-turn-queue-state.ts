import { isImageAssetLocator, isImageSourceAttachment } from './final-result'
import {
  cleanMaterialName,
  isDefaultMaterialBindingEpoch,
  isMaterialReceipt,
  isSessionScratchPath,
  MATERIAL_MAX_FILE_BYTES,
  materialScopeKey,
  type MaterialReceipt
} from './project-material-contract'
import { hasEncodedPathTraversal } from './path-safety'
import { INVALID_IMAGE_EDIT_BASE, isImageHostId, isImageConnectionRef, isImageReferenceMime, requireImageEditBaseAttachment, requireImageEditBaseRoute, sameImageEditBase, storedImageEditBase } from './model-kind'
import {
  DEFAULT_NEXT_TURN_QUEUE_LIMITS,
  NextTurnQueueError,
  type NextTurnQueueEnvelope,
  type NextTurnQueueLimits,
  type NextTurnQueueMutation,
  type QueueMention,
  type NextTurnQueueScope,
  type NextTurnQueueState
} from './next-turn-queue'
import { builtinAgentReference } from './builtin-agents'
import { parseConversationLink } from './conversation-link'
import type { BuiltinAgentRole } from './subagent'
import { isToolkitId } from './toolkits'
import { MEDIA_TURN_INVALID, readMediaTurnOverrides, sameMediaTurnOverrides } from './media-turn-overrides-contract'
import { DIRECT_MEDIA_INVALID, readDirectMedia, sameDirectMedia } from './direct-media-contract'

function fail(message: string): never {
  throw new NextTurnQueueError('INVALID', message)
}
const bytes = (value: string): number => new TextEncoder().encode(value).byteLength
/** Structured-cloneable objects are broader than the JSON journal contract (Map, cycles, accessors). */
export function assertQueueJsonValue(
  value: unknown,
  maximumBytes = DEFAULT_NEXT_TURN_QUEUE_LIMITS.maxStateBytes + 8192
): void {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1)
    fail('Queue JSON byte budget is invalid')
  const ancestors = new Set<object>()
  let nodes = 0,
    encodedBytes = 0
  function add(size: number): void {
    encodedBytes += size
    if (encodedBytes > maximumBytes)
      throw new NextTurnQueueError('CAPACITY', 'Queue JSON UTF-8 byte budget exceeded')
  }
  function textSize(text: string): number {
    if (text.length > maximumBytes - encodedBytes)
      throw new NextTurnQueueError('CAPACITY', 'Queue JSON UTF-8 byte budget exceeded')
    return bytes(JSON.stringify(text))
  }
  function visit(item: unknown, depth: number, allowUndefined: boolean): void {
    if (++nodes > 200000 || depth > 32)
      throw new NextTurnQueueError('CAPACITY', 'Queue JSON structural budget exceeded')
    if (item === undefined && allowUndefined) return
    if (typeof item === 'string') {
      add(textSize(item))
      return
    }
    if (item === null || typeof item === 'boolean') {
      add(item === null ? 4 : item ? 4 : 5)
      return
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      add(JSON.stringify(item).length)
      return
    }
    if (typeof item !== 'object' || !item) fail('Queue value must contain only finite JSON data')
    const prototype = Object.getPrototypeOf(item)
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null)
      fail('Queue value must contain only plain JSON objects')
    if (Object.getOwnPropertySymbols(item).length || ancestors.has(item))
      fail('Queue value has symbols or cycles')
    ancestors.add(item)
    if (Array.isArray(item)) {
      add(item.length + 1)
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index))
        if (!descriptor || !('value' in descriptor))
          fail('Queue arrays cannot contain holes or accessors')
        visit(descriptor.value, depth + 1, false)
      }
      if (
        Object.keys(item).some((key) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length)
      )
        fail('Queue arrays cannot carry named properties')
    } else {
      add(2)
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
        if (!('value' in descriptor) || !descriptor.enumerable)
          fail('Queue objects cannot carry accessors or hidden fields')
        if (descriptor.value !== undefined) add(textSize(key) + 2)
        visit(descriptor.value, depth + 1, true)
      }
    }
    ancestors.delete(item)
  }
  try {
    visit(value, 0, false)
  } catch (error) {
    if (error instanceof NextTurnQueueError) throw error
    throw new NextTurnQueueError('INVALID', 'Queue JSON structure could not be inspected')
  }
}
function object(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail(label + ' must be an object')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !keys.includes(key)))
    return fail(label + ' contains an unsupported field')
  return record
}
function string(
  value: unknown,
  label: string,
  limit = 256,
  empty = false
): asserts value is string {
  if (
    typeof value !== 'string' ||
    (!empty && !value.trim()) ||
    value.length > limit ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    fail(label + ' is invalid')
}
function integer(value: unknown, label: string, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || typeof value !== 'number' || value < minimum)
    fail(label + ' is invalid')
}
function list(value: unknown, label: string, maximum: number): asserts value is unknown[] {
  if (!Array.isArray(value)) fail(label + ' is invalid')
  if (value.length > maximum)
    throw new NextTurnQueueError('CAPACITY', label + ' count budget exceeded')
}
function oneOf(value: unknown, choices: readonly string[], label: string): void {
  if (typeof value !== 'string' || !choices.includes(value)) fail(label + ' is invalid')
}
function collaboratorFields(value: unknown): Record<string, unknown> {
  const selected = object(value, ['agentId', 'resumeRunId', 'builtinRole', 'instanceKey', 'task', 'description'], 'collaborator')
  if (selected.agentId === undefined && selected.resumeRunId === undefined && selected.builtinRole === undefined)
    fail('Collaborator requires a selector')
  for (const key of ['agentId', 'resumeRunId', 'instanceKey'])
    if (selected[key] !== undefined) string(selected[key], 'Collaborator ' + key)
  if (selected.description !== undefined) string(selected.description, 'Collaborator description', 100)
  if (selected.builtinRole !== undefined) {
    oneOf(selected.builtinRole, ['research', 'executor', 'general'], 'Builtin Agent role')
    if (selected.agentId !== undefined || selected.resumeRunId !== undefined) fail('Builtin creation cannot replace an existing Agent')
    string(selected.instanceKey, 'Builtin instance key', 128)
    if (!/^[a-zA-Z0-9_-]+$/.test(selected.instanceKey)) fail('Builtin instance key is invalid')
  } else if (selected.instanceKey !== undefined) fail('Instance key requires a builtin role')
  if (selected.task !== undefined && (typeof selected.task !== 'string' || !selected.task.trim() || selected.task.length > 65536))
    fail('Collaborator task is invalid')
  return selected
}
export function assertQueueScope(value: unknown): asserts value is NextTurnQueueScope {
  assertQueueJsonValue(value)
  const scope = object(value, ['source', 'tenantId', 'namespace', 'owner', 'taskId'], 'scope')
  const source = object(scope.source, ['mode', 'endpoint', 'accountId'], 'source')
  oneOf(source.mode, ['embedded', 'remote'], 'source mode')
  string(source.endpoint, 'endpoint', 2048, true)
  if (source.mode === 'embedded' && source.endpoint !== '')
    fail('Embedded source must not persist its transport port')
  if (source.mode === 'remote') {
    let url: URL
    try {
      url = new URL(source.endpoint)
    } catch {
      return fail('Remote endpoint is invalid')
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.href.replace(/\/+$/, '') !== source.endpoint
    )
      fail('Remote endpoint is not canonical or contains credentials')
  }
  if (source.accountId !== null) string(source.accountId, 'accountId')
  string(scope.tenantId, 'tenantId')
  string(scope.taskId, 'taskId')
  oneOf(scope.owner, ['work', 'code'], 'queue owner')
  const namespace = object(scope.namespace, ['id', 'generation'], 'namespace')
  string(namespace.id, 'namespace id')
  string(namespace.generation, 'namespace generation')
}
export function queueScopeIdentity(scope: NextTurnQueueScope): string {
  assertQueueScope(scope)
  return JSON.stringify([
    scope.source.mode,
    scope.source.endpoint,
    scope.source.accountId,
    scope.tenantId,
    scope.namespace.id,
    scope.namespace.generation,
    scope.owner,
    scope.taskId
  ])
}
export function sameQueueScope(left: NextTurnQueueScope, right: NextTurnQueueScope): boolean {
  return queueScopeIdentity(left) === queueScopeIdentity(right)
}
export function assertQueueLimits(value: NextTurnQueueLimits): void {
  for (const key of Object.keys(DEFAULT_NEXT_TURN_QUEUE_LIMITS) as (keyof NextTurnQueueLimits)[])
    integer(value[key], 'limit ' + key, 1)
}
function selection(value: unknown, label: string): void {
  const resource = object(value, ['kind', 'ids'], label)
  oneOf(resource.kind, ['inherit', 'none', 'override'], label + ' kind')
  if (resource.kind !== 'override') {
    if (resource.ids !== undefined) fail(label + ' inherited/none selection cannot carry IDs')
    return
  }
  list(resource.ids, label + ' IDs', 100)
  if (!resource.ids.length) fail(label + ' override must have IDs; use none to disable')
  for (const id of resource.ids) string(id, label + ' ID')
  if (new Set(resource.ids).size !== resource.ids.length) fail(label + ' has duplicate IDs')
}
/** Main-safe adapter of the existing composer token contract; label and machine selector differ. */
export function queueMentionToken(
  mention: Pick<QueueMention, 'path' | 'source' | 'displayText' | 'startLine' | 'endLine'>
): string {
  if (mention.source === 'toolkit') return `@toolkit:${mention.path ?? ''}`
  if (!mention.path) return mention.displayText
  if (['skill', 'mcp', 'kb'].includes(mention.source)) return `/${mention.source}:${mention.path}`
  if (mention.source === 'code' && mention.startLine) {
    const range =
      mention.endLine && mention.endLine !== mention.startLine
        ? `${mention.startLine}-${mention.endLine}`
        : `${mention.startLine}`
    return `@${mention.path}:${range}`
  }
  return `@${mention.path}`
}
/** Shared validation for persisted envelopes and edits before comparing authored chip identities. */
function checkedQueueDraft(value: unknown, limits: NextTurnQueueLimits = DEFAULT_NEXT_TURN_QUEUE_LIMITS): {
  draft: NextTurnQueueEnvelope['draft']; agentIds: Set<string>; toolkitIds: Set<string>
} {
  assertQueueJsonValue(value, limits.maxStateBytes)
  const draft = object(value, ['text', 'revision', 'mentions'], 'draft')
  if (typeof draft.text !== 'string') fail('Draft text must be text')
  if (bytes(draft.text) > limits.maxTextBytes)
    throw new NextTurnQueueError('CAPACITY', 'Draft UTF-8 byte budget exceeded')
  integer(draft.revision, 'draft revision')
  list(draft.mentions, 'mentions', limits.maxMentions)
  let previousEnd = 0
  const agentIds = new Set<string>(), toolkitIds = new Set<string>()
  for (const item of draft.mentions) {
    const mention = object(
      item,
      [
        'source',
        'origin',
        'attachmentId',
        'displayText',
        'textOffset',
        'path',
        'content',
        'startLine',
        'endLine',
        'startColumn',
        'endColumn'
      ],
      'mention'
    )
    oneOf(mention.source, ['file', 'dir', 'code', 'terminal', 'agent', 'browser', 'conversation', 'toolkit', 'skill', 'mcp', 'kb'], 'mention source')
    if (mention.origin !== undefined) oneOf(mention.origin, ['workspace', 'attachment', 'artifact'], 'mention origin')
    if (mention.attachmentId !== undefined) string(mention.attachmentId, 'attachment identity', 4096)
    string(mention.displayText, 'mention label', 512)
    integer(mention.textOffset, 'mention offset')
    if (mention.path !== undefined) string(mention.path, 'mention path', mention.source === 'conversation' ? 8192 : 4096, true)
    if (mention.source === 'conversation' && !parseConversationLink(mention.path)) fail('Conversation mention link is invalid')
    if (mention.source === 'toolkit') {
      if (!isToolkitId(mention.path)) fail('Toolkit mention ID is invalid')
      toolkitIds.add(mention.path as string)
      if (['origin', 'attachmentId', 'content', 'startLine', 'endLine', 'startColumn', 'endColumn'].some(key => mention[key] !== undefined))
        fail('Toolkit mention cannot carry file or snapshot fields')
    }
    if (['skill', 'mcp', 'kb'].includes(String(mention.source))) {
      if (typeof mention.path !== 'string' || !mention.path.trim() || mention.path.length > 2048 || /[\r\n]/.test(mention.path))
        fail('Resource mention ID is invalid')
      if (['origin', 'attachmentId', 'content', 'startLine', 'endLine', 'startColumn', 'endColumn'].some(key => mention[key] !== undefined))
        fail('Resource mention cannot carry file or snapshot fields')
    }
    if (mention.content !== undefined && typeof mention.content !== 'string')
      fail('Mention content must be text')
    for (const name of ['startLine', 'endLine', 'startColumn', 'endColumn'])
      if (mention[name] !== undefined) integer(mention[name], 'mention ' + name, 1)
    const token = queueMentionToken({
      source: mention.source as QueueMention['source'],
      displayText: mention.displayText,
      path: typeof mention.path === 'string' ? mention.path : undefined,
      startLine: typeof mention.startLine === 'number' ? mention.startLine : undefined,
      endLine: typeof mention.endLine === 'number' ? mention.endLine : undefined
    })
    const end = mention.textOffset + token.length
    if (
      mention.textOffset < previousEnd ||
      end > draft.text.length ||
      draft.text.slice(mention.textOffset, end) !== token
    )
      fail('Mention position does not match the authored chip')
    previousEnd = end
    if (mention.source === 'agent') {
      string(mention.path, 'Agent mention ID')
      agentIds.add(mention.path)
    }
  }
  return { draft: value as NextTurnQueueEnvelope['draft'], agentIds, toolkitIds }
}

/** Editing prose can revoke an existing chip selection; it can never enable a capability. */
export function queueDraftRemovesToolkit(previous: NextTurnQueueEnvelope['draft'], next: NextTurnQueueEnvelope['draft']): boolean {
  const before = checkedQueueDraft(previous).toolkitIds, after = checkedQueueDraft(next).toolkitIds
  return [...before].some(id => !after.has(id))
}

export function queueResourcesAfterDraftEdit(
  previous: NextTurnQueueEnvelope['draft'],
  next: NextTurnQueueEnvelope['draft'],
  resources: NextTurnQueueEnvelope['resources'],
  inheritedToolkits?: readonly string[],
): NextTurnQueueEnvelope['resources'] {
  const before = checkedQueueDraft(previous), after = checkedQueueDraft(next)
  let updated = resources
  // A removed authored chip can revoke an explicit captured binding. Resource
  // IDs supplied by new metadata never grant access or resolve inheritance.
  for (const [source, key] of [['skill', 'skills'], ['mcp', 'mcpServers'], ['kb', 'knowledgeBases']] as const) {
    const beforeIds = new Set(before.draft.mentions.filter(mention => mention.source === source).map(mention => mention.path!))
    const afterIds = new Set(after.draft.mentions.filter(mention => mention.source === source).map(mention => mention.path!))
    const removed = new Set([...beforeIds].filter(id => !afterIds.has(id)))
    const current = resources[key]
    if (!removed.size || current.kind !== 'override') continue
    selection(current, key)
    const ids = current.ids.filter(id => !removed.has(id))
    if (ids.length !== current.ids.length)
      updated = { ...updated, [key]: ids.length ? { kind: 'override', ids } : { kind: 'none' } }
  }
  const beforeIds = before.toolkitIds
  const afterIds = after.toolkitIds
  const removed = new Set([...beforeIds].filter(id => !afterIds.has(id)))
  if (!removed.size) return updated
  const current = resources.toolkits
  if (current !== undefined) selection(current, 'toolkits')
  if (current?.kind === 'none') return updated
  if (current?.kind === 'override') {
    const ids = current.ids.filter(id => !removed.has(id))
    if (ids.length === current.ids.length) return updated
    return { ...updated, toolkits: ids.length ? { kind: 'override', ids } : { kind: 'none' } }
  }
  // Main resolves this from the scoped engine session, never from draft metadata.
  if (inheritedToolkits === undefined) fail('Resolve the inherited toolkit selection before removing part of it')
  const ids = inheritedToolkits.filter(id => !removed.has(id))
  return { ...updated, toolkits: ids.length ? { kind: 'override', ids: [...ids] } : { kind: 'none' } }
}

/** Mirror sessionWorkspacePathKey without consulting renderer state or interpreting a remote path on the client OS. */
export function queueMaterialProjectKey(storageKey: string, workspaceRoot: string, bindingEpoch?: string): string {
  if (/^session:[^\s\u0000-\u001f\u007f]+$/u.test(workspaceRoot)) return materialScopeKey(storageKey, null)
  if (!/^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/i.test(workspaceRoot) || workspaceRoot.trim() !== workspaceRoot ||
    /[\u0000-\u001f\u007f]/u.test(workspaceRoot) || hasEncodedPathTraversal(workspaceRoot) || workspaceRoot.split(/[\\/]/).some(part => part === '.' || part === '..'))
    throw new NextTurnQueueError('SCOPE', '所选素材需要本轮任务的实际工作区。')
  if (isSessionScratchPath(workspaceRoot) || isDefaultMaterialBindingEpoch(bindingEpoch)) return materialScopeKey(storageKey, null)
  const normalized = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return materialScopeKey(storageKey, /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized)
}

/** IDB card data is renderer-owned; only a bounded, closed receipt can enter a queue journal. */
export function assertQueueMaterialAttachment(value: unknown, file: { attachmentId?: unknown; mime: unknown; bytes: unknown }, workspaceRoot: string): asserts value is MaterialReceipt {
  object(value, ['projectKey', 'materialId', 'version', 'kind', 'name', 'description', 'view', 'imageId', 'sha256'], 'material receipt')
  if (!isMaterialReceipt(value)) fail('素材快照无效，请重新选择素材。')
  string(value.materialId, 'material ID', 128); string(value.imageId, 'material image ID', 128)
  let name: string
  try { name = cleanMaterialName(value.name) } catch { fail('素材快照名称无效。') }
  if (value.name !== name) fail('素材快照名称无效。')
  string(file.attachmentId, 'material attachment identity', 4096)
  integer(file.bytes, 'material attachment bytes', 1)
  if (typeof file.mime !== 'string' || file.mime !== file.mime.toLowerCase() || !isImageReferenceMime(file.mime) || file.bytes > MATERIAL_MAX_FILE_BYTES) fail('素材必须是 20 MiB 以内的 PNG、JPEG 或 WebP 图片。')
  // The stable storage source is checked against the authenticated target by the gateway.
  // Journal reads have only a queue scope; they must still reject a different project root.
  let key: unknown
  try { key = JSON.parse(value.projectKey) } catch { fail('素材项目标识无效。') }
  if (!Array.isArray(key) || key.length !== 2 || typeof key[0] !== 'string' || typeof key[1] !== 'string' ||
    value.projectKey !== queueMaterialProjectKey(key[0], workspaceRoot))
    throw new NextTurnQueueError('SCOPE', '所选素材不属于本轮任务的工作区。')
}

export function assertQueueEnvelope(
  value: unknown,
  scope: NextTurnQueueScope,
  limits: NextTurnQueueLimits = DEFAULT_NEXT_TURN_QUEUE_LIMITS
): asserts value is NextTurnQueueEnvelope {
  assertQueueJsonValue(value, limits.maxStateBytes)
  const envelope = object(
    value,
    [
      'draft',
      'recovery',
      'submissionDigest',
      'model',
      'workspace',
      'agent',
      'resources',
      'thinking',
      'memory',
      'security',
      'subagentModel',
      'utilityModel',
      'imageGenerationModelRef',
      'videoGenerationModelRef',
      'audioTtsModelRef',
      'audioTranscriptionModelRef',
      'audioMusicModelRef',
      'imageEditBase',
      'mediaTurnOverrides',
      'directMedia',
      'attachments'
    ],
    'envelope'
  )
  if (envelope.recovery !== undefined) {
    const recovery = object(envelope.recovery, ['runId', 'attemptId', 'version', 'turnId', 'childRunId', 'model', 'mediaTurnOverridesVersion', 'directMediaVersion'], 'task recovery')
    if (recovery.directMediaVersion !== undefined && recovery.directMediaVersion !== 1) fail('任务恢复的直接媒体版本无效。')
    if (recovery.mediaTurnOverridesVersion !== undefined && recovery.mediaTurnOverridesVersion !== 1) fail('任务恢复的媒体参数版本无效。')
    string(recovery.runId, 'recovery run')
    if (recovery.attemptId !== undefined || recovery.version !== undefined || recovery.turnId !== undefined) {
      string(recovery.attemptId, 'recovery attempt')
      string(recovery.turnId, 'recovery turn')
      integer(recovery.version, 'recovery version', 1)
    }
    if (recovery.model !== undefined) {
      string(recovery.model, 'continuation model', 256)
      const route = object(envelope.model, ['kind', 'modelId'], 'continuation model')
      if (recovery.childRunId !== undefined || route.kind !== 'explicit' || route.modelId !== recovery.model) fail('继续模型与任务不匹配')
    }
    if (recovery.childRunId !== undefined) string(recovery.childRunId, 'recovery child')
    if (scope.owner !== 'work') fail('Only Work owns task recovery')
  }
  if (envelope.submissionDigest !== undefined && (typeof envelope.submissionDigest !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.submissionDigest))) fail('Enqueue submission digest is invalid')
  const { draft, agentIds } = checkedQueueDraft(envelope.draft, limits)
  const model = object(envelope.model, ['kind', 'modelId', 'observedModelId', 'requiredModelKind', 'requiredImageHostModel'], 'model')
  oneOf(model.kind, ['explicit', 'client-default', 'engine-default'], 'model kind')
  if (model.kind === 'explicit') {
    string(model.modelId, 'model ID')
    if (model.requiredModelKind !== undefined) oneOf(model.requiredModelKind, ['image'], 'required model kind')
    if (model.requiredImageHostModel !== undefined && (model.requiredModelKind !== 'image' || !isImageHostId(model.requiredImageHostModel))) fail('Invalid Responses image model requirement')
    if (model.observedModelId !== undefined)
      fail('Explicit model cannot carry a default observation')
  } else {
    if (model.modelId !== undefined || model.requiredModelKind !== undefined || model.requiredImageHostModel !== undefined) fail('Default model cannot carry an explicit model or output requirement')
    if (model.observedModelId !== undefined) string(model.observedModelId, 'observed model')
  }
  if (envelope.imageGenerationModelRef !== undefined && (!isImageConnectionRef(envelope.imageGenerationModelRef) || model.requiredModelKind === 'image')) fail('Invalid image tool connection for this queued turn')
  for (const key of ['videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef'] as const) {
    if (envelope[key] !== undefined && (!isImageConnectionRef(envelope[key]) || model.requiredModelKind === 'image')) fail('Invalid media tool connection for this queued turn')
  }
  if (envelope.mediaTurnOverrides !== undefined) {
    if (envelope.recovery !== undefined) fail('任务恢复只能沿用原轮的媒体参数。')
    try {
      readMediaTurnOverrides(envelope.mediaTurnOverrides, {
        requiredModelKind: model.requiredModelKind, model: model.modelId,
        videoGenerationModelRef: envelope.videoGenerationModelRef, audioTtsModelRef: envelope.audioTtsModelRef,
        audioMusicModelRef: envelope.audioMusicModelRef
      })
    } catch (error) { fail(error instanceof Error ? error.message : MEDIA_TURN_INVALID) }
  }
  if (envelope.directMedia !== undefined) {
    if (envelope.recovery !== undefined) fail('任务恢复只能沿用原轮的直接媒体请求。')
    try {
      readDirectMedia(envelope.directMedia, {
        model: model.modelId,
        requiredModelKind: model.requiredModelKind,
        videoGenerationModelRef: envelope.videoGenerationModelRef,
        audioTtsModelRef: envelope.audioTtsModelRef,
        audioMusicModelRef: envelope.audioMusicModelRef
      })
    } catch (error) { fail(error instanceof Error ? error.message : DIRECT_MEDIA_INVALID) }
  }
  const workspace = object(envelope.workspace, ['kind', 'identity'], 'workspace')
  oneOf(workspace.kind, ['local-workspace', 'local-scratch', 'remote-session'], 'workspace kind')
  string(workspace.identity, 'workspace identity', 4096)
  if ((scope.source.mode === 'remote') !== (workspace.kind === 'remote-session'))
    fail('Workspace kind belongs to another source mode')
  const agent = object(envelope.agent, ['primaryAgentId', 'collaborators'], 'agent')
  if (envelope.directMedia !== undefined && agent.primaryAgentId !== null) fail('直接媒体不能混用 Agent 选择。')
  if (agent.primaryAgentId !== null) string(agent.primaryAgentId, 'primary Agent ID')
  list(agent.collaborators, 'collaborators', 8)
  const selected = new Set<string>(),
    resumes = new Set<string>()
  for (const item of agent.collaborators) {
    const collaborator = collaboratorFields(item)
    if (collaborator.builtinRole !== undefined) {
      const reference = builtinAgentReference(collaborator.builtinRole as BuiltinAgentRole, String(collaborator.instanceKey))
      if ((scope.owner === 'work' && !agentIds.has(reference)) || selected.has(reference))
        fail('Builtin collaborator is not selected by a unique Agent chip')
      selected.add(reference)
    }
    if (collaborator.agentId !== undefined) {
      string(collaborator.agentId, 'collaborator Agent')
      if ((scope.owner === 'work' && !agentIds.has(collaborator.agentId)) || selected.has(collaborator.agentId))
        fail('Collaborator is not selected by a unique Agent chip')
      selected.add(collaborator.agentId)
    }
    if (collaborator.resumeRunId !== undefined) {
      string(collaborator.resumeRunId, 'resume run')
      if (resumes.has(collaborator.resumeRunId)) fail('Duplicate resume run')
      resumes.add(collaborator.resumeRunId)
    }
  }
  if ([...agentIds].some((id) => !selected.has(id)))
    fail('Authored Agent chip is missing its collaborator selector')
  const resources = object(
    envelope.resources,
    ['skills', 'mcpServers', 'knowledgeBases', 'toolkits'],
    'resources'
  )
  for (const name of ['skills', 'mcpServers', 'knowledgeBases']) selection(resources[name], name)
  if (resources.toolkits !== undefined) selection(resources.toolkits, 'toolkits')
  const thinking = object(envelope.thinking, ['kind', 'effort'], 'thinking')
  oneOf(thinking.kind, ['inherit', 'off', 'on', 'effort'], 'thinking kind')
  if (thinking.kind === 'effort') {
    if (
      typeof thinking.effort !== 'string'
      || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(thinking.effort)
      || ['none', 'disabled'].includes(thinking.effort.toLowerCase())
    ) {
      fail('thinking effort is invalid')
    }
  } else if (thinking.effort !== undefined) fail('Inherited/off thinking cannot carry effort')
  const memory = object(envelope.memory, ['kind', 'scope', 'version'], 'memory')
  oneOf(memory.kind, ['inherit', 'override'], 'memory kind')
  if (memory.kind === 'override') {
    oneOf(memory.scope, ['off', 'session', 'global'], 'memory scope')
    string(memory.version, 'memory version')
  } else if (memory.scope !== undefined || memory.version !== undefined)
    fail('Inherited memory cannot carry a scope override')
  const security = object(envelope.security, ['policy', 'observedVersion'], 'security')
  if (security.policy !== 'engine-session') fail('Queue cannot grant an access mode')
  if (security.observedVersion !== undefined)
    string(security.observedVersion, 'security observation')
  for (const name of ['subagentModel', 'utilityModel'])
    if (envelope[name] !== undefined) string(envelope[name], name)
  list(envelope.attachments, 'attachments', limits.maxAttachments)
  if (envelope.directMedia !== undefined) {
    if (draft.mentions.length || agent.collaborators.length || envelope.attachments.length ||
      envelope.imageGenerationModelRef || envelope.audioTranscriptionModelRef || envelope.imageEditBase || envelope.mediaTurnOverrides)
      fail('直接媒体不能混用引用、附件、图像编辑或委派工具。')
    for (const key of ['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const) {
      const item = resources[key]
      if (item !== undefined && (typeof item !== 'object' || item === null || !('kind' in item) || item.kind !== 'inherit'))
        fail('直接媒体不能混用知识库、技能、MCP 或工具包。')
    }
  }
  const imageEditBase = storedImageEditBase(envelope.imageEditBase)
  if (imageEditBase === null) fail(INVALID_IMAGE_EDIT_BASE)
  const attachmentIds = new Set<string>()
  let attachmentBytes = 0, baseMatches = 0
  for (const item of envelope.attachments) {
    const attachment = object(
      item,
      ['kind', 'scope', 'path', 'name', 'mime', 'bytes', 'receiptId', 'sha256', 'attachmentId', 'referenceLabel', 'sourceImage', 'sourceAttachment', 'material'],
      'attachment'
    )
    assertQueueScope(attachment.scope)
    if (!sameQueueScope(attachment.scope, scope))
      throw new NextTurnQueueError(
        'SCOPE',
        'Attachment receipt belongs to another task/source/account/namespace'
      )
    if (attachment.kind !== workspace.kind) fail('Attachment belongs to another workspace kind')
    string(attachment.path, 'attachment path', 4096)
    if (
      attachment.path.includes('\\') ||
      attachment.path.startsWith('/') ||
      /^[A-Za-z]:/.test(attachment.path) ||
      attachment.path.split('/').some((part) => !part || part === '.' || part === '..')
    )
      fail('Attachment selector must be a strict relative path')
    string(attachment.name, 'attachment name', 512)
    if (attachment.sourceImage !== undefined && !isImageAssetLocator(attachment.sourceImage)) fail('Invalid attachment source image')
    if (attachment.sourceAttachment !== undefined && !isImageSourceAttachment(attachment.sourceAttachment)) fail('Invalid attachment source identity')
    if (attachment.attachmentId !== undefined) string(attachment.attachmentId, 'attachment identity', 4096)
    if (attachment.referenceLabel !== undefined) string(attachment.referenceLabel, 'attachment label', 512)
    string(attachment.mime, 'attachment MIME', 256)
    integer(attachment.bytes, 'attachment bytes')
    attachmentBytes += attachment.bytes
    if (!Number.isSafeInteger(attachmentBytes) || attachmentBytes > limits.maxAttachmentBytes)
      throw new NextTurnQueueError('CAPACITY', 'Attachment byte budget exceeded')
    string(attachment.receiptId, 'attachment receipt')
    string(attachment.sha256, 'attachment digest', 64)
    if (!/^[a-f0-9]{64}$/.test(attachment.sha256) || attachmentIds.has(attachment.receiptId))
      fail('Attachment receipt/digest is invalid or duplicated')
    attachmentIds.add(attachment.receiptId)
    if (attachment.material !== undefined) {
      assertQueueMaterialAttachment(attachment.material, { attachmentId: attachment.attachmentId, mime: attachment.mime, bytes: attachment.bytes }, workspace.identity)
      if (attachment.material.sha256 !== attachment.sha256) fail('所选素材与队列附件的 SHA-256 不一致。')
      if (envelope.attachments.filter(other => {
        const receipt = other as { attachmentId?: unknown; path?: unknown } | null
        return receipt?.attachmentId === attachment.attachmentId || receipt?.path === attachment.path
      }).length !== 1) fail('每项素材选择必须具有独立的附件标识和快照路径。')
    }
    if (imageEditBase && attachment.attachmentId === imageEditBase.attachmentId) {
      if (attachment.sha256 !== imageEditBase.sha256 || !attachment.bytes || !isImageReferenceMime(attachment.mime)) fail(INVALID_IMAGE_EDIT_BASE)
      baseMatches++
    }
  }
  if (imageEditBase) {
    if (baseMatches !== 1 || envelope.recovery !== undefined) fail(INVALID_IMAGE_EDIT_BASE)
    try { requireImageEditBaseRoute(model.requiredModelKind, envelope.imageGenerationModelRef) }
    catch (error) { fail(error instanceof Error ? error.message : INVALID_IMAGE_EDIT_BASE) }
  }
  if (!draft.text.trim() && !envelope.attachments.length && !envelope.recovery)
    fail('Queue entry must contain text or an attachment')
  if (envelope.recovery !== undefined && (draft.mentions.length || agent.collaborators.length || envelope.attachments.length))
    fail('Task recovery cannot replay attachments or delegated tools')
  if (bytes(JSON.stringify(value)) > limits.maxStateBytes)
    throw new NextTurnQueueError('CAPACITY', 'Queue envelope UTF-8 byte budget exceeded')
}
function keepsImageEditBase(before: NextTurnQueueEnvelope, after: NextTurnQueueEnvelope): boolean {
  if (!sameImageEditBase(before.imageEditBase, after.imageEditBase)) return false
  if (!before.imageEditBase) return true
  const original = requireImageEditBaseAttachment(before.imageEditBase, before.attachments)
  const selected = requireImageEditBaseAttachment(before.imageEditBase, after.attachments)
  return original.receiptId === selected.receiptId && original.path === selected.path && original.bytes === selected.bytes &&
    original.mime === selected.mime && original.sourceImage?.runId === selected.sourceImage?.runId &&
    original.sourceImage?.assetId === selected.sourceImage?.assetId &&
    before.workspace.kind === after.workspace.kind && before.workspace.identity === after.workspace.identity &&
    before.imageGenerationModelRef === after.imageGenerationModelRef && before.model.kind === after.model.kind &&
    (before.model.kind === 'explicit' && after.model.kind === 'explicit'
      ? before.model.modelId === after.model.modelId && before.model.requiredModelKind === after.model.requiredModelKind &&
        before.model.requiredImageHostModel === after.model.requiredImageHostModel
      : before.model.kind !== 'explicit' && after.model.kind !== 'explicit' && before.model.observedModelId === after.model.observedModelId)
}

export function emptyNextTurnQueue(scope: NextTurnQueueScope): NextTurnQueueState {
  assertQueueScope(scope)
  return {
    schemaVersion: 1,
    scope: structuredClone(scope),
    revision: 0,
    paused: false,
    entries: [],
    removed: []
  }
}
export function assertQueueState(
  value: unknown,
  scope: NextTurnQueueScope,
  limits: NextTurnQueueLimits = DEFAULT_NEXT_TURN_QUEUE_LIMITS
): asserts value is NextTurnQueueState {
  assertQueueJsonValue(value, limits.maxStateBytes)
  const state = object(
    value,
    ['schemaVersion', 'scope', 'revision', 'sendMode', 'paused', 'pauseReason', 'resumeAnchor', 'recoveryBarrier', 'entries', 'removed'],
    'queue state'
  )
  if (state.schemaVersion !== 1) fail('Unsupported queue schema version')
  if (state.recoveryBarrier !== undefined) string(state.recoveryBarrier, 'recovery barrier')
  assertQueueScope(state.scope)
  if (!sameQueueScope(state.scope, scope))
    throw new NextTurnQueueError('SCOPE', 'Queue snapshot belongs to another scope')
  integer(state.revision, 'queue revision')
  if (state.sendMode !== undefined) oneOf(state.sendMode, ['merge', 'serial'], 'send mode')
  if (typeof state.paused !== 'boolean') fail('Queue paused flag is invalid')
  if (state.pauseReason !== undefined) string(state.pauseReason, 'pause reason', 1024)
  if (state.resumeAnchor !== undefined && state.resumeAnchor !== null) {
    const anchor = object(state.resumeAnchor, ['runId', 'attemptId', 'version'], 'resume anchor')
    string(anchor.runId, 'resume run'); string(anchor.attemptId, 'resume attempt'); integer(anchor.version, 'resume version', 1)
  }
  list(state.entries, 'entries', limits.maxEntries)
  list(state.removed, 'removed entries', limits.maxRemoved)
  const ids = new Set<string>()
  for (const item of state.entries) {
    const entry = object(
      item,
      [
        'id',
        'revision',
        'createdAt',
        'updatedAt',
        'envelope',
        'phase',
        'frozen',
        'reason',
        'receipt',
        'submittedAt',
        'startedAt',
        'outcome'
      ],
      'entry'
    )
    string(entry.id, 'entry ID')
    if (ids.has(entry.id)) fail('Duplicate entry ID')
    ids.add(entry.id)
    integer(entry.revision, 'entry revision', 1)
    integer(entry.createdAt, 'createdAt')
    integer(entry.updatedAt, 'updatedAt')
    if (entry.updatedAt < entry.createdAt) fail('Entry timestamp moves backwards')
    assertQueueEnvelope(entry.envelope, scope, limits)
    oneOf(
      entry.phase,
      ['pending', 'dispatching', 'admission-unknown', 'accepted', 'terminal'],
      'entry phase'
    )
    if (entry.reason !== undefined) string(entry.reason, 'entry reason', 1024)
    if (entry.phase === 'pending') {
      if (
        entry.frozen !== undefined ||
        entry.receipt !== undefined ||
        entry.outcome !== undefined ||
        entry.startedAt !== undefined ||
        entry.submittedAt !== undefined ||
        entry.reason !== undefined
      )
        fail('Pending entry cannot claim delivery')
      continue
    }
    const frozen = object(
      entry.frozen,
      ['requestKey', 'bodyDigest', 'entryRevision', 'anchor', 'wireBody'],
      'frozen submission'
    )
    string(frozen.requestKey, 'request key')
    if (frozen.wireBody !== undefined) string(frozen.wireBody, 'frozen wire body', 2 * 1024 * 1024)
    string(frozen.bodyDigest, 'body digest', 64)
    if (entry.submittedAt !== undefined) integer(entry.submittedAt, 'submission attempt time')
    integer(frozen.entryRevision, 'frozen entry revision', 1)
    if (frozen.entryRevision !== entry.revision || !/^[a-f0-9]{64}$/.test(frozen.bodyDigest))
      fail('Frozen submission revision/digest is invalid')
    if (frozen.anchor !== null) {
      const anchor = object(frozen.anchor, ['runId', 'attemptId', 'version'], 'anchor')
      string(anchor.runId, 'anchor run')
      string(anchor.attemptId, 'anchor attempt')
      integer(anchor.version, 'anchor version', 1)
    }
    if (entry.phase === 'dispatching' || entry.phase === 'admission-unknown') {
      if (entry.receipt !== undefined || entry.outcome !== undefined || entry.startedAt !== undefined)
        fail('Unknown submission cannot claim an accepted outcome')
      continue
    }
    const receipt = object(
      entry.receipt,
      ['runId', 'turnId', 'userMessageId', 'assistantMessageId', 'attemptId'],
      'accepted receipt'
    )
    for (const name of ['runId', 'turnId', 'userMessageId', 'assistantMessageId'])
      string(receipt[name], 'accepted ' + name)
    if (receipt.attemptId !== undefined) string(receipt.attemptId, 'accepted attempt')
    if (entry.startedAt !== undefined) integer(entry.startedAt, 'confirmed execution start', 1)
    if (entry.phase === 'terminal')
      oneOf(entry.outcome, ['succeeded', 'failed', 'cancelled', 'interrupted'], 'terminal outcome')
    else if (entry.outcome !== undefined) fail('Accepted entry cannot claim a terminal outcome')
  }
  for (const item of state.removed) {
    const removed = object(item, ['id', 'entryRevision', 'removedAt'], 'removed')
    string(removed.id, 'removed ID')
    integer(removed.entryRevision, 'removed revision', 1)
    integer(removed.removedAt, 'removed time')
    if (ids.has(removed.id)) fail('Removed ID conflicts with a live/tombstoned entry')
    ids.add(removed.id)
  }
  if (state.recoveryBarrier !== undefined && !(state.entries as NextTurnQueueState['entries']).some(entry => entry.id === state.recoveryBarrier && entry.envelope.recovery))
    fail('Recovery barrier must retain its continuation entry')
  if (bytes(JSON.stringify(value)) > limits.maxStateBytes)
    throw new NextTurnQueueError('CAPACITY', 'Queue snapshot UTF-8 byte budget exceeded')
}
export function applyNextTurnQueueMutation(
  state: NextTurnQueueState,
  expectedRevision: number,
  operation: NextTurnQueueMutation,
  limits: NextTurnQueueLimits = DEFAULT_NEXT_TURN_QUEUE_LIMITS
): NextTurnQueueState {
  assertQueueJsonValue(operation, limits.maxStateBytes + 8192)
  assertQueueState(state, state.scope, limits)
  integer(expectedRevision, 'expected revision')
  if (state.revision !== expectedRevision)
    throw new NextTurnQueueError('CAS', 'Queue revision changed')
  const next = structuredClone(state)
  const op = object(
    operation,
    ['kind', 'id', 'envelope', 'entryRevision', 'requestKey', 'at', 'beforeId', 'reason', 'frozen', 'receipt', 'submittedAt', 'startedAt', 'outcome', 'anchor', 'entries', 'replacements', 'mode'],
    'mutation'
  )
  oneOf(
    op.kind,
    [
      'enqueue',
      'enqueue-recovery',
      'abandon-recovery', 'reject-recovery',
      'replace-pending',
      'edit',
      'move',
      'remove',
      'discard-unknown',
      'clear-pending', 'set-send-mode',
      'pause',
      'resume',
      'recover-interrupted-submissions', 'claim', 'not-submitted', 'admission-unknown', 'accepted', 'confirmed-start', 'terminal', 'confirm-resume'
    ],
    'mutation kind'
  )
  const pending = (id: unknown, allowRecovery = false) => {
    string(id, 'entry ID')
    const entry = next.entries.find((item) => item.id === id)
    if (!entry || entry.phase !== 'pending')
      throw new NextTurnQueueError('CONFLICT', 'Only a pending entry can be changed')
    if (entry.envelope.recovery && !allowRecovery) throw new NextTurnQueueError('CONFLICT', 'Task recovery is controlled by its restart action')
    return entry
  }
  switch (operation.kind) {
    case 'reject-recovery': {
      // A definitive rejection plus an exact absent receipt permits a fresh choice, even the same model after repair.
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry?.envelope.recovery || (entry.phase !== 'dispatching' && entry.phase !== 'admission-unknown') || entry.frozen.requestKey !== operation.requestKey)
        throw new NextTurnQueueError('CONFLICT', '继续请求已变化，请重新核对')
      next.entries = next.entries.filter(item => item.id !== entry.id)
      if (next.recoveryBarrier === entry.id) delete next.recoveryBarrier
      break
    }
    case 'abandon-recovery': {
      const entry = pending(operation.id, true)
      integer(operation.entryRevision, 'entry revision', 1)
      integer(operation.at, 'abandon time')
      if (!entry.envelope.recovery) throw new NextTurnQueueError('CONFLICT', 'Only an unsubmitted task recovery can be abandoned')
      if (entry.revision !== operation.entryRevision) throw new NextTurnQueueError('CAS', 'Recovery entry revision changed')
      // Recovery identities are deterministic for a source attempt. Abandoning a
      // stale/unsubmitted recovery must not permanently block a later Continue.
      next.entries = next.entries.filter(item => item.id !== entry.id)
      if (next.recoveryBarrier === entry.id) delete next.recoveryBarrier
      break
    }
    case 'replace-pending': {
      list(operation.entries, 'replacement selectors', limits.maxEntries)
      list(operation.replacements, 'replacement entries', limits.maxEntries)
      integer(operation.at, 'replacement time')
      if (!operation.entries.length || !operation.replacements.length) fail('Replacement must select and retain entries')
      const ids = new Set<string>()
      for (const selector of operation.entries) {
        object(selector, ['id', 'entryRevision'], 'replacement selector')
        const entry = pending(selector.id)
        integer(selector.entryRevision, 'entry revision', 1)
        if (ids.has(selector.id)) fail('Duplicate replacement selector')
        if (entry.revision !== selector.entryRevision) throw new NextTurnQueueError('CAS', 'Entry revision changed')
        ids.add(selector.id)
      }
      const position = next.entries.findIndex(entry => ids.has(entry.id)), replacementIds = new Set<string>()
      const replacements = operation.replacements.map(replacement => {
        object(replacement, ['id', 'envelope'], 'replacement')
        string(replacement.id, 'replacement ID')
        if (replacementIds.has(replacement.id) || next.removed.some(item => item.id === replacement.id) || next.entries.some(item => item.id === replacement.id && !ids.has(item.id))) fail('Replacement ID was already used')
        replacementIds.add(replacement.id)
        assertQueueEnvelope(replacement.envelope, state.scope, limits)
        if (replacement.envelope.recovery) fail('Task recovery requires the recovery owner')
        const previous = next.entries.find(item => item.id === replacement.id)
        return { id: replacement.id, phase: 'pending' as const, revision: previous ? previous.revision + 1 : 1,
          createdAt: previous?.createdAt ?? operation.at, updatedAt: operation.at, envelope: structuredClone(replacement.envelope) }
      })
      for (const entry of next.entries) {
        if (!ids.has(entry.id)) continue
        const replacement = replacements.find(item => item.id === entry.id)
        if (entry.envelope.imageEditBase && (!replacement || !keepsImageEditBase(entry.envelope, replacement.envelope)))
          throw new NextTurnQueueError('CONFLICT', '待发消息的底图已固定，不能在编辑或合并时替换。')
        if (entry.envelope.mediaTurnOverrides && !sameMediaTurnOverrides(entry.envelope.mediaTurnOverrides, replacement?.envelope.mediaTurnOverrides))
          throw new NextTurnQueueError('CONFLICT', '待发消息的媒体参数已固定，不能在编辑或合并时替换。')
        if (!sameDirectMedia(entry.envelope.directMedia, replacement?.envelope.directMedia))
          throw new NextTurnQueueError('CONFLICT', '待发消息的直接媒体身份和参数已固定，不能在编辑或合并时替换。')
        if (!replacement) next.removed.push({ id: entry.id, entryRevision: entry.revision, removedAt: operation.at })
      }
      if (replacements.some(item => item.envelope.imageEditBase && !next.entries.find(entry => entry.id === item.id)?.envelope.imageEditBase))
        throw new NextTurnQueueError('CONFLICT', '合并不能给待发消息指定新的底图。')
      if (replacements.some(item => item.envelope.mediaTurnOverrides && !next.entries.find(entry => entry.id === item.id)?.envelope.mediaTurnOverrides))
        throw new NextTurnQueueError('CONFLICT', '合并不能给待发消息添加新的媒体参数。')
      if (replacements.some(item => item.envelope.directMedia && !next.entries.find(entry => entry.id === item.id)?.envelope.directMedia))
        throw new NextTurnQueueError('CONFLICT', '合并不能给待发消息添加新的直接媒体请求。')
      if (replacements.length === ids.size && replacements.every(entry => ids.has(entry.id))) {
        const byId = new Map(replacements.map(entry => [entry.id, entry]))
        next.entries = next.entries.map(entry => byId.get(entry.id) ?? entry)
      } else {
        next.entries = next.entries.filter(entry => !ids.has(entry.id))
        next.entries.splice(position, 0, ...replacements)
      }
      break
    }
    case 'set-send-mode':
      oneOf(operation.mode, ['merge', 'serial'], 'send mode')
      next.sendMode = operation.mode
      break
    case 'confirm-resume':
      if (next.entries.some(item => item.phase === 'dispatching' || item.phase === 'admission-unknown')) throw new NextTurnQueueError('CONFLICT', 'Unconfirmed admission must be reconciled first')
      next.paused = false; delete next.pauseReason; next.resumeAnchor = structuredClone(operation.anchor)
      delete next.recoveryBarrier
      break
    case 'claim': {
      const entry = pending(operation.id, true)
      if ((!entry.envelope.recovery && (next.paused || next.recoveryBarrier)) || next.entries.some(item => ['dispatching', 'admission-unknown', 'accepted'].includes(item.phase)))
        throw new NextTurnQueueError('CONFLICT', 'Queue is paused or already has an in-flight entry')
      const head = next.entries.find(item => item.phase === 'pending' && item.envelope.recovery) ?? next.entries.find(item => item.phase === 'pending')
      if (head?.id !== entry.id || entry.revision !== operation.entryRevision)
        throw new NextTurnQueueError('CAS', 'Queue head or entry revision changed')
      integer(operation.at, 'claim time')
      // Commit the replacement and frozen request under one queue revision. A stale
      // prepare must never consume a newly edited, reordered or appended message.
      if (operation.envelope) {
        const batch = next.entries.filter(item => item.phase === 'pending')
        if (next.sendMode === 'serial' || batch.length < 2 || batch.some(item => item.envelope.recovery))
          fail('Queue cannot merge this batch')
        const replaced = applyNextTurnQueueMutation(state, expectedRevision, {
          kind: 'replace-pending', at: operation.at,
          entries: batch.map(item => ({ id: item.id, entryRevision: item.revision })),
          replacements: [{ id: entry.id, envelope: operation.envelope }]
        }, limits)
        next.entries = replaced.entries
        next.removed = replaced.removed
      }
      if (!entry.envelope.recovery) delete next.resumeAnchor
      next.entries = next.entries.map(item => item.id === entry.id
        ? { ...item, phase: 'dispatching', frozen: structuredClone(operation.frozen), updatedAt: Math.max(item.updatedAt, operation.at) }
        : item)
      break
    }
    case 'not-submitted': {
      string(operation.reason, 'submission error', 1024)
      integer(operation.at, 'submission check time')
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry || entry.phase !== 'dispatching' || !(entry.envelope.imageEditBase || entry.envelope.mediaTurnOverrides || entry.envelope.directMedia ||
        entry.envelope.recovery?.mediaTurnOverridesVersion || entry.envelope.recovery?.directMediaVersion || entry.envelope.attachments.some(file => file.material)))
        throw new NextTurnQueueError('CONFLICT', 'Only an unsent bottom-image, media parameter or material claim can return to pending')
      const { frozen: _frozen, reason: _reason, submittedAt: _submittedAt, ...unclaimed } = entry
      next.entries = next.entries.map(item => item.id === entry.id
        ? { ...unclaimed, phase: 'pending', updatedAt: Math.max(entry.updatedAt, operation.at) } : item)
      next.paused = true
      next.pauseReason = operation.reason
      break
    }
    case 'admission-unknown': {
      string(operation.reason, 'unknown reason', 1024)
      if (operation.submittedAt !== undefined) integer(operation.submittedAt, 'submission attempt time')
      integer(operation.at, 'unknown time')
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry || (entry.phase !== 'dispatching' && entry.phase !== 'admission-unknown'))
        throw new NextTurnQueueError('CONFLICT', 'Only an unconfirmed admission can become unknown')
      next.entries = next.entries.map(item => item.id === entry.id
        ? { ...entry, phase: 'admission-unknown', reason: operation.reason,
            ...(operation.submittedAt === undefined ? {} : { submittedAt: operation.submittedAt }),
            updatedAt: Math.max(entry.updatedAt, operation.at) }
        : item)
      if (!entry.envelope.recovery) { next.paused = true; next.pauseReason = operation.reason }
      break
    }
    case 'accepted': {
      integer(operation.at, 'acceptance time')
      if (operation.submittedAt !== undefined) integer(operation.submittedAt, 'submission attempt time')
      if (operation.startedAt !== undefined) integer(operation.startedAt, 'confirmed execution start', 1)
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry || (entry.phase !== 'dispatching' && entry.phase !== 'admission-unknown'))
        throw new NextTurnQueueError('CONFLICT', 'Only an unconfirmed admission can be accepted')
      const { reason: previousReason, ...acceptedBase } = entry
      next.entries = next.entries.map(item => item.id === entry.id
        ? { ...acceptedBase, phase: 'accepted', updatedAt: Math.max(entry.updatedAt, operation.at),
            receipt: structuredClone(operation.receipt),
            ...(operation.submittedAt === undefined ? {} : { submittedAt: operation.submittedAt }),
            ...(operation.startedAt === undefined ? {} : { startedAt: operation.startedAt }) }
        : item)
      // Once reconciliation confirms this entry was accepted, lift only the
      // auto-pause that this unconfirmed admission itself triggered. Manual
      // pauses, failed/interrupted pauses, and recovery barriers stay intact.
      const autoPausedByEntry = entry.phase === 'admission-unknown' && !entry.envelope.recovery && next.paused && (
        (previousReason !== undefined && next.pauseReason === previousReason) ||
        next.pauseReason === 'Unconfirmed admission requires reconciliation'
      )
      if (
        autoPausedByEntry &&
        !next.recoveryBarrier &&
        !next.entries.some(item => item.phase === 'dispatching' || item.phase === 'admission-unknown')
      ) {
        next.paused = false
        delete next.pauseReason
      }
      break
    }
    case 'confirmed-start': {
      integer(operation.at, 'confirmation time')
      integer(operation.startedAt, 'confirmed execution start', 1)
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry || (entry.phase !== 'accepted' && entry.phase !== 'terminal')) throw new NextTurnQueueError('CONFLICT', 'Only an accepted run can confirm execution')
      if (entry.startedAt !== undefined && entry.startedAt !== operation.startedAt) throw new NextTurnQueueError('CONFLICT', 'Execution start evidence changed')
      entry.startedAt = operation.startedAt; entry.updatedAt = Math.max(entry.updatedAt, operation.at)
      break
    }
    case 'terminal': {
      integer(operation.at, 'terminal time')
      const entry = next.entries.find(item => item.id === operation.id)
      if (!entry || entry.phase !== 'accepted')
        throw new NextTurnQueueError('CONFLICT', 'Only an accepted entry can finish')
      const { reason: previousReason, ...terminalBase } = entry as typeof entry & { reason?: string }
      next.entries = next.entries.map(item => item.id === entry.id
        ? { ...terminalBase, phase: 'terminal', outcome: operation.outcome, updatedAt: Math.max(item.updatedAt, operation.at) }
        : item)
      if (operation.outcome !== 'succeeded' && !entry.envelope.recovery) {
        next.paused = true
        next.pauseReason =
          operation.outcome === 'cancelled' || operation.outcome === 'interrupted'
            ? '上一轮已中断，后续待发队列已自动暂停'
            : '上一轮执行失败，后续待发队列已自动暂停'
      } else if (
        operation.outcome === 'succeeded' &&
        !entry.envelope.recovery &&
        !next.recoveryBarrier &&
        next.paused &&
        ((previousReason !== undefined && next.pauseReason === previousReason) ||
          next.pauseReason === 'Unconfirmed admission requires reconciliation') &&
        !next.entries.some(item => item.phase === 'dispatching' || item.phase === 'admission-unknown')
      ) {
        // Self-heal queues stuck in paused state from older builds that confirmed
        // acceptance without clearing the entry's admission-unknown pauseReason.
        next.paused = false
        delete next.pauseReason
      }
      break
    }
    case 'enqueue-recovery':
    case 'enqueue':
      string(operation.id, 'entry ID')
      integer(operation.at, 'enqueue time')
      assertQueueEnvelope(operation.envelope, state.scope, limits)
      if ((operation.kind === 'enqueue-recovery') !== !!operation.envelope.recovery) fail('Task recovery requires the recovery owner')
      if (operation.kind === 'enqueue-recovery' && next.entries.some(item => item.phase === 'pending' && !item.envelope.recovery)) next.recoveryBarrier = operation.id
      // Versions before the recovery retry fix tombstoned discarded recovery IDs.
      // They are still the canonical identity for this source attempt, so consume
      // that legacy tombstone instead of surfacing "Entry identity was already used".
      if (operation.kind === 'enqueue-recovery') next.removed = next.removed.filter(item => item.id !== operation.id)
      if ([...next.entries, ...next.removed].some((item) => item.id === operation.id))
        throw new NextTurnQueueError('CONFLICT', 'Entry identity was already used')
      next.entries.push({
        id: operation.id,
        revision: 1,
        createdAt: operation.at,
        updatedAt: operation.at,
        envelope: structuredClone(operation.envelope),
        phase: 'pending'
      })
      break
    case 'edit': {
      const entry = pending(operation.id)
      integer(operation.entryRevision, 'entry revision', 1)
      integer(operation.at, 'edit time')
      if (entry.revision !== operation.entryRevision)
        throw new NextTurnQueueError('CAS', 'Entry revision changed')
      assertQueueEnvelope(operation.envelope, state.scope, limits)
      if (operation.envelope.recovery) fail('Task recovery requires the recovery owner')
      if (!keepsImageEditBase(entry.envelope, operation.envelope))
        throw new NextTurnQueueError('CONFLICT', '待发消息的底图已固定，不能在编辑时替换。')
      if (!sameMediaTurnOverrides(entry.envelope.mediaTurnOverrides, operation.envelope.mediaTurnOverrides))
        throw new NextTurnQueueError('CONFLICT', '待发消息的媒体参数已固定，不能在编辑时替换。')
      if (!sameDirectMedia(entry.envelope.directMedia, operation.envelope.directMedia))
        throw new NextTurnQueueError('CONFLICT', '待发消息的直接媒体身份和参数已固定，不能在编辑时替换。')
      entry.envelope = structuredClone(operation.envelope)
      entry.revision++
      entry.updatedAt = operation.at
      break
    }
    case 'move': {
      const entry = pending(operation.id)
      if (operation.beforeId !== null) {
        string(operation.beforeId, 'before ID')
        pending(operation.beforeId)
      }
      if (operation.beforeId === entry.id)
        throw new NextTurnQueueError('INVALID', 'Entry cannot be moved before itself')
      next.entries = next.entries.filter((item) => item.id !== entry.id)
      const target =
        operation.beforeId === null
          ? next.entries.length
          : next.entries.findIndex((item) => item.id === operation.beforeId)
      next.entries.splice(target, 0, entry)
      break
    }
    case 'remove': {
      const entry = pending(operation.id)
      integer(operation.entryRevision, 'entry revision', 1)
      integer(operation.at, 'remove time')
      if (entry.revision !== operation.entryRevision)
        throw new NextTurnQueueError('CAS', 'Entry revision changed')
      next.removed.push({ id: entry.id, entryRevision: entry.revision, removedAt: operation.at })
      next.entries = next.entries.filter((item) => item.id !== entry.id)
      if (!next.entries.some(item => item.phase === 'pending' && !item.envelope.recovery)) delete next.recoveryBarrier
      break
    }
    case 'discard-unknown': {
      string(operation.id, 'entry ID')
      integer(operation.entryRevision, 'entry revision', 1)
      integer(operation.at, 'discard time')
      const entry = next.entries.find((item) => item.id === operation.id)
      if (!entry || entry.phase !== 'admission-unknown')
        throw new NextTurnQueueError('CONFLICT', 'Only an unconfirmed entry can be discarded')
      if (entry.revision !== operation.entryRevision)
        throw new NextTurnQueueError('CAS', 'Entry revision changed')
      if (!entry.envelope.recovery) {
        next.removed.push({ id: entry.id, entryRevision: entry.revision, removedAt: operation.at })
      }
      next.entries = next.entries.filter((item) => item.id !== entry.id)
      if (next.recoveryBarrier === entry.id) delete next.recoveryBarrier
      if (!next.entries.some((item) => item.phase !== 'terminal')) {
        next.paused = false
        delete next.pauseReason
        delete next.recoveryBarrier
      }
      break
    }
    case 'clear-pending':
      integer(operation.at, 'clear time')
      next.removed.push(
        ...next.entries
          .filter((item) => item.phase === 'pending' && !item.envelope.recovery)
          .map((item) => ({ id: item.id, entryRevision: item.revision, removedAt: operation.at }))
      )
      next.entries = next.entries.filter((item) => item.phase !== 'pending' || item.envelope.recovery)
      delete next.recoveryBarrier
      break
    case 'pause':
      string(operation.reason, 'pause reason', 1024)
      next.paused = true
      next.pauseReason = operation.reason
      break
    case 'resume':
      if (
        next.entries.some(
          (item) => item.phase === 'dispatching' || item.phase === 'admission-unknown'
        )
      )
        throw new NextTurnQueueError(
          'CONFLICT',
          'Unconfirmed submission must be reconciled before resuming'
        )
      next.paused = false
      delete next.pauseReason
      delete next.recoveryBarrier
      break
    case 'recover-interrupted-submissions':
      integer(operation.at, 'recovery time')
      next.entries = next.entries.map((entry) =>
        entry.phase === 'dispatching'
          ? {
              ...entry,
              phase: 'admission-unknown',
              reason: 'Process restarted before admission acknowledgement',
              updatedAt: Math.max(operation.at, entry.updatedAt)
            }
          : entry
      )
      if (next.entries.some((entry) => entry.phase === 'admission-unknown' && !entry.envelope.recovery)) {
        next.paused = true
        next.pauseReason = 'Unconfirmed admission requires reconciliation'
      }
      break
  }
  next.revision++
  assertQueueState(next, state.scope, limits)
  return next
}
