import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = {
  snapshot: {
    mode: 'embedded' as 'embedded' | 'remote',
    phase: 'ready' as const,
    baseUrl: 'http://127.0.0.1:41999',
    instanceId: 'inst-local-1',
    accountId: undefined as string | undefined
  },
  requestSignal: new AbortController().signal,
  saveDialogResult: { canceled: false, filePath: '' },
  openDialogResult: { canceled: false, filePaths: [] as string[] }
}

vi.mock('electron', () => ({
  dialog: {
    showSaveDialog: vi.fn(async () => mockState.saveDialogResult),
    showOpenDialog: vi.fn(async () => mockState.openDialogResult)
  }
}))

vi.mock('../engine/host', () => ({
  engineHost: {
    getSnapshot: () => mockState.snapshot,
    get requestSignal() {
      return mockState.requestSignal
    },
    prepareRequestHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' }))
  }
}))

import {
  authorizeDroppedSessionBundle,
  estimateSessionExport,
  exportSessionBundle,
  importSessionBundle,
  inspectSessionBundle,
  pickSessionImportBundle,
  rollbackSessionImport
} from '../engine/session-portability'

function createFakeWindow(id: number) {
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    id,
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false }
  }) as unknown as Electron.BrowserWindow & EventEmitter
}

describe('main session-portability bridge', () => {
  let tmpDir: string
  let originalFetch: typeof globalThis.fetch

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-code-portability-'))
    originalFetch = globalThis.fetch
    mockState.snapshot = {
      mode: 'embedded',
      phase: 'ready',
      baseUrl: 'http://127.0.0.1:41999',
      instanceId: 'inst-local-1',
      accountId: undefined
    }
    mockState.requestSignal = new AbortController().signal
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    fs.rmSync(tmpDir, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  it('rejects non-.aether-session dropped files and blocks unauthorized inspect paths', async () => {
    const win = createFakeWindow(101)
    const badFile = path.join(tmpDir, 'notes.txt')
    fs.writeFileSync(badFile, 'hello')

    await expect(authorizeDroppedSessionBundle(badFile, win)).rejects.toThrow('.aether-session')

    const validBundle = path.join(tmpDir, 'demo.aether-session')
    fs.writeFileSync(validBundle, 'PK-stub')

    // Not yet authorized -> inspect must refuse
    await expect(inspectSessionBundle({
      expectedEngine: { mode: 'embedded', baseUrl: mockState.snapshot.baseUrl, instanceId: 'inst-local-1' },
      filePath: validBundle
    }, win)).rejects.toThrow('未授权')

    // Authorize via drop -> succeeds, then clears on window close
    const picked = await authorizeDroppedSessionBundle(validBundle, win)
    expect(picked.canceled).toBe(false)
    expect(picked.filePath).toBe(path.resolve(validBundle))

    win.emit('closed')
    await expect(inspectSessionBundle({
      expectedEngine: { mode: 'embedded', baseUrl: mockState.snapshot.baseUrl, instanceId: 'inst-local-1' },
      filePath: validBundle
    }, win)).rejects.toThrow('未授权')
  })

  it('uses zero-copy outputPath/filePath JSON transport in embedded mode', async () => {
    const win = createFakeWindow(102)
    const outFile = path.join(tmpDir, 'exported-session.aether-session')
    mockState.saveDialogResult = { canceled: false, filePath: outFile }

    const calls: Array<{ url: string; method?: string; body?: unknown; contentType?: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, method: init?.method, body: init?.body, contentType: headers.get('content-type') })
      if (url.includes('/export/estimate')) {
        return new Response(JSON.stringify({
          code: 200,
          data: {
            sessionId: 'sess-1',
            contextBytes: 1200,
            messageCount: 6,
            subagentCount: 1,
            artifactCount: 0,
            mediaCount: 0,
            scratchBytes: 0,
            scratchFileCount: 0,
            workspaceKind: 'project',
            workspacePath: '/repo',
            workspaceBytes: 4096,
            workspaceFileCount: 3,
            estimatedBundleBytes: 2048,
            warnings: []
          }
        }), { status: 200 })
      }
      if (url.endsWith('/export')) {
        return new Response(JSON.stringify({
          code: 200,
          data: { filePath: outFile, sizeBytes: 1024, sha256: 'abc123', warnings: [] }
        }), { status: 200 })
      }
      if (url.endsWith('/import/inspect')) {
        return new Response(JSON.stringify({
          code: 200,
          data: {
            schemaVersion: 1,
            bundleId: 'b1',
            exportedAt: new Date().toISOString(),
            encrypted: false,
            source: { nodeId: 'n1', machineFingerprint: 'fp1', platform: 'win32', arch: 'x64', engineVersion: '2.2.5' },
            session: { sessionId: 'sess-1', messageCount: 6, subagentCount: 1, artifactCount: 0, mediaCount: 0 },
            existingSession: { exists: false, isRunning: false },
            workspace: { kind: 'project', included: false, fileCount: 0, totalBytes: 0 },
            workspacePlan: { kind: 'local-direct-ref', reason: '本机直引', targetPath: '/repo', willOverwriteFiles: false, fileCount: 0, totalBytes: 0 },
            warnings: []
          }
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: 200,
        data: { txId: 'tx-1', sessionId: 'sess-1', restoredPreviousSession: true, restoredWorkspaceFiles: 0 }
      }), { status: 200 })
    }) as unknown as typeof fetch

    const expectedEngine = { mode: 'embedded' as const, baseUrl: mockState.snapshot.baseUrl, instanceId: 'inst-local-1' }

    const estimate = await estimateSessionExport({ expectedEngine, sessionId: 'sess-1', includeWorkspace: true })
    expect(estimate.messageCount).toBe(6)

    const exported = await exportSessionBundle({ expectedEngine, sessionId: 'sess-1', suggestedTitle: 'My Session' }, win)
    expect(exported.exported).toBe(true)
    expect(exported.filePath).toBe(outFile)
    const exportBody = JSON.parse(String(calls[1].body))
    expect(exportBody.outputPath).toBe(outFile)

    // Pick + inspect zero-copy filePath
    fs.writeFileSync(outFile, 'PK-stub')
    mockState.openDialogResult = { canceled: false, filePaths: [outFile] }
    const picked = await pickSessionImportBundle(win)
    expect(picked.canceled).toBe(false)

    const inspected = await inspectSessionBundle({ expectedEngine, filePath: picked.filePath! }, win)
    expect(inspected.workspacePlan.kind).toBe('local-direct-ref')
    expect(calls[2].contentType).toBe('application/json')
    expect(JSON.parse(String(calls[2].body)).filePath).toBe(path.resolve(outFile))

    const rb = await rollbackSessionImport({ expectedEngine, txId: 'tx-1' })
    expect(rb.restoredPreviousSession).toBe(true)
  })

  it('streams binary export to disk and uploads multipart FormData in remote mode', async () => {
    const win = createFakeWindow(103)
    mockState.snapshot = {
      mode: 'remote',
      phase: 'ready',
      baseUrl: 'https://engine.example.com',
      instanceId: 'inst-remote-1',
      accountId: 'acc-1'
    }
    const expectedEngine = {
      mode: 'remote' as const,
      baseUrl: 'https://engine.example.com',
      instanceId: 'inst-remote-1',
      accountId: 'acc-1'
    }
    const dest = path.join(tmpDir, 'remote-export.aether-session')
    mockState.saveDialogResult = { canceled: false, filePath: dest }

    let capturedForm: FormData | null = null
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/export')) {
        const bytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3])
        return new Response(bytes, {
          status: 200,
          headers: { 'x-aether-bundle-sha256': 'remote-sha' }
        })
      }
      if (url.endsWith('/import')) {
        capturedForm = init?.body as FormData
        return new Response(JSON.stringify({
          code: 200,
          data: {
            txId: 'tx-remote',
            sessionId: 'sess-remote',
            originalSessionId: 'sess-remote',
            overwroteExisting: true,
            workspacePlan: { kind: 'materialize', reason: '跨机释放', targetPath: '/srv/ws', willOverwriteFiles: true, fileCount: 2, totalBytes: 200 },
            workspacePath: '/srv/ws',
            restoredMessages: 4,
            restoredSubagents: 0,
            restoredArtifacts: 0,
            restoredWorkspaceFiles: 2,
            backupAvailable: true,
            warnings: []
          }
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const exported = await exportSessionBundle({ expectedEngine, sessionId: 'sess-remote' }, win)
    expect(exported.exported).toBe(true)
    expect(exported.sha256).toBe('remote-sha')
    expect(fs.readFileSync(dest)).toEqual(Buffer.from([80, 75, 3, 4, 1, 2, 3]))

    await authorizeDroppedSessionBundle(dest, win)
    const imported = await importSessionBundle({
      expectedEngine,
      filePath: dest,
      workspaceMode: 'materialize',
      asCopy: false
    }, win)
    expect(imported.txId).toBe('tx-remote')
    expect(capturedForm).toBeInstanceOf(FormData)
    expect(capturedForm!.get('workspaceMode')).toBe('materialize')
    expect(capturedForm!.get('file')).toBeTruthy()
  })
})
