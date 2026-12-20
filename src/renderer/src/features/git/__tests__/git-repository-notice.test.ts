import { describe, expect, it } from 'vitest'
import { gitNoticeFallback } from '../GitRepositoryNotice'

describe('gitNoticeFallback', () => {
  it('提取关键报错行并过滤 hint 噪声行，避免被通用兜底吞掉', () => {
    const raw = [
      'hint: Updates were rejected because the remote contains work',
      'remote: GitLab: You are not allowed to push code to protected branches.',
      'To https://gitlab.example.com/team/repo.git',
      ' ! [remote rejected] dev -> dev (pre-receive hook declined)'
    ].join('\n')

    const result = gitNoticeFallback(raw)
    expect(result).toContain('remote: GitLab: You are not allowed to push code to protected branches.')
    expect(result).not.toContain('hint:')
  })

  it('输入为空或仅含空白时回退到明确提示', () => {
    expect(gitNoticeFallback('')).toBe('Git 操作未完成，请查看诊断详情。')
    expect(gitNoticeFallback('   \n  hint: only hint line  ')).toBe('Git 操作未完成，请查看诊断详情。')
  })

  it('超长输出会限制在 200 字符以内', () => {
    const longLine = 'fatal: ' + 'x'.repeat(300)
    expect(gitNoticeFallback(longLine).length).toBeLessThanOrEqual(200)
  })
})
