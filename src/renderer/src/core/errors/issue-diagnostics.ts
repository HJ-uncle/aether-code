import { ipcErrorMessage } from '../ipc-error'

// Diagnostics are opt-in. Apply the same boundary before rendering and copying.
export function sanitizeDiagnostic(text: string): string {
  const bounded = text.slice(0, 16_000)
  return bounded
    .replace(/(?:authorization|cookie|(?:access|refresh|id)[_-]?token|token|api[_-]?key|password|secret|credential)["']?\s*[:=]\s*[^\r\n]*/gi, '[已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+|\bsk-[\w-]{8,}/gi, '[已隐藏]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[已隐藏]@')
    .slice(0, 16_000) + (text.length > bounded.length ? '\n…诊断信息过长，已截断。' : '')
}

export function issueDiagnostic(cause: unknown, code?: string | number): string | undefined {
  const message = typeof cause === 'string' || cause instanceof Error ? ipcErrorMessage(cause) :
    cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string' ? cause.message : ''
  return sanitizeDiagnostic([code == null ? '' : `错误码：${code}`, message].filter(Boolean).join('\n')) || undefined
}
