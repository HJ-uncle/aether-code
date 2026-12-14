import type { MentionInputHandle } from '../conversation/shared/MentionInput'
import { attachmentIdentity, attachmentMention } from '../conversation/shared/attachment-references'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { materialNameKey } from '@shared/project-material-contract'
import type { MaterialChoice } from './material-ui-scope'

/** Ordinary filesystem completion ends at a space. Only keep a live @ session open for an actual multi-word card name/alias. */
export function spacedMaterialQuery(editor: HTMLElement | null, choices: readonly MaterialChoice[]): string | null {
  const selection = window.getSelection(), caret = selection?.rangeCount ? selection.getRangeAt(0) : null
  if (!caret?.collapsed || caret.startContainer.nodeType !== Node.TEXT_NODE || !editor?.contains(caret.startContainer)) return null
  const before = (caret.startContainer.textContent ?? '').slice(0, caret.startOffset), at = before.lastIndexOf('@')
  if (at < 0 || at > 0 && !/\s/u.test(before[at - 1])) return null
  const keyword = before.slice(at + 1), normalized = keyword.normalize('NFKC').replace(/[  　]+/gu, ' ').toLowerCase()
  if (!normalized.trim() || !normalized.includes(' ') || /[\p{Cc}@]/u.test(keyword)) return null
  return choices.some(({ card }) => !card.archived && [card.name, ...card.aliases].some(text => materialNameKey(text).includes(normalized))) ? keyword : null
}

/** Modal focus replaces the editor selection. Retain just the authored caret; never consume another occurrence of the same alias. */
export interface MaterialQuery { caret: Range; token: string; text: string; revision: number }
export function captureMaterialQuery(editor: HTMLElement | null, keyword: string, text: string, revision: number): MaterialQuery | null {
  const selection = window.getSelection(), caret = selection?.rangeCount ? selection.getRangeAt(0) : null, token = `@${keyword}`
  if (!caret?.collapsed || caret.startContainer.nodeType !== Node.TEXT_NODE || !editor?.contains(caret.startContainer) ||
      !caret.startContainer.parentElement?.closest('[contenteditable="true"]') || !(caret.startContainer.textContent ?? '').slice(0, caret.startOffset).endsWith(token)) return null
  return { caret: caret.cloneRange(), token, text, revision }
}
export function completeMaterialQuery(input: MentionInputHandle | null, editor: HTMLElement | null, query: MaterialQuery, file: ChatAttachment): boolean {
  const { caret, token } = query, selection = window.getSelection()
  if (!input || !selection || !caret.collapsed || !editor?.contains(caret.startContainer) || !(caret.startContainer.textContent ?? '').slice(0, caret.startOffset).endsWith(token)) return false
  // Returned uploads have actual attachment paths/IDs. The chip refreshes its display label when the final attachment order changes.
  input.focus(); selection.removeAllRanges(); selection.addRange(caret)
  input.completeMention(attachmentMention({ file, id: attachmentIdentity(file), label: file.referenceLabel || file.name }))
  return true
}
