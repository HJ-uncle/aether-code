import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { writeClipboardText } from '@renderer/core/clipboard'
import { pastedTextLabel } from '@shared/pasted-text-label'
import { formatMaterialBindingsForDisplay } from '@shared/project-material-contract'
import { getEngineSource } from '@renderer/core/engine/source'
import { readSessionFile } from '@renderer/core/workspace/fs-client'
import {
  clearAttachmentClipboard,
  saveAttachmentClipboard,
  type MentionClipboardAttachment,
  type MentionClipboardSnapshot
} from './attachment-editor-transfer'
import { attachmentIdentity } from './attachment-references'
import {
  contentFromBody,
  isResourceMention,
  mentionToken,
  parseMentionContent,
  refToMention,
  sourceTextFromBody,
  type Mention
} from './mention-context'

export interface UserMessageCopyOptions {
  sessionId?: string
  workspaceRoot?: string | null
  attachments?: readonly ChatAttachment[]
  readAttachmentText?: (path: string) => Promise<string | null>
}

export interface UserMessageClipboardPayload {
  plainText: string
  snapshot: MentionClipboardSnapshot | null
}

const PASTED_DISPLAY_LABEL_RE = /^(?:粘贴文本|备忘录)(?: · |$)/

function pathBasename(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

export function isPastedTextMention(mention: Mention, attachment?: ChatAttachment): boolean {
  if (mention.origin !== 'attachment') return false
  if (attachment && pastedTextLabel(attachment.name, attachment.type) !== null) return true
  return PASTED_DISPLAY_LABEL_RE.test(mention.displayText)
}

function findMatchingAttachment(
  mention: Mention,
  attachments: readonly ChatAttachment[] | undefined
): ChatAttachment | undefined {
  if (!attachments?.length) return undefined
  return attachments.find(file =>
    (mention.attachmentId && attachmentIdentity(file) === mention.attachmentId)
    || (mention.path && file.path === mention.path)
  )
}

function synthesizeAttachment(mention: Mention): ChatAttachment | null {
  if (mention.origin !== 'attachment' || !mention.path) return null
  const pasted = isPastedTextMention(mention)
  const baseName = pathBasename(mention.path)
  let name = baseName || mention.displayText || 'attachment'
  if (pasted && pastedTextLabel(name, 'text/plain') === null) {
    const note = mention.displayText.startsWith('备忘录')
    const preview = mention.displayText
      .replace(/^(?:粘贴文本|备忘录)(?: · )?/, '')
      .replace(/…$/, '')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .trim()
    name = `${note ? '备忘录文本' : '粘贴的文本'}-${preview || '片段'}.txt`
  }
  return {
    attachmentId: mention.attachmentId || mention.path,
    name,
    path: mention.path,
    size: 0,
    type: pasted ? 'text/plain' : 'application/octet-stream',
    inlineReference: true
  }
}

function trimDraftTrailingWhitespace(draft: { text: string; mentions: Mention[] }): { text: string; mentions: Mention[] } {
  const lastEnd = draft.mentions.reduce((max, mention) => {
    if (mention.textOffset === undefined) return max
    const token = mentionToken(mention)
    return Math.max(max, mention.textOffset + token.length)
  }, 0)
  return {
    text: draft.text.slice(0, lastEnd) + draft.text.slice(lastEnd).replace(/\s+$/, ''),
    mentions: draft.mentions
  }
}

async function readSessionAttachmentText(
  sessionId: string | undefined,
  workspaceRoot: string | null | undefined,
  path: string
): Promise<string | null> {
  if (!sessionId) return null
  try {
    const file = await readSessionFile(sessionId, path, workspaceRoot)
    return !file.isBinary && typeof file.content === 'string' ? file.content : null
  } catch {
    return null
  }
}

export async function buildUserMessageClipboardPayload(
  content: string,
  options: UserMessageCopyOptions = {}
): Promise<UserMessageClipboardPayload> {
  const { body, refs } = parseMentionContent(content)
  const minIndex = refs.reduce((max, ref) => Math.max(max, ref.e), 0)
  const displayBody = body.slice(0, minIndex) + formatMaterialBindingsForDisplay(body.slice(minIndex))

  if (refs.length === 0) {
    return {
      plainText: displayBody.replace(/\s+$/, ''),
      snapshot: null
    }
  }

  const readText = options.readAttachmentText
    ?? ((path: string) => readSessionAttachmentText(options.sessionId, options.workspaceRoot, path))
  const textCache = new Map<string, string | null>()
  const readCached = async (path: string): Promise<string | null> => {
    if (textCache.has(path)) return textCache.get(path) ?? null
    const loaded = await readText(path)
    textCache.set(path, loaded)
    return loaded
  }

  let plainOut = ''
  let cursor = 0
  let lastWasRestoredPastedText = false
  for (const ref of refs) {
    if (ref.s < cursor) continue
    plainOut += displayBody.slice(cursor, ref.s)
    const mention = refToMention(ref, contentFromBody(displayBody, ref))
    const matchedAttachment = findMatchingAttachment(mention, options.attachments)
    if (!mention.path && mention.content !== undefined) {
      plainOut += mention.content
      lastWasRestoredPastedText = true
    } else if (isPastedTextMention(mention, matchedAttachment) && mention.path) {
      const restored = await readCached(mention.path)
      if (restored !== null) {
        plainOut += restored
        lastWasRestoredPastedText = true
      } else {
        plainOut += mentionToken(mention)
        lastWasRestoredPastedText = false
      }
    } else {
      plainOut += mentionToken(mention)
      lastWasRestoredPastedText = false
    }
    cursor = ref.e
  }

  const tail = displayBody.slice(cursor)
  const plainText = lastWasRestoredPastedText && /^\s*$/.test(tail)
    ? plainOut
    : (plainOut + tail).replace(/\s+$/, '')

  const draft = trimDraftTrailingWhitespace(sourceTextFromBody(displayBody, refs))
  const attachmentItems: MentionClipboardAttachment[] = []
  const seenAttachments = new Set<string>()
  let hasRestorableMention = false

  for (const mention of draft.mentions) {
    if (mention.source === 'toolkit' || isResourceMention(mention) || (!mention.path && mention.content !== undefined)) {
      hasRestorableMention = true
      continue
    }
    if (mention.origin !== 'attachment' || mention.content !== undefined) continue
    const file = findMatchingAttachment(mention, options.attachments) ?? synthesizeAttachment(mention)
    if (!file) continue
    hasRestorableMention = true
    const id = mention.attachmentId || attachmentIdentity(file)
    if (seenAttachments.has(id)) continue
    seenAttachments.add(id)
    attachmentItems.push({ attachmentId: id, file })
  }

  const snapshot: MentionClipboardSnapshot | null = hasRestorableMention
    ? {
        token: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        scope: 'message',
        engineSource: getEngineSource(),
        sourceSessionId: options.sessionId,
        sourceRoot: options.workspaceRoot ?? null,
        draft,
        attachments: attachmentItems,
        plainText
      }
    : null

  return { plainText, snapshot }
}

export async function copyUserMessage(
  content: string,
  options: UserMessageCopyOptions = {}
): Promise<string> {
  const payload = await buildUserMessageClipboardPayload(content, options)
  await writeClipboardText(payload.plainText)
  if (payload.snapshot) saveAttachmentClipboard(payload.snapshot)
  else clearAttachmentClipboard()
  return payload.plainText
}
