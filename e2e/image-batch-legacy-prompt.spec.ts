/** Prior single-image tool receipts: exact prompt attribution survives replay, without guessing about uploads or ambiguous results. */
import { expect, test } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import type { EngineFileChange } from '../src/shared/ipc'
import type { RootRun } from '../src/shared/root-run'
import type { ChatMessage, ToolActivity } from '../src/renderer/src/core/engine/useChat'
import { replayMessages } from '../src/renderer/src/core/engine/chat-history'
import { imageToolTiming, imageTurnDetails, imageUsedModel, legacyImagePrompt, mediaReceiptDetails } from '../src/renderer/src/features/canvas/legacy-image-prompts'

const item: FinalResultItem = {
  id: 'p',
  assetId: 'p',
  kind: 'image',
  name: 'one.png',
  path: 'D:/project/生成图片/one.png',
  mimeType: 'image/png',
  size: 168,
  sha256: 'a'.repeat(64)
}
const result: FinalResult = {
  schemaVersion: 1,
  presentation: 'generated-image',
  sessionId: 'room',
  runId: 'r',
  turnId: 't',
  assistantMessageId: 'a',
  publishedAt: 1,
  text: '',
  items: [item]
}
const prompt = '同一老人放下可乐。\nHold the same camera angle.'
const change: EngineFileChange = {
  id: 'operation',
  path: item.path,
  displayPath: '生成图片/one.png',
  kind: 'write',
  oldContent: null,
  newContent: null,
  status: 'pending',
  truncated: true,
  createdAt: 1,
  newHash: 'sha256:' + item.sha256
}
const tool: ToolActivity = {
  id: 'g',
  name: 'generate_image',
  args: JSON.stringify({ prompt }),
  result: JSON.stringify({ path: item.path }),
  state: 'done'
}
const run: RootRun = {
  schemaVersion: 1,
  runId: 'r',
  sessionId: 'room',
  turnId: 't',
  userMessageId: 'u',
  assistantMessageId: 'a',
  attemptId: 'first',
  status: 'succeeded',
  version: 2,
  seq: 1,
  createdAt: 1,
  updatedAt: 2,
  pending: []
}
const message: ChatMessage = {
  id: 'a',
  role: 'assistant',
  status: 'done',
  finalResult: result,
  run,
  runId: 'r',
  conversationId: 't',
  attemptId: 'first',
  content: '',
  thinking: '',
  tools: [tool],
  items: [],
  createdAt: 1
}

test('旧调用经过真实历史回放：恢复提交给出图模型的完整提示词', () => {
  const meta = { rootRunId: 'r', turnId: 't', attemptId: 'first', assistantSegmentId: 'a' }
  const [replayed] = replayMessages([
    {
      id: 'invocation',
      role: 'assistant',
      content: '',
      metadata: meta,
      toolCall: { id: 'g', name: 'generate_image', args: { prompt } }
    },
    {
      id: 'receipt',
      role: 'tool',
      toolName: 'generate_image',
      toolCallId: 'g',
      content: JSON.stringify({ path: item.path, message: '已保存。' }),
      metadata: { ...meta, success: true, change }
    },
    { id: 'a', role: 'assistant', content: '已画好。', metadata: { ...meta, finalResult: result } }
  ])
  expect(replayed.tools[0].state).toBe('done')
  expect(legacyImagePrompt(replayed, { ...item })).toBe(prompt)
})

test('同一文件的绝对路径或其写入回执可恢复；不同目录的同名文件不匹配', () => {
  const recovered = (receipt: Partial<ToolActivity>): string | undefined =>
    legacyImagePrompt({ ...message, tools: [{ ...tool, ...receipt }] }, item)
  expect(recovered({ result: JSON.stringify({ path: item.path.replaceAll('/', '\\') }) })).toBe(
    prompt
  )
  expect(recovered({ result: '图片已生成。', change })).toBe(prompt)
  expect(recovered({ result: JSON.stringify({ path: change.displayPath }), change })).toBe(prompt)
  expect(recovered({ result: JSON.stringify({ path: 'D:/other/one.png' }) })).toBeUndefined()
  expect(recovered({ result: JSON.stringify({ path: 'one.png' }) })).toBeUndefined()
  expect(recovered({ change: { ...change, path: 'D:/other/one.png' } })).toBeUndefined()
  expect(recovered({ change: { ...change, newHash: 'sha256:' + '0'.repeat(64) } })).toBeUndefined()
  expect(recovered({ change: { ...change, toolCallId: 'unrelated' } })).toBeUndefined()
  expect(recovered({ changes: [{ ...change, status: 'reverted' }] })).toBeUndefined()
})

test('用户上传、其他助理或会话、未知或重复凭据、已记录新图均不冒充旧图提示', () => {
  const upload = {
    ...item,
    id: 'upload',
    assetId: 'upload',
    path: 'image-reference/upload/one.png'
  }
  expect(
    legacyImagePrompt({ ...message, finalResult: { ...result, imageInputs: [upload] } }, upload)
  ).toBeUndefined()
  expect(legacyImagePrompt({ ...message, role: 'user' }, item)).toBeUndefined()
  for (const owner of [
    { id: 'other' },
    { runId: 'other' },
    { conversationId: 'other' },
    { attemptId: 'retry' },
    { run: { ...run, sessionId: 'other' } }
  ])
    expect(legacyImagePrompt({ ...message, ...owner }, item)).toBeUndefined()
  for (const tools of [
    [{ ...tool, state: 'running' as const }],
    [{ ...tool, state: 'error' as const }],
    [{ ...tool, name: 'write_file' }],
    [{ ...tool, args: 'not JSON' }],
    [{ ...tool, args: JSON.stringify({ prompt: ' ' }) }],
    [tool, { ...tool, id: 'second', args: '{"prompt":"other"}' }],
    [tool, { ...tool, id: 'no-args', args: '{}' }]
  ]) {
    expect(legacyImagePrompt({ ...message, tools }, item)).toBeUndefined()
  }
  expect(legacyImagePrompt({ ...message, tools: [{ ...tool, state: 'error' }, tool] }, item)).toBe(
    prompt
  )
  expect(
    legacyImagePrompt({ ...message, finalResult: { ...result, items: [item, upload] } }, item)
  ).toBeUndefined()
  expect(
    legacyImagePrompt({ ...message, finalResult: { ...result, presentation: undefined } }, item)
  ).toBeUndefined()
  expect(
    legacyImagePrompt(message, {
      ...item,
      imageFrame: { index: 1, prompt: 'authoritative', inputAssetIds: [] }
    })
  ).toBeUndefined()
})

test('出图工具耗时绑定实际回执，多帧同时报告各自的请求耗时', () => {
  expect(imageToolTiming({ ...message, tools: [{ ...tool, durationMs: 250 }] }, item)).toEqual({ durationMs: 250, batch: false })
  const first = { ...item, imageFrame: { index: 1, prompt, inputAssetIds: [], durationMs: 1200 } }
  const second = { ...item, id: 'q', assetId: 'q', path: 'D:/project/生成图片/two.png',
    imageFrame: { index: 2, prompt: 'next', inputAssetIds: [], durationMs: 1800 } }
  const batch = { ...result, items: [first, second] }
  const receipt = { ...tool, result: '两帧已完成。', durationMs: 3200,
    args: JSON.stringify({ frames: [{ prompt }, { prompt: 'next' }] }),
    changes: [change, { ...change, id: 'second-write', path: second.path }] }
  const answer = { ...message, finalResult: batch, run: { ...run, startedAt: 1000, finishedAt: 11000 }, tools: [receipt] }
  for (const frame of batch.items) expect(imageToolTiming(answer, frame)).toEqual({ durationMs: 3200, frameDurationMs: frame.imageFrame.durationMs, batch: true })
  expect(imageToolTiming(answer, first)).toMatchObject({ frameDurationMs: 1200 })
  expect(imageToolTiming(answer, second)).toMatchObject({ frameDurationMs: 1800 })
  expect(imageTurnDetails([answer], batch)).toMatchObject({ durationMs: 10000, tokens: undefined })
  const missing = { ...answer, tools: [{ ...receipt, changes: [change] }] }
  expect(imageToolTiming(missing, first)).toEqual({ durationMs: 3200, frameDurationMs: 1200, batch: true })
  expect(imageToolTiming(missing, second)).toBeUndefined()
  expect(imageToolTiming({ ...answer, tools: [receipt, { ...receipt, id: 'duplicate' }] }, first)).toBeUndefined()
  expect(imageToolTiming({ ...answer, tools: [{ ...receipt, durationMs: NaN }] }, first)).toBeUndefined()
})

test('本轮耗时和 Token 分别验证，缺失数据不借用别的分段或轮次', () => {
  const completed = { ...message, run: { ...run, startedAt: 1000, finishedAt: 8000 } }
  const early = { ...message, id: 'early', finalResult: undefined, run: undefined, startedAt: 1000, endedAt: 2400 }
  const unrelated = { ...completed, id: 'other', runId: 'other', usage: { totalTokens: 999 } }
  expect(imageTurnDetails([completed, unrelated], result)).toMatchObject({ durationMs: 7000, tokens: undefined })
  expect(imageTurnDetails([{ ...completed, usage: { totalTokens: 0 } }], result))
    .toMatchObject({ durationMs: 7000, tokens: 0, partialTokens: false })
  const known = { ...completed, usage: { totalTokens: 37 } }
  expect(imageTurnDetails([early, known, unrelated], result)).toMatchObject({ tokens: 37, partialTokens: true })
  expect(imageTurnDetails([early, { ...completed, startedAt: 3000, run: { ...run, startedAt: 1000 } }], result).durationMs)
    .toBeUndefined()
  expect(imageTurnDetails([known, { ...early, run: { ...run, status: 'running', version: 3, startedAt: 1000 } }], result))
    .toMatchObject({ durationMs: undefined, tokens: 37, partialTokens: true })
})

test('使用模型优先读持久化记录，旧图按直出与委托安全回退且不误报对话模型', () => {
  expect(
    imageUsedModel(
      { ...result, imageModel: { modelId: 'gpt-image-1', displayName: '高清出图', imageHostModel: 'gpt-4.1' } },
      []
    )
  ).toEqual({ label: '高清出图', title: '模型 ID：gpt-image-1 · 宿主模型：gpt-4.1' })
  expect(imageUsedModel({ ...result, imageModel: { modelId: 'gpt-image-1' } }, [])).toEqual({ label: 'gpt-image-1' })

  const catalog = [
    { id: 'chat-conn', modelId: 'shared-slug', displayName: '普通对话' },
    { id: 'img-conn', modelId: 'shared-slug', displayName: '专属图像', imageHostModel: 'gpt-4.1' }
  ]
  const delegatedMsg = {
    ...message,
    modelId: 'regular-chat',
    run: {
      ...run,
      modelId: 'chat-conn',
      actualModelId: 'regular-chat',
      requestConfig: { imageGenerationModelRef: 'img-conn' }
    }
  }
  expect(imageUsedModel(result, [delegatedMsg], catalog)).toEqual({
    label: '专属图像',
    title: '模型 ID：shared-slug · 宿主模型：gpt-4.1'
  })
  // Deleted/unmatched delegated image connection never falls back to the chat model
  expect(imageUsedModel(result, [delegatedMsg], [catalog[0]])).toBeUndefined()

  const directMsg = {
    ...message,
    modelId: 'gpt-image-1',
    run: {
      ...run,
      modelId: 'img-conn',
      actualModelId: 'gpt-image-1',
      requestConfig: { modelKind: 'image' as const }
    }
  }
  expect(imageUsedModel(result, [directMsg], catalog)).toEqual({
    label: '专属图像',
    title: '模型 ID：shared-slug · 宿主模型：gpt-4.1'
  })
  expect(imageUsedModel(result, [directMsg], [])).toEqual({ label: 'gpt-image-1' })
})

test('视频与音频详情回执：提取提示词/台词、模型、参数与工具耗时，不串轮次', () => {
  const videoItem: FinalResultItem = {
    id: 'vid-1',
    assetId: 'asset-vid-1',
    mediaAssetId: 'ma-vid-1',
    mediaJobId: 'job-vid-1',
    kind: 'file',
    name: '镜头1.mp4',
    path: 'D:/project/media/shot1.mp4',
    mimeType: 'video/mp4',
    size: 20480,
    sha256: 'b'.repeat(64)
  }
  const audioItem: FinalResultItem = {
    id: 'aud-1',
    assetId: 'asset-aud-1',
    mediaAssetId: 'ma-aud-1',
    mediaJobId: 'job-aud-1',
    kind: 'file',
    name: '旁白1.mp3',
    path: 'D:/project/media/voice1.mp3',
    mimeType: 'audio/mpeg',
    size: 4096,
    sha256: 'c'.repeat(64)
  }
  const musicItem: FinalResultItem = {
    id: 'mus-1',
    assetId: 'asset-mus-1',
    mediaAssetId: 'ma-mus-1',
    mediaJobId: 'job-mus-1',
    kind: 'file',
    name: '音乐1.mp3',
    path: 'D:/project/media/music1.mp3',
    mimeType: 'audio/mpeg',
    size: 8192,
    sha256: 'd'.repeat(64)
  }
  const mediaResult: FinalResult = {
    ...result,
    runId: 'run-media',
    turnId: 'turn-media',
    assistantMessageId: 'msg-media',
    items: [videoItem, audioItem, musicItem]
  }
  const catalog = [
    { id: 'vid-conn', modelId: 'fal-ai/veo3.1/image-to-video', displayName: 'Veo 图生视频' },
    { id: 'aud-conn', modelId: 'eleven_multilingual_v2', displayName: 'ElevenLabs 配音' },
    { id: 'mus-conn', modelId: 'minimax/music-3', displayName: 'minimax-music-3' }
  ]
  const mediaMsg: ChatMessage = {
    ...message,
    id: 'msg-media',
    runId: 'run-media',
    conversationId: 'turn-media',
    finalResult: mediaResult,
    run: {
      ...run,
      runId: 'run-media',
      turnId: 'turn-media',
      assistantMessageId: 'msg-media',
      requestConfig: {
        videoGenerationModelRef: 'vid-conn',
        audioTtsModelRef: 'aud-conn',
        audioMusicModelRef: 'mus-conn'
      }
    },
    tools: [
      {
        id: 't-vid',
        name: 'generate_video',
        args: JSON.stringify({ prompt: '镜头缓推，暖色夕阳', aspect_ratio: '16:9', duration: '4s', resolution: '720p' }),
        result: JSON.stringify({ jobId: 'job-vid-1', assetId: 'ma-vid-1', operation: 'video.image_to_video' }),
        state: 'done',
        durationMs: 12500
      },
      {
        id: 't-aud',
        name: 'generate_audio',
        args: JSON.stringify({ text: '夜色温柔地降临。', voiceId: 'voice-zh-1', speed: 1.05 }),
        result: JSON.stringify({ jobId: 'job-aud-1', assetId: 'ma-aud-1', operation: 'audio.tts' }),
        state: 'done',
        durationMs: 2100
      },
      {
        id: 't-mus',
        name: 'generate_music',
        args: JSON.stringify({ prompt: 'warm lo-fi acoustic guitar', duration: '10s', output_format: 'mp3' }),
        result: JSON.stringify({ jobId: 'job-mus-1', assetId: 'ma-mus-1', operation: 'audio.music' }),
        state: 'done',
        durationMs: 5300
      }
    ]
  }

  expect(mediaReceiptDetails([mediaMsg], mediaResult, videoItem, 'video', catalog)).toEqual({
    prompt: '镜头缓推，暖色夕阳',
    model: { label: 'Veo 图生视频', title: '模型 ID：fal-ai/veo3.1/image-to-video' },
    operation: 'video.image_to_video',
    toolDurationMs: 12500,
    params: { aspect_ratio: '16:9', duration: '4s', resolution: '720p' }
  })
  expect(mediaReceiptDetails([mediaMsg], mediaResult, audioItem, 'audio', catalog)).toEqual({
    prompt: '夜色温柔地降临。',
    model: { label: 'ElevenLabs 配音', title: '模型 ID：eleven_multilingual_v2' },
    operation: 'audio.tts',
    toolDurationMs: 2100,
    params: { voiceId: 'voice-zh-1', speed: 1.05 }
  })
  expect(mediaReceiptDetails([mediaMsg], mediaResult, musicItem, 'audio', catalog)).toEqual({
    prompt: 'warm lo-fi acoustic guitar',
    model: { label: 'minimax-music-3', title: '模型 ID：minimax/music-3' },
    operation: 'audio.music',
    toolDurationMs: 5300,
    params: { duration: '10s', output_format: 'mp3' }
  })
  // Foreign session must not leak receipt details
  expect(mediaReceiptDetails([mediaMsg], { ...mediaResult, sessionId: 'other-room' }, videoItem, 'video', catalog)).toEqual({})
})
