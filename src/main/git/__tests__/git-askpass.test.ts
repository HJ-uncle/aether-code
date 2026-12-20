import { describe, expect, it } from 'vitest'
import { classifyAskpassPrompt, resolveGitAskpassReply } from '../git-askpass'

describe('classifyAskpassPrompt', () => {
  it('准确识别用户名、密码/Token、SSH 口令与主机指纹确认', () => {
    expect(classifyAskpassPrompt("Username for 'https://github.com':")).toEqual({
      kind: 'username',
      secret: false
    })
    expect(classifyAskpassPrompt("Password for 'https://alice@github.com':")).toEqual({
      kind: 'password',
      secret: true
    })
    expect(classifyAskpassPrompt("Enter passphrase for key '/Users/alice/.ssh/id_ed25519':")).toEqual({
      kind: 'ssh-passphrase',
      secret: true
    })
    expect(classifyAskpassPrompt('Are you sure you want to continue connecting (yes/no/[fingerprint])?')).toEqual({
      kind: 'ssh-host-key',
      secret: false
    })
  })

  it('未注册的 requestId 返回 false', () => {
    expect(resolveGitAskpassReply('non-existent-id', 'secret')).toBe(false)
  })
})
