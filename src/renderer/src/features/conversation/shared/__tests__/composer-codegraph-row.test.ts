import { describe, expect, it } from 'vitest'
import { DEVELOPER_AGENT_ID } from '@renderer/core/engine/agent-catalogue'
import { codegraphRowSummary, resolveCodegraphAgentAccess } from '../ComposerCodegraphRow'

describe('ComposerCodegraphRow Agent access resolution', () => {
  it('enables automatic usage copy for built-in Aether Work and Aether Code', () => {
    for (const agentId of ['', DEVELOPER_AGENT_ID]) {
      const access = resolveCodegraphAgentAccess({ agentId })
      expect(access).toBe('enabled')
      expect(codegraphRowSummary({ initialized: true, access })).toBe('当前工作区的代码索引已就绪')
      expect(codegraphRowSummary({ initialized: false, access })).toBe('帮助 AI 查找代码与引用关系')
    }
  })

  it('distinguishes custom Agents with and without codegraph tool permission', () => {
    const enabled = resolveCodegraphAgentAccess({
      agentId: 'custom-dev',
      agentAllowedTools: ['read_file', 'codegraph'],
      agentLoading: false
    })
    expect(enabled).toBe('enabled')
    expect(codegraphRowSummary({ initialized: true, access: enabled })).toBe('当前工作区的代码索引已就绪')

    const disabled = resolveCodegraphAgentAccess({
      agentId: 'custom-writer',
      agentAllowedTools: ['read_file', 'write_file'],
      agentLoading: false
    })
    expect(disabled).toBe('disabled')
    expect(codegraphRowSummary({ initialized: true, access: disabled })).toContain('未开启「代码图查询」权限')
    expect(codegraphRowSummary({ initialized: false, access: disabled })).toContain('未开启「代码图查询」权限')
  })

  it('does not falsely claim missing permission while custom Agent config is loading or unavailable', () => {
    expect(resolveCodegraphAgentAccess({ agentId: 'custom-dev', agentLoading: true })).toBe('unknown')
    expect(resolveCodegraphAgentAccess({ agentId: 'custom-dev', agentAllowedTools: undefined, agentLoading: false })).toBe('unknown')
    expect(codegraphRowSummary({ initialized: true, access: 'unknown' })).toBe('当前工作区的代码索引已就绪')
  })
})
