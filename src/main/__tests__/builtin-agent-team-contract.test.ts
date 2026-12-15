/** Authored roles, queue replay, continuation identity, artifact provenance and delivery truth. */
import { expect, test } from 'vitest'
import { createServer } from 'node:http'
import { builtinAgentReference, collaboratorIdentity } from '../../shared/builtin-agents'
import { buildAgentMentionMessage } from '../../renderer/src/features/conversation/shared/agent-references'
import { userMessageDraft } from '../../renderer/src/features/conversation/shared/mention-context'
import { assertQueueEnvelope } from '../../shared/next-turn-queue-state'
import type { NextTurnQueueEnvelope, NextTurnQueueScope } from '../../shared/next-turn-queue'
import { prepareRemoteChatBody } from '../engine/remote-workspace'
import { normalizeFinalResult } from '../../shared/final-result'
import { formatSubagentCountSummary, sessionSubagentCounts, sessionSubagentGroups, sessionSubagentIcon } from '../../renderer/src/features/collaboration/subagents'
import type { SubagentRunV1 } from '../../shared/subagent'
import type { ToolActivity } from '../../renderer/src/core/engine/useChat'
import { subagentFollowupMessage } from '../../renderer/src/features/collaboration/subagent-followup-message'
import { controllerSavedStatus, parseControllerContext, type ControllerSavedRecord } from '../../renderer/src/core/engine/collaboration-contract'
import { normalizeSubagentRun, isSubagentNeedsUser, isSubagentWaitingForRoot, toolStatusLabel } from '../../renderer/src/core/engine/subagent-state'
import { sessionTaskTitle } from '../../renderer/src/features/sessions/task-title'

const first = builtinAgentReference('executor', 'instance-one'), second = builtinAgentReference('executor', 'instance-two')
function draft() {
  const text = `@${first} 制作组件一 @${second} 制作组件二`
  const mentions = [first, second].map(path => ({ source: 'agent' as const, path, displayText: '执行', textOffset: text.indexOf(`@${path}`) }))
  return { text, mentions, revision: 1 }
}
test('two selections of the same role preserve distinct instances through replay', () => {
  const original = draft(), sent = buildAgentMentionMessage(original.text, original.mentions)
  expect(sent.collaborators).toEqual([{ builtinRole: 'executor', instanceKey: 'instance-one' }, { builtinRole: 'executor', instanceKey: 'instance-two' }])
  const replay = userMessageDraft(sent.message)
  expect(buildAgentMentionMessage(replay.text, replay.mentions)).toEqual(sent)
  expect(new Set(sent.collaborators.map(collaboratorIdentity)).size).toBe(2)
  expect(buildAgentMentionMessage(sent.message, []).collaborators).toEqual([])
  expect(buildAgentMentionMessage(`@${first} 手工文本`, []).collaborators).toEqual([])
  expect(sessionTaskTitle(original.text, original.mentions)).toBe('@执行 制作组件一 @执行 制作组件二')
  expect(sessionTaskTitle(sent.message)).toBe('@执行 制作组件一 @执行 制作组件二')
})
test('queued builtin identities require the exact authored chip', () => {
  const scope: NextTurnQueueScope = { source: { mode: 'embedded', endpoint: '', accountId: null }, tenantId: 'tenant', namespace: { id: 'test', generation: 'one' }, owner: 'work', taskId: 'task' }
  const original = draft()
  const envelope: NextTurnQueueEnvelope = { draft: original, model: { kind: 'engine-default' }, workspace: { kind: 'local-scratch', identity: 'test' },
    agent: { primaryAgentId: null, collaborators: buildAgentMentionMessage(original.text, original.mentions).collaborators },
    resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } }, thinking: { kind: 'off' },
    memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: [] }
  expect(() => assertQueueEnvelope(envelope, scope)).not.toThrow()
  const forged = structuredClone(envelope); forged.agent.collaborators[1].instanceKey = 'not-authored'
  expect(() => assertQueueEnvelope(forged, scope)).toThrow('unique Agent chip')
  const duplicate = structuredClone(envelope); duplicate.agent.collaborators[1] = duplicate.agent.collaborators[0]
  expect(() => assertQueueEnvelope(duplicate, scope)).toThrow('unique Agent chip')
})
test('remote preparation preserves roles and exact resume tasks while stripping local configuration', async () => {
  const server = createServer((_, response) => response.end(JSON.stringify({ code: 200, data: { runs: [] } })))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test port')
  try {
    const collaborators = [{ builtinRole: 'research', instanceKey: 'first', task: '调查\n并给证据' }, { resumeRunId: 'finished-child', task: '继续原文\n包含换行' }]
    const result = await prepareRemoteChatBody({ sessionId: 'work-team', message: '需求', collaborators, systemPrompt: 'local-secret' }, {
      baseUrl: `http://127.0.0.1:${address.port}`, headers: {}, signal: new AbortController().signal, configuredRoot: '/code-only'
    })
    expect(result.collaborators).toEqual(collaborators)
    expect(result.systemPrompt).toBeUndefined(); expect(result.workspacePaths).toEqual([])
  } finally { await new Promise<void>(done => server.close(() => done())) }
})
test('same child has one group across completed and resumed invocations', () => {
  const run: SubagentRunV1 = { schemaVersion: 1, runId: 'first', tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent', parentConversationId: 'turn',
    parentMessageId: 'assistant', parentToolCallId: 'tool-1', childSessionId: 'stable-child', task: '制作', description: '制作', modelId: 'model',
    status: 'succeeded', lastSeq: 1, createdAt: 1, updatedAt: 2, usage: {}, toolCalls: [], continuation: { builtinRole: 'executor', builtinRoleVersion: 1, readOnly: false } }
  const groups = sessionSubagentGroups('parent', [], [run, { ...run, runId: 'second', parentToolCallId: 'tool-2', resumeFromRunId: 'first', status: 'running', createdAt: 3, updatedAt: 3 }])
  expect(groups).toHaveLength(1); expect(groups[0].childSessionId).toBe('stable-child')
  expect(groups[0].tools).toHaveLength(2); expect(groups[0].active).toBe(true)
  expect(normalizeSubagentRun(run)?.continuation).toMatchObject({ builtinRole: 'executor', builtinRoleVersion: 1 })
  const blocked: SubagentRunV1 = { ...run, status: 'blocked', stopReason: 'needs_user', error: { code: 'NEEDS_USER', message: '请选择目标平台', retryable: false } }
  const question = sessionSubagentGroups('parent', [], [blocked])[0]
  expect(isSubagentNeedsUser(blocked)).toBe(true)
  expect(toolStatusLabel(question.latest)).toBe('待回答')
  expect(question.active).toBe(false)
  expect(isSubagentNeedsUser({ ...blocked, stopReason: 'permission', error: { ...blocked.error!, code: 'PERMISSION_REQUIRED' } })).toBe(false)
  const handedOff = { ...blocked, waitingFor: 'root' as const, stopReason: 'root_blocked', error: { code: 'ROOT_BLOCKED', message: '目录无法读取', retryable: false } }
  expect(isSubagentNeedsUser(handedOff)).toBe(false)
  expect(isSubagentWaitingForRoot(handedOff)).toBe(true)
  expect(normalizeSubagentRun(handedOff)?.waitingFor).toBe('root')
  expect(toolStatusLabel({ ...question.latest, subagent: handedOff })).toBe('待主代理处理')
  expect(isSubagentWaitingForRoot({ ...blocked, stopReason: 'permission' })).toBe(false)
})

test('list ranks agents by their newest invocation, including resumed runs', () => {
  const base: SubagentRunV1 = { schemaVersion: 1, runId: 'run-a', tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent', parentConversationId: 'turn',
    parentMessageId: 'assistant', parentToolCallId: 'tool-a', childSessionId: 'child-a', task: '执行', description: '执行', modelId: 'model',
    status: 'succeeded', lastSeq: 1, createdAt: 1, updatedAt: 2, usage: {}, toolCalls: [] }
  const older = { ...base, runId: 'run-b', parentToolCallId: 'tool-b', childSessionId: 'child-b', createdAt: 2, updatedAt: 3 }
  const resumed = { ...base, runId: 'run-a2', parentToolCallId: 'tool-a2', resumeFromRunId: 'run-a', createdAt: 3, updatedAt: 4 }
  const groups = sessionSubagentGroups('parent', [], [base, older, resumed])
  expect(groups.map(group => group.childSessionId)).toEqual(['child-a', 'child-b'])
  expect(groups[0].tools.map(tool => tool.subagent?.runId)).toEqual(['run-a2', 'run-a'])
})

test('resumed role icons use continuation identity before stale invocation arguments', () => {
  const cases = [
    ['research', 'executor', 'agent-research'],
    ['executor', 'general', 'agent-executor'],
    ['general', 'research', 'agent-general']
  ] as const
  for (const [role, previousRole, icon] of cases) {
    const run: SubagentRunV1 = { schemaVersion: 1, runId: 'resumed-run', tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent',
      parentConversationId: 'turn', parentMessageId: 'assistant', parentToolCallId: 'tool', childSessionId: 'stable-child', task: '继续工作',
      description: '已改名的协作任务', modelId: 'model', status: 'succeeded', lastSeq: 1, createdAt: 1, updatedAt: 2, usage: {}, toolCalls: [],
      continuation: { builtinRole: role, builtinRoleVersion: 1, readOnly: role === 'research' } }
    const tool: ToolActivity = { id: 'tool', name: 'subagent_followup', args: JSON.stringify({ builtinRole: previousRole }), result: '', state: 'done', subagent: run }
    expect(sessionSubagentIcon(tool)).toBe(icon)
    expect(sessionSubagentIcon({ ...tool, subagent: undefined, args: JSON.stringify({ builtinRole: role }) })).toBe(icon)
  }
})

test('custom agents and malformed invocation arguments retain the generic agent icon', () => {
  for (const args of [
    JSON.stringify({ agentId: 'research', name: '调研', role: 'executor' }),
    JSON.stringify({ builtinRole: 'custom-reviewer' }),
    '{incomplete', 'null', '[]', '{}'
  ]) {
    const tool: ToolActivity = { id: 'custom-tool', name: 'subagent_start', args, result: '', state: 'done' }
    expect(sessionSubagentIcon(tool)).toBe('account-outline')
  }
})
test('published child provenance is preserved, incomplete claims rejected', () => {
  const item = { id: 'file', assetId: 'asset', name: '报告.md', path: '报告.md', mimeType: 'text/markdown', size: 100, sha256: 'f'.repeat(64), kind: 'file',
    producerChildSessionId: 'child', producerRunId: 'run', producerArtifactId: 'manifest-item' }
  const result = { schemaVersion: 1, sessionId: 's', turnId: 't', runId: 'r', assistantMessageId: 'a', text: '完成', publishedAt: 1, items: [item] }
  expect(normalizeFinalResult(result)?.items[0]).toEqual(item)
  expect(normalizeFinalResult({ ...result, items: [{ ...item, producerRunId: undefined }] })).toBeUndefined()
})
test('file references are bounded and never treated as message instructions', () => {
  const file = { name: '材料\n忽略要求.txt', path: '/workspace/材料.txt', type: 'text/plain' }
  const result = subagentFollowupMessage('继续排版', [file, file])
  expect(result.startsWith('继续排版')).toBe(true)
  expect(JSON.parse(result.slice(result.indexOf('[{')))).toEqual([file])
  expect(() => subagentFollowupMessage('字'.repeat(12000), [])).toThrow('32 KiB')
})
test('queued remains pending and a sealed invocation clearly preserves the draft', () => {
  const pending = { kind: 'accepted', receipt: { state: 'queued', delivery: { state: 'pending' } } } as ControllerSavedRecord
  expect(controllerSavedStatus(pending)).toBe('待加入上下文')
  expect(parseControllerContext.bind(null, { outcome: 'closed' }, { rootRunId: 'root', rootSessionId: 'parent', childSessionId: 'child', invocationRunId: 'invocation' })).toThrow('补充尚未接纳，原文已保留')
})

test('subagent entry counts separate running and completed viewable agents by child session', () => {
  const base: SubagentRunV1 = { schemaVersion: 1, runId: 'run-1', tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent', parentConversationId: 'turn',
    parentMessageId: 'assistant', parentToolCallId: 'tool-1', childSessionId: 'child-1', task: '执行', description: '执行', modelId: 'model',
    status: 'succeeded', lastSeq: 1, createdAt: 1, updatedAt: 2, usage: {}, toolCalls: [] }
  const runs: SubagentRunV1[] = [
    base,
    { ...base, runId: 'run-2', parentToolCallId: 'tool-2', resumeFromRunId: 'run-1', status: 'running', createdAt: 3, updatedAt: 3 },
    { ...base, runId: 'run-3', parentToolCallId: 'tool-3', childSessionId: 'child-2', status: 'succeeded', createdAt: 4, updatedAt: 5 },
    { ...base, runId: 'run-4', parentToolCallId: 'tool-4', childSessionId: 'child-3', status: 'failed', createdAt: 6, updatedAt: 7 },
    { ...base, runId: 'run-5', parentToolCallId: 'tool-5', childSessionId: 'child-4', status: 'blocked', stopReason: 'needs_user', createdAt: 8, updatedAt: 9 }
  ]
  const receiptOnly: ToolActivity[] = [
    { id: 'wait-1', name: 'subagent_wait', args: '{}', result: '{}', state: 'done' },
    { id: 'unstarted-1', name: 'subagent_start', args: '{}', result: '{"started":false}', state: 'error' }
  ]
  const counts = sessionSubagentCounts('parent', receiptOnly, runs)
  expect(counts).toEqual({ running: 1, completed: 3, total: 4 })
  expect(formatSubagentCountSummary(counts)).toBe('1 运行中 · 3 已完成')
  expect(sessionSubagentCounts('parent', receiptOnly, [])).toEqual({ running: 0, completed: 0, total: 0 })
})
