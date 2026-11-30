import type { EngineSnapshot } from './ipc'
import type { GraphicsMode } from './graphics'

/** Deliberately flat and closed: do not add connection, profile or path fields. */
export interface ApplicationDiagnostics {
  desktopVersion: string
  platform: string
  arch: string
  electronVersion: string
  chromiumVersion: string
  nodeVersion: string
  enginePhase: EngineSnapshot['phase']
  engineMode: EngineSnapshot['mode']
  engineVersion: string | null
  engineLocalProcess: boolean
  graphicsMode: GraphicsMode
}

export interface ApplicationDiagnosticsInput {
  desktopVersion: string
  platform: string
  arch: string
  electronVersion: string
  chromiumVersion: string
  nodeVersion: string
  engine: EngineSnapshot
  graphicsMode: GraphicsMode
}

export function buildApplicationDiagnostics(input: ApplicationDiagnosticsInput): ApplicationDiagnostics {
  const engine = input.engine
  return {
    desktopVersion: input.desktopVersion,
    platform: input.platform,
    arch: input.arch,
    electronVersion: input.electronVersion,
    chromiumVersion: input.chromiumVersion,
    nodeVersion: input.nodeVersion,
    enginePhase: engine.phase,
    engineMode: engine.mode,
    engineVersion: engine.version,
    engineLocalProcess: engine.mode === 'embedded' && engine.pid !== null && !engine.adopted,
    graphicsMode: input.graphicsMode
  }
}

export function formatApplicationDiagnostics(diagnostics: ApplicationDiagnostics): string {
  return [
    ['桌面版本', diagnostics.desktopVersion],
    ['平台', diagnostics.platform],
    ['架构', diagnostics.arch],
    ['Electron', diagnostics.electronVersion],
    ['Chromium', diagnostics.chromiumVersion],
    ['Node', diagnostics.nodeVersion],
    ['引擎状态', diagnostics.enginePhase],
    ['引擎模式', diagnostics.engineMode],
    ['引擎版本', diagnostics.engineVersion ?? '未知'],
    ['本机引擎进程', diagnostics.engineLocalProcess ? '是' : '否'],
    ['图形模式', diagnostics.graphicsMode]
  ].map(([label, value]) => `${label}: ${value}`).join('\n')
}
