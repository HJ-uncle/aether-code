import { formatEngineStartupStage, type EngineSnapshot } from './ipc'
import type { GraphicsMode } from './graphics'

/** Deliberately flat and closed: no paths, account data, tokens or raw responses. */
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
  enginePreferredPort: number | null
  enginePort: number | null
  enginePortFallback: boolean
  engineStartupStage: string | null
  engineBuildId: string | null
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
    enginePreferredPort: engine.mode === 'embedded' ? engine.preferredPort ?? null : null,
    enginePort: engine.mode === 'embedded' ? engine.port ?? engine.attemptedPort ?? null : null,
    enginePortFallback: engine.portFallbackReason === 'occupied',
    engineStartupStage: engine.startupStage ? formatEngineStartupStage(engine.startupStage) : null,
    engineBuildId: engine.buildId ?? null,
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
    ['首选端口', diagnostics.enginePreferredPort ?? '—'],
    ['实际或尝试端口', diagnostics.enginePort ?? '—'],
    ['端口被占后自动切换', diagnostics.enginePortFallback ? '是' : '否'],
    ['启动失败阶段', diagnostics.engineStartupStage ?? '—'],
    ['引擎构建', diagnostics.engineBuildId ?? '未知'],
    ['图形模式', diagnostics.graphicsMode]
  ].map(([label, value]) => `${label}: ${value}`).join('\n')
}
