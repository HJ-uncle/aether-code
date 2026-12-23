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
      durationText: '520ms',
      isFallback: false
    })

    const fallbackNotice = describeGuardianReview(fallbackReview)
    expect(fallbackNotice).toEqual({
      tone: 'neutral',
      headline: 'Guardian 审查回退，已转人工确认',
      riskLabel: '未知风险',
      reason: '审查超时',
      durationText: '8.0s',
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

describe('P5-3 Guardian live review lifecycle, override audit label, and fallback compatibility', () => {
  it('maps guardian_overridden audit label in SECURITY_AUDIT_EVENT_LABELS', async () => {
    const { SECURITY_AUDIT_EVENT_LABELS, getSecurityAuditEventLabel } = await import('../security')
    expect(SECURITY_AUDIT_EVENT_LABELS.guardian_overridden).toBe('Guardian 人工覆写放行')
    expect(getSecurityAuditEventLabel('guardian_overridden')).toBe('Guardian 人工覆写放行')
  })

  it('transitions tool guardianReview through started -> approved and retains badge after toolResult', async () => {
    const { reducePayload } = await import('../chat-payload')
    let message: import('../useChat').ChatMessage = {
      id: 'm1',
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      items: [],
      status: 'streaming',
      createdAt: 1000
    }

    message = reducePayload(message, {
      toolStart: { id: 'tc-approve', name: 'execute_cmd', args: { command: 'git status' } }
    })
    message = reducePayload(message, {
      guardianReview: {
        phase: 'started',
        toolCallId: 'tc-approve',
        toolName: 'execute_cmd',
        startedAt: 2000
      }
    } as unknown as import('@shared/ipc').ChatSsePayload)

    expect(message.tools[0].guardianReview).toEqual({ phase: 'started', startedAt: 2000 })

    message = reducePayload(message, {
      guardianReview: {
        phase: 'completed',
        toolCallId: 'tc-approve',
        toolName: 'execute_cmd',
        startedAt: 2000,
        decision: 'approve',
        riskLevel: 'low',
        reason: '只读命令',
        durationMs: 350,
        fallback: false,
        reviewedAt: 2350
      }
    } as unknown as import('@shared/ipc').ChatSsePayload)

    expect(message.tools[0].guardianReview?.phase).toBe('completed')
    expect(message.tools[0].guardianReview?.decision).toBe('approve')

    message = reducePayload(message, {
      toolResult: { id: 'tc-approve', name: 'execute_cmd', output: 'clean', success: true }
    })
    expect(message.tools[0].state).toBe('done')
    expect(message.tools[0].guardianReview?.phase).toBe('completed')
    expect(message.tools[0].guardianReview?.decision).toBe('approve')
  })

  it('transitions started -> escalated/fallback and populates PermissionCard override label + duration', async () => {
    const { reducePayload } = await import('../chat-payload')
    let message: import('../useChat').ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      items: [],
      status: 'streaming',
      createdAt: 1000
    }

    message = reducePayload(message, {
      toolStart: { id: 'tc-esc', name: 'execute_cmd', args: { command: 'rm -rf dist' } }
    })
    message = reducePayload(message, {
      guardianReview: {
        phase: 'started',
        toolCallId: 'tc-esc',
        toolName: 'execute_cmd',
        startedAt: 3000
      }
    } as unknown as import('@shared/ipc').ChatSsePayload)
    message = reducePayload(message, {
      guardianReview: {
        phase: 'completed',
        toolCallId: 'tc-esc',
        toolName: 'execute_cmd',
        startedAt: 3000,
        decision: 'escalate',
        riskLevel: 'high',
        reason: '批量删除构建产物需人工确认',
        durationMs: 2400,
        reviewedAt: 5400
      }
    } as unknown as import('@shared/ipc').ChatSsePayload)

    // Even if permissionRequest omits inline guardianReview, it is backfilled from the tool's completed review
    message = reducePayload(message, {
      permissionRequest: {
        requestId: 'req-1',
        toolCallId: 'tc-esc',
        toolName: 'execute_cmd',
        args: { command: 'rm -rf dist' },
        question: '是否允许执行命令？'
      }
    })

    expect(message.tools[0].guardianReview?.phase).toBe('completed')
    expect(message.pending?.guardianReview?.decision).toBe('escalate')
    const presentation = permissionPresentation(message.pending!)
    expect(presentation.confirmLabel).toBe('仍然允许')
    expect(presentation.guardianNotice?.tone).toBe('danger')
    expect(presentation.guardianNotice?.durationText).toBe('2.4s')
    expect(presentation.guardianNotice?.reason).toContain('批量删除')

    // Fallback case uses 允许本次
    const fallbackPres = permissionPresentation({
      ...message.pending!,
      guardianReview: {
        decision: 'escalate',
        riskLevel: 'unknown',
        reason: '',
        durationMs: 8000,
        fallback: true,
        fallbackCode: 'timeout',
        reviewedAt: 11000
      }
    })
    expect(fallbackPres.confirmLabel).toBe('允许本次')
    expect(fallbackPres.guardianNotice?.isFallback).toBe(true)
    expect(fallbackPres.guardianNotice?.durationText).toBe('8.0s')
  })

  it('clears residual started guardianReview when tool finishes, turn ends, or transport interrupts', async () => {
    const { reducePayload } = await import('../chat-payload')
    const { settleOrphanRunningTools } = await import('../chat-timeline')
    const { finishTransport } = await import('../root-run-state')

    let msg: import('../useChat').ChatMessage = {
      id: 'm3',
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      items: [],
      status: 'streaming',
      createdAt: 1000
    }
    msg = reducePayload(msg, { toolStart: { id: 'tc-ghost-1', name: 'execute_cmd', args: {} } })
    msg = reducePayload(msg, {
      guardianReview: { phase: 'started', toolCallId: 'tc-ghost-1', toolName: 'execute_cmd', startedAt: 1000 }
    } as unknown as import('@shared/ipc').ChatSsePayload)

    // Tool finishes without guardianReview completed -> started state MUST be cleared
    const afterResult = reducePayload(msg, {
      toolResult: { id: 'tc-ghost-1', name: 'execute_cmd', output: 'done', success: true }
    })
    expect(afterResult.tools[0].guardianReview).toBeUndefined()

    // Stale started event after tool already finished is ignored
    const afterLateStart = reducePayload(afterResult, {
      guardianReview: { phase: 'started', toolCallId: 'tc-ghost-1', toolName: 'execute_cmd', startedAt: 2000 }
    } as unknown as import('@shared/ipc').ChatSsePayload)
    expect(afterLateStart.tools[0].guardianReview).toBeUndefined()

    // Turn done clears residual started state
    const afterDone = reducePayload(msg, { done: true } as unknown as import('@shared/ipc').ChatSsePayload)
    expect(afterDone.tools[0].guardianReview).toBeUndefined()

    // Orphan settle & transport finish clear residual started state
    expect(settleOrphanRunningTools(msg.tools, 'interrupted')[0].guardianReview).toBeUndefined()
    expect(finishTransport(msg, 'network closed').tools[0].guardianReview).toBeUndefined()
  })

  it('stays 100% compatible with legacy engines that never emit guardianReview', async () => {
    const { reducePayload } = await import('../chat-payload')
    let msg: import('../useChat').ChatMessage = {
      id: 'm4',
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      items: [],
      status: 'streaming',
      createdAt: 1000
    }
    msg = reducePayload(msg, { toolStart: { id: 'tc-legacy', name: 'read_file', args: { path: 'a.ts' } } })
    msg = reducePayload(msg, { toolResult: { id: 'tc-legacy', name: 'read_file', output: 'ok', success: true } })
    expect(msg.tools[0].state).toBe('done')
    expect(msg.tools[0].guardianReview).toBeUndefined()
  })
})
