import { dialog, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import type {
  ExpectedEngineTarget,
  SessionBundleInspection,
  SessionExportBundleInput,
  SessionExportBundleResult,
  SessionExportEstimate,
  SessionExportEstimateInput,
  SessionImportBundleInput,
  SessionImportInspectInput,
  SessionImportPickResult,
  SessionImportResult,
  SessionImportRollbackInput,
  SessionImportRollbackResult
} from '../../shared/session-portability'
import { engineHost } from './host'
import { engineTargetError } from './protocol'

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,160}$/
const TX_ID_RE = /^[a-zA-Z0-9_-]{1,160}$/
const BUNDLE_EXTENSION = '.aether-session'
const MAX_BUNDLE_SIZE_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB safety cap
const ESTIMATE_TIMEOUT_MS = 30_000
const INSPECT_TIMEOUT_MS = 60_000
const TRANSFER_TIMEOUT_MS = 300_000

/**
 * Per-window set of canonical local file paths explicitly authorized by either
 * the native Open File dialog or a native OS file drop resolved via webUtils.
 * Renderer cannot pass arbitrary paths for inspection/import.
 */
const authorizedImportPaths = new Map<number, Set<string>>()
const activeExports = new Set<number>()

function trackWindow(owner: BrowserWindow): Set<string> {
  let paths = authorizedImportPaths.get(owner.id)
  if (!paths) {
    paths = new Set<string>()
    authorizedImportPaths.set(owner.id, paths)
    owner.once('closed', () => {
      authorizedImportPaths.delete(owner.id)
    })
  }
  return paths
}

function authorizePathForWindow(owner: BrowserWindow, filePath: string): string {
  const canonical = path.resolve(filePath)
  trackWindow(owner).add(canonical)
  return canonical
}

function assertAuthorizedPath(owner: BrowserWindow, filePath: unknown): string {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('会话包文件路径无效')
  }
  const canonical = path.resolve(filePath)
  const allowed = authorizedImportPaths.get(owner.id)
  if (!allowed?.has(canonical)) {
    throw new Error('未授权读取该会话包文件，请重新选择或拖入')
  }
  return canonical
}

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(value => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else resolve(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
    if (signal.aborted) abort()
  })
}

function assertValidSessionId(value: unknown): string {
  if (typeof value !== 'string' || !SESSION_ID_RE.test(value)) {
    throw new Error('会话 ID 无效')
  }
  return value
}

function assertEngineReady(expectedEngine: ExpectedEngineTarget | undefined, owner?: BrowserWindow) {
  if (owner && (owner.isDestroyed() || owner.webContents.isDestroyed())) {
    throw new Error('发起操作的窗口已关闭')
  }
  const snapshot = engineHost.getSnapshot()
  const changed = expectedEngine ? engineTargetError(snapshot, expectedEngine) : null
  if (changed || snapshot.phase !== 'ready' || engineHost.requestSignal.aborted) {
    throw new Error(changed || '引擎未就绪或连接已变化，请重试')
  }
  return snapshot
}

function sanitizeBundleFileName(title?: string, sessionId?: string): string {
  const raw = (title?.trim() || sessionId || 'session')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)
  const now = new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  return `${raw || 'session'}-${stamp}${BUNDLE_EXTENSION}`
}

async function parseEngineJson<T>(response: Response, fallbackMessage: string): Promise<T> {
  let body: { code?: number; message?: string; data?: T } | null = null
  try {
    body = await response.json() as { code?: number; message?: string; data?: T }
  } catch {
    body = null
  }
  if (!response.ok || (body && body.code !== 200 && body.code !== 0)) {
    throw new Error(body?.message || `${fallbackMessage}（HTTP ${response.status}）`)
  }
  if (!body || body.data === undefined) {
    throw new Error(fallbackMessage)
  }
  return body.data
}

function wrapTransferError(error: unknown, signal: AbortSignal, controller?: AbortController): Error {
  if (signal.aborted) {
    if ((signal.reason as { name?: string } | undefined)?.name === 'TimeoutError') {
      return new Error('会话传输超时，请检查工作区大小或网络连接后重试')
    }
    if (controller?.signal.aborted) {
      return new Error('操作已取消')
    }
    return new Error('引擎连接已变化，请重试')
  }
  return error instanceof Error ? error : new Error(String(error))
}

export async function estimateSessionExport(input: SessionExportEstimateInput): Promise<SessionExportEstimate> {
  if (!input || typeof input !== 'object') throw new Error('预估参数无效')
  const sessionId = assertValidSessionId(input.sessionId)
  const snapshot = assertEngineReady(input.expectedEngine)
  const signal = AbortSignal.any([engineHost.requestSignal, AbortSignal.timeout(ESTIMATE_TIMEOUT_MS)])
  try {
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()
    const query = new URLSearchParams()
    if (input.includeWorkspace !== undefined) query.set('includeWorkspace', String(input.includeWorkspace))
    if (input.includeScratch !== undefined) query.set('includeScratch', String(input.includeScratch))
    if (input.includeSubagents !== undefined) query.set('includeSubagents', String(input.includeSubagents))
    if (input.includeMedia !== undefined) query.set('includeMedia', String(input.includeMedia))
    if (input.includeDeliverables !== undefined) query.set('includeDeliverables', String(input.includeDeliverables))
    if (input.includeFileSnapshots !== undefined) query.set('includeFileSnapshots', String(input.includeFileSnapshots))
    if (input.includeSessionMemory !== undefined) query.set('includeSessionMemory', String(input.includeSessionMemory))
    const qs = query.toString()
    const url = `${snapshot.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/export/estimate${qs ? `?${qs}` : ''}`
    const response = await fetch(url, { method: 'GET', headers, signal, redirect: 'error' })
    return await parseEngineJson<SessionExportEstimate>(response, '获取导出体积预估失败')
  } catch (error) {
    throw wrapTransferError(error, signal)
  }
}

export async function exportSessionBundle(
  input: SessionExportBundleInput,
  owner: BrowserWindow
): Promise<SessionExportBundleResult> {
  if (!input || typeof input !== 'object') throw new Error('导出参数无效')
  const sessionId = assertValidSessionId(input.sessionId)
  const snapshot = assertEngineReady(input.expectedEngine, owner)

  if (activeExports.has(owner.id)) {
    throw new Error('当前窗口已有会话正在导出，请稍候')
  }
  activeExports.add(owner.id)
  const controller = new AbortController()
  let transferSignal: AbortSignal = controller.signal
  const onClosed = (): void => controller.abort(new Error('导出窗口已关闭'))
  owner.once('closed', onClosed)

  try {
    const saveResult = await dialog.showSaveDialog(owner, {
      title: '导出会话包',
      defaultPath: sanitizeBundleFileName(input.suggestedTitle, sessionId),
      buttonLabel: '导出',
      filters: [
        { name: 'Aether 会话包', extensions: ['aether-session'] },
        { name: '所有文件', extensions: ['*'] }
      ],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    if (saveResult.canceled || !saveResult.filePath) {
      return { exported: false }
    }
    let destination = saveResult.filePath
    if (!destination.toLowerCase().endsWith(BUNDLE_EXTENSION)) {
      destination += BUNDLE_EXTENSION
    }

    assertEngineReady(input.expectedEngine, owner)
    const signal = AbortSignal.any([controller.signal, engineHost.requestSignal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])
    transferSignal = signal
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()

    const payload: Record<string, unknown> = {
      includeWorkspace: input.includeWorkspace ?? false,
      includeScratch: input.includeScratch ?? true,
      includeSubagents: input.includeSubagents ?? true,
      includeMedia: input.includeMedia ?? true,
      includeDeliverables: input.includeDeliverables ?? true,
      includeFileSnapshots: input.includeFileSnapshots ?? true,
      includeSessionMemory: input.includeSessionMemory ?? true,
      ...(input.workspaceExcludeGlobs?.length ? { workspaceExcludeGlobs: input.workspaceExcludeGlobs } : {}),
      ...(input.passphrase ? { passphrase: input.passphrase } : {}),
      ...(input.clientMetadata ? { clientMetadata: input.clientMetadata } : {})
    }

    const url = `${snapshot.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/export`

    if (snapshot.mode !== 'remote') {
      // Zero-copy fast path: embedded local engine writes directly to destination path.
      const response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, outputPath: destination }),
        signal,
        redirect: 'error'
      })
      const data = await parseEngineJson<{
        filePath?: string
        sizeBytes: number
        sha256: string
        warnings?: string[]
      }>(response, '导出会话失败')
      return {
        exported: true,
        filePath: data.filePath || destination,
        sizeBytes: data.sizeBytes,
        sha256: data.sha256,
        warnings: data.warnings ?? []
      }
    }

    // Remote engine: stream binary response directly to disk via atomic temp file.
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
      redirect: 'error'
    })
    if (!response.ok || !response.body) {
      let message = `导出会话失败（HTTP ${response.status}）`
      try {
        const err = await response.json() as { message?: string }
        if (err?.message) message = err.message
      } catch { /* ignore non-JSON error body */ }
      throw new Error(message)
    }

    await fsp.mkdir(path.dirname(destination), { recursive: true })
    const tmpPath = `${destination}.tmp-${Date.now()}`
    try {
      const nodeStream = Readable.fromWeb(response.body as unknown as NodeWebReadableStream)
      await pipeline(nodeStream, fs.createWriteStream(tmpPath), { signal })
      await fsp.rename(tmpPath, destination)
    } catch (error) {
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    const stat = await fsp.stat(destination)
    return {
      exported: true,
      filePath: destination,
      sizeBytes: stat.size,
      sha256: response.headers.get('x-aether-bundle-sha256') ?? undefined,
      warnings: []
    }
  } catch (error) {
    throw wrapTransferError(error, transferSignal, controller)
  } finally {
    owner.removeListener('closed', onClosed)
    activeExports.delete(owner.id)
  }
}

export async function pickSessionImportBundle(owner: BrowserWindow): Promise<SessionImportPickResult> {
  if (owner.isDestroyed() || owner.webContents.isDestroyed()) {
    return { canceled: true }
  }
  const result = await dialog.showOpenDialog(owner, {
    title: '选择要导入的会话包',
    buttonLabel: '选择',
    filters: [
      { name: 'Aether 会话包', extensions: ['aether-session'] },
      { name: '所有文件', extensions: ['*'] }
    ],
    properties: ['openFile']
  })
  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true }
  }
  const selected = result.filePaths[0]
  const stat = await fsp.stat(selected)
  if (!stat.isFile()) {
    throw new Error('所选路径不是有效的文件')
  }
  if (stat.size > MAX_BUNDLE_SIZE_BYTES) {
    throw new Error('会话包体积超过 2 GiB 安全上限')
  }
  const canonical = authorizePathForWindow(owner, selected)
  return {
    canceled: false,
    filePath: canonical,
    fileName: path.basename(canonical),
    sizeBytes: stat.size
  }
}

export async function authorizeDroppedSessionBundle(
  filePath: unknown,
  owner: BrowserWindow
): Promise<SessionImportPickResult> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { canceled: true }
  }
  const canonical = path.resolve(filePath)
  if (!canonical.toLowerCase().endsWith(BUNDLE_EXTENSION)) {
    throw new Error(`仅支持导入 ${BUNDLE_EXTENSION} 会话包文件`)
  }
  const stat = await fsp.stat(canonical)
  if (!stat.isFile()) {
    throw new Error('拖入的项目不是有效文件')
  }
  if (stat.size > MAX_BUNDLE_SIZE_BYTES) {
    throw new Error('会话包体积超过 2 GiB 安全上限')
  }
  authorizePathForWindow(owner, canonical)
  return {
    canceled: false,
    filePath: canonical,
    fileName: path.basename(canonical),
    sizeBytes: stat.size
  }
}

async function buildRemoteBundleForm(
  filePath: string,
  options: Record<string, unknown>
): Promise<FormData> {
  const form = new FormData()
  const blob = await fs.openAsBlob(filePath, { type: 'application/octet-stream' })
  form.set('file', blob, path.basename(filePath))
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      form.set(key, JSON.stringify(value))
    } else {
      form.set(key, String(value))
    }
  }
  return form
}

export async function inspectSessionBundle(
  input: SessionImportInspectInput,
  owner: BrowserWindow
): Promise<SessionBundleInspection> {
  if (!input || typeof input !== 'object') throw new Error('预检参数无效')
  const filePath = assertAuthorizedPath(owner, input.filePath)
  const snapshot = assertEngineReady(input.expectedEngine, owner)
  const signal = AbortSignal.any([engineHost.requestSignal, AbortSignal.timeout(INSPECT_TIMEOUT_MS)])
  try {
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()
    const url = `${snapshot.baseUrl}/api/v1/sessions/import/inspect`
    const options: Record<string, unknown> = {
      passphrase: input.passphrase,
      workspaceMode: input.workspaceMode,
      targetWorkspaceDir: input.targetWorkspaceDir,
      overwriteWorkspaceFiles: input.overwriteWorkspaceFiles,
      registeredProjectPaths: input.registeredProjectPaths
    }

    let response: Response
    if (snapshot.mode !== 'remote') {
      response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath, ...options }),
        signal,
        redirect: 'error'
      })
    } else {
      const form = await buildRemoteBundleForm(filePath, options)
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: form,
        signal,
        redirect: 'error'
      })
    }
    return await parseEngineJson<SessionBundleInspection>(response, '预检会话包失败')
  } catch (error) {
    throw wrapTransferError(error, signal)
  }
}

export async function importSessionBundle(
  input: SessionImportBundleInput,
  owner: BrowserWindow
): Promise<SessionImportResult> {
  if (!input || typeof input !== 'object') throw new Error('导入参数无效')
  const filePath = assertAuthorizedPath(owner, input.filePath)
  const snapshot = assertEngineReady(input.expectedEngine, owner)
  const controller = new AbortController()
  const onClosed = (): void => controller.abort(new Error('导入窗口已关闭'))
  owner.once('closed', onClosed)
  const signal = AbortSignal.any([controller.signal, engineHost.requestSignal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])
  try {
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()
    const url = `${snapshot.baseUrl}/api/v1/sessions/import`
    const options: Record<string, unknown> = {
      passphrase: input.passphrase,
      workspaceMode: input.workspaceMode,
      targetWorkspaceDir: input.targetWorkspaceDir,
      overwriteWorkspaceFiles: input.overwriteWorkspaceFiles,
      asCopy: input.asCopy,
      forceOverwriteRunning: input.forceOverwriteRunning,
      registeredProjectPaths: input.registeredProjectPaths
    }

    let response: Response
    if (snapshot.mode !== 'remote') {
      response = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath, ...options }),
        signal,
        redirect: 'error'
      })
    } else {
      const form = await buildRemoteBundleForm(filePath, options)
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: form,
        signal,
        redirect: 'error'
      })
    }
    return await parseEngineJson<SessionImportResult>(response, '导入会话失败')
  } catch (error) {
    throw wrapTransferError(error, signal, controller)
  } finally {
    owner.removeListener('closed', onClosed)
  }
}

export async function rollbackSessionImport(
  input: SessionImportRollbackInput
): Promise<SessionImportRollbackResult> {
  if (!input || typeof input !== 'object' || typeof input.txId !== 'string' || !TX_ID_RE.test(input.txId)) {
    throw new Error('回滚事务 ID 无效')
  }
  const snapshot = assertEngineReady(input.expectedEngine)
  const signal = AbortSignal.any([engineHost.requestSignal, AbortSignal.timeout(INSPECT_TIMEOUT_MS)])
  try {
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()
    const url = `${snapshot.baseUrl}/api/v1/sessions/import/${encodeURIComponent(input.txId)}/rollback`
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
      signal,
      redirect: 'error'
    })
    return await parseEngineJson<SessionImportRollbackResult>(response, '撤回会话导入失败')
  } catch (error) {
    throw wrapTransferError(error, signal)
  }
}
