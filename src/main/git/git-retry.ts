/** 单次本地 git 调用超时 */
export const GIT_TIMEOUT_MS = 30_000
/** 远端网络 git 调用超时（fetch/pull/push/clone/ls-remote）：大仓库或弱网下避免 30s 误杀 */
export const GIT_REMOTE_TIMEOUT_MS = 120_000
/** 瞬态锁冲突（index.lock / cannot lock ref）最大尝试次数（含首次） */
const GIT_LOCK_MAX_ATTEMPTS = 6
const GIT_LOCK_RETRY_BASE_MS = 50
const REMOTE_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote'])
const TRANSIENT_LOCK_PATTERN = /index\.lock|Another git process seems to be running|Unable to create '[^']*\.lock': File exists|cannot lock ref/i

/** 识别当前 git 命令的超时时间：远端网络命令放宽到 120s，本地命令保持 30s */
export function gitCommandTimeoutMs(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return REMOTE_SUBCOMMANDS.has(arg.toLowerCase()) ? GIT_REMOTE_TIMEOUT_MS : GIT_TIMEOUT_MS
  }
  return GIT_TIMEOUT_MS
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const err = error as { stderr?: unknown; message?: unknown }
    if (typeof err.stderr === 'string' && err.stderr.trim()) return err.stderr
    if (typeof err.message === 'string' && err.message.trim()) return err.message
  }
  return ''
}

/** 判断是否为瞬态锁冲突（如外部进程短暂占用 index.lock 或 ref 锁） */
export function isTransientGitLockError(error: unknown): boolean {
  const err = error as { killed?: boolean } | null
  if (err?.killed) return false
  return TRANSIENT_LOCK_PATTERN.test(errorText(error))
}

/** 遇到瞬态锁冲突时按二次退避自动重试（50ms, 200ms, 450ms, 800ms, 1250ms） */
export async function withGitLockRetry<T>(
  fn: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number }
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? GIT_LOCK_MAX_ATTEMPTS
  const baseDelayMs = options?.baseDelayMs ?? GIT_LOCK_RETRY_BASE_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientGitLockError(error)) throw error
      const delayMs = attempt * attempt * baseDelayMs
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
