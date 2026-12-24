/**
 * 设置持久化
 *
 * 存放于 <userData>/settings.json。刻意保持极简：读一次、写整体、无迁移框架。
 * 引擎侧的模型/密钥等业务配置走引擎自己的 DB，不在这里重复。
 */
import { app } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { DEFAULT_SETTINGS, type AppSettings } from '../shared/ipc'
import { isDisableReasoningEffort, normalizeReasoningEffort } from '../shared/reasoning-effort'

function normalizeStoredThinkingMode(value: unknown): AppSettings['thinkingMode'] {
  if (typeof value !== 'string') return DEFAULT_SETTINGS.thinkingMode
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_SETTINGS.thinkingMode
  const lower = trimmed.toLowerCase()
  if (lower === 'auto') return 'auto'
  if (lower === 'off' || isDisableReasoningEffort(lower)) return 'off'
  return normalizeReasoningEffort(trimmed) ?? DEFAULT_SETTINGS.thinkingMode
}
import { normalizeAccentHex } from '../shared/accent-color'
import { defaultGraphicsMode, isGraphicsMode, isVisualEffects } from '../shared/graphics'
import { validateRemoteWorkspaceRoot } from './engine/remote-workspace'
import { mergeImageDelegateSettings, mergeMediaDelegateSettings } from '../shared/image-delegate-setting'
import { remoteServiceUrl } from '../shared/remote-service-url'

// Only the current service's resolved path is exposed through AppSettings/IPC.
// The directory table and public preferences share one atomic settings.json replacement.
let workspaceRoots = new Map<string, string>()
let cache: AppSettings | null = null
let pendingSerialized: string | null = null
let writeQueue: Promise<void> = Promise.resolve()
let exitFlushRegistered = false

function flushSettingsSyncFallback(): void {
  if (pendingSerialized === null) return
  const payload = pendingSerialized
  pendingSerialized = null
  const file = settingsPath()
  const temporary = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(join(app.getPath('userData')), { recursive: true })
    writeFileSync(temporary, payload, 'utf-8')
    renameSync(temporary, file)
  } catch {
    try {
      rmSync(temporary, { force: true })
    } catch {
      /* best effort on process exit */
    }
  }
}

function scheduleAsyncSettingsWrite(serialized: string): void {
  pendingSerialized = serialized
  if (!exitFlushRegistered) {
    exitFlushRegistered = true
    process.once('exit', flushSettingsSyncFallback)
  }
  writeQueue = writeQueue
    .catch(() => undefined)
    .then(async () => {
      const payload = pendingSerialized
      if (payload === null) return
      pendingSerialized = null
      const file = settingsPath()
      const temporary = `${file}.${process.pid}.tmp`
      try {
        await mkdir(join(app.getPath('userData')), { recursive: true })
        await writeFile(temporary, payload, 'utf-8')
        await rename(temporary, file)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        console.error('[settings] 异步保存设置失败:', error)
      }
    })
}

export async function flushSettingsStore(): Promise<void> {
  await writeQueue.catch(() => undefined)
  if (pendingSerialized !== null) {
    flushSettingsSyncFallback()
  }
}
const defaults: AppSettings = {
  ...DEFAULT_SETTINGS,
  graphicsMode: defaultGraphicsMode(process.platform)
}

function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

function serviceKey(value: unknown): string {
  try { return typeof value === 'string' ? remoteServiceUrl(value) : '' } catch { return '' }
}
function storedRoots(value: unknown, legacy?: { url: unknown; root: unknown }): Map<string, string> {
  const result = new Map<string, string>()
  const insert = (url: unknown, path: unknown): void => {
    const key = serviceKey(url)
    if (!key) return
    try {
      const root = validateRemoteWorkspaceRoot(path)
      if (root) result.set(key, root)
    } catch { /* Do not route invalid saved paths to a service. */ }
  }
  if (legacy) insert(legacy.url, legacy.root)
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [url, path] of Object.entries(value)) insert(url, path)
  }
  return result
}

/** A full settings object from an old renderer carries the previous service's root.
 * Treat it as an edit only when the saved service still matches; switching restores the destination. */
export function workspaceRootForConnection(mode: AppSettings['engineMode'], url: string, override?: string): string {
  const saved = getSettings(), key = serviceKey(url)
  if (mode !== 'remote' || !key) return ''
  if (override !== undefined && saved.engineMode === 'remote' && serviceKey(saved.remoteBaseUrl) === key) {
    return validateRemoteWorkspaceRoot(override)
  }
  return workspaceRoots.get(key) ?? ''
}

function normalizeSendKeyMode(value: unknown): AppSettings['sendKeyMode'] {
  return value === 'mod-enter' ? 'mod-enter' : 'enter'
}

function normalizeAutoArchiveInactiveDays(value: unknown): AppSettings['autoArchiveInactiveDays'] {
  return value === 7 || value === 14 || value === 30 || value === 90 ? value : 0
}

export function getSettings(): AppSettings {
  if (cache) return cache

  const file = settingsPath()
  if (!existsSync(file)) {
    cache = { ...defaults }
    return cache
  }

  try {
    const stored = JSON.parse(readFileSync(file, 'utf-8')) as Partial<AppSettings> & { remoteWorkspaceRoots?: unknown }
    const { remoteWorkspaceRoots, remoteWorkspaceRoot, ...raw } = stored
    // Migrate the old scalar only to the service saved alongside it, never the next draft.
    const legacy = Object.hasOwn(stored, 'remoteWorkspaceRoots') ? undefined : { url: raw.remoteBaseUrl, root: remoteWorkspaceRoot }
    workspaceRoots = storedRoots(remoteWorkspaceRoots, legacy)
    cache = { ...defaults, ...raw, remoteWorkspaceRoot: raw.engineMode === 'remote' ? workspaceRoots.get(serviceKey(raw.remoteBaseUrl)) ?? '' : '' }
    cache.imageDelegates = mergeImageDelegateSettings(raw.imageDelegates, {}, false)
    cache.videoDelegates = mergeMediaDelegateSettings(raw.videoDelegates, {}, false, '视频模型')
    cache.audioTtsDelegates = mergeMediaDelegateSettings(raw.audioTtsDelegates, {}, false, '配音模型')
    cache.audioTranscriptionDelegates = mergeMediaDelegateSettings(raw.audioTranscriptionDelegates, {}, false, '转写模型')
    cache.audioMusicDelegates = mergeMediaDelegateSettings(raw.audioMusicDelegates, {}, false, '音乐模型')
    cache.customAccentColor =
      normalizeAccentHex(raw.customAccentColor) ?? DEFAULT_SETTINGS.customAccentColor
    cache.graphicsMode = isGraphicsMode(raw.graphicsMode) ? raw.graphicsMode : defaults.graphicsMode
    cache.visualEffects = isVisualEffects(raw.visualEffects)
      ? raw.visualEffects
      : DEFAULT_SETTINGS.visualEffects
    cache.showConversationUsage = typeof raw.showConversationUsage === 'boolean'
      ? raw.showConversationUsage
      : DEFAULT_SETTINGS.showConversationUsage
    cache.showNextStepRecommendations = typeof raw.showNextStepRecommendations === 'boolean'
      ? raw.showNextStepRecommendations
      : DEFAULT_SETTINGS.showNextStepRecommendations
    cache.taskModeWork = typeof raw.taskModeWork === 'boolean'
      ? raw.taskModeWork
      : DEFAULT_SETTINGS.taskModeWork
    cache.taskModeCode = typeof raw.taskModeCode === 'boolean'
      ? raw.taskModeCode
      : DEFAULT_SETTINGS.taskModeCode
    cache.sendKeyMode = normalizeSendKeyMode(raw.sendKeyMode)
    cache.autoArchiveInactiveDays = normalizeAutoArchiveInactiveDays(raw.autoArchiveInactiveDays)
    cache.thinkingMode = normalizeStoredThinkingMode(raw.thinkingMode)
  } catch (err) {
    console.warn('[settings] 解析失败，回退默认设置:', err)
    cache = { ...defaults }
  }
  return cache
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  if (patch.graphicsMode !== undefined && !isGraphicsMode(patch.graphicsMode))
    throw new Error('无效的图形加速设置')
  if (patch.visualEffects !== undefined && !isVisualEffects(patch.visualEffects))
    throw new Error('无效的视觉效果设置')
  if (patch.customAccentColor !== undefined) {
    const color = normalizeAccentHex(patch.customAccentColor)
    if (!color) throw new Error('自定义强调色需要使用 #RGB 或 #RRGGBB 格式')
    patch = { ...patch, customAccentColor: color }
  }
  if (patch.thinkingMode !== undefined) {
    patch = { ...patch, thinkingMode: normalizeStoredThinkingMode(patch.thinkingMode) }
  }
  if (patch.sendKeyMode !== undefined) {
    patch = { ...patch, sendKeyMode: normalizeSendKeyMode(patch.sendKeyMode) }
  }
  if (patch.autoArchiveInactiveDays !== undefined) {
    patch = { ...patch, autoArchiveInactiveDays: normalizeAutoArchiveInactiveDays(patch.autoArchiveInactiveDays) }
  }
  const current = getSettings(), next = { ...current, ...patch, remoteWorkspaceRoot: current.remoteWorkspaceRoot }
  if (patch.imageDelegates !== undefined) next.imageDelegates = mergeImageDelegateSettings(patch.imageDelegates, current.imageDelegates)
  if (patch.videoDelegates !== undefined) next.videoDelegates = mergeMediaDelegateSettings(patch.videoDelegates, current.videoDelegates, true, '视频模型')
  if (patch.audioTtsDelegates !== undefined) next.audioTtsDelegates = mergeMediaDelegateSettings(patch.audioTtsDelegates, current.audioTtsDelegates, true, '配音模型')
  if (patch.audioTranscriptionDelegates !== undefined) next.audioTranscriptionDelegates = mergeMediaDelegateSettings(patch.audioTranscriptionDelegates, current.audioTranscriptionDelegates, true, '转写模型')
  if (patch.audioMusicDelegates !== undefined) next.audioMusicDelegates = mergeMediaDelegateSettings(patch.audioMusicDelegates, current.audioMusicDelegates, true, '音乐模型')
  let nextRoots = workspaceRoots
  if (next.engineMode !== current.engineMode || next.remoteBaseUrl !== current.remoteBaseUrl || patch.remoteWorkspaceRoot !== undefined) {
    next.remoteWorkspaceRoot = workspaceRootForConnection(next.engineMode, next.remoteBaseUrl, patch.remoteWorkspaceRoot)
    const key = next.engineMode === 'remote' ? serviceKey(next.remoteBaseUrl) : ''
    if (key && next.remoteWorkspaceRoot !== (workspaceRoots.get(key) ?? '')) {
      nextRoots = new Map(workspaceRoots)
      if (next.remoteWorkspaceRoot) nextRoots.set(key, next.remoteWorkspaceRoot)
      else nextRoots.delete(key)
    }
  }
  // The active scalar is a projection, not a second persistent source of truth.
  const stored = { ...next, remoteWorkspaceRoot: undefined, remoteWorkspaceRoots: Object.fromEntries(nextRoots) }
  const serialized = JSON.stringify(stored, null, 2)
  workspaceRoots = nextRoots
  cache = next
  scheduleAsyncSettingsWrite(serialized)
  return next
}
