import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_GUARDIAN_CONFIG,
  GUARDIAN_TIMEOUT_MAX_MS,
  GUARDIAN_TIMEOUT_MIN_MS,
  SECURITY_AUDIT_EVENT_LABELS,
  getGuardianConfig,
  getSecurityAuditEventLabel,
  normalizeGuardianConfig,
  normalizeGuardianDecisionMeta,
  updateGuardianConfig,
  type GuardianDecisionMeta
} from '../security'
import { normalizePending, normalizePendingPermission, normalizeRunPending } from '../pending'
import { finishTool, normalizeTool, readGuardianApproval, replayMessages } from '../chat-history'
import { describeGuardianReview, permissionPresentation } from '../../../features/interactions/permission-presentation'

describe('Guardian config & decision normalization', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as { window?: unknown }).window
  })

  it('normalizes GuardianConfig with defaults, bounds and modelKey trimming', () => {
    expect(normalizeGuardianConfig(null)).toEqual(DEFAULT_GUARDIAN_CONFIG)
    expect(
      normalizeGuardianConfig({
        enabled: true,
        maxAutoApproveRisk: 'high',
        modelKey: '  gpt-4o-mini  ',
        timeoutMs: 99999
      })
    ).toEqual({
      enabled: true,
      maxAutoApproveRisk: 'low',
      modelKey: 'gpt-4o-mini',
      timeoutMs: GUARDIAN_TIMEOUT_MAX_MS
    })
    expect(
      normalizeGuardianConfig({
        config: {
          enabled: false,
          modelKey: '   ',
          timeoutMs: 500
        }
      })
    ).toEqual({
      enabled: false,
      maxAutoApproveRisk: 'low',
      modelKey: null,
      timeoutMs: GUARDIAN_TIMEOUT_MIN_MS
    })
  })

  it('maps Guardian audit event types to Chinese labels', () => {
    expect(SECURITY_AUDIT_EVENT_LABELS.guardian_approved).toBe('Guardian 自动放行')
    expect(SECURITY_AUDIT_EVENT_LABELS.guardian_escalated).toBe('Guardian 转人工确认')
    expect(SECURITY_AUDIT_EVENT_LABELS.guardian_fallback).toBe('Guardian 审查回退')
    expect(SECURITY_AUDIT_EVENT_LABELS.guardian_config_updated).toBe('更新 Guardian 配置')
    expect(getSecurityAuditEventLabel('guardian_approved')).toBe('Guardian 自动放行')
    expect(getSecurityAuditEventLabel('unknown_event')).toBe('unknown_event')
  })

  it('gracefully degrades when legacy engines return 404/501 for /security/guardian', async () => {
    const requestMock = vi.fn().mockResolvedValue({
      ok: false,
      code: 404,
      message: 'Cannot GET /api/v1/security/guardian',
      data: null
    })
    ;(globalThis as { window?: unknown }).window = {
      aether: { engine: { request: requestMock } }
    }

    const loaded = await getGuardianConfig()
    expect(loaded).toEqual(DEFAULT_GUARDIAN_CONFIG)

    const updated = await updateGuardianConfig({ enabled: true, timeoutMs: 6000 })
    expect(updated).toEqual(DEFAULT_GUARDIAN_CONFIG)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('normalizes GuardianDecisionMeta and rejects invalid decisions', () => {
    expect(normalizeGuardianDecisionMeta(null)).toBeUndefined()
    expect(normalizeGuardianDecisionMeta({ decision: 'deny' })).toBeUndefined()

    const meta = normalizeGuardianDecisionMeta({
      decision: 'escalate',
      riskLevel: 'high',
      reason: '  涉及磁盘写操作  ',
      modelKey: '  reviewer-model  ',
      durationMs: 412.6,
      fallback: false,
      reviewedAt: 1700000000000
    })
    expect(meta).toEqual({
      decision: 'escalate',
      riskLevel: 'high',
      reason: '涉及磁盘写操作',
      modelKey: 'reviewer-model',
      durationMs: 413,
      fallback: false,
      reviewedAt: 1700000000000
    })
  })
})

describe('Pending permission guardianReview & presentation', () => {
  const escalatedReview: GuardianDecisionMeta = {
    decision: 'escalate',
    riskLevel: 'high',
    reason: '命令可能覆盖生产配置',
    durationMs: 520,
    reviewedAt: 1700000001000
  }

  const fallbackReview: GuardianDecisionMeta = {
    decision: 'escalate',
    riskLevel: 'unknown',
    reason: '',
    durationMs: 8000,
    fallback: true,
    fallbackCode: 'timeout',
    reviewedAt: 1700000002000
  }

  it('preserves guardianReview in normalizePendingPermission, normalizePending and normalizeRunPending', () => {
    const direct = normalizePendingPermission({
      requestId: 'req-1',
      toolName: 'execute_cmd',
      args: { command: 'rm', args: ['-rf', 'tmp'] },
      description: '是否允许执行命令？',
      guardianReview: escalatedReview
    })
    expect(direct?.guardianReview).toEqual(escalatedReview)

    const fromSse = normalizePending({
      permissionRequest: {
        requestId: 'req-2',
        toolName: 'execute_cmd',
        args: { command: 'curl', args: ['https://example.com'] },
        guardianReview: fallbackReview
      }
    })
    expect(fromSse?.guardianReview).toEqual(fallbackReview)

    const fromRun = normalizeRunPending(
      {
        requestId: 'req-3',
        toolCallId: 'tc-3',
        kind: 'permission',
        toolName: 'execute_cmd',
        status: 'pending',
        args: { command: 'git', args: ['push', '--force'] },
        guardianReview: escalatedReview
      } as never,
      'run-1'
    )
    expect(fromRun?.guardianReview).toEqual(escalatedReview)
  })

  it('renders distinct notices for Guardian escalation vs fallback', () => {
    const escalatedNotice = describeGuardianReview(escalatedReview)
    expect(escalatedNotice).toEqual({
      tone: 'danger',
      headline: 'Guardian 判定需人工确认 · 高风险',
      riskLabel: '高风险',
      reason: '命令可能覆盖生产配置',
      isFallback: false
    })

    const fallbackNotice = describeGuardianReview(fallbackReview)
    expect(fallbackNotice).toEqual({
      tone: 'neutral',
      headline: 'Guardian 审查回退，已转人工确认',
      riskLabel: '未知风险',
      reason: '审查超时',
      isFallback: true
    })

    const pending = normalizePendingPermission({
      requestId: 'req-4',
      toolName: 'execute_cmd',
      args: { command: 'npm', args: ['publish'] },
      guardianReview: escalatedReview
    })!
    const presentation = permissionPresentation(pending)
    expect(presentation.guardianNotice).toEqual(escalatedNotice)
  })
})

describe('Chat history & tool activity guardianApproval metadata', () => {
  const approvalMeta: GuardianDecisionMeta = {
    decision: 'approve',
    riskLevel: 'low',
    reason: '仅读取目录内容，无写副作用',
    modelKey: 'fast-reviewer',
    durationMs: 240,
    reviewedAt: 1700000003000
  }

  it('preserves metadata.guardianApproval across replayMessages and finishTool', () => {
    const messages = replayMessages([
      {
        id: 'u1',
        role: 'user',
        content: '查看目录',
        timestamp: 1000
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        conversationId: 'c1',
        timestamp: 1001,
        toolCall: { id: 'tc-1', name: 'execute_cmd', args: { command: 'dir' } }
      },
      {
        id: 't1',
        role: 'tool',
        toolCallId: 'tc-1',
        toolName: 'execute_cmd',
        content: 'README.md',
        success: true,
        timestamp: 1002,
        metadata: {
          guardianApproval: approvalMeta
        }
      }
    ])

    const assistant = messages.find(message => message.role === 'assistant')
    expect(assistant?.tools).toHaveLength(1)
    const tool = assistant!.tools[0]
    expect(tool.metadata?.guardianApproval).toEqual(approvalMeta)
    expect(readGuardianApproval(tool.metadata)).toEqual(approvalMeta)

    // Merging subsequent finish updates without guardianApproval still retains previous metadata.guardianApproval
    const finished = finishTool(
      {
        ...normalizeTool({ id: 'tc-2', name: 'execute_cmd', metadata: { guardianApproval: approvalMeta } }),
        state: 'running'
      },
      {
        id: 'tc-2',
        name: 'execute_cmd',
        output: 'ok',
        success: true,
        metadata: { durationMs: 120 }
      }
    )
    expect(readGuardianApproval(finished.metadata)).toEqual(approvalMeta)

    // Escalate decisions must not surface as an auto-approved badge
    expect(
      readGuardianApproval({
        guardianApproval: { ...approvalMeta, decision: 'escalate' }
      })
    ).toBeUndefined()
  })
})
