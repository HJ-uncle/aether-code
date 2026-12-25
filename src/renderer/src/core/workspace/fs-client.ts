/**
 * Same document contract for local IPC and session-scoped remote workspace HTTP.
 * No operation may silently cross an engine/session boundary.
 */
import type { CopyIntoWorkspaceInput, CopyIntoWorkspaceResult, EngineRequestInput, FsEntry, FsFileContent, FsStat } from '@shared/ipc'
import { ATTACHMENTS_DIRECTORY } from '@shared/attachments'
import { hasEncodedPathTraversal, normalizeRelativeDotSegments } from '@shared/path-safety'
import { requestOrThrow } from '../engine/client'
import { assertEngineSource, getEngineSource, getExpectedEngine, isRemoteEngine } from '../engine/source'
import { assertWorkspaceTarget, captureWorkspaceTarget, type WorkspaceTarget } from './connection'
import { publishFileMutation } from './file-mutation-events'

function bridge(): Window['aether'] {
  if (!window.aether) throw new Error('IPC 桥未就绪：preload 未加载')
  return window.aether
}

export interface RemoteWorkspaceContext {
  sessionId: string
  /** Actual server root, returned by the server's session binding resolver. */
  root: string
  target: WorkspaceTarget
}

/**
 * Resolve the server-side workspace owned by a chat session.
 *
 * Work tasks created by the embedded engine use a generated workspace under
 * the engine data directory. That path is intentionally outside the IDE's
 * local allow-list, so passing it to the normal `fs:read-file` bridge causes
 * a misleading "打开文件夹" error. The workspace HTTP API is already
 * session-scoped; use it to obtain the exact root before reading or opening a
 * Work artifact.
 */
export interface SessionWorkspaceContext {
  sessionId: string
  root: string
  epoch?: string
}

/**
 * Work's workspace and Git panels can mount at the same time. The engine
 * keeps a single lease per session, so two identical bind requests racing
 * during panel startup would make one of them fail with WORKSPACE_LEASE_BUSY.
 * Keep the in-flight operation scoped to the complete engine identity and
 * request arguments; completed operations are removed so a later explicit
 * rebind still reaches the engine.
 */
const sessionBindingRequests = new Map<string, {
  root: string | null
  rebind: boolean
  verifyReceipt: boolean
  operation: Promise<SessionWorkspaceContext>
}>()

/** Join the current queue snapshot. Cancelling a waiter must not cancel a shared mutation. */
export async function waitForSessionBinding(sessionId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const key = JSON.stringify([getEngineSource(), getExpectedEngine(), sessionId.trim()])
  const pending = sessionBindingRequests.get(key)?.operation
  if (!pending) return
  if (!signal) {
    await pending
    return
  }
  await new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(() => resolve(), reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * Resolve the workspace owned by a Work session. A newly admitted local Work
 * run starts with a private scratch directory in the engine. The task root is
 * carried separately as a local recovery hint; merely viewing a receipt must
 * never mutate the server binding. A binding is established when the task is
 * admitted or when the user explicitly selects a workspace.
 */
export async function sessionWorkspaceContext(sessionId: string, workspaceRoot?: string | null): Promise<SessionWorkspaceContext> {
  const target = { source: getEngineSource(), expectedEngine: getExpectedEngine() }
  return readSessionWorkspaceContext(sessionId, target, workspaceRoot)
}

/**
 * Query contract shared by runtime catalogues. A session request carries the
 * Engine-owned canonical root and epoch; a settings-only request may retain its
 * explicit path hint when no session is mounted.
 */
export async function sessionWorkspaceQuery(sessionId?: string | null, workspaceRoot?: string | null): Promise<Record<string, string> | undefined> {
  const id = sessionId?.trim()
  if (!id) return workspaceRoot?.trim() ? { path: workspaceRoot.trim() } : undefined
  const context = await sessionWorkspaceContext(id, workspaceRoot)
  return {
    sessionId: id,
    workspaceRoot: context.root,
    ...(context.epoch ? { bindingEpoch: context.epoch } : {}),
  }
}
/**
 * Bind a Work session to the directory the user explicitly selected.
 *
 * The authenticated engine deliberately falls back to a private scratch root
 * when a session has no binding; merely reading a persisted workspace hint must
 * not change that binding.  Work's folder picker and the active task scope call
 * this explicit operation before displaying files or invoking Git, so every
 * panel follows the same session workspace instead of silently showing the
 * engine's generated `work-home-*` directory.
 */
export async function bindSessionWorkspace(sessionId: string, workspaceRoot: string, { verifyReceipt = false, rebind = false } = {}): Promise<SessionWorkspaceContext> {
  const target = { source: getEngineSource(), expectedEngine: getExpectedEngine() }
  const id = sessionId.trim()
  const root = workspaceRoot.trim()
  if (!id) throw new Error('工作区会话无效')
  if (!root || !/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(root)) throw new Error('工作区目录无效')
  return changeSessionBinding(id, target, root, rebind, verifyReceipt)
}

export async function unbindSessionWorkspace(sessionId: string, { verifyReceipt = false } = {}): Promise<SessionWorkspaceContext> {
  const target = { source: getEngineSource(), expectedEngine: getExpectedEngine() }
  const id = sessionId.trim()
  if (!id) throw new Error('工作区会话无效')
  return changeSessionBinding(id, target, null, true, verifyReceipt)
}

async function changeSessionBinding(id: string, target: SessionRequestTarget, root: string | null, rebind: boolean, verifyReceipt: boolean): Promise<SessionWorkspaceContext> {
  const key = JSON.stringify([target.source, target.expectedEngine, id])
  const previous = sessionBindingRequests.get(key)
  // Only adjacent requests may join: A → B → A must still end at A.
  if (previous && previous.root === root && previous.rebind === rebind && previous.verifyReceipt === verifyReceipt) return previous.operation

  const operation = (async (): Promise<SessionWorkspaceContext> => {
    if (previous) await previous.operation.catch(() => undefined)
    const receipt = await sessionRequest<{ workspaceRoot?: string; bindingEpoch?: string; bound?: boolean }>(target, {
      method: 'POST',
      path: rebind ? '/workspace/rebind' : '/workspace/bind',
      body: { sessionId: id, workspaceRoot: root }
    })
    // A directory read started before the POST settled cannot confirm this change.
    sessionDirectoryRequests.delete(key)
    sessionTargetRequests.delete(key)
    const context = await readSessionWorkspaceContext(id, target, root)
    if (verifyReceipt && (receipt?.workspaceRoot !== context.root || (root === null && receipt.bound !== false) ||
      receipt.bindingEpoch !== undefined && receipt.bindingEpoch !== context.epoch))
      throw new Error(root === null ? '引擎未确认解绑工作区，请重试。' : '引擎未确认所选工作区，请重新选择目录。')
    return context
  })()
  sessionBindingRequests.set(key, { root, rebind, verifyReceipt, operation })
  try {
    return await operation
  } finally {
    if (sessionBindingRequests.get(key)?.operation === operation) sessionBindingRequests.delete(key)
  }
}

interface SessionRequestTarget {
  readonly source: number
  readonly expectedEngine: EngineRequestInput['expectedEngine']
}

/** A document owns this session binding; the connection workspace must never replace it. */
export interface SessionFileTarget extends SessionRequestTarget {
  readonly sessionId: string
  readonly root: string
  readonly bindingEpoch?: string
  readonly key: string
}

export function assertSessionFileTarget(target: SessionFileTarget): void {
  assertEngineSource(target.source)
  if (JSON.stringify(target.expectedEngine) !== JSON.stringify(getExpectedEngine())) throw new Error('引擎连接已变化，请在当前会话重试')
}

async function sessionRequest<T>(target: SessionRequestTarget, input: EngineRequestInput): Promise<T> {
  assertEngineSource(target.source)
  const result = await requestOrThrow<T>({ ...input, expectedEngine: target.expectedEngine })
  assertEngineSource(target.source)
  return result
}

async function readSessionWorkspaceContext(sessionId: string, target: SessionRequestTarget, workspaceRoot?: string | null): Promise<SessionWorkspaceContext> {
  return readSessionWorkspaceContextWithEntries(sessionId, target, workspaceRoot).then(context => ({ sessionId: context.sessionId, root: context.root, epoch: context.bindingEpoch }))
}

const sessionDirectoryRequests = new Map<string, Promise<DirectoryResponse>>()
async function readSessionWorkspaceContextWithEntries(sessionId: string, target: SessionRequestTarget, workspaceRoot?: string | null): Promise<SessionWorkspaceContext & { entries: FsEntry[]; bindingEpoch?: string }> {
  assertEngineSource(target.source)
  const id = sessionId.trim()
  if (!id) throw new Error('工作区会话无效')
  // `workspaceRoot` is intentionally not sent to /workspace/bind here. It is
  // a desktop task hint and may be stale after a restart; binding while merely
  // previewing would silently move a session to the wrong root.
  void workspaceRoot
  const key = JSON.stringify([target.source, target.expectedEngine, id])
  let request = sessionDirectoryRequests.get(key)
  if (!request) {
    // Binding verification and the root listing are the same server operation.
    // Reuse its in-flight response instead of serializing two identical leases.
    request = sessionRequest<DirectoryResponse>(target, {
      method: 'GET', path: '/workspace/directory', query: { sessionId: id, path: '.' }
    })
    sessionDirectoryRequests.set(key, request)
  }
  let result: DirectoryResponse
  try { result = await request } finally { if (sessionDirectoryRequests.get(key) === request) sessionDirectoryRequests.delete(key) }
  assertEngineSource(target.source)
  const root = result?.root
  const isAbsoluteRoot = typeof root === 'string' &&
    (root.startsWith('/') || root.startsWith('\\\\') ||
      (/^[A-Za-z]:/.test(root) && (root[2] === '/' || root[2] === '\\')))
  if (!root || !isAbsoluteRoot || /[\u0000-\u001f\u007f]/.test(root) || root.replace(/\\/g, '/').split('/').some(part => part === '.' || part === '..')) {
    throw new Error('引擎未提供任务工作区，请重试')
  }
  if (!Array.isArray(result.entries)) throw new Error('任务目录响应无效，请升级引擎')
  return { sessionId: id, root, entries: result.entries, bindingEpoch: typeof result.bindingEpoch === 'string' ? result.bindingEpoch : undefined }
}

const OUTSIDE_WORKSPACE_ERROR_RE = /文件不(?:属于|在)当前任务工作区|拒绝访问工作区之外的路径|outside\s+(?:the\s+)?(?:bound\s+)?workspace|workspace\s+boundary|PATH_OUTSIDE_WORKSPACE/i

export function isOutsideWorkspaceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return OUTSIDE_WORKSPACE_ERROR_RE.test(message)
}

export function isCleanAbsolutePath(candidate: string): boolean {
  if (!candidate || hasEncodedPathTraversal(candidate) || /[\u0000-\u001f\u007f]/.test(candidate)) return false
  const normalized = candidate.replace(/\\/g, '/')
  if (!(/^(?:[A-Za-z]:\/|\/)/.test(normalized))) return false
  const withoutDrive = /^[A-Za-z]:\//.test(normalized) ? normalized.slice(2) : normalized
  return !withoutDrive.split('/').some(part => part === '.' || part === '..')
}

function canUseLocalExternalFile(target?: SessionFileTarget): boolean {
  return !isRemoteEngine() && target?.expectedEngine?.mode !== 'remote'
}

function sessionRelativePath(root: string, candidate: string, allowDirectoryRoot = false): string {
  if (hasEncodedPathTraversal(candidate)) throw new Error('任务文件路径无效')
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalized = candidate.replace(/\\/g, '/')
  const windows = /^(?:[A-Za-z]:(?:\/|$)|\/\/)/.test(normalizedRoot)
  const rootForCompare = windows ? normalizedRoot.toLowerCase() : normalizedRoot
  const candidateForCompare = windows ? normalized.toLowerCase() : normalized
  let relative = normalized
  if (candidateForCompare === rootForCompare || candidateForCompare.startsWith(`${rootForCompare}/`)) {
    relative = normalized.slice(normalizedRoot.length).replace(/^\/+/, '')
  } else if (/^(?:[A-Za-z]:|\/)/.test(normalized)) throw new Error('文件不在当前任务工作区')
  if (!relative && allowDirectoryRoot) return ''
  if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f:]/.test(part))) {
    throw new Error('任务文件路径无效')
  }
  return relative
}

function sessionRelativePathsForHint(root: string, candidate: string, workspaceRoot?: string | null): string[] {
  let firstError: unknown
  const relative: string[] = []
  const seen = new Set<string>()
  const add = (value: string): void => {
    try {
      if (hasEncodedPathTraversal(value)) throw new Error('任务文件路径无效')
      const next = sessionRelativePath(root, normalizeRelativeDotSegments(value))
      const key = /^(?:[A-Za-z]:(?:\/|$)|\/\/)/.test(root.replace(/\\/g, '/')) ? next.toLowerCase() : next
      if (!seen.has(key)) {
        seen.add(key)
        relative.push(next)
      }
    } catch (error) {
      firstError ??= error
    }
  }

  // Keep the receipt's original path first.  Recovery aliases are only
  // considered when the session root rejects it, and every alias is checked
  // against that same authenticated root before it can reach the server.
  add(candidate)
  if (workspaceRoot) {
    for (const recovered of workspaceRecoveryCandidates(candidate, workspaceRoot)) add(recovered)
  }
  if (relative.length === 0) throw firstError instanceof Error ? firstError : new Error('任务文件路径无效')
  return relative
}

function sessionRelativePathForHint(root: string, candidate: string, workspaceRoot?: string | null): string {
  return sessionRelativePathsForHint(root, candidate, workspaceRoot)[0]!
}

function isMissingSessionFileError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /(?:404|not[\s_-]*found|no such file|不存在|文件不存在)/i.test(message)
}

function sessionAbsolutePath(root: string, relative: string): string {
  return `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${relative}`
}

export async function statSessionDeliveryOriginal(target: SessionFileTarget, candidate: string, originalRoot?: string | null): Promise<FsStat> {
  const path = sessionRelativePath(target.root, candidate)
  const rootKey = (value: string): string => {
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
    return /^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized
  }
  if (originalRoot && rootKey(originalRoot) !== rootKey(target.root)) throw new Error('交付时的工作区已变化')
  await verifySessionBinding(target)
  const info = await sessionRequest<{ isDirectory: boolean; isFile?: boolean; size: number; mtime?: number; mtimeMs?: number; root?: string; bindingEpoch?: string }>(target, {
    method: 'GET', path: '/workspace/file/info', query: { ...readQuery(target, path), expectedRoot: target.root }
  })
  assertSessionFileTarget(target)
  if (info?.isDirectory !== false || info.isFile === false || !Number.isSafeInteger(info.size) || info.size < 0 ||
      info.root !== undefined && rootKey(info.root) !== rootKey(target.root) ||
      info.bindingEpoch !== undefined && info.bindingEpoch !== target.bindingEpoch) {
    throw new Error('原件不存在、工作区已变化或没有访问权限')
  }
  return { path: sessionAbsolutePath(target.root, path), isDirectory: false, size: info.size, mtimeMs: info.mtimeMs ?? info.mtime ?? 0 }
}

/** Both embedded scratch and remote files remain under the engine's session allow-list. */
export async function resolveSessionFilePath(sessionId: string, candidate: string, workspaceRoot?: string | null): Promise<{ path: string; root: string; target: SessionFileTarget }> {
  const target = await sessionFileTarget(sessionId, { source: getEngineSource(), expectedEngine: getExpectedEngine() }, workspaceRoot)
  const relative = sessionRelativePathForHint(target.root, candidate, workspaceRoot)
  return { path: sessionAbsolutePath(target.root, relative), root: target.root, target }
}

/**
 * Resolve a session file against the engine's `/workspace/file/info` endpoint,
 * trying bounded recovery aliases only on explicit missing-file responses.
 * Local reveal / open-with actions use this so they match preview resolution
 * instead of pinning to the first syntactically valid alias.
 */
export async function resolveExistingSessionFilePath(sessionId: string, candidate: string, workspaceRoot?: string | null): Promise<{ path: string; root: string; target: SessionFileTarget }> {
  const target = await sessionFileTarget(sessionId, { source: getEngineSource(), expectedEngine: getExpectedEngine() }, workspaceRoot)
  const relatives = sessionRelativePathsForHint(target.root, candidate, workspaceRoot)
  let lastError: unknown
  for (let index = 0; index < relatives.length; index += 1) {
    const relative = relatives[index]!
    try {
      const info = await sessionRequest<{ workspacePath?: string; root?: string; bindingEpoch?: string }>(target, {
        method: 'GET', path: '/workspace/file/info', query: readQuery(target, relative)
      })
      assertSessionFileTarget(target)
      if (info?.root && info.root !== target.root) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
      if (info?.bindingEpoch && target.bindingEpoch && info.bindingEpoch !== target.bindingEpoch) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
      const resolvedPath = typeof info?.workspacePath === 'string' && info.workspacePath.trim()
        ? info.workspacePath
        : sessionAbsolutePath(target.root, relative)
      return { path: resolvedPath, root: target.root, target }
    } catch (error) {
      lastError = error
      if (!isMissingSessionFileError(error) || index === relatives.length - 1) throw error
    }
  }
  throw lastError ?? new Error('任务文件路径解析失败')
}

/**
 * Capture the authenticated file target for a Work task without reading a
 * file.  Work's workspace browser uses this to list directories through the
 * session-scoped endpoint; it must never fall back to the connection workspace
 * bridge, even when the task has a stale local workspace hint.
 */
export async function captureSessionFileTarget(sessionId: string, workspaceRoot?: string | null): Promise<SessionFileTarget> {
  return sessionFileTarget(sessionId, { source: getEngineSource(), expectedEngine: getExpectedEngine() }, workspaceRoot)
}

/** Explicit refresh observes an operator-restored binding without rebinding.
 * Previously captured immutable targets keep their own read/write guards. */
export function invalidateSessionFileTarget(sessionId: string): void {
  const source = getEngineSource()
  assertEngineSource(source)
  const key = JSON.stringify([source, getExpectedEngine(), sessionId.trim()])
  sessionTargetRequests.delete(key)
  sessionDirectoryRequests.delete(key)
}

async function verifySessionBinding(target: SessionFileTarget): Promise<void> {
  assertSessionFileTarget(target)
  const context = await readSessionWorkspaceContext(target.sessionId, target)
  if (context.root !== target.root || (context.epoch && target.bindingEpoch && context.epoch !== target.bindingEpoch)) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
}


const sessionTargetRequests = new Map<string, Promise<SessionFileTarget>>()

async function sessionFileTarget(sessionId: string, target: SessionRequestTarget, workspaceRoot?: string | null): Promise<SessionFileTarget> {
  const key = JSON.stringify([target.source, target.expectedEngine, sessionId.trim()])
  let pending = sessionTargetRequests.get(key)
  if (!pending) {
    pending = readSessionWorkspaceContext(sessionId, target, workspaceRoot).then(context => asSessionFileTarget(target, context))
    sessionTargetRequests.set(key, pending)
    void pending.catch(() => { if (sessionTargetRequests.get(key) === pending) sessionTargetRequests.delete(key) })
  }
  return pending
}

function asSessionFileTarget(target: SessionRequestTarget, { sessionId, root, epoch }: SessionWorkspaceContext): SessionFileTarget {
  return Object.freeze({ ...target, sessionId, root, bindingEpoch: epoch, key: JSON.stringify([target.source, target.expectedEngine, sessionId, root, epoch]) })
}

function checkedSessionEntries(target: SessionFileTarget, result: DirectoryResponse): FsEntry[] {
  assertSessionFileTarget(target)
  if (result.root !== target.root || (target.bindingEpoch && result.bindingEpoch && result.bindingEpoch !== target.bindingEpoch)) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
  if (!Array.isArray(result.entries)) throw new Error('任务目录响应无效，请升级引擎')
  return result.entries.map(entry => ({ ...entry, path: sessionAbsolutePath(target.root, sessionRelativePath(target.root, entry.path)) }))
}

function sessionScope(target: SessionFileTarget): Record<string, string> {
  return {
    sessionId: target.sessionId,
    ...(target.bindingEpoch ? { expectedRoot: target.root, bindingEpoch: target.bindingEpoch } : {}),
  }
}

function readQuery(target: SessionFileTarget, path: string): EngineRequestInput['query'] {
  return { ...sessionScope(target), path }
}

function assertSessionContentTarget(target: SessionFileTarget, result: SessionContentResponse): void {
  assertSessionFileTarget(target)
  if (result.root && result.root !== target.root) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
  if (result.bindingEpoch && target.bindingEpoch && result.bindingEpoch !== target.bindingEpoch) throw new Error('任务工作区已变化，请关闭旧文档后重新打开')
}


interface SessionContentResponse { content: string; isBinary: boolean; totalSize: number; root?: string; bindingEpoch?: string; originalLength?: number; truncated?: boolean; tooLarge?: boolean }
function sessionFileContent(path: string, result: SessionContentResponse): FsFileContent {
  return { path, content: result.isBinary ? '' : result.content,
    ...(result.isBinary ? { base64: result.content } : {}), isBinary: result.isBinary,
    size: result.totalSize, tooLarge: result.tooLarge,
    truncated: result.truncated ?? (typeof result.originalLength === 'number' && result.originalLength > 500 * 1024) }
}

export async function readWorkspaceImageFile(sessionId: string | undefined, candidate: string, workspaceRoot?: string | null,
  { allowLegacyProjectCopy = false } = {}): Promise<FsFileContent & { bytes: ArrayBuffer }> {
  const source = getEngineSource(), expectedEngine = getExpectedEngine()
  const session = sessionId === undefined ? undefined : await readSessionWorkspaceContext(sessionId, { source, expectedEngine }, workspaceRoot)
  const target = session && asSessionFileTarget({ source, expectedEngine }, session)
  const root = target?.root ?? workspaceRoot
  if (!root || (!target && expectedEngine.mode !== 'embedded')) throw new Error('图片没有关联工作区')
  if (!target && hasEncodedPathTraversal(candidate)) throw new Error('任务文件路径无效')
  const relatives = target ? sessionRelativePathsForHint(root, candidate, workspaceRoot) : [sessionRelativePath(root, normalizeRelativeDotSegments(candidate))]
  for (const [index, relative] of relatives.entries()) {
    if (target) assertSessionFileTarget(target)
    try {
      const raw = await bridge().engine.readWorkspaceAttachment({ purpose: 'image-preview', sessionId: target?.sessionId,
        path: relative, workspaceRoot: root, bindingEpoch: target?.bindingEpoch,
        localWorkspaceHint: target && allowLegacyProjectCopy && expectedEngine.mode === 'embedded' ? workspaceRoot ?? undefined : undefined, expectedEngine })
      if (target) assertSessionFileTarget(target)
      else if (source !== getEngineSource()) throw new Error('图片所属连接已变化，请重新打开')
      const bytes = raw.buffer instanceof ArrayBuffer && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
        ? raw.buffer : raw.slice().buffer
      return { path: sessionAbsolutePath(root, relative), bytes, size: bytes.byteLength, isBinary: true, content: '', truncated: false }
    } catch (error) {
      // Only the file itself being absent permits a historical alias inside this same binding.
      if (index + 1 >= relatives.length || !(error instanceof Error) || !error.message.endsWith('工作区图片文件不存在')) throw error
    }
  }
  throw new Error('任务图片读取失败')
}

export async function readSessionFile(sessionId: string, candidate: string, workspaceRoot?: string | null): Promise<FsFileContent> {
  // The first target capture reads the root once. Subsequent file opens pin the
  // request to that session binding rather than repeating a root listing.
  const target = await sessionFileTarget(sessionId, { source: getEngineSource(), expectedEngine: getExpectedEngine() }, workspaceRoot)
  const relatives = sessionRelativePathsForHint(target.root, candidate, workspaceRoot)
  let lastError: unknown
  for (let index = 0; index < relatives.length; index += 1) {
    const relative = relatives[index]!
    try {
      const result = await sessionRequest<SessionContentResponse>(target, {
        method: 'GET', path: '/workspace/file/content', query: readQuery(target, relative)
      })
      assertSessionContentTarget(target, result)
      return sessionFileContent(sessionAbsolutePath(target.root, relative), result)
    } catch (error) {
      lastError = error
      // A stale receipt can produce several syntactically valid aliases. Only
      // continue on an explicit missing-file response; permission, transport,
      // engine-generation and protocol failures must remain visible.
      if (!isMissingSessionFileError(error) || index === relatives.length - 1) throw error
    }
  }
  throw lastError ?? new Error('任务文件读取失败')
}

/** Original binary bytes bypass renderer text previews and retain this session's
 * binding across the save dialog and the complete authenticated transfer. */
export async function saveSessionFile(sessionId: string, candidate: string, workspaceRoot?: string | null, previewTarget?: SessionFileTarget): Promise<import('@shared/ipc').EngineFileSaveResult> {
  if (previewTarget && previewTarget.sessionId !== sessionId) throw new Error('文件不属于当前任务工作区')
  const target = previewTarget ?? await sessionFileTarget(sessionId, { source: getEngineSource(), expectedEngine: getExpectedEngine() }, workspaceRoot)
  if (previewTarget && hasEncodedPathTraversal(candidate)) throw new Error('任务文件路径无效')
  const relatives = previewTarget ? [sessionRelativePath(target.root, normalizeRelativeDotSegments(candidate))] : sessionRelativePathsForHint(target.root, candidate, workspaceRoot)
  let lastError: unknown
  for (let index = 0; index < relatives.length; index += 1) {
    const relative = relatives[index]!
    try {
      assertSessionFileTarget(target)
      const result = await bridge().engine.saveWorkspaceFile({ sessionId: target.sessionId, path: relative,
        workspaceRoot: target.root, ...(target.bindingEpoch ? { bindingEpoch: target.bindingEpoch } : {}), expectedEngine: getExpectedEngine() })
      assertEngineSource(target.source)
      return result
    } catch (error) {
      lastError = error
      if (!isMissingSessionFileError(error) || index === relatives.length - 1) throw error
    }
  }
  throw lastError ?? new Error('任务文件保存失败')
}

interface DirectoryResponse { root: string; bindingEpoch?: string; entries: FsEntry[] }
let remoteContextCache: { key: string; promise: Promise<RemoteWorkspaceContext> } | null = null

function scope(target: WorkspaceTarget): { sessionId: string; workspaceRoot?: string; bindingEpoch?: string } {
  return {
    sessionId: target.sessionId,
    ...(target.workspaceRoot ? { workspaceRoot: target.workspaceRoot } : {}),
    ...(target.bindingEpoch ? { bindingEpoch: target.bindingEpoch } : {}),
  }
}

/** Both preflight and completion are pinned to the originally captured target. */
async function remoteRequest<T>(target: WorkspaceTarget, input: EngineRequestInput): Promise<T> {
  assertWorkspaceTarget(target)
  const result = await requestOrThrow<T>({ ...input, expectedEngine: target.expectedEngine })
  assertWorkspaceTarget(target)
  return result
}

export async function remoteWorkspaceContext(): Promise<RemoteWorkspaceContext> {
  if (!isRemoteEngine()) throw new Error('当前不是远端引擎')
  const target = captureWorkspaceTarget()
  const key = JSON.stringify([target.key, target.generation])
  if (remoteContextCache?.key === key) return remoteContextCache.promise
  const promise = (async (): Promise<RemoteWorkspaceContext> => {
    if (target.workspaceRoot) {
      await remoteRequest(target, {
        method: 'POST', path: '/workspace/bind', body: { sessionId: target.sessionId, workspaceRoot: target.workspaceRoot }
      })
    }
    const result = await remoteRequest<DirectoryResponse>(target, {
      method: 'GET', path: '/workspace/directory', query: { ...scope(target), path: '.' }
    })
    if (!result || !Array.isArray(result.entries) || typeof result.root !== 'string' ||
        !/^(?:\/|[A-Za-z]:[\\/])/.test(result.root)) {
      throw new Error('远端引擎未提供工作区目录协议，请升级远端引擎')
    }
    // The connection target is captured before the first directory request,
    // so the server binding epoch is not known yet. Carry the returned epoch
    // forward to every subsequent file/Git/search/LSP request; otherwise a
    // same-session rebind could make an old renderer target write into the new
    // workspace.
    const boundTarget: WorkspaceTarget = {
      ...target,
      // Use the server's canonical root for the expectedRoot fence. The UI
      // selection may differ only by case, separators, or a symlink.
      workspaceRoot: result.root,
      bindingEpoch: typeof result.bindingEpoch === 'string' ? result.bindingEpoch : undefined,
    }
    return { sessionId: target.sessionId, root: result.root, target: boundTarget }
  })().catch((error: unknown) => {
    if (remoteContextCache?.key === key) remoteContextCache = null
    throw error
  })
  remoteContextCache = { key, promise }
  return promise
}

export function remoteWorkspaceRelativePath(context: Pick<RemoteWorkspaceContext, 'root'>, path: string): string {
  if (hasEncodedPathTraversal(path)) throw new Error('远程路径无效')
  if (!path || path === '.') return ''
  const from = context.root.replace(/\\/g, '/').replace(/\/+$/, '')
  const to = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const windows = /^(?:[A-Za-z]:(?:\/|$)|\/\/)/.test(from)
  const a = windows ? from.toLowerCase() : from
  const b = windows ? to.toLowerCase() : to
  if (b !== a && !b.startsWith(a + '/')) throw new Error('远程路径超出当前工作区')
  const relative = to.slice(from.length).replace(/^\/+/, '')
  if (relative.split('/').some(part => part === '..' || part === '.') || /[\u0000-\u001f\u007f:]/.test(relative)) {
    throw new Error('远程路径无效')
  }
  return relative
}

function remoteEntryPath(context: RemoteWorkspaceContext, relative: string): string {
  if (hasEncodedPathTraversal(relative) || /^(?:\/|\\|[A-Za-z]:)/.test(relative) || relative.replace(/\\/g, '/').split('/').some(part => part === '..' || part === '.')) {
    throw new Error('远端引擎返回了工作区外路径')
  }
  return relative ? paths.join(context.root, relative) : context.root
}

/** Local-only operations reject remote mode before reaching the local bridge. */
export function allowRoot(root: string): Promise<void> {
  if (isRemoteEngine()) return Promise.reject(new Error('远端工作区不能授权本机目录'))
  return bridge().fs.allowRoot(root)
}
export function pickFolder(): Promise<string | null> {
  if (isRemoteEngine()) return Promise.reject(new Error('请在引擎设置中配置远端工作目录'))
  return bridge().fs.pickFolder()
}

export async function readDir(dir: string, target?: SessionFileTarget): Promise<FsEntry[]> {
  if (target) {
    const relative = sessionRelativePath(target.root, dir, true)
    if (!relative) {
      const context = await readSessionWorkspaceContextWithEntries(target.sessionId, target)
      return checkedSessionEntries(target, context)
    }
    const result = await sessionRequest<DirectoryResponse>(target, { method: 'GET', path: '/workspace/directory', query: readQuery(target, relative) })
    return checkedSessionEntries(target, result)
  }
  if (!isRemoteEngine()) return bridge().fs.readDir(dir)
  const context = await remoteWorkspaceContext()
  const result = await remoteRequest<DirectoryResponse>(context.target, {
    method: 'GET', path: '/workspace/directory',
    query: { ...scope(context.target), path: remoteWorkspaceRelativePath(context, dir) || '.' }
  })
  if (!Array.isArray(result?.entries)) throw new Error('远端目录响应无效，请升级远端引擎')
  return result.entries.map(entry => ({
    ...entry,
    name: entry.name,
    path: remoteEntryPath(context, entry.path),
    size: Number.isFinite(entry.size) ? entry.size : 0,
    mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : 0
  }))
}

/**
 * Return the workspace file list used by Quick Open and @-file references.
 *
 * The local implementation is exposed by the main-process fs bridge.  A
 * remote workspace has no local grant, so calling that bridge with the
 * server-side root would always fail the local path allow-list check.  Walk
 * the already session-scoped remote directory API instead and keep the same
 * dependency/build-directory filtering and item cap as the local service.
 */
const LIST_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'release', '.vite', 'coverage'])
const MAX_LIST_FILES = 20_000

export async function listSessionReferenceFiles(sessionId: string, signal: AbortSignal): Promise<string[]> {
  const source = { source: getEngineSource(), expectedEngine: getExpectedEngine() }
  const receipt = await readSessionWorkspaceContextWithEntries(sessionId, source)
  signal.throwIfAborted()
  const target = asSessionFileTarget(source, { sessionId: receipt.sessionId, root: receipt.root, epoch: receipt.bindingEpoch })
  return walkReferenceFiles(target.root, dir => dir === target.root ? Promise.resolve(checkedSessionEntries(target, receipt)) : readDir(dir, target), signal)
}

export async function listAllFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  if (!isRemoteEngine()) return bridge().fs.listAll(root)
  const context = await remoteWorkspaceContext()
  // The context is captured once so every directory request and relative path
  // conversion belongs to the same endpoint/session snapshot.
  if (remoteWorkspaceRelativePath(context, root) !== '') throw new Error('远端工作区根目录已变化')
  return walkReferenceFiles(root, async dir => {
    assertWorkspaceTarget(context.target)
    const entries = await readDir(dir)
    assertWorkspaceTarget(context.target)
    return entries
  }, signal)
}

async function walkReferenceFiles(root: string, list: (dir: string) => Promise<FsEntry[]>, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [], pending = [root], seen = new Set([root])
  while (pending.length && files.length < MAX_LIST_FILES) {
    signal?.throwIfAborted()
    const entries = await list(pending.pop()!)
    signal?.throwIfAborted()
    for (const entry of entries) {
      if (files.length >= MAX_LIST_FILES) break
      if (entry.isDirectory) {
        if (!LIST_SKIP_DIRS.has(entry.name) && !seen.has(entry.path) && seen.size < MAX_LIST_FILES) {
          seen.add(entry.path); pending.push(entry.path)
        }
      } else {
        const relative = remoteWorkspaceRelativePath({ root }, entry.path)
        if (relative) files.push(relative.replace(/\\/g, '/'))
      }
    }
  }
  return files
}

export async function readFile(path: string, target?: SessionFileTarget): Promise<FsFileContent> {
  if (target) {
    let relative: string
    try {
      relative = sessionRelativePath(target.root, path)
    } catch (error) {
      if (canUseLocalExternalFile(target) && isOutsideWorkspaceError(error) && isCleanAbsolutePath(path)) {
        return bridge().fs.readExternalFile(path)
      }
      throw error
    }
    const result = await sessionRequest<SessionContentResponse>(target, { method: 'GET', path: '/workspace/file/content',
      query: readQuery(target, relative) })
    assertSessionContentTarget(target, result)
    return sessionFileContent(path, result)
  }
  if (!isRemoteEngine()) {
    try {
      return await bridge().fs.readFile(path)
    } catch (error) {
      if (isOutsideWorkspaceError(error) && isCleanAbsolutePath(path)) {
        return bridge().fs.readExternalFile(path)
      }
      throw error
    }
  }
  const context = await remoteWorkspaceContext()
  const result = await remoteRequest<{ content: string; isBinary: boolean; totalSize: number; originalLength?: number; truncated?: boolean; tooLarge?: boolean }>(context.target, {
    method: 'GET', path: '/workspace/file/content',
    query: { ...scope(context.target), path: remoteWorkspaceRelativePath(context, path) }
  })
  return {
    path, content: result.isBinary ? '' : result.content,
    ...(result.isBinary ? { base64: result.content } : {}),
    isBinary: result.isBinary, size: result.totalSize, tooLarge: result.tooLarge,
    // Keep explicit truncation authoritative; older servers append a marker
    // whose length can exceed the omitted tail.
    truncated: result.truncated ?? (typeof result.originalLength === 'number' && result.originalLength > 500 * 1024)
  }
}

/**
 * Local external file access (outside the bound task workspace).
 * Remote engines keep strict workspace isolation and reject these calls.
 */
export function readExternalFile(path: string): Promise<FsFileContent> {
  if (isRemoteEngine()) return Promise.reject(new Error('远端引擎不能读取本机外部文件，请先下载后打开'))
  return bridge().fs.readExternalFile(path)
}

export function writeExternalFile(path: string, content: string): Promise<FsStat> {
  if (isRemoteEngine()) return Promise.reject(new Error('远端引擎不能编辑本机外部文件'))
  return bridge().fs.writeExternalFile(path, content)
}

export function openInSystem(path: string): Promise<void> {
  return bridge().fs.openInSystem(path)
}

/**
 * Read a candidate produced by workspaceRecoveryCandidates.  Existing
 * windows may still have a preload without the newer external-file channel,
 * while the normal workspace bridge already knows how to read an opened
 * company root.  Prefer that bridge and use the explicit read-only external
 * channel only for a fresh window or a root outside the current grant.
 */
export async function readLocalRecoveryFile(path: string): Promise<FsFileContent> {
  if (isRemoteEngine()) throw new Error('远端引擎不能读取本机恢复文件')
  try {
    return await bridge().fs.readFile(path)
  } catch (workspaceError) {
    try {
      return await bridge().fs.readExternalFile(path)
    } catch {
      throw workspaceError
    }
  }
}

function windowsPath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
}

/** Windows paths compare case-insensitively; POSIX recovery paths do not. */
function recoveryPathContains(parent: string, child: string): boolean {
  const from = parent.replace(/\\/g, '/').replace(/\/+$/, '')
  const to = child.replace(/\\/g, '/')
  const left = windowsPath(from) ? from.toLowerCase() : from
  const right = windowsPath(from) ? to.toLowerCase() : to
  return right === left || right.startsWith(`${left}/`)
}

function recoveryPathEqual(left: string, right: string): boolean {
  const normalizedLeft = left.replace(/\\/g, '/')
  const normalizedRight = right.replace(/\\/g, '/')
  return windowsPath(normalizedLeft)
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function filesystemRoot(value: string): boolean {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized === '' || normalized === '/' || /^[A-Za-z]:$/.test(normalized) || /^\/\/[^/]+$/.test(normalized)
}

/**
 * Return the small set of local roots that may be used to recover a Work
 * receipt after its engine session has been restored.  A Work run owns one
 * directory with `company/` outputs and `scratch/<tenant>/<session>/` engine
 * sandboxes.  The renderer may compare/read those roots only; it must never
 * turn a model supplied absolute path into an arbitrary local file grant.
 */
export function workspaceRecoveryRoots(root: string): string[] {
  const clean = root.replace(/\\/g, '/').replace(/\/+$/, '')
  // A relative root would resolve against the renderer cwd and could turn a
  // model-provided path into an arbitrary local file grant.
  if (!clean || !absolutePath(clean) || /[\u0000-\u001f\u007f]/.test(clean)) return []
  if (clean.split('/').some((part, index) => part === '.' || part === '..' || (part.includes(':') && !(index === 0 && /^[A-Za-z]:$/.test(part))))) return []
  const roots: string[] = [clean]
  const parent = paths.dirname(clean)
  // Never broaden a recovery hint to a drive/share/POSIX filesystem root.
  if (parent && parent !== clean && !filesystemRoot(parent)) roots.push(parent)

  const parts = clean.split('/').filter(Boolean)
  const scratchIndex = parts.findIndex(part => part.toLowerCase() === 'scratch')
  if (scratchIndex > 0 && scratchIndex < parts.length - 1) {
    const runRoot = parts.slice(0, scratchIndex).join('/')
    const prefix = clean.startsWith('//') ? `//${runRoot}` : clean.startsWith('/') ? `/${runRoot}` : runRoot
    roots.push(`${prefix.replace(/\\/g, '/').replace(/\/+$/, '')}/company`)
  } else {
    const companyIndex = parts.findIndex(part => part.toLowerCase() === 'company')
    if (companyIndex > 0) {
      const company = parts.slice(0, companyIndex + 1).join('/')
      roots.push(clean.startsWith('//') ? `//${company}` : clean.startsWith('/') ? `/${company}` : company)
    }
  }

  const seen = new Set<string>()
  return roots.filter(value => {
    const key = /^[A-Za-z]:/.test(value) || value.startsWith('//') ? value.toLowerCase() : value
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function absolutePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value)
}

/**
 * Build bounded local candidates for a receipt path.  Besides the task root
 * and its parent, map `<run>/scratch/<tenant>/<session>/<file>` to
 * `<run>/company/<file>` by dropping at most three sandbox components.  The
 * fixed bound matches the engine's current scratch shape and keeps this
 * operation a read-only recovery hint rather than a filesystem search.
 */
export function workspaceRecoveryCandidates(filePath: string, workspaceRoot?: string | null): string[] {
  const raw = filePath.replace(/^path:/i, '').replace(/\\/g, '/')
  if (hasEncodedPathTraversal(raw)) return []
  const clean = normalizeRelativeDotSegments(raw)
  const parts = clean.split('/')
  if (!clean || /[\u0000-\u001f\u007f]/.test(clean) || parts.some((part, index) => part === '.' || part === '..' || (part.includes(':') && !(index === 0 && /^[A-Za-z]:$/.test(part))))) return []
  if (!workspaceRoot) return absolutePath(clean) ? [] : [clean]
  const roots = workspaceRecoveryRoots(workspaceRoot)
  const candidates: string[] = []
  const add = (value: string): void => {
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
    if (!normalized || candidates.some(existing => recoveryPathEqual(existing, normalized))) return
    candidates.push(normalized)
  }
  if (!absolutePath(clean)) {
    for (const root of roots) {
      // `paths.join('/', value)` intentionally trims the root's separator;
      // preserve it here so a POSIX parent root never yields a cwd-relative
      // recovery candidate.
      add(root === '/' ? `/${clean.replace(/^\/+/, '')}` : paths.join(root, clean))
    }
    return candidates
  }

  for (const root of roots) {
    if (recoveryPathContains(root, clean)) add(clean)
  }

  const normalizedRoot = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const rootParts = normalizedRoot.split('/').filter(Boolean)
  const scratchIndex = rootParts.findIndex(part => part.toLowerCase() === 'scratch')
  if (scratchIndex > 0) {
    const runRoot = rootParts.slice(0, scratchIndex).join('/')
    const runPrefix = (normalizedRoot.startsWith('//') ? `//${runRoot}` : normalizedRoot.startsWith('/') ? `/${runRoot}` : runRoot).replace(/\/+$/, '')
    const scratchRoot = `${runPrefix}/scratch`
    if (recoveryPathContains(scratchRoot, clean)) {
      const suffix = clean.slice(scratchRoot.length).replace(/^\/+/, '').split('/').filter(Boolean)
      const companyRoot = `${runPrefix}/company`
      // Prefer the depth encoded by the persisted scratch hint.  Restored
      // Work runs may include an extra `work-home` sandbox component.
      const hintSuffix = normalizedRoot.slice(scratchRoot.length).replace(/^\/+/, '').split('/').filter(Boolean)
      const drops = hintSuffix.length >= 3 || /^work-home$/i.test(suffix[2] ?? '') ? [3, 2, 1] : [2, 1, 3]
      for (const drop of drops) {
        if (drop > Math.min(3, suffix.length - 1)) continue
        add(paths.join(companyRoot, suffix.slice(drop).join('/')))
      }
    }
  } else {
    const companyRoot = roots.find(value => /(?:^|\/)company$/i.test(value))
    const runRoot = companyRoot ? paths.dirname(companyRoot) : ''
    const scratchRoot = runRoot ? paths.join(runRoot, 'scratch') : ''
    if (scratchRoot && recoveryPathContains(scratchRoot, clean)) {
      const suffix = clean.slice(scratchRoot.length).replace(/^\/+/, '').split('/').filter(Boolean)
      const drops = /^work-home$/i.test(suffix[2] ?? '') ? [3, 2, 1] : [2, 1, 3]
      for (const drop of drops) {
        if (drop > Math.min(3, suffix.length - 1)) continue
        add(paths.join(companyRoot!, suffix.slice(drop).join('/')))
      }
    }
  }
  return candidates
}

export function isWorkspaceRecoveryPath(filePath: string, workspaceRoot?: string | null): boolean {
  if (!workspaceRoot) return false
  const clean = filePath.replace(/^path:/i, '').replace(/\\/g, '/')
  return workspaceRecoveryCandidates(clean, workspaceRoot).some(candidate => recoveryPathEqual(candidate, clean))
}

async function remoteStat(context: RemoteWorkspaceContext, path: string): Promise<FsStat> {
  const result = await remoteRequest<{ isDirectory: boolean; size: number; mtime?: number; mtimeMs?: number }>(context.target, {
    method: 'GET', path: '/workspace/file/info',
    query: { ...scope(context.target), path: remoteWorkspaceRelativePath(context, path) || '.' }
  })
  if (typeof result.isDirectory !== 'boolean') throw new Error('远端文件元数据协议不兼容，请升级远端引擎')
  return { path, isDirectory: result.isDirectory, size: result.size, mtimeMs: result.mtimeMs ?? result.mtime ?? 0 }
}

export async function stat(path: string, target?: SessionFileTarget): Promise<FsStat> {
  if (target) {
    const relative = sessionRelativePath(target.root, path)
    await verifySessionBinding(target)
    const result = await sessionRequest<{ isDirectory: boolean; size: number; mtime?: number; mtimeMs?: number }>(target, {
      method: 'GET', path: '/workspace/file/info', query: { ...sessionScope(target), path: relative }, expectedEngine: target.expectedEngine })
    assertSessionFileTarget(target)
    if (typeof result.isDirectory !== 'boolean') throw new Error('任务文件元数据协议不兼容，请升级引擎')
    return { path, isDirectory: result.isDirectory, size: result.size, mtimeMs: result.mtimeMs ?? result.mtime ?? 0 }
  }
  if (!isRemoteEngine()) return bridge().fs.stat(path)
  return remoteStat(await remoteWorkspaceContext(), path)
}
export async function writeFile(path: string, content: string, target?: SessionFileTarget): Promise<FsStat> {
  if (target) {
    let relative: string
    try {
      relative = sessionRelativePath(target.root, path)
    } catch (error) {
      if (canUseLocalExternalFile(target) && isOutsideWorkspaceError(error) && isCleanAbsolutePath(path)) {
        return bridge().fs.writeExternalFile(path, content)
      }
      throw error
    }
    await verifySessionBinding(target)
    await sessionRequest(target, { method: 'POST', path: '/workspace/file',
      body: { ...sessionScope(target), path: relative, content }, expectedEngine: target.expectedEngine })
    assertSessionFileTarget(target)
    publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path, operation: 'write' })
    const result = await sessionRequest<{ isDirectory: boolean; size: number; mtime?: number; mtimeMs?: number }>(target, {
      method: 'GET', path: '/workspace/file/info', query: { ...sessionScope(target), path: relative }, expectedEngine: target.expectedEngine })
    assertSessionFileTarget(target)
    if (typeof result.isDirectory !== 'boolean') throw new Error('任务文件元数据协议不兼容，请升级引擎')
    return { path, isDirectory: result.isDirectory, size: result.size, mtimeMs: result.mtimeMs ?? result.mtime ?? 0 }
  }
  if (!isRemoteEngine()) {
    try {
      return await bridge().fs.writeFile(path, content)
    } catch (error) {
      if (isOutsideWorkspaceError(error) && isCleanAbsolutePath(path)) {
        return bridge().fs.writeExternalFile(path, content)
      }
      throw error
    }
  }
  const context = await remoteWorkspaceContext()
  await remoteRequest(context.target, {
    method: 'POST', path: '/workspace/file',
    body: { ...scope(context.target), path: remoteWorkspaceRelativePath(context, path), content }
  })
  return remoteStat(context, path)
}
async function mutate(path: string, route: string, target?: SessionFileTarget): Promise<void> {
  if (target) {
    const relative = sessionRelativePath(target.root, path)
    await verifySessionBinding(target)
    await sessionRequest(target, { method: 'POST', path: route, body: {
      ...readQuery(target, relative)
    } })
    assertSessionFileTarget(target)
    return
  }
  const context = await remoteWorkspaceContext()
  await remoteRequest(context.target, { method: 'POST', path: route,
    body: { ...scope(context.target), path: remoteWorkspaceRelativePath(context, path) } })
}
export function createFile(path: string, target?: SessionFileTarget): Promise<void> {
  const result = target || isRemoteEngine() ? mutate(path, '/workspace/file/create', target) : bridge().fs.createFile(path)
  return result.then(() => { if (target) publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path, operation: 'create' }) })
}
export function createFolder(path: string, target?: SessionFileTarget): Promise<void> {
  const result = target || isRemoteEngine() ? mutate(path, '/workspace/folder/create', target) : bridge().fs.createFolder(path)
  return result.then(() => { if (target) publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path, operation: 'mkdir' }) })
}
export function trash(path: string, target?: SessionFileTarget): Promise<void> {
  const result = target || isRemoteEngine() ? mutate(path, '/workspace/file/trash', target) : bridge().fs.trash(path)
  return result.then(() => { if (target) publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path, operation: 'delete' }) })
}
async function transfer(src: string, dest: string, route: string, target?: SessionFileTarget): Promise<void> {
  if (target) {
    const srcPath = sessionRelativePath(target.root, src), destPath = sessionRelativePath(target.root, dest)
    await verifySessionBinding(target)
    await sessionRequest(target, { method: 'POST', path: route, body: {
      ...sessionScope(target), srcPath, destPath,
    } })
    assertSessionFileTarget(target)
    return
  }
  const context = await remoteWorkspaceContext()
  await remoteRequest(context.target, { method: 'POST', path: route, body: {
    ...scope(context.target), srcPath: remoteWorkspaceRelativePath(context, src), destPath: remoteWorkspaceRelativePath(context, dest)
  } })
}
export function rename(src: string, dest: string, target?: SessionFileTarget): Promise<void> {
  const result = target || isRemoteEngine() ? transfer(src, dest, '/workspace/file/move', target) : bridge().fs.rename(src, dest)
  return result.then(() => { if (target) publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path: dest, previousPath: src, operation: 'move' }) })
}
export function copy(src: string, dest: string, target?: SessionFileTarget): Promise<void> {
  // Server-side copy preserves all bytes, hidden children and metadata. Never
  // reconstruct a copied file from editor preview content.
  const result = target || isRemoteEngine() ? transfer(src, dest, '/workspace/file/copy', target) : bridge().fs.copy(src, dest)
  return result.then(() => { if (target) publishFileMutation({ source: target.source, sessionId: target.sessionId, workspacePath: target.root, path: dest, previousPath: src, operation: 'copy' }) })
}

function sanitizeAttachmentName(name: string): string {
  const base = paths.basename(name).replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
  return base || 'file'
}

function encodeBase64(data: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.length))
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

async function remoteCopyIntoWorkspace(input: CopyIntoWorkspaceInput): Promise<CopyIntoWorkspaceResult> {
  const context = await remoteWorkspaceContext()
  const safeName = sanitizeAttachmentName(input.fileName)
  const extension = safeName.includes('.') ? safeName.slice(safeName.lastIndexOf('.')) : ''
  const stem = extension ? safeName.slice(0, -extension.length) : safeName
  let relative = `${ATTACHMENTS_DIRECTORY}/${safeName}`

  // Keep the same no-overwrite contract as the local attachment bridge. A
  // failed existence probe is only treated as "missing" for the server's
  // explicit not-found response; connection/protocol errors must surface.
  for (let index = 1; index <= 1000; index += 1) {
    try {
      await remoteStat(context, paths.join(context.root, relative))
      relative = `${ATTACHMENTS_DIRECTORY}/${stem}-${index}${extension}`
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/(?:40400|not found|不存在|no such file)/i.test(message)) throw error
      break
    }
  }

  await remoteRequest(context.target, {
    method: 'POST', path: '/workspace/file',
    body: { ...scope(context.target), path: relative, content: encodeBase64(input.data), encoding: 'base64' }
  })
  return { path: paths.join(context.root, relative), relativePath: relative, size: input.data.byteLength }
}

export function copyIntoWorkspace(input: CopyIntoWorkspaceInput): Promise<CopyIntoWorkspaceResult> {
  if (isRemoteEngine()) return remoteCopyIntoWorkspace(input)
  return bridge().fs.copyIntoWorkspace(input)
}

/** 路径工具：不依赖 node:path（渲染进程没有 Node 能力） */
export const paths = {
  /** 取最后一段（文件名或目录名） */
  basename(p: string): string {
    const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
    return parts[parts.length - 1] ?? p
  },
  /** 取父目录 */
  dirname(p: string): string {
    const normalized = p.replace(/\\/g, '/')
    const index = normalized.lastIndexOf('/')
    if (index <= 0) return normalized.slice(0, index + 1) || normalized
    return normalized.slice(0, index)
  },
  /** 以 / 拼接（保持跨平台可读性；主进程会再 resolve 一次） */
  join(...segments: string[]): string {
    return segments
      .map((segment, index) =>
        index === 0 ? segment.replace(/[/\\]+$/, '') : segment.replace(/^[/\\]+|[/\\]+$/g, '')
      )
      .filter(Boolean)
      .join('/')
  },
  /**
   * child 是否位于 parent 之内（含自身）。
   *
   * 两种分隔符都归一化后比较：主进程给的路径是 Windows 反斜杠，
   * 而这里拼接出来的可能是正斜杠，直接 startsWith 会漏判。
   */
  contains(parent: string, child: string): boolean {
    const from = parent.replace(/\\/g, '/').replace(/\/+$/, '')
    const to = child.replace(/\\/g, '/')
    // Windows paths are case-insensitive even when the engine serializes
    // one side with a different casing.  Keep POSIX comparisons strict.
    const windows = /^(?:[A-Za-z]:(?:\/|$)|\/\/)/.test(from)
    const a = windows ? from.toLowerCase() : from
    const b = windows ? to.toLowerCase() : to
    return b === a || b.startsWith(`${a}/`)
  },
  /**
   * 取 child 相对 parent 的路径，供 glob 匹配使用（分隔符统一成正斜杠）。
   *
   * 不在 parent 之内时原样返回 child 并单独剥掉前导分隔符 ——
   * 匹配器拿到的至少是个可用字符串，不会因相对化失败而整条规则失效。
   */
  relative(parent: string, child: string): string {
    const from = parent.replace(/\\/g, '/').replace(/\/+$/, '')
    const to = child.replace(/\\/g, '/').replace(/\/+$/, '')
    if (this.contains(parent, child)) return to.slice(from.length).replace(/^\/+/, '')
    return to.replace(/^\/+/, '')
  }
}
