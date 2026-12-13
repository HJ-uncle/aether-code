/** Pure resource-chip queue contracts: revocation only; no browser, engine or provider calls. */
import { expect, test } from '@playwright/test'
import { queueMentionToken, queueResourcesAfterDraftEdit } from '../src/shared/next-turn-queue-state'
import type { NextTurnQueueEntry, NextTurnQueueEnvelope, QueueMention, QueueResourceSelection } from '../src/shared/next-turn-queue'
import { editQueueDraft } from '../src/renderer/src/core/engine/session-queue-entry'
import { queuedDraftPreview, queuedRootFollowupLimitation } from '../src/renderer/src/features/conversation/next-turn-queue'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

type Draft = NextTurnQueueEnvelope['draft']
type Resources = NextTurnQueueEnvelope['resources']
const kinds = [['skill', 'skills'], ['mcp', 'mcpServers'], ['kb', 'knowledgeBases']] as const
function draft(identities: Array<[QueueMention['source'], string]>, prefix = ''): Draft {
  let text = prefix
  const mentions: QueueMention[] = []
  for (const [source, path] of identities) {
    const mention: QueueMention = { source, path, displayText: `名称 ${path}`, textOffset: text.length }
    mentions.push(mention)
    text += `${queueMentionToken(mention)} `
  }
  return { text, revision: 1, mentions }
}
function resources(selection: QueueResourceSelection = { kind: 'override', ids: ['selected', 'unrelated'] }): Resources {
  return { skills: structuredClone(selection), mcpServers: structuredClone(selection), knowledgeBases: structuredClone(selection) }
}
const plain: Draft = { text: '普通任务', revision: 2, mentions: [] }

test('removing a resource chip revokes only its existing category binding and leaves other IDs intact', () => {
  for (const [kind, key] of kinds) {
    const original = resources()
    const snapshot = structuredClone(original)
    const result = queueResourcesAfterDraftEdit(draft([[kind, 'selected']]), plain, original)
    expect(result).toEqual({ ...original, [key]: { kind: 'override', ids: ['unrelated'] } })
    for (const [, other] of kinds) if (other !== key) expect(result[other]).toBe(original[other])
    expect(original).toEqual(snapshot)
  }
})

test('removing the last explicit resource selection produces none rather than inheritance', () => {
  for (const [kind, key] of kinds) {
    const original = resources({ kind: 'override', ids: ['selected'] })
    expect(queueResourcesAfterDraftEdit(draft([[kind, 'selected']]), plain, original)[key]).toEqual({ kind: 'none' })
  }
})

test('resource chip removal leaves inherited and disabled selections unchanged', () => {
  for (const selection of [{ kind: 'inherit' }, { kind: 'none' }] as const) {
    const original = resources(selection)
    expect(queueResourcesAfterDraftEdit(draft(kinds.map(([kind]) => [kind, 'selected'])), plain, original)).toBe(original)
  }
})

test('new metadata, pasted slash tokens, renamed labels and moving chips never grant resources', () => {
  const original = resources()
  const chips = draft(kinds.map(([kind]) => [kind, 'selected']))
  expect(queueResourcesAfterDraftEdit(plain, chips, original)).toBe(original)
  const typed = { text: chips.text, mentions: [], revision: 2 }
  expect(queueResourcesAfterDraftEdit(plain, typed, original)).toBe(original)
  const moved = draft([['kb', 'selected'], ['skill', 'selected'], ['mcp', 'selected']], '😀 前置文字 ')
  moved.mentions = moved.mentions.map(mention => ({ ...mention, displayText: '更新名称' }))
  expect(queueResourcesAfterDraftEdit(chips, moved, original)).toBe(original)
  expect(queueResourcesAfterDraftEdit(draft([['skill', 'not-selected']]), plain, original)).toBe(original)
})

test('queue preview uses captured labels without rewriting literal tokens or the draft', () => {
  const path = 'notes/plan.txt'
  const file: QueueMention = { source: 'file', path, displayText: 'plan.txt', textOffset: 0 }
  const token = queueMentionToken(file)
  const captured = draft([['file', path], ['agent', 'review-agent'], ['skill', 'release-check'], ['conversation', 'aether://session/plan']],
    `😀 保留手写 ${token}\n`)
  const labels = [file.displayText, '审阅助手', '发布核对', '设计会话']
  captured.mentions.forEach((mention, index) => { mention.displayText = labels[index] })
  captured.mentions.push({ ...file, displayText: '另一处文件引用', textOffset: captured.text.length + 1 })
  captured.text += `\n${token} @missing-position`
  const unchanged = structuredClone(captured)

  expect(queuedDraftPreview(captured)).toBe(`😀 保留手写 ${token}\nplan.txt 审阅助手 发布核对 设计会话 \n另一处文件引用 @missing-position`)
  expect(captured).toEqual(unchanged)
  expect(queuedDraftPreview({ ...plain, text: token })).toBe(token)
  expect(queuedDraftPreview({ ...plain, text: '' })).toBe('')
  expect(queuedDraftPreview({ ...plain, text: `${token} ${token}`, mentions: [
    { ...file, textOffset: 1 }, { ...file, textOffset: 0 }, { ...file, textOffset: 2 },
    { ...file, textOffset: Number.NaN }, { ...file, textOffset: 1000 }
  ] })).toBe(`plan.txt ${token}`)
})

test('one repeated chip keeps its captured resource selected while another occurrence is removed', () => {
  const original = resources()
  for (const [kind] of kinds) {
    expect(queueResourcesAfterDraftEdit(draft([[kind, 'selected'], [kind, 'selected']]), draft([[kind, 'selected']]), original)).toBe(original)
  }
})

test('resource and toolkit revocations coexist without changing the existing toolkit inheritance contract', () => {
  const before = draft([['skill', 'selected'], ['mcp', 'selected'], ['kb', 'selected'], ['toolkit', 'agent-management']])
  const original: Resources = { ...resources(), toolkits: { kind: 'override', ids: ['agent-management', 'skill-management'] } }
  const result = queueResourcesAfterDraftEdit(before, plain, original)
  expect(result).toEqual({ skills: { kind: 'override', ids: ['unrelated'] }, mcpServers: { kind: 'override', ids: ['unrelated'] },
    knowledgeBases: { kind: 'override', ids: ['unrelated'] }, toolkits: { kind: 'override', ids: ['skill-management'] } })
  const inherited: Resources = { ...original, toolkits: { kind: 'inherit' } }
  expect(() => queueResourcesAfterDraftEdit(before, plain, inherited)).toThrow('Resolve the inherited')
  expect(queueResourcesAfterDraftEdit(before, plain, inherited, ['agent-management', 'skill-management'])).toEqual(result)
  expect(inherited.toolkits).toEqual({ kind: 'inherit' })
})

test('resource identities reject file fields, invalid offsets and malformed IDs before revocation', () => {
  const original = resources()
  for (const [kind] of kinds) {
    const valid = draft([[kind, 'selected']])
    for (const patch of [{ origin: 'attachment' }, { attachmentId: 'file' }, { content: '' }, { startLine: 1 },
      { textOffset: 1 }, { path: '' }, { path: 'bad\nname' }, { path: 'a'.repeat(2049) }]) {
      const invalid = structuredClone(valid)
      Object.assign(invalid.mentions[0], patch)
      expect(() => queueResourcesAfterDraftEdit(invalid, plain, original)).toThrow()
      expect(() => queueResourcesAfterDraftEdit(plain, invalid, original)).toThrow()
    }
  }
})

test('only text that inherits the running root configuration can leave the queue as an immediate supplement', () => {
  const entry: NextTurnQueueEntry = {
    id: 'immediate-eligibility', revision: 1, createdAt: 1, updatedAt: 1, phase: 'pending',
    envelope: {
      draft: { text: '  请继续检查这个边界。  ', revision: 1, mentions: [] },
      model: { kind: 'client-default' }, workspace: { kind: 'local-workspace', identity: 'fixture' },
      agent: { primaryAgentId: null, collaborators: [] },
      resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' }, toolkits: { kind: 'inherit' } },
      thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: []
    }
  }
  expect(queuedRootFollowupLimitation(entry)).toBe('')
  expect(queuedRootFollowupLimitation({ ...entry, phase: 'accepted' } as NextTurnQueueEntry)).toContain('已经在发送或核对中')
  expect(queuedRootFollowupLimitation({ ...entry, envelope: { ...entry.envelope, draft: { ...entry.envelope.draft, text: '  ' } } })).toContain('填写')
  expect(queuedRootFollowupLimitation({ ...entry, envelope: { ...entry.envelope, draft: { ...entry.envelope.draft, text: '请检查', mentions: [{ source: 'file', path: 'a.ts', displayText: 'a.ts', textOffset: 0 }] } } })).toBe('')
  const incompatible: NextTurnQueueEnvelope[] = [
    { ...entry.envelope, attachments: [{ kind: 'local-workspace', scope: { source: { mode: 'embedded', endpoint: '', accountId: null }, tenantId: 't', namespace: { id: 'n', generation: '1' }, owner: 'work', taskId: 'task' }, path: 'a.png', name: 'a.png', mime: 'image/png', bytes: 1, receiptId: 'receipt', sha256: 'a'.repeat(64) }] },
    { ...entry.envelope, agent: { ...entry.envelope.agent, primaryAgentId: 'reviewer' } },
    { ...entry.envelope, model: { kind: 'explicit', modelId: 'another-model' } },
    { ...entry.envelope, model: { kind: 'client-default', observedModelId: 'previous-model' } },
    { ...entry.envelope, thinking: { kind: 'off' } },
    { ...entry.envelope, thinking: { kind: 'effort', effort: 'high' } },
    { ...entry.envelope, resources: { ...entry.envelope.resources, skills: { kind: 'override', ids: ['another-skill'] } } },
    { ...entry.envelope, memory: { kind: 'override', scope: 'session', version: '1' } },
    { ...entry.envelope, draft: { ...entry.envelope.draft, text: 'a'.repeat(32769) } }
  ]
  for (const envelope of incompatible) expect(queuedRootFollowupLimitation({ ...entry, envelope })).not.toBe('')
})

test('the same running model remains eligible when its queued connection reference differs from the actual model ID', () => {
  const connection: EngineModel = {
    id: 'deepseek-connection', tenantId: 'fixture', provider: 'gateway:fixture', modelId: 'deepseek-v4.1-flash-1017',
    apiKey: '', baseUrl: 'https://fixture.invalid', isEnabled: true, createdAt: 1, updatedAt: 1
  }
  const entry: NextTurnQueueEntry = {
    id: 'same-model', revision: 1, createdAt: 1, updatedAt: 1, phase: 'pending',
    envelope: {
      draft: { text: '继续测试', revision: 1, mentions: [] }, model: { kind: 'explicit', modelId: connection.id },
      workspace: { kind: 'local-workspace', identity: 'fixture' }, agent: { primaryAgentId: null, collaborators: [] },
      resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' }, toolkits: { kind: 'inherit' } },
      thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: []
    }
  }
  const catalog = { models: [connection], loaded: true }
  expect(queuedRootFollowupLimitation(entry, { catalog, run: { modelId: connection.modelId } })).toBe('')
  expect(queuedRootFollowupLimitation(entry, { catalog, run: { modelId: 'selected-alias', actualModelId: connection.modelId } })).toBe('')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, model: { kind: 'client-default', observedModelId: connection.id } }
  }, { catalog, run: { modelId: connection.modelId } })).toBe('')
  expect(queuedRootFollowupLimitation(entry, { catalog, run: { modelId: 'another-model' } })).toContain('独立选择模型')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, model: { kind: 'explicit', modelId: 'unresolved-connection' } }
  }, { catalog, run: { modelId: connection.modelId } })).toContain('独立选择模型')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, utilityModel: 'another-utility' }
  }, { catalog, run: { modelId: connection.modelId, requestConfig: { utilityModel: 'running-utility' } } })).toContain('独立选择模型')
  // Video/audio media delegate changes require next-turn dispatch; matching refs stay eligible.
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, videoGenerationModelRef: 'video-b' }
  }, { catalog, run: { modelId: connection.modelId, requestConfig: { videoGenerationModelRef: 'video-b' } } })).toBe('')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, videoGenerationModelRef: 'video-b' }
  }, { catalog, run: { modelId: connection.modelId, requestConfig: { videoGenerationModelRef: 'video-a' } } })).toContain('独立选择模型')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, audioMusicModelRef: 'music-b' }
  }, { catalog, run: { modelId: connection.modelId, requestConfig: { audioMusicModelRef: 'music-a' } } })).toContain('独立选择模型')
  expect(queuedRootFollowupLimitation({
    ...entry, envelope: { ...entry.envelope, audioTtsModelRef: undefined }
  }, { catalog, run: { modelId: connection.modelId, requestConfig: { audioTtsModelRef: 'tts-a' } } })).toContain('独立选择模型')
})

for (const toolkitMode of ['absent', 'inherit'] as const) {
  for (const keepOtherResources of [true, false]) {
    test(`Work queue deletes ordinary resources alongside ${toolkitMode} toolkit inheritance and ${keepOtherResources ? 'keeps unrelated selections' : 'explicitly clears the last selections'}`, () => {
      const original: Resources = {
        ...resources({ kind: 'override', ids: keepOtherResources ? ['selected', 'keep'] : ['selected'] }),
        ...(toolkitMode === 'inherit' ? { toolkits: { kind: 'inherit' as const } } : {})
      }
      const entry: NextTurnQueueEntry = {
        id: 'mixed-resource-removal', revision: 1, createdAt: 1, updatedAt: 1, phase: 'pending',
        envelope: {
          code: {}, draft: draft([['skill', 'selected'], ['mcp', 'selected'], ['kb', 'selected'], ['toolkit', 'agent-management']]),
          model: { kind: 'engine-default' }, workspace: { kind: 'local-workspace', identity: 'fixture-workspace' },
          agent: { primaryAgentId: null, collaborators: [] }, resources: original, thinking: { kind: 'inherit' },
          memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: []
        }
      }
      const snapshot = structuredClone(entry)
      const edited = editQueueDraft(entry, '普通文字', [])
      const remaining: QueueResourceSelection = keepOtherResources ? { kind: 'override', ids: ['keep'] } : { kind: 'none' }
      expect(edited.resources).toEqual({
        skills: remaining, mcpServers: remaining, knowledgeBases: remaining,
        ...(toolkitMode === 'inherit' ? { toolkits: { kind: 'inherit' } } : {})
      })
      if (toolkitMode === 'absent') expect(edited.resources).not.toHaveProperty('toolkits')
      expect(edited.draft).toEqual({ text: '普通文字', revision: 2, mentions: [] })
      expect(edited.attachments).toEqual([])
      expect(entry).toEqual(snapshot)
    })
  }
}
