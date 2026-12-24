import { app } from 'electron'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, normalize } from 'node:path'
import { absoluteWindowsPathEntries, isFullyQualifiedWindowsPath } from './git/windows-git'
import { resolveManagedFfmpegLocation } from './engine/ffmpeg-paths'

function windowsPathKey(entry: string): string {
  return normalize(entry.trim().replace(/^"(.*)"$/, '$1')).replace(/[\\/]+$/, '').toLowerCase()
}

function resolveResourcesRoot(): string {
  if (app?.isPackaged) return process.resourcesPath
  const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  return join(appPath, 'resources')
}

export function resolveBundledRipgrepPath(): string | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null
  const rgExe = join(resolveResourcesRoot(), 'toolchains', 'win32-x64', 'ripgrep', 'rg.exe')
  return existsSync(rgExe) ? rgExe : null
}

export function darwinFallbackPathDirs(
  arch: string = process.arch,
  exists: (dir: string) => boolean = existsSync
): string[] {
  const candidates = arch === 'arm64'
    ? ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']
    : ['/usr/local/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin']
  return candidates.filter(dir => {
    try {
      return exists(dir)
    } catch {
      return false
    }
  })
}

function normalizePosixPathKey(entry: string): string {
  const trimmed = entry.trim()
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

export function assemblePosixToolchainPath(options: {
  inherited: string
  platform: NodeJS.Platform
  arch: string
  engineNode?: string
  managedFfmpegDir?: string | null
  exists?: (dir: string) => boolean
}): string | null {
  const inheritedEntries = options.inherited
    .split(':')
    .map(entry => entry.trim())
    .filter(Boolean)
  const fallbackDirs: string[] = []
  if (options.platform === 'darwin') {
    fallbackDirs.push(...darwinFallbackPathDirs(options.arch, options.exists))
  }
  if (options.managedFfmpegDir) {
    fallbackDirs.push(options.managedFfmpegDir)
  }

  const ordered = [
    ...(options.engineNode ? [dirname(options.engineNode)] : []),
    ...inheritedEntries,
    ...fallbackDirs
  ]
  const seen = new Set<string>()
  const unique = ordered.filter(entry => {
    const key = normalizePosixPathKey(entry)
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })

  // Only return an override when we actually added or reordered entries relative to inherited PATH.
  const inheritedKeys = new Set(inheritedEntries.map(normalizePosixPathKey))
  const hasAdded = unique.some(entry => !inheritedKeys.has(normalizePosixPathKey(entry)))
  const prependedEngineNode = Boolean(
    options.engineNode &&
    unique[0] &&
    normalizePosixPathKey(unique[0]) !== normalizePosixPathKey(inheritedEntries[0] ?? '')
  )
  if (!hasAdded && !prependedEngineNode) return null
  return unique.join(':')
}

/** Only the child process sees these paths. Imported engines share the tools shipped with the desktop. */
export function localToolchainEnvironment(consumer: 'engine' | 'terminal' | 'git', engineNode?: string): Record<string, string> {
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const inherited = process.env[pathKey] ?? ''
  const managedFfmpeg = (consumer === 'engine' || consumer === 'terminal')
    ? resolveManagedFfmpegLocation()
    : null
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    const nextPath = assemblePosixToolchainPath({
      inherited,
      platform: process.platform,
      arch: process.arch,
      engineNode,
      managedFfmpegDir: managedFfmpeg?.dir ?? null
    })
    return nextPath ? { [pathKey]: nextPath } : {}
  }

  const resources = resolveResourcesRoot()
  const decoupledNode = join(resources, 'toolchains', 'win32-x64', 'node')
  const legacyNode = join(resources, 'engine', 'win32-x64', 'runtime')
  const node = existsSync(join(decoupledNode, 'node.exe')) ? decoupledNode : legacyNode
  const python = join(resources, 'toolchains', 'win32-x64', 'python')
  const git = join(resources, 'toolchains', 'win32-x64', 'git', 'cmd')
  const ripgrep = join(resources, 'toolchains', 'win32-x64', 'ripgrep')
  const rgExe = join(ripgrep, 'rg.exe')
  const interpreter = join(python, 'python.exe')
  const fallback: string[] = []
  const overrides: Record<string, string> = {}
  if (existsSync(join(node, 'node.exe'))) fallback.push(node)
  else if (engineNode) fallback.push(dirname(engineNode))
  const hasPython = existsSync(interpreter)
  if (hasPython) {
    fallback.push(python)
    const scripts = join(python, 'Scripts')
    if (existsSync(scripts)) fallback.push(scripts)
    // Keep bytecode caches out of read-only per-machine install trees (e.g. Program Files).
    if (!process.env.PYTHONDONTWRITEBYTECODE) overrides.PYTHONDONTWRITEBYTECODE = '1'
    if (consumer === 'engine' && !process.env.AETHER_OFFICE_PYTHON && !process.env.AETHER_OFFICE_RUNTIME_ROOT) {
      // Office probes trust installation roots, never executables found in a project directory.
      overrides.AETHER_OFFICE_RUNTIME_ROOT = python
      overrides.AETHER_OFFICE_PYTHON = interpreter
    }
  }
  // Redirect global npm installs away from read-only app resources into user profile when unset.
  if (!process.env.NPM_CONFIG_PREFIX) {
    overrides.NPM_CONFIG_PREFIX = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm')
  }
  // MinGit's public cmd directory belongs on PATH; its private Unix tools must never shadow Windows programs.
  if (existsSync(join(git, 'git.exe'))) fallback.push(git)
  if (existsSync(rgExe)) {
    fallback.push(ripgrep)
    if (consumer === 'engine' && !process.env.AETHER_RG_PATH) {
      overrides.AETHER_RG_PATH = rgExe
    }
  }
  if (managedFfmpeg && isFullyQualifiedWindowsPath(managedFfmpeg.dir)) {
    fallback.push(managedFfmpeg.dir)
  }
  // Windows may search the command's working directory even before its PATH. Scope this opt-out to the child.
  overrides.NoDefaultCurrentDirectoryInExePath = '1'

  // Opening a directory must not implicitly activate its .venv or execute a workspace-owned program.
  const active = process.env.VIRTUAL_ENV
  const preferred = active && isFullyQualifiedWindowsPath(active) && existsSync(join(active, 'Scripts', 'python.exe')) ? [join(active, 'Scripts')] : []
  const aliases: string[] = []
  const store = windowsPathKey(join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Microsoft', 'WindowsApps'))
  for (const dir of absoluteWindowsPathEntries(inherited)) {
    // Keep version-manager shims before the fallback and the Store's python.exe placeholder after it.
    if (hasPython && windowsPathKey(dir) === store) aliases.push(dir)
    else preferred.push(dir)
  }
  const seen = new Set<string>()
  overrides[pathKey] = [...preferred, ...fallback, ...aliases].filter(dir => {
    const id = windowsPathKey(dir)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  }).join(delimiter)
  return overrides
}
