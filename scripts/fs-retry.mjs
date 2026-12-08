// Windows 在目录内任一文件仍被打开时会拒绝整体 rename / 删除：刚退出的 git、python、node
// 子进程、实时扫描或仍在回收站的异步清理都会短暂持有句柄。这类共享冲突是瞬时的，
// 重试即可，不该让整次构建失败。只对可恢复的错误码重试，其它错误原样抛出。
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])

export function isRetryableFsError(error) {
  return RETRYABLE.has(error?.code)
}

export function withFsRetry(action, attempts = 20) {
  for (let attempt = 1; ; attempt++) {
    try {
      return action()
    } catch (error) {
      if (attempt === attempts || !RETRYABLE.has(error?.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100 * attempt, 1000))
    }
  }
}
