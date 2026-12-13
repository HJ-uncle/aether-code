/** Pure directMediaV1 request, draft projection, queue snapshot and selection admission contracts. */
import { expect, test } from '@playwright/test'
import { dispatchChatRequest } from '../src/renderer/src/core/engine/chat-send-request'
import { directMediaFromDraft } from '../src/renderer/src/core/engine/media-turn-draft'
import { resolveSubmissionModel } from '../src/renderer/src/core/engine/model-selection'
import { queueEntryDraft, queueSubmission } from '../src/renderer/src/core/engine/session-queue-entry'
import { publishEngineSource } from '../src/renderer/src/core/engine/source'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import type { DirectMediaRequest } from '../src/shared/direct-media-contract'
import type { NextTurnQueueEntry } from '../src/shared/next-turn-queue'

const direct: DirectMediaRequest = {
  version: 1, slot: 'video', connectionId: 'video-connection', operation: 'text-to-video', params: {}
}
const videoModel: EngineModel = {
  id: direct.connectionId, tenantId: 'fixture', provider: 'custom', modelId: 'video-model', modelKind: 'video',
  mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video' }, apiKey: '...mask',
  baseUrl: 'https://video.invalid/v1', isEnabled: true, createdAt: 1, updatedAt: 1
}
const chatModel: EngineModel = { ...videoModel, id: 'chat-connection', modelId: 'chat-model', modelKind: 'chat', mediaConfig: undefined }

function allowDirectMedia(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  publishEngineSource({ mode: 'embedded', baseUrl: '', instanceId: 'direct-media-test', phase: 'ready', accountId: null })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    aether: { engine: { request: async () => ({ ok: true, code: 200, data: { directMediaV1: true } }) } }
  } })
  return () => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
}

test('only an explicit media selection admits directMediaV1; inherited defaults remain ordinary chat', () => {
  const catalog = { models: [videoModel, chatModel], loaded: true }
  const selected = resolveSubmissionModel(catalog, videoModel.id, '', undefined, undefined, { directMedia: true })
  expect('directMedia' in selected && selected.directMedia).toEqual(direct)
  expect(() => resolveSubmissionModel(catalog, videoModel.id)).toThrow(/不能用于普通对话/)
  expect(() => resolveSubmissionModel(catalog, '', videoModel.id, undefined, undefined, { directMedia: true })).toThrow(/不能用于普通对话/)
  expect(resolveSubmissionModel(catalog, chatModel.id, '', undefined, undefined, { directMedia: true })).not.toHaveProperty('directMedia')
})

test('draft parameters are frozen into the selected direct route without delegate slots', () => {
  expect(directMediaFromDraft({
    video: { connectionId: direct.connectionId, values: { aspectRatio: '16:9', resolution: '720p', duration: '5' } },
    audioTts: { connectionId: 'unrelated-tts', values: { voiceId: 'must-not-leak' } }
  }, direct)).toEqual({ ...direct, params: { aspectRatio: '16:9', resolution: '720p', duration: '5' } })
  expect(directMediaFromDraft({ video: { connectionId: 'other-video', values: { duration: '9' } } }, direct)).toEqual(direct)
})

test('direct chat body contains no delegates, resources, attachments or undefined-valued keys', async () => {
  const restore = allowDirectMedia()
  try {
    let sent: Record<string, unknown> | undefined
    const params = { ...direct, params: { duration: '5', aspectRatio: '16:9' } }
    await dispatchChatRequest(async value => { sent = value }, '生成一段视频', {
      sessionId: 'session-direct', model: direct.connectionId, directMedia: params, attachments: []
    }, false)
    expect(sent).toBeDefined()
    if (!sent) throw new Error('直接媒体请求未进入传输层。')
    expect(sent).toMatchObject({ message: '生成一段视频', sessionId: 'session-direct', model: direct.connectionId, directMedia: params })
    for (const key of ['attachments', 'agentId', 'collaborators', 'skills', 'mcpServers', 'knowledgeBases', 'toolkits',
      'thinkingMode', 'subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef',
      'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef', 'mediaTurnOverrides', 'imageEditBase'])
      expect(sent).not.toHaveProperty(key)
    expect(Object.values(sent).some(value => value === undefined)).toBe(false)
  } finally { restore() }
})

test('direct chat rejects incompatible options before capability probing or transport', async () => {
  const restore = allowDirectMedia()
  try {
    let sent = false
    await expect(dispatchChatRequest(async () => { sent = true }, '正文', {
      sessionId: 'session-direct', model: direct.connectionId, directMedia: direct,
      mediaTurnOverrides: { version: 1, video: { connectionId: direct.connectionId, duration: '5' } }
    }, false)).rejects.toThrow(/不能混用/)
    expect(sent).toBe(false)
  } finally { restore() }
})

test('queue snapshots retain exact direct identity and parameters independently of later edits', () => {
  const original = { ...direct, params: { duration: '5', aspectRatio: '16:9' } }
  const options = { sessionId: 'queued-direct', model: direct.connectionId, directMedia: original, attachments: [] }
  const submission = queueSubmission('排队生成', options)
  original.params.duration = '10'
  expect(submission).toMatchObject({
    draft: { text: '排队生成', mentions: [] }, model: { kind: 'explicit', modelId: direct.connectionId },
    directMedia: { connectionId: direct.connectionId, operation: 'text-to-video', params: { duration: '5', aspectRatio: '16:9' } },
    attachments: []
  })
  const entry: NextTurnQueueEntry = {
    id: 'entry-direct', revision: 1, createdAt: 1, updatedAt: 1, phase: 'pending', envelope: {
      ...submission, workspace: { kind: 'local-scratch', identity: 'scratch' },
      agent: { primaryAgentId: null, collaborators: [] }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' },
      attachments: []
    }
  }
  const restored = queueEntryDraft(entry)
  expect(restored.directMedia).toEqual(submission.directMedia)
  submission.directMedia!.params.duration = '12'
  expect(restored.directMedia?.params.duration).toBe('5')
})
