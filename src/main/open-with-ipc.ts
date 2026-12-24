import { ipcMain, shell } from 'electron'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { IPC, OPEN_WITH_APP_IDS, type OpenWithAppId, type OpenWithOptions } from '../shared/ipc'
import { assertTrustedRenderer } from './ipc-security'
import { assertAllowed, assertLocalExplorerPath } from './fs/file-service'
import { getSettings } from './settings-store'
import { engineHost } from './engine/host'
import { detectOpenWithApplications, launchOpenWithApplication } from './open-with'

const applicationIds = new Set<OpenWithAppId>(OPEN_WITH_APP_IDS)

function assertLocalEngine(): void {
  if (getSettings().engineMode === 'remote' || engineHost.getSnapshot().mode === 'remote') {
    throw new Error('远程工作区不能使用本机的打开方式')
  }
}

function parseOpenWithOptions(raw: unknown): OpenWithOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const line = typeof record.line === 'number' && Number.isInteger(record.line) && record.line > 0 ? record.line : undefined
  const column = typeof record.column === 'number' && Number.isInteger(record.column) && record.column > 0 ? record.column : undefined
  return line ? { line, ...(column ? { column } : {}) } : undefined
}

async function resolveExistingOrFallbackParent(
  targetPath: string,
  explorer: boolean
): Promise<{ path: string; checkedPath: string; targetKind: 'directory' | 'file'; fellBack: boolean }> {
  const validate = (candidate: string): string => (explorer ? assertLocalExplorerPath(candidate) : assertAllowed(candidate))
  const inspect = async (candidate: string): Promise<{ checkedPath: string; targetKind: 'directory' | 'file' }> => {
    const checkedPath = explorer ? assertLocalExplorerPath(await realpath(candidate)) : candidate
    const info = await stat(checkedPath)
    const targetKind = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined
    if (!targetKind) throw new Error('文件或工作区目录不存在或已不可访问')
    return { checkedPath, targetKind }
  }
  try {
    const direct = await inspect(targetPath)
    return { path: targetPath, checkedPath: direct.checkedPath, targetKind: direct.targetKind, fellBack: false }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT') throw new Error('文件或工作区目录不存在或已不可访问', { cause: error })
    // File was deleted or moved: safely walk up to the nearest existing allowed parent directory.
    let cursor = path.dirname(targetPath)
    for (let depth = 0; depth < 8; depth += 1) {
      if (!cursor || cursor === path.dirname(cursor)) break
      let validated: string
      try {
        validated = validate(cursor)
      } catch {
        break
      }
      try {
        const fallback = await inspect(validated)
        if (fallback.targetKind === 'directory') {
          return { path: validated, checkedPath: fallback.checkedPath, targetKind: 'directory', fellBack: true }
        }
      } catch {
        /* Keep climbing until an existing allowed parent directory is found. */
      }
      cursor = path.dirname(cursor)
    }
    throw new Error('文件或工作区目录不存在或已不可访问', { cause: error })
  }
}

export function registerOpenWithIpc(): void {
  ipcMain.handle(IPC.invoke.systemGetOpenWithApps, async event => {
    assertTrustedRenderer(event, '读取打开方式')
    return (await detectOpenWithApplications()).map(item => item.app)
  })
  ipcMain.handle(IPC.invoke.systemOpenWith, async (event, target: unknown, application: unknown, rawOptions?: unknown) => {
    assertTrustedRenderer(event, '在外部应用中打开')
    assertLocalEngine()
    if (typeof application !== 'string' || !applicationIds.has(application as OpenWithAppId)) throw new Error('不支持此打开方式')
    if (typeof target !== 'string' || !target || target.includes('\0') || !path.isAbsolute(target)) throw new Error('请选择有效的本地文件或工作区目录')
    const options = parseOpenWithOptions(rawOptions)
    const explorer = application === 'file-explorer'
    const targetPath = explorer ? assertLocalExplorerPath(target) : assertAllowed(target)
    const resolved = await resolveExistingOrFallbackParent(targetPath, explorer)
    if (explorer) {
      assertLocalEngine()
      assertTrustedRenderer(event, '在外部应用中打开')
      assertLocalExplorerPath(resolved.checkedPath)
      if (resolved.targetKind === 'file') { shell.showItemInFolder(resolved.path); return }
      const error = await shell.openPath(resolved.checkedPath)
      if (error) throw new Error(`无法打开项目目录：${error}`)
      return
    }
    const installation = (await detectOpenWithApplications()).find(item => item.app.id === application)
    if (!installation?.app.available) throw new Error(installation?.app.unavailableReason ?? '此应用已不可用，请重新打开菜单')
    // Detection may yield to a source switch; recheck before starting any local process.
    assertLocalEngine()
    assertTrustedRenderer(event, '在外部应用中打开')
    assertAllowed(resolved.path)
    await launchOpenWithApplication(installation, resolved.path, resolved.targetKind, resolved.fellBack ? undefined : options)
  })
}
