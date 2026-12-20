import type { GitResult } from '../../shared/git-types'

export interface SyncFlowDeps {
  hasUpstream: () => Promise<boolean>
  hasTrackedChanges: () => Promise<boolean>
  autoStashPush: () => Promise<boolean>
  autoStashPop: () => Promise<GitResult>
  pull: () => Promise<GitResult>
  push: () => Promise<GitResult>
}

const STASH_KEPT_NOTICE = '（本地未提交的改动已自动暂存到 Stash，解决后可在存储列表中恢复）'

/**
 * 增强版 Sync 编排：
 * 1. 当前分支无上游时直接走 push（自动发布并设置 upstream），不盲目 pull 报错；
 * 2. 拉取前若存在未提交的 tracked 改动，自动 stash 暂存；
 * 3. pull 失败时保留 stash 不自动 pop，避免二次冲突并明确提示用户；
 * 4. pull 成功后执行 push，并在结束后自动 pop 恢复本地改动。
 */
export async function executeEnhancedSync(deps: SyncFlowDeps): Promise<GitResult> {
  if (!(await deps.hasUpstream())) {
    return deps.push()
  }

  let stashed = false
  if (await deps.hasTrackedChanges()) {
    stashed = await deps.autoStashPush()
  }

  const pullResult = await deps.pull()
  if (!pullResult.success) {
    if (!stashed) return pullResult
    const baseError = pullResult.error?.trim() || '拉取失败'
    return {
      ...pullResult,
      error: `${baseError}\n${STASH_KEPT_NOTICE}`
    }
  }

  const pushResult = await deps.push()
  if (stashed) {
    const popResult = await deps.autoStashPop()
    if (!pushResult.success) return pushResult
    if (!popResult.success) return popResult
  }

  return pushResult
}
