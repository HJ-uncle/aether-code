/** Pure unit tests for conversation fork protocol whitelist, anchor extraction, title/task construction, and unread suppression. */
import { expect, test } from '@playwright/test'
import { remoteRequestError } from '../src/main/engine/protocol'
import {
  buildConversationForkAnchor,
  buildForkedSessionTask,
  buildSessionForkIndex,
  canForkAssistantReply,
  findForkOriginAnchorIndex,
  findMessageIndexForReveal,
  forkedSessionTitle,
  forkOriginFromEngine,
  getForkChildren,
  matchForkChildrenForMessage,
  resolveForkParent,
  revealTargetForBranch,
  revealTargetForParent,
  type ConversationForkResponse
} from '../src/renderer/src/features/sessions/conversation-fork'
import { getSessionState, updateSessionState, type SessionTask } from '../src/renderer/src/features/sessions/state'

test('remote protocol whitelist permits POST /conversation/fork and rejects unknown conversation mutations', () => {
  expect(remoteRequestError('remote', 'POST', '/conversation/fork')).toBeNull()
  expect(remoteRequestError('remote', 'POST', '/api/v1/conversation/fork')).toBeNull()
  expect(remoteRequestError('remote', 'POST', '/conversation/fork-other')).not.toBeNull()
})

test('buildConversationForkAnchor accepts only settled succeeded assistant replies with persisted identifiers', () => {
  expect(buildConversationForkAnchor({
    id: 'msg-asst-1',
    role: 'assistant',
    status: 'done',
    conversationId: 'turn-1',
    runId: 'run-1',
    run: {
      runId: 'run-1',
      sessionId: 'work-src',
      turnId: 'turn-1',
      userMessageId: 'msg-user-1',
      assistantMessageId: 'msg-asst-run-1',
      status: 'succeeded',
      seq: 1,
      version: 2,
      createdAt: 1,
      updatedAt: 2,
      pending: []
    }
  })).toEqual({
    anchorMessageId: 'msg-asst-run-1',
    anchorTurnId: 'turn-1',
    anchorRunId: 'run-1'
  })

  // Synthetic assistant IDs fall back to turnId/runId instead of sending an unpersisted synthetic ID.
  expect(buildConversationForkAnchor({
    id: 'segment:run-2:before:u2',
    role: 'assistant',
    status: 'done',
    conversationId: 'turn-2',
    runId: 'run-2'
  })).toEqual({
    anchorTurnId: 'turn-2',
    anchorRunId: 'run-2'
  })

  // User messages, streaming/failed/interrupted replies, or non-succeeded runs cannot be forked.
  expect(canForkAssistantReply({ id: 'u1', role: 'user', status: 'done', conversationId: 'turn-1' })).toBe(false)
  expect(canForkAssistantReply({ id: 'a1', role: 'assistant', status: 'streaming', conversationId: 'turn-1' })).toBe(false)
  expect(canForkAssistantReply({ id: 'a2', role: 'assistant', status: 'error', conversationId: 'turn-1' })).toBe(false)
  expect(canForkAssistantReply({ id: 'a3', role: 'assistant', status: 'aborted', conversationId: 'turn-1' })).toBe(false)
  expect(canForkAssistantReply({
    id: 'a4',
    role: 'assistant',
    status: 'done',
    conversationId: 'turn-1',
    run: {
      runId: 'run-4',
      sessionId: 'work-src',
      turnId: 'turn-1',
      userMessageId: 'u4',
      assistantMessageId: 'a4',
      status: 'failed',
      seq: 1,
      version: 2,
      createdAt: 1,
      updatedAt: 2,
      pending: []
    }
  })).toBe(false)
  expect(canForkAssistantReply({ id: 'run-unpersisted', role: 'assistant', status: 'done' })).toBe(false)
})

test('forkedSessionTitle appends suffix once and respects maximum title length', () => {
  expect(forkedSessionTitle('分析日志')).toBe('分析日志 (分支)')
  expect(forkedSessionTitle('分析日志 (分支)')).toBe('分析日志 (分支)')
  expect(forkedSessionTitle('   ')).toBe('新任务 (分支)')
  const long = 'a'.repeat(100)
  const titled = forkedSessionTitle(long)
  expect(titled.endsWith(' (分支)')).toBe(true)
  expect(titled.length).toBeLessThanOrEqual(80)
})

test('buildForkedSessionTask clones workspace, model, agent, and resources without copying archived or unread flags', () => {
  const sourceTask: SessionTask = {
    id: 'work-11111111-1111-1111-1111-111111111111',
    title: '原会话',
    draft: '未发送草稿',
    status: 'done',
    createdAt: 100,
    updatedAt: 200,
    pinned: true,
    labelColor: 'blue',
    completionUnread: true,
    archived: true,
    archivedAt: 250,
    workspacePath: '/project/demo',
    modelId: 'model-old',
    attachments: [{ path: 'a.txt', name: 'a.txt', size: 1, type: 'text/plain' }],
    sources: [],
    agentId: 'agent-1',
    agentLocked: true,
    resources: {
      skills: ['skill-a'],
      mcpServers: ['mcp-a'],
      knowledgeBases: ['kb-a'],
      toolkits: ['file']
    }
  }
  const response: ConversationForkResponse = {
    sessionId: 'work-22222222-2222-2222-2222-222222222222',
    sourceSessionId: sourceTask.id,
    anchor: {
      turnId: 'turn-1',
      runId: 'run-1',
      assistantMessageId: 'asst-1',
      mappedTurnId: 'turn-1-copy',
      mappedRunId: 'run-1-copy',
      mappedAssistantMessageId: 'asst-1-copy'
    },
    copiedMessages: 2,
    copiedRuns: 1,
    compacted: false,
    workspaceRoot: '/project/demo',
    modelId: 'model-new'
  }
  const forked = buildForkedSessionTask(sourceTask, response, 999)
  expect(forked.id).toBe(response.sessionId)
  expect(forked.title).toBe('原会话 (分支)')
  expect(forked.draft).toBe('')
  expect(forked.status).toBe('done')
  expect(forked.archived).toBeUndefined()
  expect(forked.pinned).toBeUndefined()
  expect(forked.completionUnread).toBeUndefined()
  expect(forked.workspacePath).toBe('/project/demo')
  expect(forked.modelId).toBe('model-new')
  expect(forked.agentId).toBe('agent-1')
  expect(forked.agentLocked).toBe(true)
  expect(forked.attachments).toEqual([])
  expect(forked.resources).toEqual(sourceTask.resources)
  expect(forked.resources).not.toBe(sourceTask.resources)
  expect(forked.forkedFrom).toEqual({
    sourceSessionId: sourceTask.id,
    sourceTitle: '原会话',
    sourceTurnId: 'turn-1',
    sourceRunId: 'run-1',
    sourceAssistantMessageId: 'asst-1',
    mappedTurnId: 'turn-1-copy',
    mappedRunId: 'run-1-copy',
    mappedAssistantMessageId: 'asst-1-copy',
    forkedAt: 999
  })
})

test('updateSessionState preserves forkedFrom metadata and fork index derives live parent titles, children, and degraded deletion state', () => {
  const storage = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return storage.size },
    clear: () => storage.clear(),
    getItem: key => storage.get(key) ?? null,
    key: index => [...storage.keys()][index] ?? null,
    removeItem: key => { storage.delete(key) },
    setItem: (key, value) => { storage.set(key, value) }
  }
  const source = 'fork-lineage-unit-source'
  const rootTask: SessionTask = {
    id: 'work-root',
    title: '重命名后的原会话',
    draft: '',
    status: 'done',
    createdAt: 100,
    updatedAt: 100,
    workspacePath: null,
    modelId: 'm1',
    attachments: [],
    sources: []
  }
  const branchA: SessionTask = {
    id: 'work-branch-a',
    title: '分支 A',
    draft: '',
    status: 'done',
    createdAt: 200,
    updatedAt: 200,
    workspacePath: null,
    modelId: 'm1',
    attachments: [],
    sources: [],
    forkedFrom: {
      sourceSessionId: 'work-root',
      sourceTitle: '旧标题',
      sourceTurnId: 'turn-1',
      sourceRunId: 'run-1',
      sourceAssistantMessageId: 'asst-1',
      mappedTurnId: 'turn-1-a',
      mappedRunId: 'run-1-a',
      mappedAssistantMessageId: 'asst-1-a',
      forkedAt: 200
    }
  }
  const branchB: SessionTask = {
    id: 'work-branch-b',
    title: '分支 B',
    draft: '',
    status: 'done',
    createdAt: 300,
    updatedAt: 300,
    workspacePath: null,
    modelId: 'm1',
    attachments: [],
    sources: [],
    forkedFrom: {
      sourceSessionId: 'work-deleted-parent',
      sourceTitle: '已删父会话快照',
      sourceAssistantMessageId: 'asst-deleted',
      forkedAt: 300
    }
  }
  updateSessionState(
    source,
    previous => ({ ...previous, tasks: [rootTask, branchA, branchB], activeTaskId: branchA.id }),
    { trackCompletion: false }
  )
  const storedTasks = getSessionState(source).tasks
  expect(storedTasks.find(t => t.id === 'work-branch-a')?.forkedFrom).toEqual(branchA.forkedFrom)

  const index = buildSessionForkIndex(storedTasks)
  const resolvedLive = resolveForkParent(branchA, index)
  expect(resolvedLive?.parentTask?.id).toBe('work-root')
  expect(resolvedLive?.parentTitle).toBe('重命名后的原会话')

  const resolvedDeleted = resolveForkParent(branchB, index)
  expect(resolvedDeleted?.parentTask).toBeNull()
  expect(resolvedDeleted?.parentTitle).toBe('已删父会话快照')

  const children = getForkChildren('work-root', index)
  expect(children.map(c => c.id)).toEqual(['work-branch-a'])

  // Per-reply matching prefers assistantMessageId, falls back to runId / turnId
  expect(matchForkChildrenForMessage(children, { id: 'asst-1', role: 'assistant' }).map(c => c.id)).toEqual(['work-branch-a'])
  expect(matchForkChildrenForMessage(children, { id: 'other', role: 'assistant', runId: 'run-1' }).map(c => c.id)).toEqual(['work-branch-a'])
  expect(matchForkChildrenForMessage(children, { id: 'other', role: 'assistant', conversationId: 'turn-1' }).map(c => c.id)).toEqual(['work-branch-a'])
  expect(matchForkChildrenForMessage(children, { id: 'other', role: 'assistant', conversationId: 'turn-2' })).toEqual([])

  // Divider anchor matching & cross-session reveal targets
  const branchMessages = [
    { id: 'u1', role: 'user' as const, conversationId: 'turn-1-a' },
    { id: 'asst-1-a', role: 'assistant' as const, conversationId: 'turn-1-a', runId: 'run-1-a' },
    { id: 'u2', role: 'user' as const, conversationId: 'turn-2-a' },
    { id: 'asst-2-a', role: 'assistant' as const, conversationId: 'turn-2-a', runId: 'run-2-a' }
  ]
  expect(findForkOriginAnchorIndex(branchMessages, branchA.forkedFrom)).toBe(1)
  expect(findMessageIndexForReveal(branchMessages, revealTargetForBranch(branchA.forkedFrom!))).toBe(1)
  expect(revealTargetForParent(branchA.forkedFrom!)).toEqual({
    assistantMessageId: 'asst-1',
    runId: 'run-1',
    turnId: 'turn-1'
  })

  // Engine snapshot backfill normalization
  const backfilled = forkOriginFromEngine({
    sourceSessionId: 'work-root',
    sourceTitle: null,
    sourceTurnId: 't1',
    sourceRunId: 'r1',
    sourceAssistantMessageId: 'a1',
    mappedTurnId: 't1c',
    mappedRunId: 'r1c',
    mappedAssistantMessageId: 'a1c',
    forkedAt: 500,
    sourceExists: true
  }, '回退标题')
  expect(backfilled.sourceTitle).toBe('回退标题')
  expect(backfilled.mappedAssistantMessageId).toBe('a1c')
})

test('updateSessionState with trackCompletion: false inserts a forked done task without unread badge', () => {
  const storage = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return storage.size },
    clear: () => storage.clear(),
    getItem: key => storage.get(key) ?? null,
    key: index => [...storage.keys()][index] ?? null,
    removeItem: key => { storage.delete(key) },
    setItem: (key, value) => { storage.set(key, value) }
  }
  const source = 'fork-unit-source'
  const task: SessionTask = {
    id: 'work-33333333-3333-3333-3333-333333333333',
    title: '原会话 (分支)',
    draft: '',
    status: 'done',
    createdAt: 1000,
    updatedAt: 1000,
    workspacePath: null,
    modelId: 'model-1',
    attachments: [],
    sources: []
  }
  updateSessionState(
    source,
    previous => ({ ...previous, tasks: [task], activeTaskId: task.id }),
    { trackCompletion: false }
  )
  const stored = getSessionState(source).tasks.find(item => item.id === task.id)
  expect(stored).toBeDefined()
  expect(stored?.completionUnread).toBeUndefined()
})
