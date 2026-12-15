/**
 * 覆盖范围：
 * 1. 「立即补充」临时气泡（projectRootFollowupDisplay）正确还原图片/文件附件，避免出现附件漏发错觉。
 * 2. 任务进入终态（completed）后，引擎确认未消费（rejected / interrupted / suppressed）的补充气泡不再永久挂在对话区。
 * 3. 主进程协作补充写入与回执核对接口的超时缩短为 15s，不再沿用 120s 默认超时。
 */
import { expect, test } from '@playwright/test'
import { projectRootFollowupDisplay } from '../src/renderer/src/core/engine/root-followup-display'
import { managementRequestTimeout } from '../src/main/engine/request-timeout'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'
import type { ControllerPending, ControllerSavedRecord } from '../src/renderer/src/core/engine/collaboration-contract'
import type { RootRun } from '../src/shared/root-run'

const storageIdentity = '["embedded","http://127.0.0.1:12323",null]'
const sessionId = 'work-home-test-session'
const rootRunId = 'run-root-1'
const turnId = 'turn-1'

function makeRun(status: RootRun['status']): RootRun {
  return {
    runId: rootRunId,
    sessionId,
    turnId,
    assistantMessageId: 'assistant-1',
    status,
    version: 2,
    createdAt: 1000,
    updatedAt: 2000,
  }
}

function makeMessages(status: RootRun['status']): ChatMessage[] {
  return [{
    id: 'assistant-1',
    role: 'assistant',
    content: '正在执行任务',
    runId: rootRunId,
    conversationId: turnId,
    run: makeRun(status),
    thinking: '',
    tools: [],
    items: [],
    status: status === 'running' ? 'streaming' : 'done',
    createdAt: 1000,
  }]
}

function makePending(overrides: Partial<ControllerPending> = {}): ControllerPending {
  return {
    version: 1,
    expectedEngine: { mode: 'embedded', baseUrl: 'http://127.0.0.1:12323', instanceId: 'inst-1', account: null },
    storageIdentity,
    rootRunId,
    rootAttemptId: 'attempt-1',
    rootSessionId: sessionId,
    targetKind: 'root',
    recipientParticipantId: `root:${rootRunId}`,
    recipientInvocationRunId: rootRunId,
    requestKey: 'req-1',
    message: '这里 还是 建议是 默认打开的好',
    payloadBytes: 42,
    createdAt: 1500,
    attachments: [{
      name: '.ae/attachments/shot.png',
      displayName: 'shot.png',
      type: 'image/png',
      size: 87116,
      attachmentId: 'att-1',
      referenceLabel: '图1',
    }],
    ...overrides,
  }
}

test('立即补充临时气泡还原图片和文件附件', () => {
  const items = projectRootFollowupDisplay({
    storageIdentity,
    sessionId,
    messages: makeMessages('running'),
    pending: [makePending()],
    history: [],
  })

  expect(items).toHaveLength(1)
  expect(items[0].state).toBe('unknown')
  expect(items[0].message.attachments).toEqual([{
    path: '.ae/attachments/shot.png',
    name: 'shot.png',
    type: 'image/png',
    size: 87116,
    attachmentId: 'att-1',
    referenceLabel: '图1',
  }])
})

test('任务结束后，引擎确认未消费的补充记录不再永久挂在对话区', () => {
  const rejectedRecord: ControllerSavedRecord = {
    ...makePending({ requestKey: 'req-rejected' }),
    kind: 'accepted',
    receipt: {
      messageId: 'msg-1',
      rootRunId,
      rootAttemptId: 'attempt-1',
      senderParticipantId: 'controller:user',
      senderInvocationRunId: rootRunId,
      recipientParticipantId: `root:${rootRunId}`,
      requestKey: 'req-rejected',
      payloadHash: 'abc',
      payloadBytes: 42,
      acceptedSeq: 1,
      acceptedAt: 1600,
      state: 'rejected',
      reason: 'root_closed_without_consumer',
      delivery: { state: 'pending' },
    },
  }

  const items = projectRootFollowupDisplay({
    storageIdentity,
    sessionId,
    messages: makeMessages('completed'),
    pending: [],
    history: [rejectedRecord],
  })

  expect(items).toHaveLength(0)
})

test('协作补充写入与回执核对接口使用 15s 超时', () => {
  expect(managementRequestTimeout({
    method: 'POST',
    path: '/api/v1/collaboration/roots/run-1/messages',
  })).toBe(15000)

  expect(managementRequestTimeout({
    method: 'GET',
    path: '/api/v1/collaboration/roots/run-1/controller-receipts/req-1',
  })).toBe(15000)
})
