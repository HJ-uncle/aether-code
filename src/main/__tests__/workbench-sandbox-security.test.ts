/** Security contracts for W1-3: main BrowserWindow sandbox, sandbox-compatible preload,
 * uniform main-frame IPC gating, and hardened filesystem workspace/external boundaries. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  isTrustedPreloadDocument,
  parseWorkbenchPreloadArgs,
  WORKBENCH_DEV_INSTANCE_ARG,
  WORKBENCH_ENTRY_ARG_PREFIX
} from '../../shared/workbench-url'

const registeredHandlers = new Map<string, (...args: unknown[]) => unknown>()
let mockOwnerWindow: { isDestroyed: () => boolean; webContents: unknown } | null = null

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir()
  },
  BrowserWindow: {
    fromWebContents: () => mockOwnerWindow
  },
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      registeredHandlers.set(channel, listener)
    }
  },
  dialog: { showOpenDialog: vi.fn() },
  shell: { trashItem: vi.fn(), showItemInFolder: vi.fn() }
}))

import { assertTrustedRenderer, handleTrusted, workbenchEntryUrl } from '../ipc-security'
import {
  allowRoot,
  assertSafeExternalReadPath,
  assertSafeWorkspaceRoot,
  readExternalFile,
  resolveSystemOpenTarget,
  writeExternalFile
} from '../fs/file-service'

const repoRoot = resolve(__dirname, '../../..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  registeredHandlers.clear()
  mockOwnerWindow = null
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('preload sandbox argument contract', () => {
  test('parses trusted entry URL and dev instance flag from additionalArguments', () => {
    const entry = 'file:///C:/app/out/renderer/index.html'
    const parsed = parseWorkbenchPreloadArgs([
      '--type=renderer',
      `${WORKBENCH_ENTRY_ARG_PREFIX}${entry}`,
      WORKBENCH_DEV_INSTANCE_ARG
    ])
    expect(parsed).toEqual({ entryUrl: entry, isDevInstance: true })
    expect(isTrustedPreloadDocument(true, `${entry}?session=1#panel`, parsed)).toBe(true)
    expect(isTrustedPreloadDocument(false, entry, parsed)).toBe(false)
    expect(isTrustedPreloadDocument(true, 'file:///C:/app/out/renderer/other.html', parsed)).toBe(false)
    expect(isTrustedPreloadDocument(true, 'https://evil.example/index.html', parsed)).toBe(false)
  })

  test('fails closed when workbench entry argument is missing', () => {
    const parsed = parseWorkbenchPreloadArgs(['--type=renderer'])
    expect(parsed).toEqual({ entryUrl: null, isDevInstance: false })
    expect(isTrustedPreloadDocument(true, 'file:///C:/app/out/renderer/index.html', parsed)).toBe(false)
  })
})

describe('main window sandbox & preload static guard', () => {
  test('main BrowserWindow enables sandbox, contextIsolation, and disables nodeIntegration', () => {
    const mainSource = readFileSync(join(repoRoot, 'src/main/index.ts'), 'utf8')
    expect(mainSource).toContain('sandbox: true')
    expect(mainSource).toContain('contextIsolation: true')
    expect(mainSource).toContain('nodeIntegration: false')
    expect(mainSource).toContain('additionalArguments: workbenchPreloadArguments()')
    expect(mainSource).not.toContain('sandbox: false')
  })

  test('preload source contains no Node builtin imports, __dirname, or process.env reads', () => {
    const preloadSource = readFileSync(join(repoRoot, 'src/preload/index.ts'), 'utf8')
    const preloadCode = preloadSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    expect(preloadCode).not.toMatch(/from\s+['"]node:/)
    expect(preloadCode).not.toMatch(/require\(\s*['"]node:/)
    expect(preloadCode).not.toContain('__dirname')
    expect(preloadCode).not.toContain('__filename')
    expect(preloadCode).not.toContain('process.env')
  })

  test('built preload bundle only requires electron when out/preload/index.js is present', () => {
    const bundlePath = join(repoRoot, 'out/preload/index.js')
    if (!existsSync(bundlePath)) return
    const bundle = readFileSync(bundlePath, 'utf8')
    const requires = [...bundle.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)].map(match => match[2])
    expect(requires.length).toBeGreaterThan(0)
    expect(requires.every(mod => mod === 'electron')).toBe(true)
    expect(bundle).not.toMatch(/node:(path|url|fs|crypto|os|child_process)/)
  })
})

describe('main-process IPC trust enforcement', () => {
  test('handleTrusted blocks untrusted frames and invokes handler for trusted main frame', () => {
    const spy = vi.fn((_event, value: string) => `ok:${value}`)
    handleTrusted('test:channel', '测试操作', spy)
    const handler = registeredHandlers.get('test:channel')
    expect(handler).toBeTypeOf('function')

    const trustedUrl = workbenchEntryUrl()
    const mainFrame = { url: trustedUrl }
    const subFrame = { url: 'aether-inline-preview://doc/1' }
    const sender = { isDestroyed: () => false, mainFrame }
    mockOwnerWindow = { isDestroyed: () => false, webContents: sender }

    expect(handler!({ sender, senderFrame: mainFrame }, 'hello')).toBe('ok:hello')
    expect(spy).toHaveBeenCalledTimes(1)

    expect(() => handler!({ sender, senderFrame: subFrame }, 'bad')).toThrow('测试操作只能由 Aether 工作台主窗口发起')
    expect(() => handler!({ sender, senderFrame: { url: 'https://untrusted.example' } }, 'bad')).toThrow('测试操作只能由 Aether 工作台主窗口发起')
    mockOwnerWindow = { isDestroyed: () => true, webContents: sender }
    expect(() => assertTrustedRenderer({ sender, senderFrame: mainFrame } as never, '测试操作')).toThrow('测试操作只能由 Aether 工作台主窗口发起')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  test('every src/main module registering ipcMain.handle imports and uses assertTrustedRenderer or handleTrusted', () => {
    const mainDir = join(repoRoot, 'src/main')
    const tsFiles: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__' || entry.name === 'assets') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) tsFiles.push(full)
      }
    }
    walk(mainDir)

    const offenders: string[] = []
    for (const file of tsFiles) {
      const content = readFileSync(file, 'utf8')
      if (!/\bipcMain\.handle\s*\(/.test(content)) continue
      const guardsCalls = content.includes('assertTrustedRenderer') || content.includes('handleTrusted')
      if (!guardsCalls) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})

describe('filesystem workspace & external read hardening', () => {
  test('allowRoot accepts a real project directory and rejects drive roots, files, and OS system directories', () => {
    const projectDir = makeTempDir('aether-safe-root-')
    expect(() => allowRoot(projectDir)).not.toThrow()

    const filePath = join(projectDir, 'note.txt')
    writeFileSync(filePath, 'hello', 'utf8')
    expect(() => allowRoot(filePath)).toThrow('只能将目录授权为工作区根目录')
    expect(() => allowRoot('relative/path')).toThrow('工作区根目录路径无效')
    expect(() => allowRoot(`${projectDir}\0bad`)).toThrow('工作区根目录路径无效')

    const fsRoot = parse(projectDir).root
    expect(() => assertSafeWorkspaceRoot(fsRoot)).toThrow('不能将磁盘或文件系统根目录授权为工作区')

    if (process.platform === 'win32') {
      const winDir = process.env.SystemRoot || 'C:\\Windows'
      expect(() => assertSafeWorkspaceRoot(winDir)).toThrow('不能将系统目录授权为工作区')
      expect(() => assertSafeWorkspaceRoot(join(winDir, 'System32'))).toThrow('不能将系统目录授权为工作区')
    } else {
      expect(() => assertSafeWorkspaceRoot('/etc')).toThrow('不能将系统目录授权为工作区')
    }
  })

  test('readExternalFile allows ordinary files and blocks sensitive credential directories', async () => {
    const dir = makeTempDir('aether-ext-read-')
    const normalFile = join(dir, 'report.md')
    writeFileSync(normalFile, '# ok', 'utf8')
    const content = await readExternalFile(normalFile)
    expect(content.content).toBe('# ok')

    const sshDir = join(dir, '.ssh')
    mkdirSync(sshDir)
    const fakeKey = join(sshDir, 'id_rsa')
    writeFileSync(fakeKey, 'secret', 'utf8')
    await expect(readExternalFile(fakeKey)).rejects.toThrow('拒绝读取敏感凭据目录中的外部文件')

    expect(() => assertSafeExternalReadPath(join(dir, '.aws', 'credentials'))).toThrow('拒绝读取敏感凭据目录中的外部文件')
    expect(() => assertSafeExternalReadPath(join(dir, '.gnupg', 'secring.gpg'))).toThrow('拒绝读取敏感凭据目录中的外部文件')
    if (process.platform === 'win32') {
      expect(() => assertSafeExternalReadPath('C:\\Users\\demo\\AppData\\Roaming\\Microsoft\\Protect\\S-1-5-21\\key'))
        .toThrow('拒绝读取系统凭据存储中的外部文件')
    }
  })

  test('writeExternalFile edits ordinary files outside workspace and blocks sensitive credential directories', async () => {
    const dir = makeTempDir('aether-ext-write-')
    const normalFile = join(dir, 'outside.json')
    writeFileSync(normalFile, '{"ok":false}', 'utf8')
    const stat = await writeExternalFile(normalFile, '{"ok":true}')
    expect(stat.isDirectory).toBe(false)
    expect(readFileSync(normalFile, 'utf8')).toBe('{"ok":true}')

    const sshDir = join(dir, '.ssh')
    mkdirSync(sshDir)
    const fakeKey = join(sshDir, 'id_rsa')
    writeFileSync(fakeKey, 'secret', 'utf8')
    await expect(writeExternalFile(fakeKey, 'tampered')).rejects.toThrow('拒绝读取敏感凭据目录中的外部文件')
    expect(readFileSync(fakeKey, 'utf8')).toBe('secret')

    const subDir = join(dir, 'folder')
    mkdirSync(subDir)
    await expect(writeExternalFile(subDir, 'oops')).rejects.toThrow('只能编辑普通文件，不能覆盖文件夹')
  })

  test('resolveSystemOpenTarget resolves local files, rejects missing files and sensitive directories', async () => {
    const dir = makeTempDir('aether-sys-open-')
    const normalFile = join(dir, 'notes.txt')
    writeFileSync(normalFile, 'hello', 'utf8')
    expect(await resolveSystemOpenTarget(normalFile)).toBeTruthy()

    await expect(resolveSystemOpenTarget(join(dir, 'missing.txt'))).rejects.toThrow('本机未找到该文件，无法在系统中打开')

    const sshDir = join(dir, '.ssh')
    mkdirSync(sshDir)
    const fakeKey = join(sshDir, 'id_rsa')
    writeFileSync(fakeKey, 'secret', 'utf8')
    await expect(resolveSystemOpenTarget(fakeKey)).rejects.toThrow('拒绝读取敏感凭据目录中的外部文件')
  })
})
