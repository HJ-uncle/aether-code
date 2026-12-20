import { describe, expect, it } from 'vitest'
import {
  gitCommandTimeoutMs,
  isTransientGitLockError,
  withGitLockRetry
} from '../git-retry'

describe('gitCommandTimeoutMs', () => {
  it('本地命令保持 30s 超时', () => {
    expect(gitCommandTimeoutMs(['status', '--porcelain=v2'])).toBe(30_000)
    expect(gitCommandTimeoutMs(['-c', 'core.quotePath=false', 'commit', '-m', 'test'])).toBe(30_000)
  })

  it('远端网络命令放宽到 120s 超时', () => {
    expect(gitCommandTimeoutMs(['fetch', '--all'])).toBe(120_000)
    expect(gitCommandTimeoutMs(['pull', '--rebase'])).toBe(120_000)
    expect(gitCommandTimeoutMs(['-c', 'http.version=HTTP/1.1', 'push', 'origin', 'dev'])).toBe(120_000)
    expect(gitCommandTimeoutMs(['ls-remote', 'origin'])).toBe(120_000)
  })
})

describe('isTransientGitLockError', () => {
  it('识别 index.lock / Another git process / cannot lock ref 瞬态锁错误', () => {
    expect(isTransientGitLockError({ stderr: "fatal: Unable to create '.git/index.lock': File exists." })).toBe(true)
    expect(isTransientGitLockError({ stderr: 'Another git process seems to be running in this repository' })).toBe(true)
    expect(isTransientGitLockError({ stderr: "error: cannot lock ref 'refs/heads/dev': is at abc" })).toBe(true)
  })

  it('忽略超时被杀和非锁错误', () => {
    expect(isTransientGitLockError({ killed: true, stderr: 'index.lock' })).toBe(false)
    expect(isTransientGitLockError({ stderr: 'fatal: not a git repository' })).toBe(false)
  })
})

describe('withGitLockRetry', () => {
  it('遇到瞬态锁错误时自动退避重试直到成功', async () => {
    let attempts = 0
    const result = await withGitLockRetry(
      async () => {
        attempts++
        if (attempts < 3) {
          throw { stderr: "fatal: Unable to create '.git/index.lock': File exists." }
        }
        return 'ok'
      },
      { maxAttempts: 4, baseDelayMs: 1 }
    )
    expect(result).toBe('ok')
    expect(attempts).toBe(3)
  })

  it('非锁错误不重试，直接抛出', async () => {
    let attempts = 0
    await expect(
      withGitLockRetry(
        async () => {
          attempts++
          throw { stderr: 'fatal: Authentication failed' }
        },
        { maxAttempts: 4, baseDelayMs: 1 }
      )
    ).rejects.toEqual({ stderr: 'fatal: Authentication failed' })
    expect(attempts).toBe(1)
  })

  it('超过最大重试次数后抛出最后一次锁错误', async () => {
    let attempts = 0
    await expect(
      withGitLockRetry(
        async () => {
          attempts++
          throw { stderr: "fatal: Unable to create '.git/index.lock': File exists." }
        },
        { maxAttempts: 3, baseDelayMs: 1 }
      )
    ).rejects.toEqual({ stderr: "fatal: Unable to create '.git/index.lock': File exists." })
    expect(attempts).toBe(3)
  })
})
