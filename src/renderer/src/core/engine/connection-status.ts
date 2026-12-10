import type { EngineSnapshot } from '@shared/ipc'

export function accountConnectionIssue(snapshot: EngineSnapshot): boolean {
  return snapshot.phase === 'error' && (snapshot.connectionIssue === 'authentication-required' || snapshot.connectionIssue === 'http-trust-required')
}

/** A heartbeat retry and a first connection share a phase; localized diagnostic text is not an API. */
export function connectionLabel(snapshot: EngineSnapshot): string {
  if (snapshot.phase === 'error') {
    if (snapshot.connectionIssue === 'authentication-required') return snapshot.mode === 'embedded' ? '启动失败' : '需要登录'
    if (snapshot.connectionIssue === 'http-trust-required') return '待确认连接'
    if (snapshot.connectionIssue === 'instance-token') return '请检查实例令牌'
    return '异常'
  }
  switch (snapshot.phase) {
    case 'starting': return (snapshot.reconnectAttempt ?? 0) > 0 ? '重新连接中' : snapshot.mode === 'remote' ? '连接中' : '启动中'
    case 'ready': return '就绪'
    case 'installing': {
      const percent = snapshot.installProgress?.percent
      return typeof percent === 'number' && Number.isFinite(percent)
        ? `初始化中 ${Math.max(0, Math.min(100, Math.round(percent)))}%`
        : '初始化中'
    }
    case 'stopping': return snapshot.mode === 'remote' || snapshot.adopted ? '断开中' : '关闭中'
    case 'idle': return snapshot.mode === 'remote' ? '未连接' : '未启动'
  }
}

export function installProgressSummary(snapshot: EngineSnapshot): {
  phase: 'preparing' | 'extracting' | 'verifying'
  percent: number | null
  message: string
} | null {
  if (snapshot.phase !== 'installing') return null
  const progress = snapshot.installProgress
  const percent = typeof progress?.percent === 'number' && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent)))
    : null
  return {
    phase: progress?.phase ?? 'preparing',
    percent,
    message: progress?.message?.trim() || '正在首次初始化内置引擎…'
  }
}

export function portDescription(snapshot: EngineSnapshot): string {
  if (snapshot.mode !== 'embedded' || snapshot.phase !== 'ready' || !snapshot.portFallbackReason) return snapshot.baseUrl || (snapshot.attemptedPort ? `尝试端口 ${snapshot.attemptedPort}` : '未分配地址')
  const reason = snapshot.portFallbackReason === 'occupied' ? '首选端口被占用' : snapshot.portFallbackReason === 'restricted' ? '首选端口无法使用' : '首选端口已由其他 Aether 实例预留'
  return `${reason}，已自动改用 ${snapshot.port}`
}

export function connectionDescription(snapshot: EngineSnapshot): string | null {
  if (snapshot.mode !== 'embedded' || snapshot.phase !== 'ready' || !snapshot.portFallbackReason) return null
  return `${portDescription(snapshot)}。连接正常，无需操作。`
}

export function runtimeSourceLabel(snapshot: EngineSnapshot): string {
  if (snapshot.mode === 'remote') return '由服务端管理'
  if (snapshot.adopted) return '复用已有本机进程'
  if (!snapshot.runtimeSource) return '—'
  return { env: '启动环境指定', bundled: '应用内置', imported: '导入的引擎包', 'dev-sibling': '开发目录引擎' }[snapshot.runtimeSource]
}
