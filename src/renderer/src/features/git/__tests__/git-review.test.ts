import { describe, expect, it, vi } from 'vitest'
import {
  formatReviewCommentsForAi,
  loadGitBranchCompareDiff,
  pickDefaultBaseBranch,
  type GitReviewComment
} from '../git-review'
import {
  isAutomationConfiguration,
  validateAutomationCapabilities
} from '../../automations/automation-response'

describe('P2-2 local branch Review helpers', () => {
  it('picks preferred base branch while skipping current branch', () => {
    expect(pickDefaultBaseBranch('feat/p2', ['feat/p2', 'main', 'dev'])).toBe('main')
    expect(pickDefaultBaseBranch('main', ['main', 'develop', 'feat/a'])).toBe('develop')
    expect(pickDefaultBaseBranch('main', ['main'], ['origin/main'])).toBe('origin/main')
    expect(pickDefaultBaseBranch('only', ['only'])).toBeNull()
  })

  it('formats inline review comments into concise actionable Markdown for AI', () => {
    const comments: GitReviewComment[] = [
      {
        id: '1',
        path: 'src/app.ts',
        startLine: 12,
        endLine: 15,
        side: 'modified',
        excerpt: 'const x = foo()\nreturn x',
        body: '这里需要处理 foo() 返回 null 的情况',
        baseRef: 'main'
      },
      {
        id: '2',
        path: 'src/util.ts',
        startLine: 40,
        endLine: 40,
        side: 'original',
        excerpt: 'oldFn()',
        body: '确认删掉旧调用后没有遗留引用'
      }
    ]
    const output = formatReviewCommentsForAi(comments, { branch: 'feat/review', baseRef: 'main' })
    expect(output).toContain('对比 main...feat/review')
    expect(output).toContain('1. `src/app.ts:L12-L15`')
    expect(output).toContain('这里需要处理 foo() 返回 null 的情况')
    expect(output).toContain('2. `src/util.ts:L40`（变更前）')
    expect(output).toContain('确认删掉旧调用后没有遗留引用')
  })

  it('loads branch compare diff serially using mergeBase and HEAD', async () => {
    const calls: Array<[string, string]> = []
    const client = {
      gitShowCommitFile: vi.fn(async (revision: string, targetPath: string) => {
        calls.push([revision, targetPath])
        return {
          success: true,
          content: revision === 'abc1234' ? 'before\n' : 'after\n'
        }
      })
    }
    const diff = await loadGitBranchCompareDiff(client, 'abc1234', {
      path: 'src/new-name.ts',
      oldPath: 'src/old-name.ts',
      code: 'R',
      additions: 1,
      deletions: 1,
      binary: false
    })
    expect(calls).toEqual([
      ['abc1234', 'src/old-name.ts'],
      ['HEAD', 'src/new-name.ts']
    ])
    expect(diff.changeType).toBe('renamed')
    expect(diff.oldContent).toBe('before\n')
    expect(diff.newContent).toBe('after\n')
    expect(diff.binary).toBe(false)
  })
})

describe('P2-1 desktop automation contract accepts on_alert (Heartbeat)', () => {
  it('validates capabilities and configuration with notificationPolicy=on_alert', () => {
    const caps = validateAutomationCapabilities({
      version: 2,
      executionSupported: true,
      schedules: ['once', 'interval', 'calendar', 'legacy'],
      targets: ['session', 'standalone', 'workspace'],
      notificationPolicies: ['all_runs', 'on_alert', 'silent'],
      overlapPolicy: 'skip',
      missedRunPolicy: 'skip',
      manualRun: false,
      authEnabledDispatch: false,
      runHistory: true,
      ownedCancellation: true,
      persistentNotifications: true
    })
    expect(caps.notificationPolicies).toContain('on_alert')
    expect(
      isAutomationConfiguration({
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 1_700_000_000_000 },
        target: { kind: 'standalone' },
        notificationPolicy: 'on_alert',
        toolProfile: 'general'
      })
    ).toBe(true)
  })
})
