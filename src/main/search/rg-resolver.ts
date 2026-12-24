import { execFile, spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, win32 } from 'node:path'
import { absoluteWindowsPathEntries } from '../git/windows-git'
import { resolveBundledRipgrepPath } from '../local-toolchains'

export interface ResolvedRipgrep {
  path: string
  supportsPcre2: boolean
}

let resolved = false
let cached: ResolvedRipgrep | null = null
let pendingAsyncProbe: Promise<ResolvedRipgrep | null> | null = null

export function resetRipgrepResolverCache(): void {
  resolved = false
  cached = null
  pendingAsyncProbe = null
}

export function rgProcessEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.RIPGREP_CONFIG_PATH
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1'
  }
  return env
}

function findSystemRipgrep(searchPath: string): string | null {
  if (!searchPath) return null
  if (process.platform === 'win32') {
    for (const dir of absoluteWindowsPathEntries(searchPath)) {
      const candidate = win32.join(dir, 'rg.exe')
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
      } catch {
        // Ignore inaccessible PATH entries so subsequent candidates remain reachable.
      }
    }
    return null
  }

  for (const rawEntry of searchPath.split(delimiter)) {
    const dir = rawEntry.trim()
    if (!dir || !isAbsolute(dir)) continue
    const candidate = join(dir, 'rg')
    try {
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Ignore non-executable or inaccessible candidates.
    }
  }
  return null
}

/**
 * 解析可用的 ripgrep 可执行文件并缓存 PCRE2 支持探测结果。
 * 优先级：随包内置 rg.exe > 系统 PATH 中的绝对路径 rg（严禁查 CWD）。
 */
export function resolveRipgrepExecutable(): ResolvedRipgrep | null {
  if (resolved) return cached
  resolved = true

  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const rgPath = resolveBundledRipgrepPath() ?? findSystemRipgrep(process.env[pathKey] ?? '')
  if (!rgPath) {
    cached = null
    return null
  }

  const probe = spawnSync(rgPath, ['--pcre2-version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
    env: rgProcessEnvironment()
  })
  if (probe.error) {
    cached = null
    return null
  }

  const supportsPcre2 = probe.status === 0 && /PCRE2/i.test(probe.stdout || '')
  cached = { path: rgPath, supportsPcre2 }
  return cached
}

/**
 * 异步版本：在首次工作区搜索时避免主进程 `spawnSync` 阻塞事件循环（最多 5s）。
 * 与同步 `resolveRipgrepExecutable()` 共享结果缓存并做并发去重。
 */
export function resolveRipgrepExecutableAsync(): Promise<ResolvedRipgrep | null> {
  if (resolved) return Promise.resolve(cached)
  if (pendingAsyncProbe) return pendingAsyncProbe

  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const rgPath = resolveBundledRipgrepPath() ?? findSystemRipgrep(process.env[pathKey] ?? '')
  if (!rgPath) {
    resolved = true
    cached = null
    return Promise.resolve(null)
  }

  pendingAsyncProbe = new Promise<ResolvedRipgrep | null>((resolve) => {
    execFile(
      rgPath,
      ['--pcre2-version'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5_000,
        env: rgProcessEnvironment()
      },
      (error, stdout) => {
        resolved = true
        pendingAsyncProbe = null
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          cached = null
          resolve(null)
          return
        }
        const supportsPcre2 = !error && /PCRE2/i.test(stdout || '')
        cached = { path: rgPath, supportsPcre2 }
        resolve(cached)
      }
    )
  })
  return pendingAsyncProbe
}
