export type ServiceTrayVariant = 'unified' | 'activity' | 'services' | 'history'
export type UnifiedTrayTab = 'activity' | 'history'

export interface UnifiedTabResolutionInput {
  runningCount: number
  unreadCount: number
  lastTab: UnifiedTrayTab | null
  requested?: UnifiedTrayTab
}

/**
 * Smart default tab when opening the merged status-bar activity & notification tray:
 * 1. Explicit command request (`aether.services.activity` / `aether.services.history`) wins.
 * 2. Active running tasks default to 「进行中」.
 * 3. No running tasks + unread notifications default to 「通知历史」.
 * 4. Otherwise preserve the last chosen tab, falling back to 「进行中」.
 */
export function resolveUnifiedTrayTab({
  runningCount,
  unreadCount,
  lastTab,
  requested
}: UnifiedTabResolutionInput): UnifiedTrayTab {
  if (requested) return requested
  if (runningCount > 0) return 'activity'
  if (unreadCount > 0) return 'history'
  return lastTab ?? 'activity'
}

export interface UnifiedTriggerPresentation {
  icon: 'activity' | 'bell'
  countText: string | null
  countTone: 'active' | 'accent' | 'error' | null
  showDot: boolean
  dotTone: 'accent' | 'error'
  idle: boolean
  ariaLabel: string
  title: string
}

/** Compact status-bar trigger state: running takes priority, unread/error badges next, quiet when idle. */
export function describeUnifiedTrayTrigger({
  runningCount,
  unreadCount,
  hasError
}: {
  runningCount: number
  unreadCount: number
  hasError: boolean
}): UnifiedTriggerPresentation {
  if (runningCount > 0) {
    const label = `活动与通知，${runningCount} 项进行中${unreadCount ? `，${unreadCount} 条未读` : ''}${hasError ? '，有异常' : ''}`
    return {
      icon: 'activity',
      countText: runningCount > 99 ? '99+' : String(runningCount),
      countTone: hasError ? 'error' : 'active',
      showDot: unreadCount > 0 || hasError,
      dotTone: hasError ? 'error' : 'accent',
      idle: false,
      ariaLabel: label,
      title: label
    }
  }
  if (unreadCount > 0 || hasError) {
    const label = unreadCount > 0
      ? `活动与通知，${unreadCount} 条未读${hasError ? '，有异常' : ''}`
      : '活动与通知，有异常'
    return {
      icon: 'bell',
      countText: unreadCount > 0 ? (unreadCount > 99 ? '99+' : String(unreadCount)) : null,
      countTone: unreadCount > 0 ? (hasError ? 'error' : 'accent') : null,
      showDot: unreadCount === 0 && hasError,
      dotTone: 'error',
      idle: false,
      ariaLabel: label,
      title: label
    }
  }
  return {
    icon: 'bell',
    countText: null,
    countTone: null,
    showDot: false,
    dotTone: 'accent',
    idle: true,
    ariaLabel: '活动与通知',
    title: '活动与通知'
  }
}

export type OpenTrayDecision =
  | { action: 'ignore' }
  | { action: 'open'; tab?: UnifiedTrayTab }
  | { action: 'toast'; message: string }

/** Route `aether:open-service-tray` events for both the unified status-bar tray and legacy variants. */
export function resolveOpenTrayRequest(
  variant: ServiceTrayVariant,
  requested: string | undefined,
  state: { runningCount: number; unreadCount: number; lastTab: UnifiedTrayTab | null; hasVisibleContent: boolean }
): OpenTrayDecision {
  if (variant === 'unified') {
    if (requested !== 'activity' && requested !== 'history' && requested !== 'unified') return { action: 'ignore' }
    const tab = resolveUnifiedTrayTab({
      runningCount: state.runningCount,
      unreadCount: state.unreadCount,
      lastTab: state.lastTab,
      requested: requested === 'activity' || requested === 'history' ? requested : undefined
    })
    return { action: 'open', tab }
  }
  if (requested !== variant) return { action: 'ignore' }
  if (state.hasVisibleContent) return { action: 'open' }
  return { action: 'toast', message: variant === 'history' ? '暂无消息历史' : '暂无活动或消息' }
}
