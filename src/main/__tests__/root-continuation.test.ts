/** Exact continuation admission and UI ownership, using isolated local journals only. */
import { test, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { canonicalAdmissionJson, freezeQueueRequest, assertFrozenQueueRequest, parseExactContinuation, parseAdmissionContext, queueTransport, type AdmissionContext, type ExactAdmission } from '../next-turn-admission-protocol'
import { NextTurnDispatcher, type QueueDispatchGateway } from '../next-turn-dispatcher'
import { NextTurnQueueStore } from '../next-turn-queue-store'
import { NextTurnQueueMutationService } from '../next-turn-queue-service'
import type { NextTurnQueueEnvelope, NextTurnQueueScope, QueueContinuationTarget } from '../../shared/next-turn-queue'
import type { RootRun } from '../../shared/root-run'
import type { ChatMessage } from '../../renderer/src/core/engine/useChat'
import { applyRootRun, mergeRootRun, normalizeRootRun } from '../../renderer/src/core/engine/root-run-state'
import { isDeferredTool, isNotExecutedTool, toolStatusLabel } from '../../renderer/src/core/engine/subagent-state'
import { sessionToolFeedback } from '../../renderer/src/features/conversation/tool-feedback'
import { reducePayload } from '../../renderer/src/core/engine/chat-payload'
import { sessionMessageTimeline } from '../../renderer/src/features/conversation/message-timeline'
import { replayMessages } from '../../renderer/src/core/engine/chat-history'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from '../../renderer/src/core/engine/chat-recovery'
import { sessionConversationGroups, sessionConversationEntries } from '../../renderer/src/features/conversation/conversation-turns'
import { continuationObserved, continuationTarget, sessionTaskRestart } from '../../renderer/src/features/sessions/task-restart'
import { idleRootChanged } from '../../renderer/src/core/engine/idle-root-discovery'
import { normalizeSessionTaskActivity, pollSessionTaskStatuses, createSessionStatusDiscovery, sessionTaskActivityFromRun, sessionTaskRunPatch, type SessionStatusTask } from '../../renderer/src/features/sessions/status-poller'

const scope: NextTurnQueueScope = { source: { mode: 'embedded', endpoint: '', accountId: null }, tenantId: 'tenant', namespace: { id: 'db', generation: 'one' }, owner: 'work', taskId: 'task' }
const target: QueueContinuationTarget = { runId: 'root', attemptId: 'attempt-1', version: 3, turnId: 'turn' }
const anchor = (source = target) => ({ runId: source.runId, attemptId: source.attemptId, version: source.version })
const body = (source = target) => ({ sessionId: scope.taskId, continuation: { protocolVersion: 1, namespace: scope.namespace, owner: 'work', predecessor: anchor(source), turnId: source.turnId, ...(source.childRunId ? { childRunId: source.childRunId } : {}) } })
const envelope = (source = target): NextTurnQueueEnvelope => ({ recovery: source, draft: { text: '', revision: 1, mentions: [] }, model: { kind: 'engine-default' }, workspace: { kind: 'local-workspace', identity: 'D:/isolated' }, agent: { primaryAgentId: null, collaborators: [] }, resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } }, thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: [] })
const initial = (): RootRun => ({ schemaVersion: 1, runId: 'root', attemptId: 'attempt-1', sessionId: 'task', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'old-assistant', status: 'cancelled', seq: 1, version: 3, createdAt: 1, updatedAt: 3, finishedAt: 3, workspacePaths: ['D:/isolated'], pending: [] })
function resumed(): RootRun {
  const old = initial()
  return { ...old, attemptId: 'attempt-2', assistantMessageId: 'new-assistant', status: 'running', version: 4, updatedAt: 4, startedAt: 4, finishedAt: undefined,
    continuationReceipt: { protocolVersion: 1, rootRunId: old.runId, sessionId: old.sessionId, turnId: old.turnId, requestKey: 'continue-key', attemptId: 'attempt-2', previousAttemptId: old.attemptId!, rootVersion: 4, rootSequence: 1, acceptedAt: 4, assistantIdentityKind: 'continuation-segment', assistantAnchorId: old.assistantMessageId, assistantMessageId: 'new-assistant', userMessageId: old.userMessageId } }
}
function exactWire(frozen: ReturnType<typeof freezeQueueRequest>, run = resumed()) {
  const request = JSON.parse(frozen.wireBody!).continuation
  return { protocolVersion: 1, status: 'accepted', receipt: { ...request, ...run.continuationReceipt, requestKey: request.requestKey, bodyDigest: request.bodyDigest }, run }
}

test('retired Code journal ownership is rejected instead of becoming a Work admission', () => {
  const retired = { ...scope, owner: 'code' as const }
  const before = JSON.stringify(retired)
  expect(() => queueTransport(retired.owner)).toThrow('不会自动投递')
  expect(() => parseAdmissionContext({ protocolVersion: 1, sessionId: scope.taskId,
    transport: { toolProfile: 'code', runLifetime: 'durable', subagentProtocol: 2 } }, scope.taskId, retired.owner)).toThrow('不会自动投递')
  const context = { protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
    root: null, predecessor: null, transport: queueTransport('work') }
  expect(() => parseAdmissionContext(context, scope.taskId, retired.owner)).toThrow('不会自动投递')
  expect(parseAdmissionContext(context, scope.taskId, 'work').transport).toEqual(queueTransport('work'))
  expect(() => parseAdmissionContext({ ...context, root: undefined }, scope.taskId, 'work')).toThrow('not an object')
  expect(() => freezeQueueRequest(retired, { sessionId: scope.taskId, message: '旧队列原文' }, 1, null)).toThrow()
  expect(JSON.stringify(retired)).toBe(before)
  expect(queueTransport(scope.owner)).toEqual({ toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 })
})

test('continued attempt updates task status and timing while old attempt observations stay terminal', () => {
  const stopped: SessionStatusTask = { id: 'task', status: 'stopped', updatedAt: 3,
    activity: sessionTaskActivityFromRun({ run: initial() }, 'task') }
  const next = sessionTaskRunPatch(stopped, { run: resumed() }, 10)
  expect(next).toMatchObject({ status: 'running', activity: { runId: 'root', attemptId: 'attempt-2', version: 4 }, runStartedAt: 4 })
  expect(normalizeSessionTaskActivity(JSON.parse(JSON.stringify(next!.activity)))).toMatchObject({ attemptId: 'attempt-2' })
  expect(sessionTaskRunPatch({ ...stopped, ...next! }, { run: initial() }, 11)).toBeUndefined()
  expect(sessionTaskRunPatch(stopped, { run: { ...initial(), status: 'running', version: 4 } }, 11)).toBeUndefined()
  expect(sessionTaskRunPatch(stopped, { run: { ...resumed(), version: 3 } }, 11)).toBeUndefined()
  expect(sessionTaskRunPatch(stopped, { run: { ...resumed(), attemptId: undefined } }, 11)).toBeUndefined()
  const legacy = { ...stopped, activity: { ...stopped.activity!, attemptId: undefined } }
  expect(sessionTaskRunPatch(legacy, { run: resumed() }, 11)?.status).toBe('running')
})

test('durable source-guard waits are counted apart from real approvals', () => {
  const sourceWait = { requestId: 'req-source', kind: 'permission' as const, toolCallId: 'call-source', toolName: 'write_file',
    args: { path: 'D:/isolated/app.ts' }, options: ['pause', 'recheck', 'rebuild', 'skip'], status: 'pending' as const,
    sourceChangeWait: { mode: 'external-writer', startedAt: 1, pollMs: 1000, stableWindowMs: 1000, blockers: [{ kind: 'run', id: 'other-root', status: 'running' }] } }
  const approval = { requestId: 'req-approval', kind: 'permission' as const, toolCallId: 'call-approval', toolName: 'execute_cmd', args: {}, status: 'pending' as const }
  const waitingRun = { ...initial(), status: 'waiting' as const, version: 4, updatedAt: 4, pending: [sourceWait, approval] }
  const activity = sessionTaskActivityFromRun({ run: waitingRun }, 'task')
  expect(activity).toMatchObject({ status: 'waiting', pendingAsk: 0, pendingPermission: 1, pendingSourceWait: 1 })
  // Answered entries never count, and a source choice without a wait payload
  // still needs a user decision, so it stays an approval.
  const answered = sessionTaskActivityFromRun({ run: { ...waitingRun, pending: [{ ...sourceWait, status: 'answered' as const }, { ...sourceWait, requestId: 'req-choice', toolCallId: 'call-choice', sourceChangeWait: undefined }] } }, 'task')
  expect(answered).toMatchObject({ pendingPermission: 1, pendingSourceWait: 0 })
  // Legacy persisted rows lack the counter; absence hydrates as zero.
  const legacy = normalizeSessionTaskActivity({ ...activity!, pendingSourceWait: undefined })
  expect(legacy).toMatchObject({ pendingPermission: 1, pendingSourceWait: 0 })
  expect(normalizeSessionTaskActivity(JSON.parse(JSON.stringify(activity)))).toMatchObject({ pendingSourceWait: 1 })
})

test('same-run idle discovery recognizes a new attempt even if it completed between probes', () => {
  expect(idleRootChanged('task', initial(), resumed())).toBe(true)
  expect(idleRootChanged('task', initial(), { ...resumed(), status: 'succeeded', version: 5 })).toBe(true)
  expect(idleRootChanged('task', initial(), { ...initial(), status: 'running', version: 4 })).toBe(false)
  expect(idleRootChanged('task', resumed(), initial())).toBe(false)
  expect(idleRootChanged('task', initial(), { ...resumed(), version: 3 })).toBe(false)
  expect(idleRootChanged('task', initial(), { ...resumed(), userMessageId: 'foreign-user' })).toBe(false)
  expect(idleRootChanged('task', initial(), { ...resumed(), seq: 2 })).toBe(false)
})

test('background polling discovers continuation from a stopped sidebar row', async () => {
  let task: SessionStatusTask = { id: 'task', status: 'stopped', updatedAt: 3,
    activity: sessionTaskActivityFromRun({ run: initial() }, 'task') }
  const applied: string[] = []
  await pollSessionTaskStatuses({ tasks: () => [task], revision: () => 0, shouldPoll: () => true,
    isCurrent: () => true, request: async () => ({ run: resumed() }), discovery: createSessionStatusDiscovery(), now: () => 10,
    apply: (id, status, activity, response) => { applied.push(id); task = { ...task, ...sessionTaskRunPatch(task, response, 10)!, status, activity } } })
  expect(applied).toEqual(['task'])
  expect(task).toMatchObject({ status: 'running', activity: { attemptId: 'attempt-2', version: 4 } })
})

test('continuation freezes only source authority, hashes child selection and rejects user replay or altered identities', () => {
  const frozen = freezeQueueRequest(scope, body(), 1, anchor())
  const wire = JSON.parse(assertFrozenQueueRequest(scope, frozen))
  expect(Object.keys(wire).sort()).toEqual(['continuation', 'sessionId'])
  expect(wire.message).toBeUndefined()
  expect(wire.admission).toBeUndefined()
  const selector = body().continuation
  expect(frozen.bodyDigest).toBe(createHash('sha256').update(canonicalAdmissionJson({ selector, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 }, body: { sessionId: 'task' } })).digest('hex'))
  expect(() => freezeQueueRequest(scope, { ...body(), message: 'continue' }, 1, anchor())).toThrow()
  expect(() => assertFrozenQueueRequest(scope, { ...frozen, wireBody: frozen.wireBody!.replace('attempt-1', 'attacker') })).toThrow()
  const child = freezeQueueRequest(scope, body({ ...target, childRunId: 'child' }), 1, anchor())
  expect(child.bodyDigest).not.toBe(frozen.bodyDigest)
  expect(JSON.parse(child.wireBody!).continuation.childRunId).toBe('child')
})

test('exact receipt accepts a new attempt on the same run and rejects latest-attempt substitution', () => {
  const frozen = freezeQueueRequest(scope, body(), 1, anchor()), accepted = exactWire(frozen)
  expect(parseExactContinuation(accepted, scope, frozen)).toMatchObject({ status: 'accepted', receipt: { runId: 'root', attemptId: 'attempt-2', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'new-assistant' } })
  expect(() => parseExactContinuation({ ...accepted, run: { ...accepted.run, attemptId: 'attempt-3' } }, scope, frozen)).toThrow()
  expect(() => parseExactContinuation({ ...accepted, receipt: { ...accepted.receipt, childRunId: 'foreign-child' } }, scope, frozen)).toThrow()
})

test('an inline permission keeps only its waiting tool at the original position', () => {
  const rows = [
    { id: 'user', role: 'user', content: '先读后写', conversationId: 'turn', metadata: { rootRunId: 'root' } },
    { id: 'read-call', role: 'assistant', content: '', conversationId: 'turn', metadata: { rootRunId: 'root' }, toolCall: { id: 'read', name: 'read_file', args: { path: 'input.txt' } } },
    { id: 'read-result', role: 'tool', toolCallId: 'read', content: '已读取', success: true, conversationId: 'turn', metadata: { rootRunId: 'root' } },
    { id: 'command-call', role: 'assistant', content: '', conversationId: 'turn', metadata: { rootRunId: 'root' }, toolCall: { id: 'command', name: 'execute_cmd', args: { command: 'node', args: ['write.js'] } } }
  ]
  const run: RootRun = { ...initial(), assistantMessageId: 'assistant', status: 'waiting', version: 4, updatedAt: 4, finishedAt: undefined,
    pending: [{ requestId: 'permission', toolCallId: 'command', toolName: 'execute_cmd', kind: 'permission', args: { command: 'node', args: ['write.js'] }, description: '请确认', status: 'pending' }] }
  const messages = replayMessages(rows), waiting = applyRootRun(messages, run)
  const timelineIds = (source: ChatMessage[]): string[] => source.flatMap(message => sessionMessageTimeline(message).flatMap(segment => segment.kind === 'tools' ? segment.tools.map(tool => tool.id) : []))
  expect(timelineIds(waiting)).toEqual(['read', 'command'])
  const assistant = waiting.find(message => message.role === 'assistant')!
  expect(assistant.tools.find(tool => tool.id === 'command')).toMatchObject({ state: 'waiting' })
  expect(assistant.tools.find(tool => tool.id === 'command')?.hidden).toBeUndefined()
  expect(assistant.interactions).toHaveLength(1)
  const answered = { ...run, status: 'running' as const, version: 5, pending: run.pending.map(item => ({ ...item, status: 'answered' as const, output: 'approved' })) }
  const resumed = applyRootRun(waiting, answered)
  expect(timelineIds(resumed)).toEqual(['read', 'command'])
  expect(resumed.find(message => message.role === 'assistant')!.tools.find(tool => tool.id === 'command')).toMatchObject({ hidden: undefined })

  const live = reducePayload(assistant, { permissionRequest: { requestId: 'command', toolName: 'execute_cmd', args: { command: 'node', args: ['write.js'] }, description: '请确认' } })
  expect(timelineIds([live])).toEqual(['read', 'command'])
  const started = reducePayload(live, { toolStart: { id: 'command', name: 'execute_cmd', args: { command: 'node', args: ['write.js'] } } })
  expect(timelineIds([started])).toEqual(['read', 'command'])
  expect(started.tools.find(tool => tool.id === 'command')).toMatchObject({ state: 'running', hidden: undefined })
})

test('answered runs and cold history preserve a real command result', () => {
  const rows = [
    { id: 'user', role: 'user', content: '执行命令', conversationId: 'turn', metadata: { rootRunId: 'root' } },
    { id: 'command-call', role: 'assistant', content: '', conversationId: 'turn', metadata: { rootRunId: 'root' }, toolCall: { id: 'command', name: 'execute_cmd', args: { command: 'node', args: ['check.js'] } } }
  ]
  const waitingRun: RootRun = { ...initial(), assistantMessageId: 'assistant', status: 'waiting', version: 4, updatedAt: 4, finishedAt: undefined,
    pending: [{ requestId: 'permission', toolCallId: 'command', toolName: 'execute_cmd', kind: 'permission', args: { command: 'node', args: ['check.js'] }, description: '请确认', status: 'pending' }] }
  const answeredRun = (status: RootRun['status'], version: number): RootRun => ({ ...waitingRun, status, version, updatedAt: version,
    pending: waitingRun.pending.map(item => ({ ...item, status: 'answered' as const, output: 'approved' })) })

  for (const success of [false, true]) {
    const waiting = applyRootRun(replayMessages(rows), waitingRun)
    const approved = applyRootRun(waiting, answeredRun('running', 5))
    const started = reducePayload(approved[0], { toolStart: { id: 'command', name: 'execute_cmd', args: { command: 'node', args: ['check.js'] } } })
    const finished = reducePayload(started, { toolEnd: { id: 'command', name: 'execute_cmd', output: success ? '通过' : '失败', success, finishedAt: 8 } })
    const expectedState = success ? 'done' : 'error'
    expect(finished.tools[0]).toMatchObject({ state: expectedState, result: success ? '通过' : '失败' })
    for (const [version, status] of [[6, 'running'], [7, 'succeeded'], [8, 'cancelled'], [9, 'interrupted']] as const) {
      // Late root observations are not new tool results and must not erase its receipt.
      expect(applyRootRun([finished], answeredRun(status, version))[0].tools[0]).toMatchObject({ state: expectedState, finishedAt: 8 })
    }

    const history = [...rows, { id: 'command-result', role: 'tool', toolCallId: 'command', content: success ? '通过' : '失败', success, conversationId: 'turn', createdAt: 8, metadata: { rootRunId: 'root' } }]
    const restored = applyRootRun(replayMessages(history), answeredRun('running', 5))
    const assistant = restored.find(message => message.role === 'assistant')!
    expect(assistant.tools[0]).toMatchObject({ state: expectedState, result: success ? '通过' : '失败' })
    expect(applyRootRun(restored, answeredRun('succeeded', 6)).find(message => message.role === 'assistant')!.tools[0]).toMatchObject({ state: expectedState })
  }
})

test('permission decisions without a tool result retain their interrupted or rejected state', () => {
  const message: ChatMessage = { id: 'assistant', role: 'assistant', content: '', thinking: '', tools: [{ id: 'command', name: 'execute_cmd', args: {}, state: 'waiting' }], items: [{ kind: 'tool', id: 'command' }], status: 'waiting', createdAt: 1, runId: 'root', conversationId: 'turn' }
  const decision = (status: RootRun['status'], output: string): RootRun => ({ ...initial(), assistantMessageId: 'assistant', status, version: 5,
    pending: [{ requestId: 'permission', toolCallId: 'command', toolName: 'execute_cmd', kind: 'permission', args: {}, status: 'answered', output }] })
  expect(applyRootRun([message], decision('running', 'rejected'))[0].tools[0]).toMatchObject({ state: 'cancelled', result: 'rejected' })
  expect(applyRootRun([message], decision('cancelled', 'approved'))[0].tools[0]).toMatchObject({ state: 'cancelled', result: 'approved' })
  const running = { ...message, tools: [{ ...message.tools[0], state: 'running' as const }] }
  expect(applyRootRun([running], { ...initial(), status: 'cancelled', version: 5 })[0].tools[0]).toMatchObject({ state: 'cancelled', error: '工具未报告最终结果' })
  expect(applyRootRun([running], { ...initial(), status: 'interrupted', version: 5 })[0].tools[0]).toMatchObject({ state: 'interrupted', error: '工具未报告最终结果' })
})

test('deferred siblings restore in place and settle as not executed without becoming interruptions', () => {
  const message: ChatMessage = { id: 'assistant', role: 'assistant', content: '', thinking: '', status: 'waiting', createdAt: 1,
    runId: 'root', conversationId: 'turn', tools: [{ id: 'later', name: 'execute_cmd', args: { original: true }, state: 'unknown' }],
    items: [{ kind: 'tool', id: 'later' }] }
  const run: RootRun = { ...initial(), assistantMessageId: 'assistant', status: 'waiting', deferredToolCallIds: ['later'], pending: [], version: 4 }
  const waiting = applyRootRun([message], run)
  expect(waiting[0].tools[0]).toMatchObject({ state: 'waiting', metadata: { deferred: true, waitingReason: 'batch_waiting' } })
  expect(isDeferredTool(waiting[0].tools[0])).toBe(true)
  expect(toolStatusLabel(waiting[0].tools[0])).toBe('待继续')
  expect(sessionToolFeedback(waiting[0].tools[0])).toMatchObject({ kind: 'deferred', label: '待继续' })
  const received = reducePayload(waiting[0], { toolResult: { toolCallId: 'later', status: 'waiting', finishedAt: 99,
    metadata: { status: 'waiting', deferred: true, waitingReason: 'batch_waiting' } } })
  expect(received.tools[0].finishedAt).toBeUndefined()
  const started = reducePayload(received, { toolStart: { id: 'later', name: 'execute_cmd', args: { original: true } } })
  expect(started.tools).toHaveLength(1)
  expect(started.tools[0]).toMatchObject({ state: 'running', finishedAt: undefined, error: undefined })
  expect(started.tools[0].metadata).not.toMatchObject({ deferred: true, waitingReason: 'batch_waiting' })
  for (const status of ['cancelled', 'succeeded', 'failed', 'interrupted'] as const) {
    expect(applyRootRun(waiting, { ...run, status, version: 5 })[0].tools[0]).toMatchObject({ state: 'cancelled',
      metadata: { notExecuted: true, notExecutedReason: status === 'cancelled' ? 'run_cancelled' : 'run_ended' } })
    expect(isNotExecutedTool(applyRootRun(waiting, { ...run, status, version: 5 })[0].tools[0])).toBe(true)
    expect(toolStatusLabel(applyRootRun(waiting, { ...run, status, version: 5 })[0].tools[0])).toBe('未执行')
    expect(sessionToolFeedback(applyRootRun(waiting, { ...run, status, version: 5 })[0].tools[0])).toMatchObject({ kind: 'not-executed', label: '未执行' })
  }
  expect(normalizeRootRun({ ...run, deferredToolCallIds: ['later', 7] })?.deferredToolCallIds).toBeUndefined()
})

test('multi-pending SSE frames accumulate all interactions and keep approved tools waiting until siblings finish', () => {
  const base: ChatMessage = {
    id: 'assistant-multi',
    role: 'assistant',
    content: '',
    thinking: '',
    tools: [
      { id: 'cmd-1', name: 'execute_cmd', args: { command: 'echo hi' }, state: 'running' },
      { id: 'ask-1', name: 'ask_user', args: { question: '选一个？', options: [{ label: 'A' }, { label: 'B' }] }, state: 'running' },
      { id: 'ask-2', name: 'ask_user', args: { question: '多选？', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true }, state: 'running' }
    ],
    items: [
      { kind: 'tool', id: 'cmd-1' },
      { kind: 'tool', id: 'ask-1' },
      { kind: 'tool', id: 'ask-2' }
    ],
    status: 'streaming',
    createdAt: 1,
    runId: 'root-multi',
    turnId: 'turn-multi',
    attemptId: 'attempt-1'
  }
  const afterCmdAlias = reducePayload(base, { ask_user: { toolCallId: 'cmd-1', question: '允许？', options: ['approved', 'rejected'] } })
  const afterCmdPerm = reducePayload(afterCmdAlias, { permissionRequest: { requestId: 'cmd-1', toolCallId: 'cmd-1', toolName: 'execute_cmd', args: { command: 'echo hi' }, description: '允许执行命令？' } })
  const afterAsk1 = reducePayload(afterCmdPerm, { ask_user: { toolCallId: 'ask-1', requestId: 'ask-1', question: '选一个？', options: [{ label: 'A' }, { label: 'B' }] } })
  const afterAsk2 = reducePayload(afterAsk1, { ask_user: { toolCallId: 'ask-2', requestId: 'ask-2', question: '多选？', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true } })

  expect(afterAsk2.interactions?.map(item => [item.toolCallId, item.kind])).toEqual([
    ['cmd-1', 'permission'],
    ['ask-1', 'ask'],
    ['ask-2', 'ask']
  ])
  expect(afterAsk2.pending?.toolCallId).toBe('cmd-1')
  expect(afterAsk2.tools.every(tool => tool.state === 'waiting')).toBe(true)
  expect(afterAsk2.tools.find(tool => tool.id === 'cmd-1')?.hidden).toBeUndefined()
  expect(afterAsk2.tools.filter(tool => tool.id !== 'cmd-1').every(tool => tool.hidden === true)).toBe(true)

  const partialRun: RootRun = {
    schemaVersion: 1,
    runId: 'root-multi',
    attemptId: 'attempt-1',
    sessionId: 'task',
    turnId: 'turn-multi',
    userMessageId: 'user-multi',
    assistantMessageId: 'assistant-multi',
    status: 'waiting',
    seq: 1,
    version: 3,
    createdAt: 1,
    updatedAt: 3,
    workspacePaths: ['D:/isolated'],
    pending: [
      { requestId: 'cmd-1', toolCallId: 'cmd-1', toolName: 'execute_cmd', kind: 'permission', args: { command: 'echo hi' }, description: '允许执行命令？', status: 'answered', output: 'approved' },
      { requestId: 'ask-1', toolCallId: 'ask-1', toolName: 'ask_user', kind: 'ask', args: { question: '选一个？', options: [{ label: 'A' }, { label: 'B' }] }, question: '选一个？', status: 'pending' },
      { requestId: 'ask-2', toolCallId: 'ask-2', toolName: 'ask_user', kind: 'ask', args: { question: '多选？', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true }, question: '多选？', status: 'pending' }
    ]
  }
  const applied = applyRootRun([afterAsk2], partialRun)
  expect(applied[0].tools.find(tool => tool.id === 'cmd-1')).toMatchObject({ state: 'waiting', hidden: undefined })
  expect(applied[0].tools.find(tool => tool.id === 'ask-1')).toMatchObject({ state: 'waiting', hidden: true })
  expect(applied[0].interactions?.filter(item => item.status === 'pending').map(item => item.requestId)).toEqual(['ask-1', 'ask-2'])
})

test('new attempt preserves partial output and user anchor; stale done cannot close the continued reply', () => {
  const messages: ChatMessage[] = replayMessages([
    { id: 'user', role: 'user', content: '原始任务', conversationId: 'turn', metadata: { rootRunId: 'root' } },
    { id: 'old-assistant', role: 'assistant', content: '已经完成的部分', reasoningContent: '已有思考', conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-1' } }
  ])
  const stopped = applyRootRun(messages, initial()), continued = applyRootRun(stopped, resumed())
  expect(continued.filter(message => message.role === 'user').map(message => message.content)).toEqual(['原始任务'])
  expect(continued.map(message => message.id)).toEqual(['user', 'new-assistant'])
  expect(continued[1].content).toBe('已经完成的部分')
  expect(continued[1].thinking).toBe('已有思考')
  expect(continued[1].attemptId).toBe('attempt-2')
  expect(continued[1].status).toBe('streaming')
  expect(applyRootRun(continued, initial())).toBe(continued)
  expect(mergeRootRun(resumed(), initial()).attemptId).toBe('attempt-2')
  expect(applyRootRun(continued, resumed())).toHaveLength(2)
  expect(sessionConversationGroups(continued)).toHaveLength(1)
  expect(sessionConversationEntries(sessionConversationGroups(continued)[0])).toHaveLength(2)
  expect(continuationTarget(initial())).toEqual(target)
})

test('cold history keeps attempt segments and sums neither duplicate text nor usage', () => {
  const rows = [{ id: 'user', role: 'user', content: '原始任务', conversationId: 'turn', metadata: { rootRunId: 'root' } },
    { id: 'old-assistant', role: 'assistant', content: '同样正文', usage: { promptTokens: 10 }, conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-1' } },
    { id: 'new-assistant', role: 'assistant', content: '同样正文', usage: { promptTokens: 20 }, conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-2' } }]
  const messages = applyRootRun(replayMessages(rows), resumed())
  expect(messages).toHaveLength(2)
  expect(messages[1].content).toBe('同样正文同样正文')
  expect(messages[1].attemptId).toBe('attempt-2')
  expect(messages[1].usage).toMatchObject({ promptTokens: 30 })
})

test('snapshot segment boundaries win over the latest run frame stored before earlier prose', () => {
  const run = resumed()
  const snapshot: ChatRecoverySnapshot = { schemaVersion: 1, source: 'live', sessionId: 'task', eventId: 'stream:8', finished: false,
    run, runs: [run], todos: [], changes: [], history: [
      { id: 'user', role: 'user', content: '原始任务', conversationId: 'turn', metadata: { rootRunId: 'root' } },
      { id: 'old-assistant', role: 'assistant', content: '同样正文', usage: { promptTokens: 10 }, conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-1' } },
      { id: 'new-assistant', role: 'assistant', content: '同样正文', usage: { promptTokens: 20 }, conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-2' } }
    ], projection: [
      { run }, { assistantSegment: { runId: 'root', turnId: 'turn', attemptId: 'attempt-1', messageId: 'old-assistant', createdAt: 1 } },
      { thinking: '旧思考' }, { content: '同样正文' },
      { assistantSegment: { runId: 'root', turnId: 'turn', attemptId: 'attempt-2', messageId: 'new-assistant', createdAt: 4 } },
      { thinking: '新思考' }, { content: '同样正文' }, { usage: { promptTokens: 30 } }
    ] }
  const messages = restoreChatSnapshot(snapshot).messages
  expect(messages.map(message => message.id)).toEqual(['user', 'new-assistant'])
  expect(messages.slice(1).map(message => [message.content, message.thinking, message.attemptId])).toEqual([
    ['同样正文同样正文', '旧思考新思考', 'attempt-2']])
  expect(messages.slice(1).map(message => message.usage)).toMatchObject([{ promptTokens: 30 }])
  expect(sessionConversationGroups(messages)).toHaveLength(1)
})

test('cancelled pending still requires its real decision and cannot use ordinary continue', () => {
  const run = { ...initial(), pending: [{ requestId: 'permission', kind: 'permission' as const, toolCallId: 'write', toolName: 'write_file', args: {}, status: 'pending' as const }] }
  expect(continuationTarget(run)).toBeNull()
  expect(continuationTarget(run, 'child')).toBeNull()
  const messages = applyRootRun(replayMessages([{ id: 'user', role: 'user', content: '任务', conversationId: 'turn', metadata: { rootRunId: 'root' } }]), run)
  expect(messages.at(-1)?.pending).toMatchObject({ requestId: 'permission', status: 'pending' })
})

test('an existing Work recovery journal persists submission time across restart and refreshes it on an exact absent retry', async () => {
  const parent = resolve(__dirname, '../../../.e2e-tmp/continuation-journal')
  await mkdir(parent, { recursive: true }); const directory = await mkdtemp(join(parent, 'case-'))
  let current = initial(), posts = 0, loseAck = true
  const submissionTimes: number[] = []
  const accepted = new Map<string, ExactAdmission>()
  const gateway: QueueDispatchGateway = {
    capture: async () => ({ scope, generation: 'one' }), assertCurrent: () => {},
    context: async (): Promise<AdmissionContext> => ({ protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
      predecessor: { runId: current.runId, attemptId: current.attemptId!, version: current.version }, root: { ...current, attemptId: current.attemptId!, workspacePaths: ['D:/isolated'] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } }),
    envelope: async () => { const normal = envelope(); delete normal.recovery; normal.draft.text = 'Later user task'; return normal }, editDraft: original => original,
    recoveryEnvelope: async (_scope, source) => envelope(source),
    prepare: async (_scope, source) => body(source.recovery as QueueContinuationTarget),
    submit: async (_scope, wire) => {
      // The dispatcher stamps the attempt immediately before calling submit, not after the receipt.
      submissionTimes.push(Date.now())
      clock.mockReturnValue(Date.now() + 10)
      const request = JSON.parse(wire).continuation; posts++
      current = { ...resumed(), attemptId: `attempt-${posts + 1}`, version: current.version + 1 }
      accepted.set(request.requestKey, { status: 'accepted', root: { ...current, workspacePaths: ['D:/isolated'] },
        receipt: { runId: current.runId, attemptId: current.attemptId, turnId: current.turnId, userMessageId: current.userMessageId, assistantMessageId: current.assistantMessageId } })
      if (loseAck) { loseAck = false; throw new Error('Lost response after durable acceptance') }
    }, receipt: async (_scope, entry) => accepted.get(entry.frozen.requestKey) ?? { status: 'absent' }
  }
  const create = () => new NextTurnDispatcher(new NextTurnQueueMutationService(new NextTurnQueueStore(directory), gateway), gateway)
  let dispatcher = create()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  try {
    // New Continue actions submit directly. Reconcile a journal created by an older client instead.
    const journal = new NextTurnQueueStore(directory)
    const seedRecovery = async (source: QueueContinuationTarget) => {
      const id = 'recovery-' + source.attemptId
      await journal.mutate(scope, (await journal.read(scope)).state.revision, 'seed-' + id,
        { kind: 'enqueue-recovery', id, envelope: envelope(source), at: Date.now() }, () => {})
    }
    await seedRecovery(target)
    clock.mockReturnValue(Date.now() + 10)
    const lost = await dispatcher.reconcile('task')
    expect(lost.dispatchError).toBe('Lost response after durable acceptance')
    expect(lost.state.entries[0].phase).toBe('admission-unknown'); expect(posts).toBe(1)
    expect(lost.state.entries[0].submittedAt).toBe(submissionTimes[0])
    expect(lost.state.entries[0].submittedAt).not.toBe(lost.state.entries[0].createdAt)
    await dispatcher.close(); dispatcher = create()
    const restored = await dispatcher.read('task')
    expect(restored.state.entries[0].phase).toBe('admission-unknown')
    expect(restored.state.entries[0].submittedAt).toBe(lost.state.entries[0].submittedAt)
    accepted.clear()
    clock.mockReturnValue(Date.now() + 10)
    const observed = await dispatcher.reconcile('task', true)
    expect(posts).toBe(2); expect(observed.state.entries[0].phase).toBe('accepted')
    expect(observed.state.entries[0].submittedAt).toBe(submissionTimes[1])
    expect(observed.state.entries[0].submittedAt).not.toBe(lost.state.entries[0].submittedAt)
    expect(observed.state.entries[0].submittedAt).not.toBe(observed.state.entries[0].createdAt)
    expect(observed.state.entries[0].submittedAt).not.toBe(observed.state.entries[0].startedAt)
    expect(observed.state.entries[0].startedAt).toBe(4)
    expect(continuationObserved(observed.state.entries[0], [{ ...replayMessages([{ id: 'user', role: 'user', content: 'x' }])[0], run: initial() }])).toBe(false)
    const receipt = accepted.values().next().value!
    if (receipt.status !== 'accepted') throw new Error('Expected accepted fixture')
    const draft = { draft: { text: 'Later user task', revision: 1, mentions: [] }, model: { kind: 'engine-default' as const }, resources: envelope().resources, thinking: { kind: 'inherit' as const }, attachments: [] }
    await dispatcher.enqueue('task', observed.state.revision, 'queued-operation', 'queued-next', draft)
    current = { ...current, status: 'cancelled', version: current.version + 1 }
    receipt.root = { ...current, workspacePaths: ['D:/isolated'] }
    await dispatcher.reconcile('task')
    await expect(dispatcher.restart('task', target)).rejects.toThrow('待恢复的任务状态已更新')
    expect(posts).toBe(2)
    await seedRecovery(continuationTarget(current)!)
    const next = await dispatcher.reconcile('task')
    expect(posts).toBe(3); expect(next.state.entries).toHaveLength(3)
    expect(next.state.recoveryBarrier).toBeDefined()
    expect(next.state.entries.find(entry => entry.id === 'queued-next')?.phase).toBe('pending')
    expect(sessionTaskRestart('task', current, next, []).status).toBe('unavailable')
  } finally {
    clock.mockRestore()
    await dispatcher.close()
    if (dirname(resolve(directory)) !== parent) throw new Error('Unsafe test cleanup')
    await rm(directory, { recursive: true, force: true })
  }
})

test('direct continue does not enqueue recovery or deadlock after a failed attempt', async () => {
  const parent = resolve(__dirname, '../../../.e2e-tmp/continuation-journal')
  await mkdir(parent, { recursive: true }); const directory = await mkdtemp(join(parent, 'direct-continue-'))
  let current = initial(), posts = 0, failFirst = true
  const accepted = new Map<string, ExactAdmission>()
  const gateway: QueueDispatchGateway = {
    capture: async () => ({ scope, generation: 'one' }), assertCurrent: () => {},
    context: async (): Promise<AdmissionContext> => ({ protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
      predecessor: { runId: current.runId, attemptId: current.attemptId!, version: current.version }, root: { ...current, attemptId: current.attemptId!, workspacePaths: ['D:/isolated'] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } }),
    envelope: async () => { const normal = envelope(); delete normal.recovery; normal.draft.text = 'Later user task'; return normal }, editDraft: original => original,
    recoveryEnvelope: async (_scope, source) => envelope(source),
    prepare: async (_scope, source) => body(source.recovery as QueueContinuationTarget),
    submit: async (_scope, wire) => {
      const request = JSON.parse(wire).continuation; posts++
      if (failFirst) { failFirst = false; throw new Error('Network timeout before acceptance') }
      current = { ...resumed(), runId: current.runId, attemptId: `attempt-${posts + 1}`, version: current.version + 1 }
      accepted.set(request.requestKey, { status: 'accepted', root: { ...current, workspacePaths: ['D:/isolated'] },
        receipt: { runId: current.runId, attemptId: current.attemptId, turnId: current.turnId, userMessageId: current.userMessageId, assistantMessageId: current.assistantMessageId } })
    }, receipt: async (_scope, entry) => accepted.get(entry.frozen.requestKey) ?? { status: 'absent' }
  }
  const dispatcher = new NextTurnDispatcher(new NextTurnQueueMutationService(new NextTurnQueueStore(directory), gateway), gateway)
  try {
    // 1. First continue fails with network error: throws directly and leaves queue clean.
    await expect(dispatcher.restart('task', target)).rejects.toThrow('Network timeout before acceptance')
    expect(posts).toBe(1)

    // 2. Retrying immediately succeeds without Entry identity was already used or admission-unknown deadlock.
    const continued = await dispatcher.restart('task', target)
    expect(continued.dispatchError).toBeUndefined()
    expect(posts).toBe(2)
    expect(continued.state.entries).toHaveLength(0)
    expect(continued.state.removed).toHaveLength(0)
  } finally {
    await dispatcher.close()
    if (dirname(resolve(directory)) !== parent) throw new Error('Unsafe test cleanup')
    await rm(directory, { recursive: true, force: true })
  }
})

