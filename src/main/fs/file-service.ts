/**
 * 文件系统服务（主进程）
 *
 * IDE 的资源管理器与编辑器直接读写真实文件系统 —— 引擎的 workspace API
 * 只能操作它自己的沙箱目录，无法承载"打开任意文件夹"这个需求。
 *
 * 安全边界：工作区文件读写只允许访问「已打开的工作区根目录」内的路径。
 * 渲染进程虽然是我们自己的代码，但一旦出现 XSS 或依赖投毒，通用 fs 访问
 * 会变成任意文件写入。用根目录白名单把影响面收敛到用户显式打开的项目内。
 */
import { shell, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import fsp, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { createGitignoreMatcher, markGitignored } from './gitignore-matcher'
import { ATTACHMENTS_DIRECTORY } from '../../shared/attachments'
import { warmLocalImageThumbnail } from '../image-thumbnail'
import { hasBinaryFileSignature, hasOfficeFileSignature } from '../../shared/file-signature'
import type {
  CopyIntoWorkspaceInput,
  CopyIntoWorkspaceResult,
  FsEntry,
  FsFileContent,
  FsStat
} from '../../shared/ipc'

/** 文本文件读取上限：再大 Monaco 也会卡，提前截断并告知用户 */
const MAX_TEXT_BYTES = 4 * 1024 * 1024

/**
 * Windows 文件观察器、索引器或杀毒软件可能在原子替换的瞬间短暂持有目标文件。
 * 只对这些瞬时错误重试，保留 rename 的原子写入语义并让真正的权限错误继续上抛。
 */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

async function renameWithRetry(source: string, destination: string): Promise<void> {
  const attempts = 8
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsp.rename(source, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === attempts - 1) throw error
      await new Promise<void>((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

/** 快速打开的文件清单上限：超出按目录序截断（正常项目远达不到） */
const MAX_LIST_FILES = 20000

/** 快速打开跳过的目录（依赖与构建产物，列它们只会干扰搜索） */
const LIST_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'release',
  '.vite',
  'coverage'
])

/**
 * 递归列出工作区全部文件（相对路径，/ 分隔）。供 Ctrl+P 快速打开。
 * 上限截断而不是报错：万级文件的项目里用户靠文件名过滤，不需要全量。
 */
export async function listAllFiles(root: string): Promise<string[]> {
  const safeRoot = assertAllowed(root)
  const files: string[] = []

  const walk = async (relative: string): Promise<void> => {
    if (files.length >= MAX_LIST_FILES) return
    const directory = path.join(safeRoot, relative)
    const entries = await fsp.readdir(directory, { withFileTypes: true })
    // 与资源管理器共用 ignore 解析/缓存，不启动 git，也不过滤 .github 等有效点目录。
    const isGitignored = await createGitignoreMatcher(directory, safeRoot)
    for (const entry of entries) {
      if (files.length >= MAX_LIST_FILES) return
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      if (isGitignored(rel)) continue
      if (entry.isDirectory()) {
        if (!LIST_SKIP_DIRS.has(entry.name)) await walk(rel)
      } else if (entry.isFile()) {
        files.push(rel)
      }
    }
  }

  await walk('')
  return files
}

/** 判定二进制时采样的字节数 */
const BINARY_SAMPLE_BYTES = 8192

/**
 * 二进制预览上限。
 *
 * base64 会把整份文件读进内存并膨胀约 4/3，一个几百 MB 的视频足以让主进程
 * OOM。超限时明确拒绝预览（UI 会告知大小），而不是试图硬读。
 */
export const MAX_BINARY_BYTES = 32 * 1024 * 1024

/** 已授权的工作区根目录（规范化后，小写用于比较） */
const allowedRoots = new Set<string>()

/**
 * 同一批根目录的**真实大小写**路径。
 *
 * allowedRoots 为比较而小写化了，不能拿去拼路径（Linux 大小写敏感，Windows 上
 * 也会让显示与实际不符）。这里留一份原文，供「判断某个目录属于哪个工作区根」
 * 这类需要真实路径的场景使用。
 */
const allowedRootPaths = new Set<string>()

function canonicalExistingTarget(target: string): string {
  const resolved = path.resolve(target); let probe = resolved; const suffix: string[] = []
  while (!existsSync(probe)) { const parent = path.dirname(probe); if (parent === probe) return resolved; suffix.unshift(path.basename(probe)); probe = parent }
  return path.resolve(realpathSync(probe), ...suffix)
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function blockedSystemRoots(): string[] {
  if (process.platform === 'win32') {
    const drive = (process.env.SystemDrive || 'C:').replace(/\\+$/, '')
    const candidates = [
      process.env.SystemRoot || `${drive}\\Windows`,
      process.env.ProgramFiles || `${drive}\\Program Files`,
      process.env['ProgramFiles(x86)'] || `${drive}\\Program Files (x86)`,
      process.env.ProgramData || `${drive}\\ProgramData`
    ]
    return candidates.filter(Boolean).map(normalizeForCompare)
  }
  return ['/etc', '/usr', '/bin', '/sbin', '/System', '/Library'].map(normalizeForCompare)
}

/** Reject filesystem roots and core OS directories as writable workspace roots. */
export function assertSafeWorkspaceRoot(realPath: string): void {
  const normalized = normalizeForCompare(realPath)
  if (path.dirname(realPath) === realPath) {
    throw new Error('不能将磁盘或文件系统根目录授权为工作区')
  }
  for (const blocked of blockedSystemRoots()) {
    if (normalized === blocked) {
      throw new Error('不能将系统目录授权为工作区')
    }
    const rel = path.relative(blocked, normalized)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      throw new Error('不能将系统目录授权为工作区')
    }
  }
}

const SENSITIVE_EXTERNAL_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])

/** Block reading well-known OS/user credential stores through the external preview bridge. */
export function assertSafeExternalReadPath(realPath: string): void {
  const normalized = realPath.replace(/\\/g, '/')
  const lower = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  const segments = lower.split('/').filter(Boolean)
  if (segments.some(segment => SENSITIVE_EXTERNAL_SEGMENTS.has(segment))) {
    throw new Error('拒绝读取敏感凭据目录中的外部文件')
  }
  if (process.platform === 'win32') {
    if (
      lower.includes('/appdata/roaming/microsoft/protect/') ||
      lower.includes('/appdata/local/microsoft/credentials/') ||
      lower.includes('/appdata/roaming/microsoft/credentials/') ||
      lower.includes('/windows/system32/config/')
    ) {
      throw new Error('拒绝读取系统凭据存储中的外部文件')
    }
  } else if (
    lower === '/etc/shadow' ||
    lower === '/etc/gshadow' ||
    lower === '/etc/master.passwd'
  ) {
    throw new Error('拒绝读取系统凭据存储中的外部文件')
  }
}

/** 授权一个目录作为工作区根 */
export function allowRoot(root: string): void {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0') || !path.isAbsolute(root)) {
    throw new Error('工作区根目录路径无效')
  }
  const resolved = path.resolve(root)
  const real = realpathSync(resolved)
  if (!statSync(real).isDirectory()) {
    throw new Error('只能将目录授权为工作区根目录')
  }
  assertSafeWorkspaceRoot(real)
  allowedRoots.add(normalizeForCompare(real))
  allowedRootPaths.add(real)
}

export function getAllowedRoots(): string[] {
  return [...allowedRoots]
}

/**
 * 目录所属的工作区根（真实路径）；不在任何根下时返回 null。
 *
 * 取**最长**的一段前缀：嵌套工作区（把子目录也打开成一个根）时，.gitignore 的
 * 查找必须止于离目录最近的那个根，否则会读到外层项目、与本工作区无关的规则。
 */
function workspaceRootOf(dir: string): string | null {
  const resolved = path.resolve(dir)
  let best: string | null = null
  for (const root of allowedRootPaths) {
    if (resolved === root) return root
    const rel = path.relative(root, resolved)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    if (!best || root.length > best.length) best = root
  }
  return best
}

/** 校验路径位于任一已授权根目录内，否则抛错 */
export function assertAllowed(target: string): string {
  const resolved = path.resolve(target)
  const normalized = normalizeForCompare(canonicalExistingTarget(resolved))
  for (const root of allowedRoots) {
    if (normalized === root) return resolved
    const rel = path.relative(root, normalized)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return resolved
  }
  throw new Error('拒绝访问工作区之外的路径。请先通过「打开文件夹」授权该目录。')
}

/** 弹出系统目录选择框，选中后自动授权 */
export async function pickFolder(owner?: BrowserWindow | null): Promise<string | null> {
  // Keep the native picker owned by the renderer window that initiated it.
  // Without an owner Windows may place the dialog behind the Electron window
  // (especially after switching between Work/Code views), making the folder
  // button look as if it did nothing and preventing a workspace switch.
  const options: OpenDialogOptions = {
    title: '打开文件夹',
    properties: ['openDirectory', 'createDirectory']
  }
  const result = owner
    ? await dialog.showOpenDialog(owner, options)
    : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return null

  const picked = path.resolve(result.filePaths[0])
  allowRoot(picked)
  return picked
}

/** 读取目录（不递归，按需展开），目录在前、同类按名称排序 */
export async function readDirectory(dir: string): Promise<FsEntry[]> {
  const safeDir = assertAllowed(dir)

  const dirents = await fsp.readdir(safeDir, { withFileTypes: true })
  const entries: FsEntry[] = []

  for (const dirent of dirents) {
    const fullPath = path.join(safeDir, dirent.name)
    let isDirectory = dirent.isDirectory()
    let size = 0
    let mtimeMs = 0

    try {
      // 符号链接：用 stat 跟随，指向目录时按目录处理
      const stat = dirent.isSymbolicLink() ? await fsp.stat(fullPath) : await fsp.lstat(fullPath)
      isDirectory = stat.isDirectory()
      size = stat.size
      mtimeMs = stat.mtimeMs
    } catch {
      // 权限不足或链接失效：仍然列出，但元数据留空，避免整个目录读取失败
    }

    entries.push({ name: dirent.name, path: fullPath, isDirectory, size, mtimeMs })
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })

  // 标记被 .gitignore 忽略的项（资源管理器据此置灰）；不在工作区内时自动跳过
  const root = workspaceRootOf(safeDir)
  if (root) await markGitignored(entries, safeDir, root)

  return entries
}

/** 读取文件内容；二进制返回 base64，文本超限则截断 */
/**
 * Read a regular file for a user-visible preview.  This deliberately shares
 * the same byte/text limits as workspace reads so opening a large video or
 * generated log cannot pin the main process.  The caller is responsible for
 * applying its own path policy before entering this helper.
 */
async function readPrefix(handle: FileHandle, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return buffer.subarray(0, offset)
}

function bufferBytes(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

async function readFilePreview(handle: FileHandle, safePath: string, size: number): Promise<FsFileContent> {
  const sample = await readPrefix(handle, Math.min(BINARY_SAMPLE_BYTES, size))
  if (hasBinaryFileSignature(sample)) {
    if (size > MAX_BINARY_BYTES) return { path: safePath, content: '', isBinary: true, size, truncated: false, tooLarge: true }
    const buffer = await readPrefix(handle, size)
    const data = hasOfficeFileSignature(sample, safePath) ? { bytes: bufferBytes(buffer) } : { base64: buffer.toString('base64') }
    return { path: safePath, content: '', ...data, isBinary: true, size, truncated: false }
  }
  const buffer = await readPrefix(handle, Math.min(MAX_TEXT_BYTES, size))
  const text = buffer.toString('utf8')
  const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return { path: safePath, content, isBinary: false, size, truncated: size > MAX_TEXT_BYTES }
}

async function readFileContents(safePath: string): Promise<FsFileContent> {
  const handle = await fsp.open(safePath, 'r')
  try {
    return await readFilePreview(handle, safePath, (await handle.stat()).size)
  } finally {
    await handle.close()
  }
}

export async function readFile(filePath: string): Promise<FsFileContent> {
  return readFileContents(assertAllowed(filePath))
}

/** The Work receipt recovery flow uses this read-only bridge without registering a root. */
export async function readExternalFile(filePath: string): Promise<FsFileContent> {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    throw new Error('外部文件路径无效')
  }
  const candidate = path.resolve(filePath)
  const canonical = canonicalExistingTarget(candidate)
  assertSafeExternalReadPath(canonical)
  const stat = await fsp.stat(canonical)
  if (!stat.isFile()) throw new Error('只能打开文件，不能预览文件夹')
  return readFileContents(canonical)
}

/** 写入工作区外的本机文件（仅本地引擎允许，且阻断敏感凭据目录） */
export async function writeExternalFile(filePath: string, content: string): Promise<FsStat> {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    throw new Error('文件路径无效')
  }
  const candidate = path.resolve(filePath)
  assertSafeExternalReadPath(candidate)
  const canonical = canonicalExistingTarget(candidate)
  assertSafeExternalReadPath(canonical)
  const existing = await fsp.lstat(canonical).catch(() => null)
  if (existing && !existing.isFile()) {
    throw new Error('只能编辑普通文件，不能覆盖文件夹')
  }
  await fsp.mkdir(path.dirname(canonical), { recursive: true })
  const temporary = `${canonical}.aether-write-${randomUUID()}.tmp`
  try {
    await fsp.writeFile(temporary, content, 'utf-8')
    await renameWithRetry(temporary, canonical)
  } finally {
    try { await fsp.rm(temporary, { force: true }) } catch { /* best effort cleanup */ }
  }
  const st = await fsp.stat(canonical)
  return { path: canonical, isDirectory: false, size: st.size, mtimeMs: st.mtimeMs }
}

interface PickedLocalFile {
  path: string
  canonical: string
  dev: bigint
  ino: bigint
}

export async function pickFile(owner: BrowserWindow, defaultPath?: string): Promise<PickedLocalFile | null> {
  let hintPath: string | undefined
  if (typeof defaultPath === 'string' && defaultPath.trim() && !defaultPath.includes('\0') && path.isAbsolute(defaultPath)) {
    const candidate = path.resolve(defaultPath)
    try {
      assertSafeExternalReadPath(candidate)
      const target = await fsp.stat(candidate).catch(() => null)
      if (target) hintPath = candidate
      else {
        const parent = path.dirname(candidate)
        const parentStat = await fsp.stat(parent).catch(() => null)
        if (parentStat?.isDirectory()) hintPath = parent
      }
    } catch { /* ignore invalid or sensitive defaultPath hint */ }
  }
  const result = await dialog.showOpenDialog(owner, { title: '打开文件', defaultPath: hintPath, properties: ['openFile'] })
  if (result.canceled || result.filePaths.length === 0) return null
  const picked = path.resolve(result.filePaths[0])
  const canonical = await fsp.realpath(picked)
  const info = await fsp.lstat(canonical, { bigint: true })
  if (!info.isFile()) throw new Error('只能打开普通文件，不能预览文件夹')
  return { path: picked, canonical, dev: info.dev, ino: info.ino }
}

export async function readPickedFile(file: PickedLocalFile, purpose: 'preview' | 'attachment'): Promise<FsFileContent | ArrayBuffer> {
  const assertSameFile = (info: { isFile(): boolean; dev: bigint; ino: bigint }): void => {
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino) throw new Error('文件已被替换，请重新打开')
  }
  const assertSamePath = async (): Promise<void> => {
    if (await fsp.realpath(file.path) !== file.canonical) throw new Error('文件路径已变化，请重新打开')
    assertSameFile(await fsp.lstat(file.canonical, { bigint: true }))
  }
  await assertSamePath()
  const handle = await fsp.open(file.canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = await handle.stat({ bigint: true })
    assertSameFile(before)
    if (purpose === 'attachment' && before.size > BigInt(20 * 1024 * 1024)) throw new Error('文件超过 20 MB，请缩小文件后重试')
    const size = Number(before.size)
    const result = purpose === 'attachment'
      ? bufferBytes(await readPrefix(handle, size))
      : await readFilePreview(handle, file.path, size)
    const after = await handle.stat({ bigint: true })
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('读取期间文件发生了变化，请刷新后重试')
    }
    await assertSamePath()
    return result
  } finally {
    await handle.close()
  }
}

export function assertLocalExplorerPath(target: unknown): string {
  if (typeof target !== 'string' || target.includes('\0') || !path.isAbsolute(target)) {
    throw new Error('请选择有效的本机文件或文件夹')
  }
  const resolved = path.resolve(target)
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(target)) {
    // Keep the existing workspace scope for UNC shares; never pass drive-relative or device paths to the shell.
    if (!/^[\\/]{2}[^\\/.?][^\\/]*[\\/][^\\/]+/.test(target)) {
      throw new Error('请选择有效的本机文件或文件夹')
    }
    assertAllowed(resolved)
  }
  return resolved
}

export async function resolveRevealTarget(target: unknown): Promise<string> {
  const resolved = assertLocalExplorerPath(target)
  const info = await fsp.lstat(resolved).catch(error => {
    throw new Error('文件或文件夹不存在或已不可访问', { cause: error })
  })
  if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) throw new Error('只能定位文件或文件夹')
  return resolved
}

export async function resolveSystemOpenTarget(target: unknown): Promise<string> {
  const resolved = assertLocalExplorerPath(target)
  const info = await fsp.lstat(resolved).catch(error => {
    throw new Error('本机未找到该文件，无法在系统中打开', { cause: error })
  })
  if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) {
    throw new Error('只能打开普通文件或文件夹')
  }
  const canonical = canonicalExistingTarget(resolved)
  assertSafeExternalReadPath(canonical)
  return canonical
}

/** 写入文本内容，自动创建父目录 */
export async function writeFile(filePath: string, content: string): Promise<FsStat> {
  const safePath = assertAllowed(filePath)
  await fsp.mkdir(path.dirname(safePath), { recursive: true })
  // Write beside the destination and replace it only after the complete
  // payload is on disk. A direct writeFile truncates first, so readers such as
  // the editor's file watcher can briefly observe an empty/partial file and
  // reload that transient state while a save is in progress.
  const temporary = `${safePath}.aether-write-${randomUUID()}.tmp`
  try {
    await fsp.writeFile(temporary, content, 'utf-8')
    await renameWithRetry(temporary, safePath)
  } finally {
    // A failed rename must not leave an unbounded set of hidden temp files.
    try { await fsp.rm(temporary, { force: true }) } catch { /* best effort cleanup */ }
  }
  return statPath(safePath)
}

/** 文件名里不能出现的字符（Windows 限制 + 路径穿越） */
function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
  return base || 'file'
}

/**
 * 把本地文件的字节流落盘到工作区，返回相对根目录的路径。
 *
 * 为什么需要它：聊天里的 File 对象拿不到真实磁盘路径（浏览器安全模型），
 * 只能把字节流传到主进程。落盘后交给引擎的 /workspace/upload 读取 ——
 * 引擎的路径白名单只认它自己的沙箱/工作区，所以必须有一份在工作区内。
 *
 * 重名时自动加序号，避免覆盖用户已有附件。
 */
export async function copyIntoWorkspace(
  input: CopyIntoWorkspaceInput
): Promise<CopyIntoWorkspaceResult> {
  const safeRoot = assertAllowed(input.root)
  const dir = assertAllowed(path.join(safeRoot, ATTACHMENTS_DIRECTORY))
  await fsp.mkdir(dir, { recursive: true })

  const safeName = sanitizeFileName(input.fileName)
  const ext = path.extname(safeName)
  const stem = path.basename(safeName, ext)
  const buffer = Buffer.from(input.data)
  const digest = createHash('sha256').update(buffer).digest('hex')

  // 内容去重：同名/序号副本若大小与 SHA-256 完全一致，直接复用已有原件，避免浪费磁盘空间。
  let target = path.join(dir, safeName)
  for (let i = 1; existsSync(target); i += 1) {
    try {
      const existingStat = await fsp.stat(target)
      if (existingStat.isFile() && existingStat.size === buffer.length) {
        const existingBytes = await fsp.readFile(target)
        if (createHash('sha256').update(existingBytes).digest('hex') === digest) {
          return {
            path: target,
            relativePath: path.relative(safeRoot, target).split(path.sep).join('/'),
            size: buffer.length
          }
        }
      }
    } catch {
      // 文件不可读或刚被移走时继续顺延序号，保证本次写入可用。
    }
    target = path.join(dir, `${stem}-${i}${ext}`)
  }

  await fsp.writeFile(target, buffer)
  await warmLocalImageThumbnail(target, buffer)

  return {
    path: target,
    relativePath: path.relative(safeRoot, target).split(path.sep).join('/'),
    size: buffer.length
  }
}

export async function createFile(filePath: string): Promise<void> {
  const safePath = assertAllowed(filePath)
  if (existsSync(safePath)) throw new Error('同名文件已存在')
  await fsp.mkdir(path.dirname(safePath), { recursive: true })
  await fsp.writeFile(safePath, '', 'utf-8')
}

export async function createFolder(folderPath: string): Promise<void> {
  const safePath = assertAllowed(folderPath)
  if (existsSync(safePath)) throw new Error('同名文件夹已存在')
  await fsp.mkdir(safePath, { recursive: true })
}

/** 重命名 / 移动 */
export async function renamePath(srcPath: string, destPath: string): Promise<void> {
  const safeSrc = assertAllowed(srcPath)
  const safeDest = assertAllowed(destPath)
  if (existsSync(safeDest)) throw new Error('目标已存在')
  await fsp.mkdir(path.dirname(safeDest), { recursive: true })
  await fsp.rename(safeSrc, safeDest)
}

/**
 * 复制文件或目录到新位置。
 *
 * 用 `fsp.cp` 的 recursive 而不是自己写递归遍历：Node 已内置处理
 * 目录树、符号链接与权限位，手写版本在这些边界上更容易出错。
 * 与 renamePath 一致地拒绝覆盖已存在目标 —— 用户更可能想要"改名保留两份"
 * 而不是"悄悄覆盖掉一份"，覆盖造成的损失不可逆。
 */
export async function copyPath(srcPath: string, destPath: string): Promise<void> {
  const safeSrc = assertAllowed(srcPath)
  const safeDest = assertAllowed(destPath)
  if (existsSync(safeDest)) throw new Error('目标已存在')
  await fsp.mkdir(path.dirname(safeDest), { recursive: true })
  await fsp.cp(safeSrc, safeDest, { recursive: true })
}

/**
 * 移入系统回收站。
 *
 * 刻意不做"失败就永久删除"的降级：那会让用户以为文件可恢复。
 * 回收站不可用时直接报错，由用户决定下一步。
 */
export async function trashPath(targetPath: string): Promise<void> {
  const safePath = assertAllowed(targetPath)
  await shell.trashItem(safePath)
}

export async function statPath(targetPath: string): Promise<FsStat> {
  const safePath = assertAllowed(targetPath)
  const stat = await fsp.stat(safePath)
  return {
    path: safePath,
    isDirectory: stat.isDirectory(),
    size: stat.size,
    mtimeMs: stat.mtimeMs
  }
}
