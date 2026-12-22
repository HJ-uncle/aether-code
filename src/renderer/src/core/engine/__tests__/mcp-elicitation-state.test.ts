import { describe, expect, it } from 'vitest'
import type { McpElicitationWireEvent } from '@shared/ipc'
import {
  EMPTY_MCP_EVENT_STATE,
  buildInitialElicitationValues,
  cleanupMcpElicitationsOnStreamEnd,
  parseMcpElicitationSchema,
  pruneExpiredMcpElicitations,
  reduceMcpElicitations,
  reduceMcpServerEvent,
  removeMcpElicitation,
  validateAndConvertElicitationForm
} from '../mcp-elicitation-state'

function makeElicitation(overrides: Partial<McpElicitationWireEvent> = {}): McpElicitationWireEvent {
  return {
    phase: 'request',
    requestId: 'req-1',
    sessionId: 'sess-1',
    serverId: 'srv-1',
    serverName: 'Demo MCP',
    message: '请补充部署参数',
    ...overrides
  }
}

describe('mcpElicitation state reducer', () => {
  it('inserts, deduplicates/updates on request, and removes on resolved/cancelled', () => {
    const req1 = makeElicitation({ requestId: 'req-1', message: '初始提示' })
    const s1 = reduceMcpElicitations([], req1)
    expect(s1).toHaveLength(1)
    expect(s1[0].message).toBe('初始提示')

    // Deduplicate & update same requestId
    const req1Updated = makeElicitation({ requestId: 'req-1', message: '更新后提示' })
    const s2 = reduceMcpElicitations(s1, req1Updated)
    expect(s2).toHaveLength(1)
    expect(s2[0].message).toBe('更新后提示')

    // Add second request
    const req2 = makeElicitation({ requestId: 'req-2', serverId: 'srv-2', serverName: 'DB MCP' })
    const s3 = reduceMcpElicitations(s2, req2)
    expect(s3.map((x) => x.requestId)).toEqual(['req-1', 'req-2'])

    // Resolved removes matching requestId
    const s4 = reduceMcpElicitations(s3, makeElicitation({ requestId: 'req-1', phase: 'resolved', action: 'accept' }))
    expect(s4.map((x) => x.requestId)).toEqual(['req-2'])

    // Cancelled removes matching requestId
    const s5 = reduceMcpElicitations(s4, makeElicitation({ requestId: 'req-2', phase: 'cancelled', action: 'cancel' }))
    expect(s5).toHaveLength(0)

    // Unknown requestId removal preserves reference
    expect(removeMcpElicitation(s3, 'req-unknown')).toBe(s3)
  })

  it('prunes expired elicitations and keeps valid unexpired ones across stream end', () => {
    const now = 100_000
    const active = makeElicitation({ requestId: 'active', expiresAt: now + 60_000 })
    const expired = makeElicitation({ requestId: 'expired', expiresAt: now - 1_000 })
    const undated = makeElicitation({ requestId: 'undated' })

    const pruned = pruneExpiredMcpElicitations([active, expired, undated], now)
    expect(pruned.map((x) => x.requestId)).toEqual(['active', 'undated'])

    const afterStreamEnd = cleanupMcpElicitationsOnStreamEnd([active, expired, undated], now)
    expect(afterStreamEnd.map((x) => x.requestId)).toEqual(['active'])
  })
})

describe('mcpEvent state reducer', () => {
  it('tracks progress by toolCallId/token and updates tools_changed version cleanly', () => {
    const s1 = reduceMcpServerEvent(EMPTY_MCP_EVENT_STATE, {
      kind: 'progress',
      serverId: 'srv-1',
      serverName: 'Build MCP',
      toolCallId: 'tool-1',
      progress: 40,
      total: 100,
      message: '正在索引'
    }, 1000)
    expect(s1.progressByKey['tool-1']?.progress).toBe(40)
    expect(s1.progressByKey['tool-1']?.total).toBe(100)

    const s2 = reduceMcpServerEvent(s1, {
      kind: 'tools_changed',
      serverId: 'srv-1',
      serverName: 'Build MCP'
    }, 2000)
    expect(s2.toolsChangedVersion).toBe(1)
    expect(s2.latestNotice?.message).toContain('Build MCP')
    expect(s2.latestNotice?.message).toContain('工具列表已更新')

    // Debug/info logs do not spam latestNotice
    const s3 = reduceMcpServerEvent(s2, {
      kind: 'log',
      serverId: 'srv-1',
      level: 'info',
      message: 'heartbeat'
    }, 3000)
    expect(s3).toBe(s2)
  })
})

describe('mcpElicitation schema parsing, defaults, conversion & validation', () => {
  const schema: Record<string, unknown> = {
    type: 'object',
    required: ['env', 'replicas', 'endpoint', 'confirm'],
    properties: {
      env: {
        type: 'string',
        title: '目标环境',
        enum: ['dev', 'staging', 'prod'],
        enumNames: ['开发', '预发', '生产'],
        default: 'staging'
      },
      replicas: {
        type: 'integer',
        title: '副本数',
        minimum: 1,
        maximum: 10,
        default: 2
      },
      ratio: {
        type: 'number',
        title: '灰度比例',
        minimum: 0,
        maximum: 1,
        default: 0.25
      },
      endpoint: {
        type: 'string',
        title: '服务地址',
        description: '完整 HTTPS URL',
        minLength: 4
      },
      confirm: {
        type: 'boolean',
        title: '确认覆盖配置',
        default: true
      },
      note: {
        type: 'string',
        title: '备注'
      }
    }
  }

  it('extracts scalar fields, required flags, enum labels, and builds initial defaults', () => {
    const fields = parseMcpElicitationSchema(schema)
    expect(fields.map((f) => f.name)).toEqual(['env', 'replicas', 'ratio', 'endpoint', 'confirm', 'note'])

    const envField = fields.find((f) => f.name === 'env')!
    expect(envField.required).toBe(true)
    expect(envField.enumOptions).toEqual([
      { value: 'dev', label: '开发' },
      { value: 'staging', label: '预发' },
      { value: 'prod', label: '生产' }
    ])

    const initial = buildInitialElicitationValues(fields)
    expect(initial).toEqual({
      env: 'staging',
      replicas: '2',
      ratio: '0.25',
      endpoint: '',
      confirm: true,
      note: ''
    })
  })

  it('validates required fields and scalar type constraints', () => {
    const fields = parseMcpElicitationSchema(schema)

    // Missing required endpoint & invalid integer replicas & invalid number ratio
    const failed = validateAndConvertElicitationForm(fields, {
      env: '',
      replicas: '2.5',
      ratio: 'abc',
      endpoint: '   ',
      confirm: false,
      note: ''
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.fieldErrors.env).toBeTruthy()
      expect(failed.fieldErrors.replicas).toContain('整数')
      expect(failed.fieldErrors.ratio).toContain('数字')
      expect(failed.fieldErrors.endpoint).toContain('必填')
    }

    // Range validation
    const outOfRange = validateAndConvertElicitationForm(fields, {
      env: 'prod',
      replicas: '99',
      ratio: '1.5',
      endpoint: 'ab',
      confirm: true,
      note: ''
    })
    expect(outOfRange.ok).toBe(false)
    if (!outOfRange.ok) {
      expect(outOfRange.fieldErrors.replicas).toContain('10')
      expect(outOfRange.fieldErrors.ratio).toContain('1')
      expect(outOfRange.fieldErrors.endpoint).toContain('4')
    }
  })

  it('converts valid draft values to typed scalar JSON content and omits empty optional fields', () => {
    const fields = parseMcpElicitationSchema(schema)
    const ok = validateAndConvertElicitationForm(fields, {
      env: 'prod',
      replicas: '3',
      ratio: '0.5',
      endpoint: 'https://api.example.com',
      confirm: false,
      note: '   '
    })
    expect(ok).toEqual({
      ok: true,
      content: {
        env: 'prod',
        replicas: 3,
        ratio: 0.5,
        endpoint: 'https://api.example.com',
        confirm: false
      }
    })
  })

  it('preserves numeric enum types when submitted', () => {
    const numericEnumFields = parseMcpElicitationSchema({
      type: 'object',
      required: ['level'],
      properties: {
        level: {
          type: 'integer',
          enum: [1, 2, 3],
          default: 2
        }
      }
    })
    const initial = buildInitialElicitationValues(numericEnumFields)
    expect(initial.level).toBe('2')

    const result = validateAndConvertElicitationForm(numericEnumFields, initial)
    expect(result).toEqual({
      ok: true,
      content: { level: 2 }
    })
  })
})
