import type { CommandSandboxStatus } from '@shared/command-job'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'

const mechanisms: Record<CommandSandboxStatus['mechanism'], string> = {
  none: '未隔离',
  'windows-restricted-token-low-il-job': 'Windows Low IL',
  'windows-appcontainer': 'Windows AppContainer',
  'macos-seatbelt': 'macOS Seatbelt',
  'linux-bwrap': 'Linux bwrap',
  'linux-landlock-seccomp': 'Linux Landlock'
}

/** Direct network isolation alone does not rule out policy-proxied traffic. */
function networkLabel(sandbox: CommandSandboxStatus): string {
  if (sandbox.networkIsolated === false) return '网络未隔离'
  if (sandbox.networkMode === 'full' && sandbox.networkIsolated !== true) return '网络未隔离'
  if (sandbox.networkIsolated === true) {
    if (sandbox.networkMode === 'none') return '禁止联网'
    if (sandbox.networkMode === 'proxy-only') return '仅策略代理'
  }
  return '网络状态未知'
}

export function sandboxBadgeInfo(sandbox?: CommandSandboxStatus): { label: string; title: string; warning: boolean } | undefined {
  if (!sandbox) return undefined
  const mechanism = Object.hasOwn(mechanisms, sandbox.mechanism) ? mechanisms[sandbox.mechanism] : undefined
  if (sandbox.enforced !== true || !mechanism || sandbox.mechanism === 'none') {
    if (!sandbox.requestedMode || sandbox.requestedMode === 'none') return undefined
    const reason = typeof sandbox.fallbackReason === 'string' ? sanitizeDiagnostic(sandbox.fallbackReason).trim() : ''
    return reason
      ? { label: '沙箱未生效', title: `OS 沙箱未生效，未提供该沙箱的文件和网络保护。原因：${reason}`, warning: true }
      : { label: '沙箱未确认', title: '已请求 OS 沙箱，尚未确认实际文件和网络限制。', warning: true }
  }
  const mode = sandbox.fsMode ?? sandbox.effectiveMode
  const files = mode === 'workspace-write' ? '工作区可写' : mode === 'read-only' ? '只读沙箱'
    : mode === 'none' ? '文件未隔离' : '文件限制未知'
  const network = networkLabel(sandbox)
  const label = `${files} · ${network}`
  const identity = sandbox.integritySid ? ` · ${sandbox.integritySid}` : ''
  return {
    label,
    title: `OS 沙箱已生效（${mechanism}${identity}）：${label}`,
    warning: (mode !== 'read-only' && mode !== 'workspace-write') || network === '网络状态未知' || network === '网络未隔离'
  }
}
