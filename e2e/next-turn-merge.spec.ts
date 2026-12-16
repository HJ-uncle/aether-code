/** Pure queue merge: numbered text, frozen options, reference identity and capacity fallback. */
import { expect, test } from '@playwright/test'
import { mergePendingEntries } from '../src/shared/next-turn-merge'
import {
  DEFAULT_NEXT_TURN_QUEUE_LIMITS as limits,
  type NextTurnQueueEntry,
  type NextTurnQueueEnvelope,
  type QueueAttachmentReceipt
} from '../src/shared/next-turn-queue'

function pending(id: string, text: string, options: Partial<NextTurnQueueEnvelope> = {}): NextTurnQueueEntry {
  return {
    id, revision: 2, phase: 'pending', createdAt: 1, updatedAt: 2,
    envelope: {
      draft: { text, revision: 7, mentions: [] }, model: { kind: 'engine-default' },
      workspace: { kind: 'local-workspace', identity: '/project' },
      agent: { primaryAgentId: null, collaborators: [] },
      resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } },
      thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' },
      attachments: [], ...options
    }
  }
}

function file(attachmentId: string, path: string): QueueAttachmentReceipt {
  return {
    attachmentId, path, receiptId: path, kind: 'local-workspace', name: 'note.txt', mime: 'text/plain',
    bytes: 10, sha256: 'a'.repeat(64), scope: {
      source: { mode: 'embedded', endpoint: '', accountId: null }, tenantId: 'tenant',
      namespace: { id: 'space', generation: '1' }, owner: 'work', taskId: 'task'
    }
  }
}

test('按输入顺序编号，保留首条草稿版本、提交摘要和原始空白', () => {
  const first = pending('b', '第一行\n第二行', { submissionDigest: 'b'.repeat(64) })
  const second = pending('a', ' 后续 ', { submissionDigest: 'a'.repeat(64) })
  second.envelope.draft.revision = 11
  second.envelope.workspace = { identity: '/project', kind: 'local-workspace' }
  const merged = mergePendingEntries([first, second])
  expect(merged).toEqual({ ...first.envelope, draft: { revision: 7, text: '1. 第一行\n第二行\n\n2.  后续 ', mentions: [] } })
  expect(mergePendingEntries([])).toBeNull()
  expect(mergePendingEntries([first])).toBeNull()
  expect(mergePendingEntries([first, first])).toBeNull()
})

test('去重后重写路径、附件编号和后续 UTF-16 偏移，保留普通 @ 文本和输入', () => {
  const first = pending('1', '📎', { attachments: [file('A', 'a')] })
  const second = pending('2', '看 @long-name 和 @b，普通 @long-name', { attachments: [file('A', 'long-name'), file('B', 'b')] })
  second.envelope.draft.mentions = second.envelope.attachments.map(({ path, attachmentId }) => ({
    source: 'file', origin: 'attachment', displayText: '旧标签', path, attachmentId,
    textOffset: second.envelope.draft.text.indexOf('@' + path)
  }))
  const before = structuredClone([first, second])
  const merged = mergePendingEntries([first, second])
  const text = '1. 📎\n\n2. 看 @a 和 @b，普通 @long-name'
  expect(merged?.draft.text).toBe(text)
  expect(merged?.attachments.map(item => item.path)).toEqual(['a', 'b'])
  expect(merged?.draft.mentions).toMatchObject([
    { path: 'a', displayText: '附件1', textOffset: text.indexOf('@a') },
    { path: 'b', displayText: '附件2', textOffset: text.indexOf('@b') }
  ])
  expect([first, second]).toEqual(before)
})

test('配置不同、恢复或图像专用请求不合并', () => {
  const first = pending('1', '正文')
  for (const options of [
    { security: { policy: 'engine-session', observedVersion: '2' } },
    { thinking: { kind: 'on' } }, { utilityModel: 'other' },
    { resources: { ...first.envelope.resources, skills: { kind: 'none' } } }
  ] satisfies Partial<NextTurnQueueEnvelope>[]) {
    expect(mergePendingEntries([first, pending('2', '继续', options)])).toBeNull()
  }
  for (const options of [
    { recovery: { runId: 'run' } }, { model: { kind: 'explicit', modelId: 'image', requiredModelKind: 'image' } }
  ] satisfies Partial<NextTurnQueueEnvelope>[]) {
    expect(mergePendingEntries([pending('1', '正文', options), pending('2', '继续', options)])).toBeNull()
  }
})

test('拒绝冲突快照、跨任务附件、失效引用和合并后超限', () => {
  const first = pending('1', '正文', { attachments: [file('A', 'a')] })
  const other = file('A', 'b')
  for (const attachment of [
    { ...other, sha256: 'b'.repeat(64) }, { ...other, scope: { ...other.scope, taskId: 'other' } },
    { ...other, attachmentId: 'B', bytes: limits.maxAttachmentBytes }
  ]) expect(mergePendingEntries([first, pending('2', '继续', { attachments: [attachment] })])).toBeNull()
  const stale = pending('2', '@a')
  stale.envelope.draft.mentions = [{ source: 'file', path: 'a', displayText: 'a', textOffset: 0 }]
  expect(mergePendingEntries([first, stale])).toBeNull()
  expect(mergePendingEntries([first, pending('2', '字'.repeat(Math.floor(limits.maxTextBytes / 3)))])).toBeNull()
})
