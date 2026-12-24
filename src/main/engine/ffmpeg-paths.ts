import { app } from 'electron'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export interface ManagedFfmpegLocation {
  ffmpegPath: string
  ffprobePath?: string
  dir: string
  source: 'configured' | 'managed'
}

export function ffmpegExeName(base: 'ffmpeg' | 'ffprobe', platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `${base}.exe` : base
}

/**
 * Shared global engine directory resolution (kept free of runtime.ts imports so
 * local-toolchains and ffmpeg-installer never form a circular dependency).
 */
export function resolveEngineGlobalDir(): string {
  const explicit = process.env.AETHER_GLOBAL_DIR?.trim()
  if (explicit) return explicit
  if (process.env.PLAYWRIGHT_TEST || process.env.VITEST || process.env.NODE_ENV === 'test') {
    return join(homedir(), '.aether-test')
  }
  const isPackaged = Boolean(app?.isPackaged)
  return isPackaged ? join(homedir(), '.aether') : join(homedir(), '.aether-dev')
}

export function managedFfmpegRoot(globalDir?: string): string {
  return join(globalDir ?? resolveEngineGlobalDir(), 'tools', 'ffmpeg')
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function normalizePathForCompare(target: string, platform: NodeJS.Platform): string {
  const resolved = resolve(target)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function hasManagedFfmpegArtifacts(globalDir?: string): boolean {
  const root = managedFfmpegRoot(globalDir)
  return existsSync(join(root, 'config.json')) || existsSync(join(root, 'bin'))
}

/**
 * Resolves the Aether-managed or user-configured FFmpeg directory.
 * Returns null if neither config.json nor tools/ffmpeg/bin points to a valid ffmpeg binary.
 */
export function resolveManagedFfmpegLocation(
  globalDir?: string,
  platform: NodeJS.Platform = process.platform
): ManagedFfmpegLocation | null {
  const root = managedFfmpegRoot(globalDir)
  const managedBinDir = resolve(root, 'bin')
  const managedBinCompare = normalizePathForCompare(managedBinDir, platform)
  const cfgPath = join(root, 'config.json')

  if (isExistingFile(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        ffmpegPath?: unknown
        ffprobePath?: unknown
      }
      const rawFfmpeg = typeof parsed.ffmpegPath === 'string' ? parsed.ffmpegPath.trim() : ''
      if (rawFfmpeg && isAbsolute(rawFfmpeg) && isExistingFile(rawFfmpeg)) {
        const ffmpegPath = resolve(rawFfmpeg)
        const dir = dirname(ffmpegPath)
        const rawFfprobe = typeof parsed.ffprobePath === 'string' ? parsed.ffprobePath.trim() : ''
        const candidateFfprobe = rawFfprobe && isAbsolute(rawFfprobe) && isExistingFile(rawFfprobe)
          ? resolve(rawFfprobe)
          : join(dir, ffmpegExeName('ffprobe', platform))
        const ffprobePath = isExistingFile(candidateFfprobe) ? candidateFfprobe : undefined
        const source = normalizePathForCompare(dir, platform) === managedBinCompare ? 'managed' : 'configured'
        return { ffmpegPath, ffprobePath, dir, source }
      }
    } catch {
      // Ignore malformed config.json and fall through to managed bin directory
    }
  }

  const managedFfmpeg = join(managedBinDir, ffmpegExeName('ffmpeg', platform))
  if (isExistingFile(managedFfmpeg)) {
    const managedFfprobe = join(managedBinDir, ffmpegExeName('ffprobe', platform))
    return {
      ffmpegPath: managedFfmpeg,
      ffprobePath: isExistingFile(managedFfprobe) ? managedFfprobe : undefined,
      dir: managedBinDir,
      source: 'managed'
    }
  }

  return null
}
