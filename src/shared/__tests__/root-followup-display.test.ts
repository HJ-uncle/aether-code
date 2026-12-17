import { expect, test } from 'vitest'
import type { ChatMessage } from '../../renderer/src/core/engine/useChat'
import type { PendingSteer } from '../../renderer/src/core/engine/steer-queue'
import type { RootRun } from '../root-run'
import { projectRootFollowupDisplay } from '../../renderer/src/core/engine/root-followup-display'

const run: RootRun = {
  schemaVersion: 1,
  runId: 'root',
  sessionId: 'session',
  turnId: 'turn',
  userMessageId: 'user',
  assistantMessageId: 'assistant',
  seq: 1,
  version: 1,
  status: 'running',
  modelId: 'model',
  workspacePaths: [],
  createdAt: 1,
  updatedAt: 1,
  pending: []
}

const assistant: ChatMessage = {
  id: 'assistant',
  role: 'assistant',
  content: 'Still generating',
  thinking: '',
  tools: [],
  items: [],
  status: 'streaming',
  createdAt: 1,
  runId: run.runId,
  conversationId: run.turnId,
  run
}

const pendingSteer: PendingSteer = {
  clientMessageId: 'client-msg-1',
  sessionId: run.sessionId,
  runId: run.runId,
  message: 'Please adjust the current work',
  createdAt: 10
}

test('pending steer appears immediately as queued without mutating messages', () => {
  const messages = [structuredClone(assistant)]
  const original = structuredClone(messages)
  const displays = projectRootFollowupDisplay({
    sessionId: run.sessionId,
    messages,
    pending: [pendingSteer]
  })
  expect(displays).toHaveLength(1)
  expect(displays[0]).toMatchObject({
    requestKey: pendingSteer.clientMessageId,
    rootRunId: run.runId,
    state: 'pending',
    label: '排队中，将在本步后加入',
    message: {
      role: 'user',
      clientMessageId: pendingSteer.clientMessageId,
      content: pendingSteer.message,
      runId: run.runId,
      conversationId: run.turnId
    }
  })
  expect(messages).toEqual(original)
})

test('delivered userMessage with matching clientMessageId removes pending steer without duplicates', () => {
  const delivered: ChatMessage = {
    ...assistant,
    role: 'user',
    id: 'server-msg-1',
    clientMessageId: pendingSteer.clientMessageId,
    content: pendingSteer.message
  }
  const secondSteer: PendingSteer = {
    ...pendingSteer,
    clientMessageId: 'client-msg-2',
    createdAt: 20
  }
  expect(projectRootFollowupDisplay({
    sessionId: run.sessionId,
    messages: [assistant, delivered],
    pending: [pendingSteer]
  })).toEqual([])

  expect(projectRootFollowupDisplay({
    sessionId: run.sessionId,
    messages: [assistant, delivered],
    pending: [pendingSteer, secondSteer]
  }).map(item => item.requestKey)).toEqual(['client-msg-2'])
})

test('other sessions cannot leak into this conversation', () => {
  const otherSessionSteer: PendingSteer = {
    ...pendingSteer,
    clientMessageId: 'other-client',
    sessionId: 'other-session'
  }
  expect(projectRootFollowupDisplay({
    sessionId: run.sessionId,
    messages: [assistant],
    pending: [otherSessionSteer]
  })).toEqual([])
})
