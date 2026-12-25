// 提交信息上下文与空变更防护：干净工作区不得产出可送模型的 aiContext。
import { beforeEach, expect, it, vi } from 'vitest'
import type { GitFileChange, GitStatusResult, GitSuggestMessageResult } from '@shared/git-types'
import type { GitTarget } from '../git/git-target'

const transport = vi.hoisted(() => ({ gitAction: vi.fn(), gitRead: vi.fn() }))
vi.mock('../git/git-target', () => ({
  gitAction: transport.gitAction,
  gitRead: transport.gitRead,
  gitLocal: vi.fn(),
  gitFailure: (error: unknown) => ({ success: false, error: String(error) }),
  gitFilePath: (path: string) => path,
  captureWorkspaceGitTarget: vi.fn()
}))
vi.mock('../engine/source', () => ({ isRemoteEngine: () => true }))

import { prepareCommitSuggestion } from '../git/commit-message'
import { buildRemoteCommitAiContext, createGitClient } from '../git/git-client'

const target = { route: 'session', sessionId: 's', root: '/repo', cwd: '.', bindingEpoch: 'e' } as unknown as GitTarget
const file = (path: string, overrides: Partial<GitFileChange> = {}): GitFileChange => ({
  path,
  changeType: 'modified',
  staged: false,
  stagedChange: null,
  unstagedChange: 'modified',
  binary: false,
  additions: 1,
  deletions: 0,
  ...overrides
})

const single = '【文件状态】\nM\tContextMenu.tsx\n\n【逐文件行数】\n1\t1\tContextMenu.tsx'
const title = 'fix(ui): 让子菜单浮层跟随动画开关'
const verbose = `${title}\n\n1. 修改 open\n2. 修改 present\n3. 修改 onClose`

it('单行替换只保留标题，即使模型仍然罗列参数', () => {
  const request = prepareCommitSuggestion(`${single}\n\n【diff 片段】\n-present: true\n+present: motion.present`)
  expect(request.systemPrompt).toContain('只输出一行标题')
  expect(request.clean('```text\n提交信息：' + verbose + '\n```')).toBe(title)
  expect(request.clean('<think>...</think>')).toBe('')
  const breaking = `${title}\n\nBREAKING CHANGE: 移除旧接口`
  expect(request.clean(breaking)).toBe(breaking)
})

it('远程暂存区单行新增也只保留标题', () => {
  const change = file('ContextMenu.tsx')
  const request = prepareCommitSuggestion(buildRemoteCommitAiContext([change], [{ change }], true))
  expect(request.clean(verbose)).toBe(title)
})

it.each([
  single.replace('1\t1', '18\t12'),
  single + '\n\n【未跟踪文件】\nnew.ts',
  single.replace('M\t', 'M\tother.ts\nM\t'),
  '【文件状态】\nM\tapp.ts'
])('复杂变更或统计不全时保留正文：%s', (context) => {
  const request = prepareCommitSuggestion(context)
  expect(request.userPrompt).toContain(context)
  expect(request.clean(verbose)).toBe(verbose)
})

beforeEach(() => {
  vi.resetAllMocks()
})

it('空文件清单不产出任何上下文，避免只有标题的空提示送给模型', () => {
  expect(buildRemoteCommitAiContext([], [], false)).toBe('')
  expect(buildRemoteCommitAiContext([], [], true)).toBe('')
})

it('有改动时仍生成完整的文件状态与行数上下文', () => {
  const change = file('src/a.ts')
  const context = buildRemoteCommitAiContext([change], [{ change }], false)
  expect(context).toContain('【文件状态】')
  expect(context).toContain('modified\tsrc/a.ts')
})

it('引擎对干净工作区返回 success 兜底文案时，客户端仍判定为无可总结改动', async () => {
  // 旧引擎行为：工作区干净也返回 success + 「更新项目文件」。
  transport.gitAction.mockResolvedValue({ success: true, message: '更新项目文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockResolvedValue({ success: true, isRepo: true, files: [] } satisfies GitStatusResult)
  const result = await createGitClient(target).gitSuggestCommitMessage()
  expect(result.success).toBe(false)
  expect(result.error).toContain('没有可总结的改动')
  expect(result.aiContext).toBeUndefined()
  // 只读了 status，不应再逐文件读 diff。
  expect(transport.gitRead).toHaveBeenCalledTimes(1)
})

it('工作区有改动时保留引擎兜底文案并补齐 aiContext', async () => {
  transport.gitAction.mockResolvedValue({ success: true, message: '更新 1 个文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockImplementation(async (_target: GitTarget, op: string) => {
    if (op === 'status') return { success: true, isRepo: true, files: [file('src/a.ts')] } satisfies GitStatusResult
    if (op === 'diff') return { success: true, diff: { path: 'src/a.ts', changeType: 'modified', binary: false, oldContent: '', newContent: '', hunks: [] } }
    throw new Error(`unexpected op ${op}`)
  })
  const result = await createGitClient(target).gitSuggestCommitMessage()
  expect(result.success).toBe(true)
  expect(result.message).toBe('更新 1 个文件')
  expect(result.aiContext).toContain('src/a.ts')
})

it('读取状态失败时保持错误而不是退回兜底文案', async () => {
  transport.gitAction.mockResolvedValue({ success: true, message: '更新项目文件' } satisfies GitSuggestMessageResult)
  transport.gitRead.mockResolvedValue({ success: false, error: '状态读取失败' })
  await expect(createGitClient(target).gitSuggestCommitMessage()).rejects.toThrow('状态读取失败')
})
