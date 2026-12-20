import { beforeEach, describe, expect, it } from 'vitest'
import { clearGitOutput, listGitOutput, recordGitOutput } from '../git-output-log'

describe('git-output-log', () => {
  beforeEach(() => {
    clearGitOutput()
  })

  it('记录命令、耗时与脱敏后的凭据和 stderr', () => {
    recordGitOutput({
      cwd: 'D:\\repo-a',
      args: ['push', 'https://alice:secret-token@git.example.com/a.git', 'dev'],
      durationMs: 123.6,
      ok: false,
      stderr: 'fatal: unable to access https://alice:secret-token@git.example.com/a.git'
    })

    const list = listGitOutput('d:\\repo-a')
    expect(list).toHaveLength(1)
    expect(list[0].durationMs).toBe(124)
    expect(list[0].ok).toBe(false)
    expect(list[0].command).not.toContain('secret-token')
    expect(list[0].command).toContain('***:***@')
    expect(list[0].stderr).not.toContain('secret-token')
  })

  it('按 cwd 过滤并支持仅清空指定仓库日志', () => {
    recordGitOutput({ cwd: 'D:\\repo-a', args: ['status'], durationMs: 10, ok: true })
    recordGitOutput({ cwd: 'D:\\repo-b', args: ['fetch'], durationMs: 20, ok: true })

    expect(listGitOutput('D:\\repo-a')).toHaveLength(1)
    expect(listGitOutput()).toHaveLength(2)

    clearGitOutput('D:\\repo-a')
    expect(listGitOutput('D:\\repo-a')).toHaveLength(0)
    expect(listGitOutput('D:\\repo-b')).toHaveLength(1)
  })
})
