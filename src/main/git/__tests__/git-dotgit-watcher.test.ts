import { describe, expect, it } from 'vitest'
import { resolveDotGitDir, shouldIgnoreDotGitChange } from '../git-dotgit-watcher'

describe('shouldIgnoreDotGitChange', () => {
  it('忽略 index.lock、其他 .lock 文件、watchman cookie 和 objects 内部写入', () => {
    expect(shouldIgnoreDotGitChange('index.lock')).toBe(true)
    expect(shouldIgnoreDotGitChange('worktrees/feat/index.lock')).toBe(true)
    expect(shouldIgnoreDotGitChange('FETCH_HEAD.lock')).toBe(true)
    expect(shouldIgnoreDotGitChange('.watchman-cookie-1234')).toBe(true)
    expect(shouldIgnoreDotGitChange('objects/ab/123456')).toBe(true)
  })

  it('保留 HEAD、index、MERGE_HEAD、refs 等真实仓库状态变更', () => {
    expect(shouldIgnoreDotGitChange('HEAD')).toBe(false)
    expect(shouldIgnoreDotGitChange('index')).toBe(false)
    expect(shouldIgnoreDotGitChange('MERGE_HEAD')).toBe(false)
    expect(shouldIgnoreDotGitChange('REBASE_HEAD')).toBe(false)
    expect(shouldIgnoreDotGitChange('refs/heads/dev')).toBe(false)
    expect(shouldIgnoreDotGitChange(null)).toBe(false)
  })
})

describe('resolveDotGitDir', () => {
  it('能解析当前仓库的 .git 目录', () => {
    const dir = resolveDotGitDir(process.cwd())
    expect(dir).toBeTruthy()
    expect(dir?.endsWith('.git')).toBe(true)
  })
})
