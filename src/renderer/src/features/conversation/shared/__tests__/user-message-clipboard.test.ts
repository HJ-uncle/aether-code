import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import {
  clearAttachmentClipboard,
  readAttachmentClipboardByPlainText,
  rebindAttachmentClipboard,
  remapCrossSessionClipboard
} from '../attachment-editor-transfer'
import { buildMentionMessage, type Mention } from '../mention-context'
import { buildUserMessageClipboardPayload, copyUserMessage } from '../user-message-clipboard'

afterEach(() => {
  clearAttachmentClipboard()
  vi.restoreAllMocks()
})

describe('user-message-clipboard', () => {
  it('restores full text for attachment-backed pasted text and supports folded-chip paste restoration', async () => {
    const fullPastedText = 'OpenAI Codex Windows 客户端与引擎性能对比原始长文\n第二行详细内容\n第三行补充'
    const attachment: ChatAttachment = {
      attachmentId: 'att-pasted-1',
      name: '粘贴的文本-OpenAI Codex Windows 客户端与引擎性能对比.txt',
      path: '.ae/attachments/pasted-1.txt',
      size: fullPastedText.length,
      type: 'text/plain',
      inlineReference: true
    }
    const token = `@${attachment.path}`
    const mention: Mention = {
      source: 'file',
      origin: 'attachment',
      attachmentId: attachment.attachmentId,
      path: attachment.path,
      displayText: '粘贴文本 · OpenAI Codex Windows 客户端…',
      textOffset: 0
    }
    const content = buildMentionMessage(`${token}\n\n深度调研客户端 与 引擎`, [mention])

    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true
    })

    const copied = await copyUserMessage(content, {
      sessionId: 'session-source',
      workspaceRoot: 'D:\\workspace',
      attachments: [attachment],
      readAttachmentText: async (path) => (path === attachment.path ? fullPastedText : null)
    })

    expect(copied).toBe(`${fullPastedText}\n\n深度调研客户端 与 引擎`)
    expect(copied).not.toContain('粘贴文本 · OpenAI Codex Windows 客户端…')
    expect(writeText).toHaveBeenCalledWith(copied)

    // Pasting back into Aether matches both LF and Windows CRLF clipboard text.
    const matched = readAttachmentClipboardByPlainText(copied.replace(/\n/g, '\r\n'))
    expect(matched).not.toBeNull()
    expect(matched?.scope).toBe('message')
    expect(matched?.sourceSessionId).toBe('session-source')
    expect(matched?.attachments).toHaveLength(1)
    expect(matched?.attachments[0]?.attachmentId).toBe('att-pasted-1')

    // Copying unrelated text externally invalidates plain-text snapshot matching.
    expect(readAttachmentClipboardByPlainText('external notepad text')).toBeNull()

    // Cross-session import restores the folded chip + prompt text.
    const importedFile: ChatAttachment = {
      ...attachment,
      attachmentId: 'att-pasted-imported',
      path: '.ae/attachments/pasted-imported.txt'
    }
    const remapped = remapCrossSessionClipboard(
      matched!.draft,
      new Map([['att-pasted-1', importedFile]]),
      [importedFile]
    )
    expect(remapped).not.toBeNull()
    expect(remapped?.mentions).toHaveLength(1)
    expect(remapped?.mentions[0]).toMatchObject({
      origin: 'attachment',
      attachmentId: 'att-pasted-imported',
      path: '.ae/attachments/pasted-imported.txt'
    })
    expect(remapped?.mentions[0]?.displayText).toMatch(/^粘贴文本 · /)
    expect(remapped?.text).toContain('\n\n深度调研客户端 与 引擎')
  })

  it('synthesizes attachment metadata when historical message.attachments is absent', async () => {
    const fullPastedText = '历史消息里的完整粘贴正文'
    const path = '.ae/attachments/text-uuid-42.txt'
    const mention: Mention = {
      source: 'file',
      origin: 'attachment',
      attachmentId: 'att-hist-42',
      path,
      displayText: '粘贴文本 · 历史消息里的完整粘贴…',
      textOffset: 0
    }
    const content = buildMentionMessage(`@${path}\n\n继续分析`, [mention])

    const payload = await buildUserMessageClipboardPayload(content, {
      sessionId: 'session-old',
      workspaceRoot: null,
      readAttachmentText: async (target) => (target === path ? fullPastedText : null)
    })

    expect(payload.plainText).toBe(`${fullPastedText}\n\n继续分析`)
    expect(payload.snapshot?.attachments).toHaveLength(1)
    expect(payload.snapshot?.attachments[0]?.file).toMatchObject({
      attachmentId: 'att-hist-42',
      path,
      type: 'text/plain'
    })
    expect(payload.snapshot?.attachments[0]?.file.name).toMatch(/^粘贴的文本-.*\.txt$/)
  })

  it('restores full text and chip snapshot for inline pasted content without a file path', async () => {
    const fullText = '这是一段内联折叠的完整粘贴文本\n包含多行内容'
    const label = '粘贴文本 · 这是一段内联折叠的完整…'
    const mention: Mention = {
      source: 'file',
      displayText: label,
      content: fullText,
      textOffset: 0
    }
    const content = buildMentionMessage(`${label}\n\n请总结`, [mention])

    const payload = await buildUserMessageClipboardPayload(content)

    expect(payload.plainText).toBe(`${fullText}\n\n请总结`)
    expect(payload.snapshot).not.toBeNull()
    expect(payload.snapshot?.attachments).toEqual([])

    const rebound = rebindAttachmentClipboard(payload.snapshot!.draft, [])
    expect(rebound).not.toBeNull()
    expect(rebound?.mentions).toHaveLength(1)
    expect(rebound?.mentions[0]).toMatchObject({
      displayText: label,
      content: fullText,
      textOffset: 0
    })
  })

  it('clears previous clipboard snapshot when copying a plain text message', async () => {
    const mention: Mention = {
      source: 'file',
      displayText: '粘贴文本 · 旧消息…',
      content: '旧消息完整内容',
      textOffset: 0
    }
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true
    })

    await copyUserMessage(buildMentionMessage('粘贴文本 · 旧消息…', [mention]))
    expect(readAttachmentClipboardByPlainText('旧消息完整内容')).not.toBeNull()

    const plain = await copyUserMessage('普通纯文本消息   ')
    expect(plain).toBe('普通纯文本消息')
    expect(readAttachmentClipboardByPlainText('旧消息完整内容')).toBeNull()
    expect(readAttachmentClipboardByPlainText('普通纯文本消息')).toBeNull()
  })

  it('falls back gracefully when reading the pasted-text attachment fails', async () => {
    const path = '.ae/attachments/missing-pasted.txt'
    const mention: Mention = {
      source: 'file',
      origin: 'attachment',
      attachmentId: 'att-missing',
      path,
      displayText: '粘贴文本 · 已删除的附件…',
      textOffset: 0
    }
    const content = buildMentionMessage(`@${path}\n\n补充问题`, [mention])

    const payload = await buildUserMessageClipboardPayload(content, {
      sessionId: 'session-1',
      readAttachmentText: async () => null
    })

    expect(payload.plainText).toBe(`@${path}\n\n补充问题`)
    expect(payload.snapshot?.attachments).toHaveLength(1)
  })
})
