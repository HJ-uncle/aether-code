import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir()
  },
  dialog: {
    showOpenDialog: vi.fn()
  }
}))

import {
  ffmpegExeName,
  hasManagedFfmpegArtifacts,
  resolveManagedFfmpegLocation
} from '../engine/ffmpeg-paths'
import { canOneClickInstallFfmpeg, clearManagedFfmpeg } from '../engine/ffmpeg-installer'
import {
  assemblePosixToolchainPath,
  darwinFallbackPathDirs,
  localToolchainEnvironment
} from '../local-toolchains'
import { inspectLocalToolchains } from '../local-toolchains-probe'

function splitPath(raw: string | undefined): string[] {
  return (raw ?? '').split(delimiter).filter(Boolean).map(p => resolve(p))
}

describe('local toolchains & managed FFmpeg integration', () => {
  let root: string
  let prevGlobalDir: string | undefined
  let prevFfmpegPath: string | undefined
  let prevDisableHost: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aether-toolchains-'))
    prevGlobalDir = process.env.AETHER_GLOBAL_DIR
    prevFfmpegPath = process.env.AETHER_FFMPEG_PATH
    prevDisableHost = process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY
    process.env.AETHER_GLOBAL_DIR = root
    delete process.env.AETHER_FFMPEG_PATH
  })

  afterEach(() => {
    if (prevGlobalDir === undefined) delete process.env.AETHER_GLOBAL_DIR
    else process.env.AETHER_GLOBAL_DIR = prevGlobalDir
    if (prevFfmpegPath === undefined) delete process.env.AETHER_FFMPEG_PATH
    else process.env.AETHER_FFMPEG_PATH = prevFfmpegPath
    if (prevDisableHost === undefined) delete process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY
    else process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY = prevDisableHost
    rmSync(root, { recursive: true, force: true })
  })

  it('resolves managed and user-configured FFmpeg locations and ignores malformed config', () => {
    const ffName = ffmpegExeName('ffmpeg')
    const fpName = ffmpegExeName('ffprobe')
    const toolsDir = join(root, 'tools', 'ffmpeg')
    const managedBin = join(toolsDir, 'bin')
    const customBin = join(root, 'custom-ffmpeg')
    mkdirSync(managedBin, { recursive: true })
    mkdirSync(customBin, { recursive: true })

    // 1. Neither config nor binary present
    expect(resolveManagedFfmpegLocation(root)).toBeNull()

    // 2. Managed bin present without config.json
    const managedFfmpeg = join(managedBin, ffName)
    const managedFfprobe = join(managedBin, fpName)
    writeFileSync(managedFfmpeg, 'stub')
    writeFileSync(managedFfprobe, 'stub')
    expect(resolveManagedFfmpegLocation(root)).toEqual({
      ffmpegPath: resolve(managedFfmpeg),
      ffprobePath: resolve(managedFfprobe),
      dir: resolve(managedBin),
      source: 'managed'
    })

    // 3. config.json pointing to a custom user folder marks source as configured
    const customFfmpeg = join(customBin, ffName)
    const customFfprobe = join(customBin, fpName)
    writeFileSync(customFfmpeg, 'stub')
    writeFileSync(customFfprobe, 'stub')
    writeFileSync(
      join(toolsDir, 'config.json'),
      JSON.stringify({ ffmpegPath: customFfmpeg, ffprobePath: customFfprobe }),
      'utf8'
    )
    expect(resolveManagedFfmpegLocation(root)).toEqual({
      ffmpegPath: resolve(customFfmpeg),
      ffprobePath: resolve(customFfprobe),
      dir: resolve(customBin),
      source: 'configured'
    })

    // 4. Malformed config.json falls back cleanly to managed bin
    writeFileSync(join(toolsDir, 'config.json'), '{not-valid-json', 'utf8')
    expect(resolveManagedFfmpegLocation(root)?.source).toBe('managed')
  })

  it('appends managed FFmpeg directory as fallback for engine and terminal without shadowing system PATH', () => {
    const ffName = ffmpegExeName('ffmpeg')
    const managedBin = join(root, 'tools', 'ffmpeg', 'bin')
    mkdirSync(managedBin, { recursive: true })
    writeFileSync(join(managedBin, ffName), 'stub')

    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    const engineEnv = localToolchainEnvironment('engine')
    const terminalEnv = localToolchainEnvironment('terminal')
    const gitEnv = localToolchainEnvironment('git')

    const enginePaths = splitPath(engineEnv[pathKey])
    const terminalPaths = splitPath(terminalEnv[pathKey])
    const gitPaths = splitPath(gitEnv[pathKey])
    const expectedDir = resolve(managedBin)
    const eq = (a: string, b: string) =>
      process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

    expect(enginePaths.some(entry => eq(entry, expectedDir))).toBe(true)
    expect(terminalPaths.some(entry => eq(entry, expectedDir))).toBe(true)
    expect(gitPaths.some(entry => eq(entry, expectedDir))).toBe(false)

    // System PATH entries stay ahead of fallback managed FFmpeg
    const inheritedFirst = splitPath(process.env[pathKey])[0]
    if (inheritedFirst && !eq(inheritedFirst, expectedDir)) {
      const sysIdx = enginePaths.findIndex(entry => eq(entry, inheritedFirst))
      const ffIdx = enginePaths.findIndex(entry => eq(entry, expectedDir))
      expect(sysIdx).toBeGreaterThanOrEqual(0)
      expect(ffIdx).toBeGreaterThan(sysIdx)
    }
  })

  it('clears managed FFmpeg artifacts safely and is idempotent', () => {
    const toolsDir = join(root, 'tools', 'ffmpeg')
    const binDir = join(toolsDir, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, ffmpegExeName('ffmpeg')), 'stub')
    writeFileSync(join(toolsDir, 'config.json'), '{}', 'utf8')

    expect(hasManagedFfmpegArtifacts(root)).toBe(true)
    const first = clearManagedFfmpeg(root)
    expect(first.cleared).toBe(true)
    expect(existsSync(join(toolsDir, 'config.json'))).toBe(false)
    expect(existsSync(binDir)).toBe(false)
    expect(hasManagedFfmpegArtifacts(root)).toBe(false)

    const second = clearManagedFfmpeg(root)
    expect(second.cleared).toBe(false)
  })

  it('inspects all five local toolchains and detects Node.js on the current host', async () => {
    process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY = '1'
    const snapshot = await inspectLocalToolchains()

    expect(snapshot.platform).toBe(process.platform)
    expect(snapshot.arch).toBe(process.arch)
    expect(snapshot.tools.map(t => t.id)).toEqual(['node', 'python', 'git', 'ripgrep', 'ffmpeg'])

    const nodeTool = snapshot.tools.find(t => t.id === 'node')
    expect(nodeTool?.available).toBe(true)
    expect(nodeTool?.version).toMatch(/^v\d+\.\d+\.\d+/)

    const ffmpegTool = snapshot.tools.find(t => t.id === 'ffmpeg')
    expect(ffmpegTool?.available).toBe(false)
    expect(ffmpegTool?.source).toBe('missing')
    expect(ffmpegTool?.hasManagedConfig).toBe(false)
    expect(snapshot.ffmpegOneClickSupported).toBe(canOneClickInstallFfmpeg())
  })

  it('orders macOS Homebrew and /usr/local/bin fallback dirs by architecture and deduplicates POSIX PATH', () => {
    const existing = new Set(['/opt/homebrew/bin', '/usr/local/bin'])
    const exists = (dir: string): boolean => existing.has(dir)

    expect(darwinFallbackPathDirs('arm64', exists)).toEqual(['/opt/homebrew/bin', '/usr/local/bin'])
    expect(darwinFallbackPathDirs('x64', exists)).toEqual(['/usr/local/bin', '/opt/homebrew/bin'])

    // Finder/Dock minimal PATH gets Homebrew + /usr/local/bin + managed FFmpeg appended in fallback order
    const armPath = assemblePosixToolchainPath({
      inherited: '/usr/bin:/bin',
      platform: 'darwin',
      arch: 'arm64',
      managedFfmpegDir: '/Users/dev/.aether/tools/ffmpeg/bin',
      exists
    })
    expect(armPath).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/dev/.aether/tools/ffmpeg/bin')

    // User PATH entries keep priority and are not duplicated when already present
    const alreadyConfigured = assemblePosixToolchainPath({
      inherited: '/Users/dev/.nvm/bin:/opt/homebrew/bin:/usr/local/bin/:/usr/bin',
      platform: 'darwin',
      arch: 'arm64',
      managedFfmpegDir: null,
      exists
    })
    expect(alreadyConfigured).toBeNull()

    // Non-darwin POSIX platforms do not get macOS Homebrew directories injected
    const linuxPath = assemblePosixToolchainPath({
      inherited: '/usr/bin:/bin',
      platform: 'linux',
      arch: 'x64',
      managedFfmpegDir: null,
      exists
    })
    expect(linuxPath).toBeNull()
  })

  it('gates one-click FFmpeg download support by platform and custom download URL override', () => {
    expect(canOneClickInstallFfmpeg('win32', 'x64', undefined)).toBe(true)
    expect(canOneClickInstallFfmpeg('linux', 'x64', undefined)).toBe(true)
    expect(canOneClickInstallFfmpeg('darwin', 'arm64', undefined)).toBe(false)
    expect(canOneClickInstallFfmpeg('darwin', 'x64', undefined)).toBe(false)
    expect(canOneClickInstallFfmpeg('darwin', 'arm64', 'https://mirror.example.com/ffmpeg.zip')).toBe(true)
    expect(canOneClickInstallFfmpeg('darwin', 'arm64', 'http://127.0.0.1:8080/ffmpeg.zip')).toBe(true)
    expect(canOneClickInstallFfmpeg('darwin', 'arm64', 'http://insecure.example.com/ffmpeg.zip')).toBe(false)
  })
})
