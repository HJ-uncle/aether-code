import { describe, expect, it, vi } from 'vitest'
import { executeEnhancedSync, type SyncFlowDeps } from '../git-sync-helper'

function createDeps(overrides: Partial<SyncFlowDeps> = {}): SyncFlowDeps {
  return {
    hasUpstream: vi.fn().mockResolvedValue(true),
    hasTrackedChanges: vi.fn().mockResolvedValue(false),
    autoStashPush: vi.fn().mockResolvedValue(true),
    autoStashPop: vi.fn().mockResolvedValue({ success: true }),
    pull: vi.fn().mockResolvedValue({ success: true }),
    push: vi.fn().mockResolvedValue({ success: true }),
    ...overrides
  }
}

describe('executeEnhancedSync', () => {
  it('无上游分支时直接走 push 自动发布，不执行 pull 和 stash', async () => {
    const deps = createDeps({ hasUpstream: vi.fn().mockResolvedValue(false) })
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(true)
    expect(deps.push).toHaveBeenCalledTimes(1)
    expect(deps.pull).not.toHaveBeenCalled()
    expect(deps.autoStashPush).not.toHaveBeenCalled()
  })

  it('工作区干净时按 pull -> push 执行，不触发 stash', async () => {
    const deps = createDeps()
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(true)
    expect(deps.autoStashPush).not.toHaveBeenCalled()
    expect(deps.pull).toHaveBeenCalledTimes(1)
    expect(deps.push).toHaveBeenCalledTimes(1)
    expect(deps.autoStashPop).not.toHaveBeenCalled()
  })

  it('工作区有改动时自动暂存并在 sync 成功后自动恢复', async () => {
    const order: string[] = []
    const deps = createDeps({
      hasTrackedChanges: vi.fn().mockResolvedValue(true),
      autoStashPush: vi.fn(async () => { order.push('stash-push'); return true }),
      pull: vi.fn(async () => { order.push('pull'); return { success: true } }),
      push: vi.fn(async () => { order.push('push'); return { success: true } }),
      autoStashPop: vi.fn(async () => { order.push('stash-pop'); return { success: true } })
    })
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(true)
    expect(order).toEqual(['stash-push', 'pull', 'push', 'stash-pop'])
  })

  it('pull 失败时保留 stash 不自动 pop，并提示用户改动已暂存', async () => {
    const deps = createDeps({
      hasTrackedChanges: vi.fn().mockResolvedValue(true),
      pull: vi.fn().mockResolvedValue({ success: false, error: '合并时发生冲突', errorCode: 'merge-conflict' })
    })
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('merge-conflict')
    expect(result.error).toContain('Stash')
    expect(deps.push).not.toHaveBeenCalled()
    expect(deps.autoStashPop).not.toHaveBeenCalled()
  })

  it('pull 成功但 push 失败时仍恢复 stash，并返回 push 失败结果', async () => {
    const deps = createDeps({
      hasTrackedChanges: vi.fn().mockResolvedValue(true),
      push: vi.fn().mockResolvedValue({ success: false, error: '推送被拒绝' })
    })
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(false)
    expect(result.error).toBe('推送被拒绝')
    expect(deps.autoStashPop).toHaveBeenCalledTimes(1)
  })

  it('同步成功但恢复 stash 冲突时返回冲突提示', async () => {
    const deps = createDeps({
      hasTrackedChanges: vi.fn().mockResolvedValue(true),
      autoStashPop: vi.fn().mockResolvedValue({
        success: false,
        error: '恢复自动暂存时发生冲突',
        errorCode: 'merge-conflict'
      })
    })
    const result = await executeEnhancedSync(deps)
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('merge-conflict')
  })
})
