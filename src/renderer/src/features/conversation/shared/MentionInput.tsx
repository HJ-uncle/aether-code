/**
 * 带行内引用 chip 的输入框（对齐 wuzu-client CoworkPromptInput 的 mention 体系）
 *
 * textarea 无法承载「原子 chip」，这里用 contenteditable 实现：
 *   - chip 是 contenteditable=false 的行内元素，光标进不去、退格整枚删除，
 *     会话引用复制为可再次识别的深链接，外部富文本不会自动获得 chip 身份
 *   - 文件、源码位置、终端、协作 Agent、网页与会话共享同一套引用协议
 *   - 组件是非受控 DOM + 受控文本镜像：内部维护真实 DOM，每次输入后序列化成
 *    「带 @路径 占位符的纯文本 + mention 列表」抛给父组件
 *   - 外部回填草稿时，文本与引用元数据一起恢复，不能把内部 token 当普通文字回填
 *
 * 发送协议：mention 在文本里序列化为 @路径（源码位置带 :行号区间），
 * 与 wuzu 发给引擎的占位格式一致。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type JSX
} from 'react'
import {
  MENTION_META,
  mentionToken,
  mentionTitle,
  isResourceSource,
  sameMention,
  type Mention,
  type MentionSource
} from './mention-context'
import { toast } from '@renderer/core/toast'
import { AGENT_ICON_GLYPHS, CHAT_OUTLINE_PATH, RESOURCE_ICON_GLYPHS, Icon } from '@renderer/ui/icons'
import { toolkitIconGlyph } from './toolkit-icons'
import { isToolkitNameQuery, toolkitName, pluginToolkitIdentity } from '@shared/toolkits'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { agentMentionIcon } from './agent-mention-icon'
import { acceptsComposerChange, COMPOSER_INPUT_LIMIT_MESSAGE } from './input-limits'
import { getEngineSource, isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import { formatAttachmentBytes, useAttachmentImageSrc } from './AttachmentChip'
import { resolveFileIcon } from '../../explorer/file-icons'
import { ATTACHMENT_DRAG_TYPE, attachmentMention, inlineAttachmentLabel, referencesAttachment, type AttachmentReference } from './attachment-references'
import {
  ATTACHMENT_CHIP_DRAG_TYPE,
  ATTACHMENT_CLIPBOARD_TYPE,
  attachmentDragKey,
  attachmentDropReference,
  clipboardAttachmentsForDraft,
  formatClipboardPlainText,
  readAttachmentClipboard,
  readAttachmentClipboardByPlainText,
  rebindAttachmentClipboard,
  saveAttachmentClipboard,
  type MentionClipboardSnapshot
} from './attachment-editor-transfer'
import { createMentionEditHistory, sameAuthoredDraft } from './mention-edit-history'
import { createMentionDragPreview, mentionDropTarget } from './mention-drag-feedback'
import { clearSelectionOverlay, selectionCapsuleRects, syncSelectionOverlay } from './mention-selection'
import { pastedTextLabel } from '@shared/pasted-text-label'
import './attachment-references.css'
import './attachment-mention-input.css'
export { formatPathDisplay, type Mention, type MentionSource } from './mention-context'

/** An upload may finish after the user has moved the caret or replaced the draft. */
export interface MentionInsertion {
  insertMention: (mention: Mention) => boolean
  insertDraft: (draft: { text: string; mentions: Mention[] }) => boolean
  cancel: () => void
}

/** 父组件通过 ref 调用的命令式接口（插 chip / 清空 / 聚焦） */
export interface MentionInputHandle {
  insertMention: (mention: Mention) => boolean
  /** End completion without deleting its authored query. A fresh trigger starts another session. */
  closeCompletion: () => void
  /** @ 补全选中：把光标前的「@关键词」文本替换为 chip */
  completeMention: (mention: Mention) => void
  /** Consume only the active @ query for a resource action, without inserting a reference. */
  dismissMentionQuery: () => void
  /** Replace the active slash query with an atomic resource label. */
  completeSlash: (mention: Mention) => boolean
  /** Consume only the active slash query for an immediate command action, without inserting a label. */
  dismissSlashQuery: () => boolean
  /** Consume the active slash query and remove this resource's unsent labels together. */
  removeSlashResource: (mention: Mention) => boolean
  /** 删除遗留的手工资源 token（兼容旧草稿），同时保留其它 @ 引用 chip */
  removeTextToken: (token: string) => void
  /** Removing a pending attachment explicitly removes all its inline occurrences. */
  removeAttachmentReferences: (id: string, options?: { resetHistory?: boolean }) => void
  /** 整体替换输入框文本（原 mention chip 全部丢弃，用于 AI 润色回填） */
  setText: (text: string) => void
  setDraft: (text: string, mentions: Mention[]) => void
  clear: () => void
  focus: (options?: { collapseToEnd?: boolean }) => void
}

/**
 * 在 chip 后补一个空格文本节点。
 *
 * 作用有二：给光标一个落脚点（否则光标会钻进 chip 内部的边界态），以及让 chip 与
 * 后续文字不粘连。发送时 buildMentionMessage 会再做一次空白归一化兜底——用户删掉
 * 这个空格后 DOM 会紧贴，正文里 `@a/b.ts在帮我改` 这种边界谁也认不出来。
 */
function spacerAfter(chip: HTMLElement): Text {
  const next = chip.nextSibling
  if (next instanceof Text && /^[ \u00a0]/.test(next.data)) {
    if (next.length > 1) next.splitText(1)
    return next
  }
  const spacer = document.createTextNode(' ')
  chip.after(spacer)
  return spacer
}

/**
 * 造一枚引用 chip。
 *
 * `contenteditable=false` 让它成为原子节点：光标进不去、退格整枚删除。key 由调用方登记进 mentionsRef，
 * chip 只是它在 DOM 里的投影。
 */
function makeChip(mention: Mention, key: string, interactive = false): HTMLElement {
  const toolkit = mention.source === 'toolkit'
  const resource = isResourceSource(mention.source)
  const displayText = toolkit ? toolkitName(mention.path ?? '', mention.displayText) : mention.displayText
  const chip = document.createElement('span')
  chip.className = `mention-chip mention-chip--${mention.source}`
  chip.contentEditable = 'false'
  chip.draggable = true
  chip.dataset.mentionKey = key
  chip.title = mentionTitle(mention)
  const label = document.createElement('span')
  label.className = 'mention-chip__label'
  label.textContent = displayText
  chip.appendChild(label)
  const agentIcon = agentMentionIcon(mention)
  if (mention.source === 'conversation' || agentIcon || toolkit || resource) {
    const glyph = agentIcon ? AGENT_ICON_GLYPHS[agentIcon]
      : toolkit ? toolkitIconGlyph(mention.path)
      : isResourceSource(mention.source) ? RESOURCE_ICON_GLYPHS[mention.source]
      : { path: CHAT_OUTLINE_PATH, fill: 'none', strokeWidth: 1.5 }
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    icon.classList.add('mention-chip__icon')
    if (agentIcon) icon.classList.add('mention-chip__icon--agent')
    if (toolkit) icon.classList.add('mention-chip__icon--toolkit')
    icon.setAttribute('width', agentIcon || toolkit ? '16' : '14')
    icon.setAttribute('height', agentIcon || toolkit ? '16' : '14')
    icon.setAttribute('viewBox', '0 0 24 24')
    icon.setAttribute('aria-hidden', 'true')
    icon.setAttribute('focusable', 'false')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', glyph.path)
    path.setAttribute('fill', glyph.fill)
    if (glyph.strokeWidth) {
      path.setAttribute('stroke', 'currentColor')
      path.setAttribute('stroke-width', String(glyph.strokeWidth))
    }
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    icon.appendChild(path)
    chip.prepend(icon)
  }
  if (toolkit || resource) {
    chip.setAttribute('aria-label', mentionTitle(mention))
    chip.tabIndex = 0
  } else if (interactive) {
    chip.setAttribute('role', 'button')
    chip.setAttribute('aria-label', `查看引用：${mention.displayText}`)
    chip.tabIndex = 0
  }
  return chip
}

function paintAttachmentChip(chip: HTMLElement, mention: Mention, reference?: AttachmentReference): void {
  if (mention.origin !== 'attachment') return
  chip.classList.add('mention-chip--attachment')
  chip.dataset.attachmentId = mention.attachmentId ?? reference?.id ?? ''
  chip.tabIndex = 0
  chip.setAttribute('aria-label', chip.getAttribute('role') === 'button'
    ? `查看引用：${mention.displayText}` : `引用 ${mention.displayText}`)
  const pasted = reference && pastedTextLabel(reference.file.name, reference.file.type)
  chip.title = `${reference?.file.name ?? mention.path ?? mention.displayText}${reference ? ` · ${formatAttachmentBytes(reference.file.size)}` : ''}\n${pasted ? '长文本已折叠，点击查看全文；' : '点击预览；'}拖动调整位置；Delete 删除引用`
  const isDocument = reference && !reference.file.type.startsWith('image/')
  chip.classList.toggle('mention-chip--document', Boolean(isDocument))
  let glyph = chip.querySelector<SVGElement>('.mention-chip__file-icon')
  if (isDocument && reference) {
    const icon = resolveFileIcon(reference.file.name, reference.file.type)
    if (!glyph) {
      glyph = chip.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg')
      glyph.classList.add('mention-chip__icon', 'mention-chip__file-icon')
      glyph.setAttribute('viewBox', '0 0 24 24')
      glyph.setAttribute('aria-hidden', 'true')
      glyph.setAttribute('focusable', 'false')
      chip.prepend(glyph)
    }
    // Resolve through the same trusted icon catalogue used by the file tree.
    if (glyph.innerHTML !== icon.body) glyph.innerHTML = icon.body
    glyph.style.color = icon.color
  } else glyph?.remove()
  const label = chip.querySelector<HTMLElement>('.mention-chip__label')
  if (label && label.textContent !== mention.displayText) label.textContent = mention.displayText
}

interface InlineAttachmentImage {
  scope: string
  id: string
  path: string
  type: string
  src: string | null
}

function attachmentImageKey(reference: AttachmentReference): string {
  return JSON.stringify([reference.id, reference.file.path, reference.file.type])
}

/** Edited attachments retain their ID; history can also reference an older file. */
function resolveAttachmentReference(mention: Mention, references: readonly AttachmentReference[]): AttachmentReference | undefined {
  const matches = references.filter(reference => referencesAttachment(mention, reference))
  return matches.find(reference => reference.file.path.replace(/\\/g, '/') === mention.path?.replace(/\\/g, '/')) ?? matches[0]
}

/** Load once per attachment, even when the draft references it several times. */
function AttachmentImageSource({ reference, root, sessionId, scope, onImage }: {
  reference: AttachmentReference
  root: string | null
  sessionId?: string
  scope: string
  onImage: (image: InlineAttachmentImage) => void
}): null {
  const { id, file: { path, type } } = reference
  const src = useAttachmentImageSrc(root, reference.file, sessionId)
  useEffect(() => { onImage({ scope, id, path, type, src }) }, [scope, id, path, type, src, onImage])
  return null
}

function paintAttachmentThumbnail(chip: HTMLElement, src: string | null): void {
  const previous = chip.querySelector<HTMLImageElement>('.mention-chip__thumbnail')
  if (!src) { previous?.remove(); return }
  if (previous?.getAttribute('src') === src) return
  const thumbnail = document.createElement('img')
  thumbnail.className = 'mention-chip__thumbnail'
  thumbnail.alt = ''
  thumbnail.setAttribute('aria-hidden', 'true')
  thumbnail.draggable = false
  thumbnail.style.visibility = 'hidden'
  thumbnail.onload = () => { thumbnail.style.removeProperty('visibility') }
  thumbnail.onerror = () => thumbnail.remove()
  thumbnail.src = src
  if (previous) previous.replaceWith(thumbnail)
  else chip.prepend(thumbnail)
}

function isChipSoftWrapped(chip: HTMLElement): boolean {
  const box = chip.parentElement
  if (!box) return false
  const chipRect = chip.getBoundingClientRect()
  if (chipRect.width <= 0 || chipRect.height <= 0) return false
  let prev: Node | null = chip.previousSibling
  while (prev) {
    if (prev.nodeType === Node.TEXT_NODE) {
      const text = prev.textContent ?? ''
      if (text.length === 0) { prev = prev.previousSibling; continue }
      const trimmed = text.replace(/[ \t]+$/, '')
      const index = trimmed.length > 0 ? trimmed.length - 1 : text.length - 1
      const range = document.createRange()
      range.setStart(prev, index)
      range.setEnd(prev, index + 1)
      const rect = range.getBoundingClientRect()
      if (rect.height <= 0) return false
      return chipRect.top - rect.top > 4
    }
    if (prev instanceof HTMLElement) {
      if (prev.tagName === 'BR' || prev.tagName === 'DIV' || prev.tagName === 'P') return false
      const rect = prev.getBoundingClientRect()
      if (rect.height <= 0) { prev = prev.previousSibling; continue }
      return chipRect.top - rect.top > 4
    }
    prev = prev.previousSibling
  }
  return false
}

function chipAtPointer(box: HTMLElement, x: number, y: number): HTMLElement | null {
  for (const chip of box.querySelectorAll<HTMLElement>('[data-mention-key]')) {
    const rect = chip.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top - 2 && y <= rect.bottom + 2) {
      return chip
    }
  }
  return null
}

function collapseChipSelection(box: HTMLElement, chip: HTMLElement): void {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!box.contains(range.commonAncestorContainer) || !range.intersectsNode(chip)) return
  range.setStartBefore(chip)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
}

interface InputDraft { text: string; mentions: Mention[] }

function serializeNodes(nodes: NodeListOf<ChildNode>, registered: ReadonlyMap<string, Mention>, trimEnd = true): InputDraft {
  let text = ''
  const mentions: Mention[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) { text += node.textContent ?? ''; return }
    if (!(node instanceof HTMLElement)) return
    if (node.tagName === 'BR') { text += '\n'; return }
    if (node.tagName === 'DIV' || node.tagName === 'P') {
      if (text && !text.endsWith('\n')) text += '\n'
      node.childNodes.forEach(walk)
      return
    }
    const mention = node.dataset.mentionKey ? registered.get(node.dataset.mentionKey) : undefined
    if (node.dataset.mentionCaretZero) return
    if (mention) {
      mentions.push({ ...mention, textOffset: text.length })
      text += mentionToken(mention)
      return
    }
    node.childNodes.forEach(walk)
  }
  nodes.forEach(walk)
  return { text: trimEnd ? text.replace(/\n+$/, '') : text, mentions }
}

/**
 * 光标处的「左侧文本」与「右侧是否还有内容」。
 *
 * 用它们决定插入 chip 前要不要补空格：紧贴文字才补（对齐 wuzu「后一个字符不是空白
 * 就补一个空格」）。元素边界（<br>、块级节点）视作换行，与正文里的 \n 同义。
 */
function caretBoundaries(range: Range, box: HTMLElement): { left: string; hasRight: boolean } {
  const start = range.startContainer
  let left = ''
  let hasRight = false
  if (start.nodeType === Node.TEXT_NODE) {
    const content = start.textContent ?? ''
    left = content.slice(0, range.startOffset)
    hasRight = range.startOffset < content.length
  } else {
    for (let index = 0; index < range.startOffset && index < start.childNodes.length; index++) {
      const child = start.childNodes[index]
      left += child.nodeType === Node.TEXT_NODE ? child.textContent ?? '' : '\n'
    }
    hasRight = range.startOffset < start.childNodes.length
  }
  if (!hasRight) {
    // 光标所在容器之后还有兄弟节点（chip / 文字）也算「后面有内容」
    outer: for (let node: Node | null = start; node && node !== box; node = node.parentNode) {
      for (let sibling = node.nextSibling; sibling; sibling = sibling.nextSibling) {
        if (sibling.nodeType === Node.TEXT_NODE && (sibling.textContent ?? '').length === 0) continue
        hasRight = true
        break outer
      }
    }
  }
  return { left, hasRight }
}

export interface MentionSubmitOptions {
  /** Single-shot inversion between queuing for the next turn and steering the active turn. */
  invertDelivery?: boolean
}

export type ComposerEnterAction = 'submit' | 'submit-invert' | 'newline' | 'none'

export function resolveComposerEnterAction(
  event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean; isComposing?: boolean },
  sendKeyMode: 'enter' | 'mod-enter' = 'enter',
  isMac = false
): ComposerEnterAction {
  if (event.key !== 'Enter' || event.isComposing || event.altKey) return 'none'
  const modKey = isMac ? event.metaKey : event.ctrlKey
  if (modKey && event.shiftKey) return 'submit-invert'
  if (sendKeyMode === 'mod-enter') {
    return modKey && !event.shiftKey ? 'submit' : 'newline'
  }
  return !event.shiftKey ? 'submit' : 'newline'
}

interface MentionInputProps {
  value: string
  mentions: Mention[]
  disabled?: boolean
  placeholder?: string
  /** Accessible name for the contenteditable input (mirrors textarea labels). */
  ariaLabel?: string
  /** Optional root class for consumers that need to isolate the input styles. */
  className?: string
  /** Base class used by the input. Chat keeps `chat__input` by default. */
  baseClassName?: string
  /** Keep the generic selector opt-in so keep-alive surfaces cannot collide with another mounted input. */
  includeMentionClass?: boolean
  attachmentReferences?: readonly AttachmentReference[]
  /** Same-session receipts still retained for undo/paste after an inline chip is cut. */
  clipboardAttachmentReferences?: readonly AttachmentReference[]
  attachmentRoot?: string | null
  attachmentSessionId?: string
  onChange: (text: string, mentions: Mention[]) => void
  onSubmit: (options?: MentionSubmitOptions) => void
  /** Send shortcut preference: Enter sends vs Ctrl/Cmd+Enter sends. */
  sendKeyMode?: 'enter' | 'mod-enter'
  /** 粘贴到剪贴板里的文件（截图/复制的文件），交给附件体系处理 */
  onPasteFiles: (files: File[]) => void
  /** 粘贴的文本超过阈值时交给附件体系落成「粘贴的文本-xxx.txt」；返回 true 表示已接管 */
  onPasteText?: (text: string, insertion: MentionInsertion) => boolean
  /** 跨会话粘贴包含附件的结构化剪贴板片段时交给父组件克隆附件并回填；返回 true 表示已接管 */
  onPasteClipboard?: (snapshot: MentionClipboardSnapshot, insertion: MentionInsertion) => boolean
  onOpenMention?: (mention: Mention) => void
  /** Called when a top-strip attachment card is dropped into the editor prose. */
  onMoveAttachmentToInline?: (id: string) => void
  /** Notifies the host while dragging an inline attachment chip so the top strip can accept a drop. */
  onAttachmentChipDragChange?: (id: string | null) => void
  /**
   * @ 补全触发：光标前出现「@关键词」时回调关键词（可为空串），
   * 光标移开或关键词失效时回调 null。父组件据此弹出/关闭文件选择面板。
   */
  onMentionQuery?: (keyword: string | null) => void
  /** / 资源补全触发；与 @ 文件引用互相独立 */
  onSlashQuery?: (keyword: string | null) => void
  /** Optional handler for ArrowUp / ArrowDown prompt history or queued-message recall at line boundaries. */
  onArrowHistory?: (direction: 'up' | 'down', boundary: { atStart: boolean; atEnd: boolean; empty: boolean }) => boolean
}

export const MentionInput = forwardRef<MentionInputHandle, MentionInputProps>(
  function MentionInput(
    { value, mentions, disabled, placeholder, ariaLabel, className, baseClassName, includeMentionClass = true, attachmentReferences = [], clipboardAttachmentReferences, attachmentRoot = null, attachmentSessionId, onChange, onSubmit, sendKeyMode = 'enter', onPasteFiles, onPasteText, onPasteClipboard, onOpenMention, onMoveAttachmentToInline, onAttachmentChipDragChange, onMentionQuery, onSlashQuery, onArrowHistory },
    ref
  ): JSX.Element {
    const boxRef = useRef<HTMLDivElement>(null)
    // mention 列表与 DOM 里 chip 的顺序一致；chip 元素上用 data-mention-key 关联
    const mentionsRef = useRef<Map<string, Mention>>(new Map())
    const keySeqRef = useRef(0)
    /** 上一次序列化出的文本：用于区分「用户编辑」与「外部回填」 */
    const lastSerializedRef = useRef('')
    const composingRef = useRef(false)
    const completionRef = useRef<{ trigger: '@' | '/'; node: Node; start: number; end: number } | null>(null)
    const closeCompletion = useCallback(() => {
      completionRef.current = null
      onMentionQuery?.(null)
      onSlashQuery?.(null)
    }, [onMentionQuery, onSlashQuery])
    const acceptedDraftRef = useRef<InputDraft>({ text: '', mentions: [] })
    const draftGenerationRef = useRef(0)
    const pendingInsertionsRef = useRef(new Set<() => void>())
    const attachmentReferencesRef = useRef(attachmentReferences)
    attachmentReferencesRef.current = attachmentReferences
    const clipboardAttachmentReferencesRef = useRef(clipboardAttachmentReferences)
    clipboardAttachmentReferencesRef.current = clipboardAttachmentReferences
    const onMoveAttachmentToInlineRef = useRef(onMoveAttachmentToInline)
    onMoveAttachmentToInlineRef.current = onMoveAttachmentToInline
    const onAttachmentChipDragChangeRef = useRef(onAttachmentChipDragChange)
    onAttachmentChipDragChangeRef.current = onAttachmentChipDragChange
    useEffect(() => () => { onAttachmentChipDragChangeRef.current?.(null) }, [])
    const disabledRef = useRef(disabled)
    disabledRef.current = disabled
    const instanceRef = useRef(crypto.randomUUID())
    const pasteDraftRef = useRef<((draft: InputDraft, target?: Range) => boolean) | null>(null)
    const engineSource = useSyncExternalStore(subscribeEngineSource, getEngineSource)
    const engineReady = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
    const draftScope = JSON.stringify([engineSource, attachmentRoot, attachmentSessionId])
    const imageScope = JSON.stringify([draftScope, engineReady])
    const imageScopeRef = useRef(imageScope)
    imageScopeRef.current = imageScope
    const imageSourcesRef = useRef(new Map<string, InlineAttachmentImage>())
    const draftScopeRef = useRef(draftScope)
    draftScopeRef.current = draftScope
    const domDraftScopeRef = useRef(draftScope)
    const appliedPropsRef = useRef<{ scope: string; text: string; mentions: Mention[] } | null>(null)
    const pointerRef = useRef<{ x: number; y: number; moved: boolean } | null>(null)
    const dragSelectRef = useRef<{ startX: number; startY: number; x: number; y: number } | null>(null)
    const localTextDragRef = useRef(false)
    const suppressClickUntilRef = useRef(0)
    const pointerChipRef = useRef<HTMLElement | null>(null)
    const hasSelectedChipsRef = useRef(false)
    const selectionRectsRef = useRef<HTMLSpanElement[]>([])
    const dragPreviewRef = useRef<HTMLElement | null>(null)
    const dropCaretRef = useRef<HTMLElement | null>(null)
    const dropPointRef = useRef<{ x: number; y: number } | null>(null)
    const caretPinRef = useRef<{ wrap: HTMLSpanElement; chip: HTMLElement; zw: Text } | null>(null)
    const chipMenuSeqRef = useRef(0)
    const [chipMenu, setChipMenu] = useState<{ id: number; chip: HTMLElement; key: string; scope: string; x: number; y: number } | null>(null)
    const editHistoryRef = useRef(createMentionEditHistory())
    const restoringHistoryRef = useRef(false)

    useEffect(() => {
      editHistoryRef.current.reset()
    }, [draftScope])

    const clearSelectionRects = useCallback((): void => {
      clearSelectionOverlay(selectionRectsRef.current)
      boxRef.current?.classList.remove('has-custom-selection')
    }, [])

    const clearSelectedChips = useCallback((): void => {
      clearSelectionRects()
      if (!hasSelectedChipsRef.current) return
      hasSelectedChipsRef.current = false
      boxRef.current?.querySelectorAll<HTMLElement>('.mention-chip.is-selected').forEach(chip => {
        chip.classList.remove('is-selected')
      })
    }, [clearSelectionRects])

    const snapDragSelectionToChip = useCallback((): void => {
      const box = boxRef.current
      const drag = dragSelectRef.current
      if (!box || !drag || disabledRef.current || composingRef.current || document.activeElement !== box) return
      if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 2) return
      const chip = chipAtPointer(box, drag.x, drag.y)
      if (!chip || !chip.parentNode) return
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || !selection.anchorNode || !box.contains(selection.anchorNode)) return
      const range = selection.getRangeAt(0)
      if (!selection.isCollapsed && range.intersectsNode(chip)) return
      const chipRange = document.createRange()
      chipRange.selectNode(chip)
      const position = chipRange.comparePoint(selection.anchorNode, selection.anchorOffset)
      if (position === 0) return
      const index = Array.prototype.indexOf.call(chip.parentNode.childNodes, chip)
      if (index < 0) return
      const focusOffset = position > 0 ? index : index + 1
      if (selection.focusNode === chip.parentNode && selection.focusOffset === focusOffset) return
      selection.setBaseAndExtent(selection.anchorNode, selection.anchorOffset, chip.parentNode, focusOffset)
    }, [])

    const unwrapCaretPin = useCallback((place: 'before' | 'after' | 'keep' = 'keep'): HTMLElement | null => {
      const pin = caretPinRef.current
      if (!pin) return null
      caretPinRef.current = null
      const { wrap, chip } = pin
      if (!wrap.isConnected || !wrap.parentNode) return null
      wrap.before(chip)
      wrap.remove()
      if (place !== 'keep') {
        const selection = window.getSelection()
        if (selection) {
          const range = document.createRange()
          if (place === 'before') {
            let prev: Node | null = chip.previousSibling
            while (prev && prev.nodeType === Node.TEXT_NODE && (prev.textContent ?? '').length === 0) prev = prev.previousSibling
            if (prev && prev.nodeType === Node.TEXT_NODE) range.setStart(prev, (prev.textContent ?? '').length)
            else range.setStartBefore(chip)
          } else {
            const next = chip.nextSibling
            if (next && next.nodeType === Node.TEXT_NODE) range.setStart(next, 0)
            else range.setStartAfter(chip)
          }
          range.collapse(true)
          selection.removeAllRanges()
          selection.addRange(range)
        }
      }
      return chip
    }, [])

    const mountCaretPin = useCallback((chip: HTMLElement): void => {
      const box = boxRef.current
      if (!box || !chip.isConnected || !chip.parentNode) return
      unwrapCaretPin('keep')
      const wrap = document.createElement('span')
      wrap.className = 'mention-caret-pin'
      wrap.dataset.mentionCaretPin = 'true'
      const slot = document.createElement('span')
      slot.className = 'mention-caret-pin__slot'
      slot.dataset.mentionCaretZero = 'true'
      const zw = document.createTextNode('\uFEFF')
      slot.appendChild(zw)
      chip.before(wrap)
      wrap.append(slot, chip)
      caretPinRef.current = { wrap, chip, zw }
      const selection = window.getSelection()
      if (selection) {
        const range = document.createRange()
        range.setStart(zw, 1)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
      }
    }, [unwrapCaretPin])

    const syncSelectedChips = useCallback((): void => {
      const box = boxRef.current
      if (!box || disabledRef.current || document.activeElement !== box) { clearSelectedChips(); return }
      const pin = caretPinRef.current
      if (pin) {
        const current = window.getSelection()
        const insidePin = Boolean(
          pin.wrap.isConnected && current && current.rangeCount > 0 && current.isCollapsed &&
          (current.anchorNode === pin.zw || pin.wrap.contains(current.anchorNode))
        )
        if (!insidePin) unwrapCaretPin('keep')
      }
      snapDragSelectionToChip()
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) { clearSelectedChips(); return }
      const range = selection.getRangeAt(0)
      if (!box.contains(range.commonAncestorContainer)) { clearSelectedChips(); return }
      const rects = selectionCapsuleRects(range, box)
      if (rects.length) {
        box.classList.add('has-custom-selection')
        syncSelectionOverlay(selectionRectsRef.current, rects)
      } else {
        clearSelectionRects()
      }
      let selected = false
      box.querySelectorAll<HTMLElement>('[data-mention-key]').forEach(chip => {
        const hit = range.intersectsNode(chip)
        chip.classList.toggle('is-selected', hit)
        if (hit) selected = true
      })
      hasSelectedChipsRef.current = selected
    }, [clearSelectedChips, clearSelectionRects, snapDragSelectionToChip, unwrapCaretPin])

    const releasePointerChip = useCallback((): void => {
      pointerChipRef.current?.classList.remove('is-pointer-drag')
      pointerChipRef.current = null
    }, [])

    const hideDropCaret = useCallback((): void => {
      dropCaretRef.current?.remove()
      dropCaretRef.current = null
      dropPointRef.current = null
    }, [])
    const clearDragFeedback = useCallback((): void => {
      hideDropCaret()
      dragPreviewRef.current?.remove()
      dragPreviewRef.current = null
    }, [hideDropCaret])
    const showDropCaret = useCallback((x: number, y: number): void => {
      const box = boxRef.current
      if (!box || disabledRef.current || composingRef.current) { hideDropCaret(); return }
      const bounds = box.getBoundingClientRect()
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) { hideDropCaret(); return }
      const { caret } = mentionDropTarget(box, x, y)
      const indicator = dropCaretRef.current ?? document.createElement('span')
      indicator.className = 'mention-input-drop-caret'
      indicator.setAttribute('aria-hidden', 'true')
      const top = Math.max(bounds.top, caret.top), bottom = Math.min(bounds.bottom, caret.top + caret.height)
      Object.assign(indicator.style, { left: `${caret.left - 1}px`, top: `${top}px`, height: `${Math.max(0, bottom - top)}px` })
      if (!dropCaretRef.current) document.body.appendChild(indicator)
      dropCaretRef.current = indicator
      dropPointRef.current = { x, y }
    }, [hideDropCaret])

    useEffect(() => {
      const refresh = (): void => { const point = dropPointRef.current; if (point) showDropCaret(point.x, point.y) }
      const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') clearDragFeedback() }
      document.addEventListener('dragend', clearDragFeedback)
      document.addEventListener('drop', clearDragFeedback, true)
      document.addEventListener('keydown', escape, true)
      document.addEventListener('scroll', refresh, true)
      window.addEventListener('resize', refresh)
      window.addEventListener('blur', clearDragFeedback)
      return () => {
        clearDragFeedback()
        document.removeEventListener('dragend', clearDragFeedback)
        document.removeEventListener('drop', clearDragFeedback, true)
        document.removeEventListener('keydown', escape, true)
        document.removeEventListener('scroll', refresh, true)
        window.removeEventListener('resize', refresh)
        window.removeEventListener('blur', clearDragFeedback)
      }
    }, [clearDragFeedback, showDropCaret])
    useEffect(clearDragFeedback, [draftScope, disabled, clearDragFeedback])

    useEffect(() => {
      // Disable selection only for a gesture that starts on a reference. A
      // selection started in surrounding prose can still include and copy it.
      const preventChipSelection = (event: Event): void => {
        if (pointerChipRef.current && event.target instanceof Node && boxRef.current?.contains(event.target)) event.preventDefault()
      }
      const cancel = (): void => { releasePointerChip(); pointerRef.current = null }
      document.addEventListener('selectstart', preventChipSelection)
      document.addEventListener('pointerup', releasePointerChip)
      document.addEventListener('pointercancel', releasePointerChip)
      document.addEventListener('dragend', releasePointerChip)
      window.addEventListener('blur', cancel)
      return () => {
        releasePointerChip()
        document.removeEventListener('selectstart', preventChipSelection)
        document.removeEventListener('pointerup', releasePointerChip)
        document.removeEventListener('pointercancel', releasePointerChip)
        document.removeEventListener('dragend', releasePointerChip)
        window.removeEventListener('blur', cancel)
      }
    }, [releasePointerChip])

    useEffect(() => { releasePointerChip(); setChipMenu(null) }, [draftScope, disabled, releasePointerChip])

    const decorateChip = useCallback((chip: HTMLElement, mention: Mention): Mention => {
      const reference = resolveAttachmentReference(mention, attachmentReferencesRef.current)
      // Reordering changes presentation only. A replacement file's path and
      // serialized text are committed together by the owning composer.
      const updated = mention.source === 'toolkit' ? { ...mention, displayText: toolkitName(mention.path ?? '', mention.displayText) }
        : reference ? { ...mention, displayText: inlineAttachmentLabel(reference), attachmentId: reference.id } : mention
      chip.draggable = !disabledRef.current
      paintAttachmentChip(chip, updated, reference)
      const image = reference ? imageSourcesRef.current.get(attachmentImageKey(reference)) : undefined
      paintAttachmentThumbnail(chip, image?.scope === imageScopeRef.current && image.path === reference?.file.path &&
        image.type === reference.file.type ? image.src : null)
      return updated
    }, [])

    const updateAttachmentImage = useCallback((image: InlineAttachmentImage): void => {
      if (image.scope !== imageScopeRef.current) return
      const reference = attachmentReferencesRef.current.find(item => item.id === image.id &&
        item.file.path === image.path && item.file.type === image.type)
      if (!reference) return
      imageSourcesRef.current.set(attachmentImageKey(reference), image)
      // Only replace the decorative image. The chip and its surrounding text
      // retain their nodes, selection, undo state and authored offsets.
      boxRef.current?.querySelectorAll<HTMLElement>('[data-mention-key]').forEach(chip => {
        const mention = mentionsRef.current.get(chip.dataset.mentionKey!)
        if (mention && resolveAttachmentReference(mention, attachmentReferencesRef.current) === reference) {
          paintAttachmentThumbnail(chip, image.src)
        }
      })
    }, [])

    useEffect(() => {
      const keys = new Set(attachmentReferences.map(attachmentImageKey))
      for (const [key, image] of imageSourcesRef.current) {
        if (!keys.has(key) || image.scope !== imageScope) imageSourcesRef.current.delete(key)
      }
    }, [attachmentReferences, imageScope])

    const invalidateInsertions = useCallback(() => {
      draftGenerationRef.current++
      for (const cancel of pendingInsertionsRef.current) cancel()
    }, [])

    const serialize = useCallback((): { text: string; mentions: Mention[] } => {
      const box = boxRef.current
      if (!box) return { text: '', mentions: [] }
      return serializeNodes(box.childNodes, mentionsRef.current)
    }, [])

    const restoreDraft = useCallback((text: string, mentions: Mention[], resetHistory = true) => {
      const box = boxRef.current
      if (!box) return
      // A child effect can publish refreshed attachment labels before the
      // parent's effect echoes the previous render's draft. Those drafts have
      // identical authored content: replacing their DOM would collapse a live
      // selection and discard asynchronous paste anchors for a metadata update.
      const current = serialize()
      if (resetHistory && domDraftScopeRef.current === draftScopeRef.current && sameAuthoredDraft(current, { text, mentions }) &&
        mentions.every((mention, index) => mentionToken(mention) === mentionToken(current.mentions[index]))) {
        const chips = [...box.querySelectorAll<HTMLElement>('[data-mention-key]')]
          .filter(chip => mentionsRef.current.has(chip.dataset.mentionKey ?? ''))
        let normalized = false
        chips.forEach((chip, index) => {
          const mention = mentions[index]
          if (!mention) return
          const updated = decorateChip(chip, mention)
          normalized ||= !sameMention(mention, updated) || mention.attachmentId !== updated.attachmentId
          mentionsRef.current.set(chip.dataset.mentionKey!, updated)
          const label = chip.querySelector<HTMLElement>('.mention-chip__label')
          if (label && label.textContent !== updated.displayText) label.textContent = updated.displayText
          if (chip.getAttribute('role') === 'button') chip.setAttribute('aria-label', `查看引用：${updated.displayText}`)
        })
        lastSerializedRef.current = text
        acceptedDraftRef.current = { text, mentions: serialize().mentions }
        if (normalized) onChange(text, acceptedDraftRef.current.mentions)
        return
      }
      closeCompletion()
      invalidateInsertions()
      domDraftScopeRef.current = draftScopeRef.current
      if (resetHistory && !restoringHistoryRef.current && !sameAuthoredDraft(acceptedDraftRef.current, { text, mentions })) editHistoryRef.current.reset()
      mentionsRef.current.clear()
      hasSelectedChipsRef.current = false
      box.replaceChildren()
      let cursor = 0
      let normalized = false
      for (const mention of mentions) {
        const token = mentionToken(mention)
        const offset = mention.textOffset ?? text.indexOf(token, cursor)
        if (offset < cursor || text.slice(offset, offset + token.length) !== token) continue
        box.appendChild(document.createTextNode(text.slice(cursor, offset)))
        const key = `m${++keySeqRef.current}`
        const chip = makeChip(mention, key, Boolean(onOpenMention))
        const updated = decorateChip(chip, mention)
        normalized ||= !sameMention(mention, updated) || mention.attachmentId !== updated.attachmentId
        mentionsRef.current.set(key, updated)
        box.appendChild(chip)
        cursor = offset + token.length
      }
      if (cursor < text.length) box.appendChild(document.createTextNode(text.slice(cursor)))
      lastSerializedRef.current = text
      acceptedDraftRef.current = { text, mentions: serialize().mentions }
      if (normalized) onChange(text, acceptedDraftRef.current.mentions)
    }, [invalidateInsertions, onOpenMention, serialize, decorateChip, onChange, closeCompletion])

    const rebuildFromText = useCallback((text: string) => restoreDraft(text, []), [restoreDraft])

    /**
     * 清掉「语义为空」时浏览器留下的残留节点。
     *
     * contenteditable 里删掉最后一个字符（退格 / 全选删除 / 剪切）后，浏览器会
     * 塞一个孤立的 <br> 当光标落脚点，DOM 从此不再是空的；而 placeholder 是
     * CSS 伪元素、只能靠 `:empty` 判定空内容（见 components.css 的
     * `.mention-input:empty::before`），一旦残留就永久不再匹配 —— 现象就是
     * 「输入框清空后提示文字再也不出现」。
     *
     * 这里维持「语义为空 ⇒ DOM 为空」这一约定：判空复用 serialize()，
     * 与发送语义完全一致（末尾换行本就是视觉残留，空白文本也不算内容）。
     * 只清节点、不碰 chip：有 chip 时 serialize 会产出 @路径，不会走到这里。
     */
    const dropEmptyResidue = useCallback(() => {
      const box = boxRef.current
      if (!box || box.childNodes.length === 0) return
      if (pendingInsertionsRef.current.size > 0) return
      const { text, mentions } = serialize()
      // ​（零宽空格）不算内容；纯空白消息本就不允许发送，同样视为空
      if (mentions.length > 0 || text.replace(/​/g, '').trim() !== '') return
      box.textContent = ''
      // 若输入框仍持有焦点，把光标收回框内，用户可以直接接着打字
      if (document.activeElement !== box) return
      const selection = window.getSelection()
      if (!selection) return
      const range = document.createRange()
      range.selectNodeContents(box)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }, [serialize])

    /** 把当前 DOM 序列化并抛给父组件（IME 组合中不抛，避免打断输入法） */
    const emitChange = useCallback((typing = false, textEdit = true): boolean => {
      if (composingRef.current) return true
      dropEmptyResidue()
      const { text, mentions } = serialize()
      if (textEdit && !restoringHistoryRef.current && !acceptsComposerChange(acceptedDraftRef.current, { text, mentions })) {
        const accepted = acceptedDraftRef.current
        restoreDraft(accepted.text, accepted.mentions, false)
        const box = boxRef.current
        if (box && document.activeElement === box) {
          const range = document.createRange()
          range.selectNodeContents(box); range.collapse(false)
          const selection = window.getSelection()
          selection?.removeAllRanges(); selection?.addRange(range)
        }
        toast.info(COMPOSER_INPUT_LIMIT_MESSAGE)
        return false
      }
      if (!restoringHistoryRef.current) editHistoryRef.current.record(acceptedDraftRef.current, { text, mentions }, typing)
      lastSerializedRef.current = text
      acceptedDraftRef.current = { text, mentions }
      onChange(text, mentions)
      return true
    }, [onChange, serialize, dropEmptyResidue, restoreDraft])

    const restoreHistory = useCallback((redo: boolean, current = serialize()): boolean => {
      const next = redo ? editHistoryRef.current.redo(current) : editHistoryRef.current.undo(current)
      if (!next) return false
      restoringHistoryRef.current = true
      try {
        restoreDraft(next.text, next.mentions, false)
        boxRef.current?.focus()
        if (boxRef.current) {
          const range = document.createRange(); range.selectNodeContents(boxRef.current); range.collapse(false)
          const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range)
        }
        emitChange()
      } finally { restoringHistoryRef.current = false }
      return true
    }, [emitChange, restoreDraft, serialize])

    useEffect(() => {
      const box = boxRef.current
      if (!box) return
      // A native listener also catches Electron's Edit > Undo menu; React's
      // before-input polyfill does not consistently expose history inputTypes.
      const onHistory = (event: InputEvent): void => {
        if (!['historyUndo', 'historyRedo'].includes(event.inputType) || !event.cancelable) return
        event.preventDefault(); event.stopPropagation()
        if (!disabled && !composingRef.current) restoreHistory(event.inputType === 'historyRedo')
      }
      box.addEventListener('beforeinput', onHistory)
      return () => box.removeEventListener('beforeinput', onHistory)
    }, [disabled, restoreHistory])

    const refreshAttachmentChips = useCallback(() => {
      if (composingRef.current) return
      let changed = false
      boxRef.current?.querySelectorAll<HTMLElement>('[data-mention-key]').forEach(chip => {
        const key = chip.dataset.mentionKey!, previous = mentionsRef.current.get(key)
        if (!previous || previous.origin !== 'attachment') return
        const next = decorateChip(chip, previous)
        if (!sameMention(previous, next) || previous.attachmentId !== next.attachmentId) {
          mentionsRef.current.set(key, next)
          changed = true
        }
      })
      if (changed) emitChange()
    }, [decorateChip, emitChange])

    useEffect(refreshAttachmentChips, [attachmentReferences, imageScope, refreshAttachmentChips])

    const insertMentionAt = useCallback(
      (mention: Mention, target?: Range, options: { preserveSelection?: boolean; preserveLineBreak?: boolean } = {}): boolean => {
        const { preserveSelection = false, preserveLineBreak = false } = options
        const box = boxRef.current
        if (!box || disabledRef.current || composingRef.current) return false
        for (const [existingKey, existing] of mentionsRef.current) {
          const identity = mention.source === 'toolkit' ? pluginToolkitIdentity(mention.path) : undefined
          const existingChip = box.querySelector(`[data-mention-key="${existingKey}"]`)
          if (identity && existing.source === 'toolkit' && identity === pluginToolkitIdentity(existing.path) && existingChip) {
            const replacement = makeChip(mention, existingKey, Boolean(onOpenMention))
            mentionsRef.current.set(existingKey, decorateChip(replacement, mention))
            existingChip.replaceWith(replacement)
            if (!preserveSelection) box.focus()
            return emitChange(false, false)
          }
          if (mention.origin !== 'attachment' && (sameMention(existing, mention) || isResourceSource(mention.source) && existing.source === mention.source && existing.path === mention.path) && box.querySelector(`[data-mention-key="${existingKey}"]`)) {
            if (!preserveSelection) box.focus()
            // Completion may already have consumed its @ query before finding
            // an existing chip. Persist that deletion even when insertion deduplicates.
            return emitChange(false, false)
          }
        }
        const key = `m${++keySeqRef.current}`
        const chip = makeChip(mention, key, Boolean(onOpenMention))
        mentionsRef.current.set(key, decorateChip(chip, mention))

        const selection = window.getSelection()
        const savedSelection = preserveSelection && selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
        let range: Range | null = target ?? null
        if (!range && selection && selection.rangeCount > 0) {
          const candidate = selection.getRangeAt(0)
          if (box.contains(candidate.commonAncestorContainer)) range = candidate
        }
        if (!range) {
          range = document.createRange()
          range.selectNodeContents(box)
          range.collapse(false)
        }
        const caretAtInsertion = savedSelection?.collapsed && range.collapsed &&
          savedSelection.startContainer === range.startContainer && savedSelection.startOffset === range.startOffset
        const boundaries = caretBoundaries(range, box)
        const hasRight = boundaries.hasRight
        let left = boundaries.left
        // Drop targets are explicit visual positions: consuming a newline here
        // would move the reference above the insertion indicator.
        if (!preserveLineBreak && /\n$/.test(left) && range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset > 0) {
          range.setStart(range.startContainer, range.startOffset - 1)
          left = left.slice(0, -1)
        }
        range.deleteContents()
        // 前后都是文字时必须留空格，否则正文里成了 `@a/b.ts在帮我改`（见 buildMentionMessage）
        if (hasRight || (left !== '' && !/\s$/.test(left))) {
          range.insertNode(document.createTextNode(' '))
        }
        range.insertNode(chip)
        const spacer = spacerAfter(chip)
        // 先 focus 再设选区：从右键菜单/面板插入时焦点还在即将卸载的按钮上，
        // focus() 会把光标落到框首（chip 之前），此时退格删不掉刚加进来的引用。
        // 顺序反过来，光标才稳定停在 chip 之后。
        if (!preserveSelection) {
          box.focus()
          range.setStartAfter(spacer)
          range.collapse(true)
          selection?.removeAllRanges()
          selection?.addRange(range)
        } else if (savedSelection) {
          if (caretAtInsertion) { savedSelection.setStartAfter(spacer); savedSelection.collapse(true) }
          selection?.removeAllRanges()
          selection?.addRange(savedSelection)
        }
        // Reference chips and their separating spaces do not consume the user's text allowance.
        return emitChange(false, false)
      },
      [emitChange, onOpenMention, decorateChip]
    )

    const insertMention = useCallback((mention: Mention): boolean => insertMentionAt(mention), [insertMentionAt])

    const createPasteInsertion = useCallback((): MentionInsertion => {
      const box = boxRef.current
      if (!box) return { insertMention: () => false, insertDraft: () => false, cancel: () => {} }
      const selection = window.getSelection()
      let range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : document.createRange()
      if (!box.contains(range.commonAncestorContainer)) {
        range = document.createRange()
        range.selectNodeContents(box)
        range.collapse(false)
      }
      const collapsed = range.collapsed
      const original = serializeNodes(range.cloneContents().childNodes, mentionsRef.current, false)
      const generation = draftGenerationRef.current
      // Comment anchors have no visible text and survive typing elsewhere in the
      // draft. A live Range alone can silently grow to include newly typed text.
      const start = document.createComment('paste-start')
      const end = document.createComment('paste-end')
      const startRange = range.cloneRange()
      startRange.collapse(true)
      const endRange = range.cloneRange()
      endRange.collapse(false)
      endRange.insertNode(end)
      startRange.insertNode(start)
      const between = (): Range => {
        const selected = document.createRange()
        selected.setStartAfter(start)
        selected.setEndBefore(end)
        return selected
      }
      const caret = between()
      if (collapsed) { caret.setStartAfter(end); caret.collapse(true) }
      selection?.removeAllRanges()
      selection?.addRange(caret)
      let active = true
      const cancel = (): void => {
        if (!active) return
        active = false
        start.remove()
        end.remove()
        pendingInsertionsRef.current.delete(cancel)
      }
      pendingInsertionsRef.current.add(cancel)
      return {
        cancel,
        insertMention: (mention) => {
          if (!active) return false
          if (generation !== draftGenerationRef.current || !box.isConnected || !box.contains(start) || !box.contains(end)) {
            cancel()
            return false
          }
          const target = between()
          const current = serializeNodes(target.cloneContents().childNodes, mentionsRef.current, false)
          if (current.text !== original.text || current.mentions.length !== original.mentions.length ||
            current.mentions.some((item, index) => !sameMention(item, original.mentions[index]))) {
            cancel()
            return false
          }
          // The range follows anchor removal; consume before insertion so a
          // synchronous parent update cannot reuse it.
          cancel()
          return insertMentionAt(mention, target, { preserveSelection: true })
        },
        insertDraft: (draft) => {
          if (!active) return false
          if (generation !== draftGenerationRef.current || !box.isConnected || !box.contains(start) || !box.contains(end)) {
            cancel()
            return false
          }
          const target = between()
          const current = serializeNodes(target.cloneContents().childNodes, mentionsRef.current, false)
          if (current.text !== original.text || current.mentions.length !== original.mentions.length ||
            current.mentions.some((item, index) => !sameMention(item, original.mentions[index]))) {
            cancel()
            return false
          }
          cancel()
          return pasteDraftRef.current?.(draft, target) ?? false
        }
      }
    }, [insertMentionAt])

    /**
     * 光标紧邻处是否贴着一枚 chip（contenteditable=false 的原子节点）。
     *
     * 为什么不交给浏览器默认行为：chip 只是一个普通 span + contenteditable=false，
     * 与 user-select 组合后各浏览器的删除表现并不一致 —— Chromium 下首次退格
     * 常常只把 chip 整体选中而不删除（鼠标点过之后才删得掉），现象就是
     * 「刚加进来的引用第一时间删不掉」。这里显式判断，命中就整枚移除，
     * 与「引用是原子单元」的语义一致。
     *
     * direction 为 before（退格，往前找）/ after（Delete，往后找）。
     */
    const chipAdjacentToCaret = useCallback((direction: 'before' | 'after'): HTMLElement | null => {
      const box = boxRef.current
      const selection = window.getSelection()
      if (!box || !selection || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (!range.collapsed || !box.contains(range.startContainer)) return null
      const node = range.startContainer
      const isChip = (target: Node | null | undefined): target is HTMLElement =>
        target instanceof HTMLElement && Boolean(target.dataset.mentionKey)
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? ''
        // 光标所在的文本节点内还有字符可删，交给浏览器
        if (direction === 'before' ? range.startOffset > 0 : range.startOffset < text.length) return null
      }
      if (node === box) {
        const sibling =
          direction === 'before' ? box.childNodes[range.startOffset - 1] : box.childNodes[range.startOffset]
        return isChip(sibling) ? sibling : null
      }
      // 从光标所在节点向外走：先看兄弟，再上溯父级
      for (let cursor: Node | null = node; cursor && cursor !== box; cursor = cursor.parentNode) {
        let sibling = direction === 'before' ? cursor.previousSibling : cursor.nextSibling
        while (sibling) {
          if (isChip(sibling)) return sibling
          // 空文本节点是浏览器的光标落脚点，跳过继续找；
          // 非空文本 / <br> / 其它元素都算「还有内容」，交给默认行为
          const isEmptyText = sibling.nodeType === Node.TEXT_NODE && (sibling.textContent ?? '').length === 0
          if (!isEmptyText) return null
          sibling = direction === 'before' ? sibling.previousSibling : sibling.nextSibling
        }
      }
      return null
    }, [])

    /** 移除一枚 chip（连同 mentionsRef 登记），光标落在它原来的位置 */
    const removeChip = useCallback(
      (chip: HTMLElement): void => {
        const box = boxRef.current
        const key = chip.dataset.mentionKey
        if (!key) return
        mentionsRef.current.delete(key)
        // chip 后跟着一个空格文本节点，删掉后光标落到它上面即 chip 原位
        const anchor = chip.nextSibling ?? chip.previousSibling
        chip.remove()
        // 先聚焦再设选区：反过来 focus() 会把光标拽回框首
        box?.focus()
        if (anchor) {
          const range = document.createRange()
          range.setStart(anchor, 0)
          range.collapse(true)
          const selection = window.getSelection()
          selection?.removeAllRanges()
          selection?.addRange(range)
        }
        // 删掉的若是最后一枚引用，清掉空节点，否则 placeholder 不再出现
        dropEmptyResidue()
        emitChange()
      },
      [dropEmptyResidue, emitChange]
    )

    /**
     * 检测光标前的「@关键词」触发段。
     * 规则：光标位于文本节点内，向左扫描到 '@' 为止；'@' 前一个字符必须是
     * 行首 / 空白 / 换行（避免把邮箱、代码里的装饰器误判成触发）；
     * 文件关键词以空白结束；显式 Agent 别名允许用水平空格搜索名称，
     * 否则父组件的 @agent / @智能体 名称过滤会在输入名称前被关闭。
     */
    const detectMentionQuery = useCallback((): string | null => {
      const box = boxRef.current
      const selection = window.getSelection()
      if (!box || !selection || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (!range.collapsed) return null
      const node = range.startContainer
      if (node.nodeType !== Node.TEXT_NODE || !box.contains(node)) return null
      const before = (node.textContent ?? '').slice(0, range.startOffset)
      const at = before.lastIndexOf('@')
      if (at === -1) return null
      const prevChar = at > 0 ? before[at - 1] : ''
      if (prevChar && !/[\s　]/.test(prevChar)) return null
      const keyword = before.slice(at + 1)
      const namedAgent = /^(?:agent|智能体)[ \u00a0\u3000]/i.test(keyword) &&
        !/[\s@]/.test(keyword.replace(/[ \u00a0\u3000]/g, ''))
      const explicitToolkit = /^toolkit[ \u00a0\u3000]/i.test(keyword) &&
        !/[\s@]/.test(keyword.replace(/[ \u00a0\u3000]/g, ''))
      if (/[\s　@]/.test(keyword) && !namedAgent && !explicitToolkit && !isToolkitNameQuery(keyword)) return null
      return keyword
    }, [])

    const detectSlashQuery = useCallback((): string | null => {
      const box = boxRef.current
      const selection = window.getSelection()
      if (!box || !selection || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (!range.collapsed || range.startContainer.nodeType !== Node.TEXT_NODE || !box.contains(range.startContainer)) return null
      const before = (range.startContainer.textContent ?? '').slice(0, range.startOffset)
      const slash = before.lastIndexOf('/')
      if (slash < 0) return null
      const prev = slash > 0 ? before[slash - 1] : ''
      if (prev && !/[\s　]/.test(prev)) return null
      const keyword = before.slice(slash + 1)
      // The slash palette supports category + name searches and multi-word toolkit labels;
      // ordinary slash text still ends at whitespace so prose cannot trap completion keys.
      const namedResource = /^(?:skill|skills|技能|mcp|外部服务|toolkit|toolkits|工具包|plugin|plugins|插件|kb|knowledge|知识库)[ \u00a0\u3000]/i.test(keyword) &&
        !/[\s/@]/.test(keyword.replace(/[ \u00a0\u3000]/g, ''))
      if (/[\s　/@]/.test(keyword) && !namedResource && !isToolkitNameQuery(keyword)) return null
      return keyword
    }, [])

    const syncCompletionQueries = useCallback((insertedText = '') => {
      if (disabledRef.current || document.activeElement !== boxRef.current) { closeCompletion(); return }
      // IME temporarily hides suggestions; committing the same active query
      // may resume them, but committing ordinary text cannot revive dismissal.
      if (composingRef.current) { onMentionQuery?.(null); onSlashQuery?.(null); return }
      const mention = onMentionQuery ? detectMentionQuery() : null
      const slash = onSlashQuery ? detectSlashQuery() : null
      const keyword = mention ?? slash
      const selection = window.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      if (keyword === null || !range) { closeCompletion(); return }
      const trigger = mention !== null ? '@' : '/'
      const start = range.startOffset - keyword.length - 1
      const current = completionRef.current
      const continuing = current?.trigger === trigger && current.node === range.startContainer && current.start === start
      // Only a trigger inside this insertion can start a session. Backspacing
      // to an old @ or /, pasting a name, and restored drafts are ordinary text.
      const insertedIndex = insertedText.length - keyword.length - 1
      const fresh = insertedIndex >= 0 && insertedText[insertedIndex] === trigger
      if (!continuing && !fresh) { closeCompletion(); return }
      completionRef.current = { trigger, node: range.startContainer, start, end: range.startOffset }
      onMentionQuery?.(trigger === '@' ? keyword : null)
      onSlashQuery?.(trigger === '/' ? keyword : null)
    }, [onMentionQuery, onSlashQuery, detectMentionQuery, detectSlashQuery, closeCompletion])

    /**
     * 把光标前的「@关键词」替换为 chip（@ 补全面板选中项时调用）。
     * 找不到触发段时退化为在光标处插入。
     */
    const completeMention = useCallback(
      (mention: Mention) => {
        const box = boxRef.current
        const selection = window.getSelection()
        if (box && selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0)
          const node = range.startContainer
          if (range.collapsed && node.nodeType === Node.TEXT_NODE && box.contains(node)) {
            const before = (node.textContent ?? '').slice(0, range.startOffset)
            const at = before.lastIndexOf('@')
            if (at !== -1) {
              const deleteRange = document.createRange()
              deleteRange.setStart(node, at)
              deleteRange.setEnd(node, range.startOffset)
              deleteRange.deleteContents()
              selection.removeAllRanges()
              selection.addRange(deleteRange)
            }
          }
        }
        insertMention(mention)
        closeCompletion()
      },
      [insertMention, closeCompletion]
    )

    const dismissMentionQuery = useCallback((): void => {
      if (disabledRef.current || composingRef.current) return
      const box = boxRef.current
      const selection = window.getSelection()
      const keyword = detectMentionQuery()
      if (box && selection?.rangeCount && keyword !== null) {
        const range = selection.getRangeAt(0).cloneRange()
        range.setStart(range.startContainer, range.startOffset - keyword.length - 1)
        range.deleteContents()
        range.collapse(true)
        box.focus()
        selection.removeAllRanges()
        selection.addRange(range)
        emitChange()
      } else box?.focus()
      closeCompletion()
    }, [detectMentionQuery, emitChange, closeCompletion])

    const completeSlash = useCallback((mention: Mention): boolean => {
      if (disabledRef.current || composingRef.current) return false
      const box = boxRef.current
      const selection = window.getSelection()
      if (!box || !selection || selection.rangeCount === 0) return false
      const range = selection.getRangeAt(0)
      const node = range.startContainer
      if (range.collapsed && node.nodeType === Node.TEXT_NODE && box.contains(node)) {
        const before = (node.textContent ?? '').slice(0, range.startOffset)
        const slash = before.lastIndexOf('/')
        if (slash >= 0) {
          const replace = document.createRange()
          replace.setStart(node, slash)
          replace.setEnd(node, range.startOffset)
          replace.deleteContents()
          selection.removeAllRanges()
          selection.addRange(replace)
        }
      }
      closeCompletion()
      return insertMention(mention)
    }, [insertMention, closeCompletion])

    const dismissSlashQuery = useCallback((): boolean => {
      if (disabledRef.current || composingRef.current) return false
      const box = boxRef.current, selection = window.getSelection(), query = detectSlashQuery()
      if (!box || !selection?.rangeCount || query === null) { closeCompletion(); return false }
      const range = selection.getRangeAt(0).cloneRange()
      range.setStart(range.startContainer, range.startOffset - query.length - 1)
      range.deleteContents(); range.collapse(true)
      box.focus(); selection.removeAllRanges(); selection.addRange(range)
      emitChange(); closeCompletion()
      return true
    }, [detectSlashQuery, emitChange, closeCompletion])

    const removeSlashResource = useCallback((mention: Mention): boolean => {
      if (disabledRef.current || composingRef.current || (!isResourceSource(mention.source) && mention.source !== 'toolkit')) return false
      const box = boxRef.current, selection = window.getSelection(), query = detectSlashQuery()
      if (!box || !selection?.rangeCount || query === null) return false
      const range = selection.getRangeAt(0).cloneRange()
      range.setStart(range.startContainer, range.startOffset - query.length - 1)
      range.deleteContents(); range.collapse(true)
      box.querySelectorAll<HTMLElement>('[data-mention-key]').forEach(chip => {
        const key = chip.dataset.mentionKey!, current = mentionsRef.current.get(key)
        if (current?.source !== mention.source || current.path !== mention.path) return
        mentionsRef.current.delete(key); chip.remove()
      })
      box.focus(); selection.removeAllRanges(); selection.addRange(range)
      emitChange(); closeCompletion()
      return true
    }, [detectSlashQuery, emitChange, closeCompletion])

    const removeTextToken = useCallback((token: string) => {
      const box = boxRef.current
      if (!box || !token) return
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode())) {
        const text = node.textContent ?? ''
        const offset = text.indexOf(token)
        if (offset < 0) continue
        const range = document.createRange()
        range.setStart(node, offset)
        range.setEnd(node, offset + token.length)
        range.deleteContents()
        box.focus()
        const selection = window.getSelection()
        selection?.removeAllRanges(); selection?.addRange(range)
        emitChange()
        closeCompletion()
        return
      }
    }, [emitChange, closeCompletion])

    const removeAttachmentReferences = useCallback((id: string, options?: { resetHistory?: boolean }): void => {
      const reference = attachmentReferencesRef.current.find(item => item.id === id)
      let removed = false
      boxRef.current?.querySelectorAll<HTMLElement>('[data-mention-key]').forEach(chip => {
        const key = chip.dataset.mentionKey!, mention = mentionsRef.current.get(key)
        if (!mention || mention.origin !== 'attachment' || mention.content !== undefined ||
          !(mention.attachmentId === id || reference && referencesAttachment(mention, reference))) return
        mentionsRef.current.delete(key)
        chip.remove()
        removed = true
      })
      if (removed) emitChange()
      if (options?.resetHistory !== false) {
        // Even an already-deleted chip may still exist in undo history. Removing
        // its resource ends that history so undo cannot revive a dangling ID.
        editHistoryRef.current.reset()
      }
    }, [emitChange])

    useImperativeHandle(
      ref,
      () => ({
        insertMention,
        closeCompletion,
        completeMention,
        dismissMentionQuery,
        completeSlash,
        dismissSlashQuery,
        removeSlashResource,
        removeTextToken,
        removeAttachmentReferences,
        setText: (text: string) => {
          rebuildFromText(text)
          emitChange()
        },
        setDraft: restoreDraft,
        clear: () => {
          editHistoryRef.current.reset()
          invalidateInsertions()
          rebuildFromText('')
          emitChange()
        },
        focus: (options?: { collapseToEnd?: boolean }) => {
          const box = boxRef.current
          if (!box) return
          box.focus()
          if (options?.collapseToEnd) {
            const range = document.createRange()
            range.selectNodeContents(box)
            range.collapse(false)
            const selection = window.getSelection()
            selection?.removeAllRanges()
            selection?.addRange(range)
          }
        }
      }),
      [insertMention, closeCompletion, completeMention, dismissMentionQuery, completeSlash, dismissSlashQuery, removeSlashResource, removeTextToken, removeAttachmentReferences, rebuildFromText, restoreDraft, emitChange, invalidateInsertions]
    )

    // Native input also queues selectionchange. Keep its recorded caret, but
    // moving away ends the session even if the destination is another query.
    useEffect(() => {
      const refreshOverlay = (): void => { if (selectionRectsRef.current.length) syncSelectedChips() }
      const onPointerMove = (event: PointerEvent): void => {
        const drag = dragSelectRef.current
        if (!drag) return
        if (!(event.buttons & 1)) { dragSelectRef.current = null; return }
        drag.x = event.clientX
        drag.y = event.clientY
        snapDragSelectionToChip()
      }
      const onPointerEnd = (): void => {
        if (!dragSelectRef.current) return
        snapDragSelectionToChip()
        dragSelectRef.current = null
      }
      document.addEventListener('selectionchange', syncSelectedChips)
      document.addEventListener('pointermove', onPointerMove)
      document.addEventListener('pointerup', onPointerEnd)
      document.addEventListener('pointercancel', onPointerEnd)
      document.addEventListener('scroll', refreshOverlay, true)
      window.addEventListener('resize', refreshOverlay)
      window.addEventListener('focus', syncSelectedChips)
      window.addEventListener('blur', clearSelectedChips)
      return () => {
        dragSelectRef.current = null
        clearSelectedChips()
        document.removeEventListener('selectionchange', syncSelectedChips)
        document.removeEventListener('pointermove', onPointerMove)
        document.removeEventListener('pointerup', onPointerEnd)
        document.removeEventListener('pointercancel', onPointerEnd)
        document.removeEventListener('scroll', refreshOverlay, true)
        window.removeEventListener('resize', refreshOverlay)
        window.removeEventListener('focus', syncSelectedChips)
        window.removeEventListener('blur', clearSelectedChips)
      }
    }, [syncSelectedChips, clearSelectedChips, snapDragSelectionToChip])

    useEffect(() => { clearSelectedChips() }, [draftScope, disabled, clearSelectedChips])

    useEffect(() => {
      if (!onMentionQuery && !onSlashQuery) return
      const handler = () => {
        const current = completionRef.current
        if (!current || composingRef.current) return
        const selection = window.getSelection()
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null
        if (!range?.collapsed || range.startContainer !== current.node || range.startOffset !== current.end) closeCompletion()
      }
      document.addEventListener('selectionchange', handler)
      window.addEventListener('blur', closeCompletion)
      return () => {
        document.removeEventListener('selectionchange', handler)
        window.removeEventListener('blur', closeCompletion)
      }
    }, [onMentionQuery, onSlashQuery, closeCompletion])

    // Apply one complete draft before the next native edit. A passive text-only
    // echo can run after typing/IME has advanced the DOM and strip every chip.
    // Callback churn alone is not an external edit (especially during IME).
    useLayoutEffect(() => {
      const previous = appliedPropsRef.current
      if (previous?.scope === draftScope && previous.text === value && previous.mentions === mentions) return
      appliedPropsRef.current = { scope: draftScope, text: value, mentions }
      if (domDraftScopeRef.current === draftScope && value === lastSerializedRef.current &&
        sameAuthoredDraft(acceptedDraftRef.current, { text: value, mentions }) &&
        mentions.every((mention, index) => mention.displayText === acceptedDraftRef.current.mentions[index].displayText)) return
      restoreDraft(value, mentions)
    }, [value, mentions, draftScope, restoreDraft])

    useEffect(() => invalidateInsertions, [invalidateInsertions])

    useEffect(() => {
      boxRef.current?.querySelectorAll<HTMLElement>('[data-mention-key]').forEach((chip) => {
        const mention = mentionsRef.current.get(chip.dataset.mentionKey ?? '')
        chip.draggable = Boolean(mention) && !disabled
        if (mention && (mention.source === 'toolkit' || isResourceSource(mention.source))) {
          chip.removeAttribute('role')
          chip.setAttribute('aria-label', mentionTitle(mention))
          chip.tabIndex = 0
        } else if (onOpenMention && mention) {
          chip.setAttribute('role', 'button')
          chip.setAttribute('aria-label', `查看引用：${mention.displayText}`)
          chip.tabIndex = 0
        } else if (mention?.origin !== 'attachment') {
          chip.removeAttribute('role')
          chip.removeAttribute('aria-label')
          chip.removeAttribute('tabindex')
        }
      })
    }, [disabled, onOpenMention])

    const copyConversationSelection = useCallback((event: ClipboardEvent<HTMLDivElement>, cut = false) => {
      if (cut && disabled) { event.preventDefault(); return }
      const box = boxRef.current
      const selection = window.getSelection()
      if (!box || !selection?.rangeCount || selection.isCollapsed) return
      const range = selection.getRangeAt(0).cloneRange()
      if (!box.contains(range.commonAncestorContainer)) return
      // Native selection may cover the contents of an atomic chip rather than
      // its outer span. Expand only that known chip so its identity survives.
      const ancestor = range.commonAncestorContainer instanceof Element
        ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement
      const enclosingChip = ancestor?.closest<HTMLElement>('[data-mention-key]')
      const enclosingMention = enclosingChip ? mentionsRef.current.get(enclosingChip.dataset.mentionKey ?? '') : undefined
      if (enclosingChip && (enclosingMention?.source === 'conversation' || enclosingMention?.source === 'toolkit' || isResourceSource(enclosingMention?.source) || enclosingMention?.origin === 'attachment')) range.selectNode(enclosingChip)
      const fragment = range.cloneContents()
      const draft = serializeNodes(fragment.childNodes, mentionsRef.current, false)
      if (draft.mentions.some(mention => mention.source === 'toolkit' || isResourceSource(mention.source) || mention.origin === 'attachment' && mention.content === undefined)) {
        const token = crypto.randomUUID()
        saveAttachmentClipboard({
          token,
          draft,
          scope: draftScopeRef.current,
          engineSource,
          sourceSessionId: attachmentSessionId,
          sourceRoot: attachmentRoot,
          attachments: clipboardAttachmentsForDraft(draft, attachmentReferencesRef.current)
        })
        event.clipboardData.setData(ATTACHMENT_CLIPBOARD_TYPE, token)
        event.clipboardData.setData('text/plain', formatClipboardPlainText(draft))
        event.preventDefault()
        if (cut) {
          range.deleteContents(); range.collapse(true)
          selection.removeAllRanges(); selection.addRange(range)
          emitChange(); syncCompletionQueries()
        }
        return
      }
      let hasConversation = false
      fragment.querySelectorAll<HTMLElement>('[data-mention-key]').forEach((chip) => {
        const mention = mentionsRef.current.get(chip.dataset.mentionKey ?? '')
        if (mention?.source !== 'conversation' || !mention.path) return
        chip.replaceWith(document.createTextNode(mention.path))
        hasConversation = true
      })
      if (!hasConversation) return
      // The clipboard carries navigation addresses, never frozen history or Agent
      // metadata. Work resolves a pasted address in its own active source scope.
      const text = serializeNodes(fragment.childNodes, new Map(), false).text
      event.clipboardData.setData('text/plain', text)
      event.preventDefault()
      if (cut) {
        range.deleteContents()
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        emitChange()
        syncCompletionQueries()
      }
    }, [attachmentRoot, attachmentSessionId, disabled, emitChange, engineSource, syncCompletionQueries])

    const pasteAttachmentDraft = useCallback((draft: InputDraft, target?: Range): boolean => {
      const box = boxRef.current, selection = window.getSelection()
      if (!box || disabledRef.current || composingRef.current) return false
      let range = target ?? (selection?.rangeCount ? selection.getRangeAt(0) : document.createRange())
      if (!box.contains(range.commonAncestorContainer)) { range = document.createRange(); range.selectNodeContents(box); range.collapse(false) }
      const fragment = document.createDocumentFragment()
      let cursor = 0
      let endedWithChip = false
      for (const mention of draft.mentions) {
        const start = mention.textOffset!
        const before = draft.text.slice(cursor, start)
        if (before) fragment.appendChild(document.createTextNode(before))
        const key = `m${++keySeqRef.current}`, chip = makeChip(mention, key, Boolean(onOpenMention))
        mentionsRef.current.set(key, decorateChip(chip, mention))
        fragment.appendChild(chip)
        cursor = start + mentionToken(mention).length
        endedWithChip = true
      }
      const tail = draft.text.slice(cursor)
      if (tail) {
        fragment.appendChild(document.createTextNode(tail))
        endedWithChip = false
      } else if (endedWithChip) {
        fragment.appendChild(document.createTextNode(' '))
      }
      const last = fragment.lastChild
      if (!last) return false
      range.deleteContents(); range.insertNode(fragment)
      box.focus(); range.setStartAfter(last); range.collapse(true)
      selection?.removeAllRanges(); selection?.addRange(range)
      const accepted = emitChange(false, false)
      syncCompletionQueries()
      return accepted
    }, [decorateChip, emitChange, onOpenMention, syncCompletionQueries])
    pasteDraftRef.current = pasteAttachmentDraft

    const moveMentionChip = useCallback((chip: HTMLElement, range: Range): void => {
      const box = boxRef.current
      if (!box || chip.contains(range.startContainer)) return
      // Ranges follow DOM mutations, including removal from an earlier position.
      // Move the registered node itself so repeated references keep their identity.
      range.insertNode(chip)
      const spacer = chip.nextSibling?.nodeType === Node.TEXT_NODE && /^\s/.test(chip.nextSibling.textContent ?? '')
        ? chip.nextSibling : spacerAfter(chip)
      box.focus(); range.setStartBefore(spacer); range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges(); selection?.addRange(range)
      emitChange(); closeCompletion()
    }, [emitChange, closeCompletion])

    const menuMention = chipMenu?.scope === draftScope && boxRef.current?.contains(chipMenu.chip)
      ? mentionsRef.current.get(chipMenu.key) : undefined
    const menuItems: ContextMenuItem[] = []
    if (chipMenu && menuMention) {
      // Menu actions resolve the registered node again: a draft replacement
      // while the menu is open must never act on the next session's reference.
      const act = (action: (mention: Mention, chip: HTMLElement) => void): (() => void) => () => {
        const mention = mentionsRef.current.get(chipMenu.key)
        if (mention && chipMenu.scope === draftScopeRef.current && boxRef.current?.contains(chipMenu.chip)) action(mention, chipMenu.chip)
      }
      const copy = (text: string): void => {
        void navigator.clipboard.writeText(text).catch(() => toast.error('复制失败，请重试'))
      }
      const reference = resolveAttachmentReference(menuMention, attachmentReferences)
      const isImage = reference?.file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(menuMention.path ?? '')
      const openLabel = menuMention.source === 'agent' ? '查看 Agent' : menuMention.source === 'dir' ? '打开文件夹'
        : menuMention.source === 'conversation' ? '打开会话' : menuMention.source === 'browser' ? '打开网页'
        : isImage ? '预览图片' : menuMention.source === 'file' || menuMention.source === 'code' ? '打开文件' : '查看引用'
      const hasOpen = Boolean(onOpenMention && menuMention.source !== 'toolkit' && !isResourceSource(menuMention.source))
      if (hasOpen) menuItems.push({ id: 'open', label: openLabel, icon: <Icon name="open-in-new" size={16} />,
        onSelect: act(mention => onOpenMention!(mention)) })
      if (menuMention.path && menuMention.source !== 'agent' && menuMention.source !== 'toolkit' && !isResourceSource(menuMention.source) &&
        (menuMention.source !== 'browser' || /^https?:\/\//i.test(menuMention.path))) menuItems.push({ id: 'copy-path',
        label: ['conversation', 'browser'].includes(menuMention.source) ? '复制链接' : '复制路径', icon: <Icon name="copy" size={16} />, separatorBefore: hasOpen,
        onSelect: act(mention => copy(mention.path!)) })
      else menuItems.push({ id: 'copy-name', label: '复制名称', icon: <Icon name="copy" size={16} />, separatorBefore: hasOpen,
        onSelect: act(mention => copy(mention.displayText)) })
      if (menuMention.content !== undefined) menuItems.push({ id: 'copy-content', label: '复制内容', icon: <Icon name="copy" size={16} />,
        onSelect: act(mention => copy(mention.content ?? '')) })
      menuItems.push({ id: 'continue', label: '在后面继续输入', separatorBefore: true, disabled,
        icon: <Icon name="pencil" size={16} />, onSelect: act((_mention, chip) => {
          if (disabledRef.current) return
          const spacer = chip.nextSibling?.nodeType === Node.TEXT_NODE ? chip.nextSibling : spacerAfter(chip)
          boxRef.current?.focus()
          const range = document.createRange()
          range.setStart(spacer, /^\s/.test(spacer.textContent ?? '') ? 1 : 0); range.collapse(true)
          const selection = window.getSelection()
          selection?.removeAllRanges(); selection?.addRange(range)
        }) })
      menuItems.push({ id: 'remove', label: '移除引用', hint: 'Delete', separatorBefore: true, disabled, icon: <Icon name="close" size={16} />,
        onSelect: act((_mention, chip) => { if (!disabledRef.current) removeChip(chip) }) })
    }

    return (<>
      <div
        ref={boxRef}
        className={[baseClassName ?? 'chat__input', className, includeMentionClass ? 'mention-input' : undefined].filter(Boolean).join(' ')}
        role="textbox"
        aria-label={ariaLabel}
        aria-multiline="true"
        contentEditable={disabled ? 'false' : 'true'}
        data-placeholder={placeholder ?? ''}
        onBeforeInput={() => {
          if (caretPinRef.current) unwrapCaretPin('before')
        }}
        onInput={(event) => {
          if (caretPinRef.current) unwrapCaretPin('keep')
          const input = event.nativeEvent as InputEvent
          const inputType = input.inputType
          if (inputType === 'historyUndo' || inputType === 'historyRedo') {
            const accepted = acceptedDraftRef.current
            if (disabled || !restoreHistory(inputType === 'historyRedo', accepted)) restoreDraft(accepted.text, accepted.mentions, false)
            return
          }
          if (emitChange(['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(inputType))) {
            syncCompletionQueries(inputType?.startsWith('insert') ? input.data ?? '' : '')
          }
        }}
        onCompositionStart={() => {
          if (caretPinRef.current) unwrapCaretPin('before')
          composingRef.current = true
          onMentionQuery?.(null); onSlashQuery?.(null)
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false
          refreshAttachmentChips()
          emitChange()
          syncCompletionQueries(event.data)
        }}
        onCopy={(event) => { unwrapCaretPin('keep'); copyConversationSelection(event) }}
        onCut={(event) => { unwrapCaretPin('keep'); copyConversationSelection(event, true) }}
        onPaste={(event) => {
          if (caretPinRef.current) unwrapCaretPin('before')
          if (disabled) { event.preventDefault(); return }
          const clipboardToken = event.clipboardData.getData(ATTACHMENT_CLIPBOARD_TYPE)
          const clipboard = clipboardToken
            ? readAttachmentClipboard(clipboardToken)
            : readAttachmentClipboardByPlainText(event.clipboardData.getData('text/plain'))
          if (clipboard && clipboard.engineSource === engineSource) {
            event.preventDefault()
            if (clipboard.scope === draftScopeRef.current) {
              const draft = rebindAttachmentClipboard(clipboard.draft, attachmentReferencesRef.current)
                ?? (clipboardAttachmentReferencesRef.current
                  ? rebindAttachmentClipboard(clipboard.draft, clipboardAttachmentReferencesRef.current)
                  : null)
              if (draft) pasteAttachmentDraft(draft)
              else toast.info('复制的引用已不在当前会话中，请重新添加。')
              return
            }
            if (clipboard.attachments.length === 0) {
              const draft = rebindAttachmentClipboard(clipboard.draft, [])
              if (draft) pasteAttachmentDraft(draft)
              else toast.info('复制的引用已不在当前会话中，请重新添加。')
              return
            }
            if (onPasteClipboard) {
              const insertion = createPasteInsertion()
              try {
                if (onPasteClipboard(clipboard, insertion)) return
              } catch (error) {
                insertion.cancel()
                throw error
              }
              insertion.cancel()
            }
            toast.info('复制的引用已不在当前会话中，请重新添加。')
            return
          }
          const files = [...event.clipboardData.files]
          if (files.length > 0) {
            event.preventDefault()
            onPasteFiles(files)
            return
          }
          // 纯文本粘贴：禁用浏览器默认的富文本粘贴，防止带入样式/标签
          event.preventDefault()
          const text = event.clipboardData.getData('text/plain')
          if (!text) return
          // Long text is saved as an attachment by the owner before the editor
          // applies its plain-text budget to an ordinary short paste.
          if (onPasteText) {
            const insertion = createPasteInsertion()
            try {
              if (onPasteText(text, insertion)) return
            } catch (error) {
              insertion.cancel()
              throw error
            }
            insertion.cancel()
          }
          // Chromium's insertText can split a following atomic reference into
          // another block on multiline paste, adding a newline the user never
          // authored. Insert text nodes through the same undo-aware draft path.
          pasteAttachmentDraft({ text, mentions: [] })
        }}
        onPointerDown={(event) => {
          unwrapCaretPin('keep')
          closeCompletion()
          releasePointerChip()
          suppressClickUntilRef.current = 0
          const chip = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-mention-key]') : null
          pointerRef.current = event.button === 0 && !disabled && !composingRef.current && chip && event.currentTarget.contains(chip) &&
            mentionsRef.current.has(chip.dataset.mentionKey ?? '')
            ? { x: event.clientX, y: event.clientY, moved: false } : null
          if (pointerRef.current && chip) {
            dragSelectRef.current = null
            pointerChipRef.current = chip
            chip.classList.add('is-pointer-drag')
            collapseChipSelection(event.currentTarget, chip)
          } else if (event.button === 0 && !disabled && !composingRef.current) {
            dragSelectRef.current = { startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY }
          } else {
            dragSelectRef.current = null
          }
        }}
        onPointerMove={(event) => {
          const pointer = pointerRef.current
          if (event.buttons && pointer && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= 5) pointer.moved = true
        }}
        onDragStart={(event) => {
          unwrapCaretPin('keep')
          const chip = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-mention-key]') : null
          if (!chip || !event.currentTarget.contains(chip)) { localTextDragRef.current = true; return }
          localTextDragRef.current = false
          event.stopPropagation()
          if (disabled || composingRef.current) { event.preventDefault(); return }
          const mention = mentionsRef.current.get(chip.dataset.mentionKey ?? '')
          if (!mention) { event.preventDefault(); return }
          collapseChipSelection(event.currentTarget, chip)
          const attachmentReference = mention.source === 'file' && mention.origin === 'attachment' && mention.content === undefined
            ? attachmentReferencesRef.current.find(item => referencesAttachment(mention, item))
            : undefined
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData(ATTACHMENT_CHIP_DRAG_TYPE, JSON.stringify({
            owner: instanceRef.current,
            key: chip.dataset.mentionKey,
            ...(attachmentReference ? { attachmentId: attachmentReference.id } : {})
          }))
          event.dataTransfer.setData('text/plain', mention.displayText)
          if (attachmentReference) onAttachmentChipDragChangeRef.current?.(attachmentReference.id)
          dragPreviewRef.current?.remove()
          dragPreviewRef.current = createMentionDragPreview(chip)
          event.dataTransfer.setDragImage(dragPreviewRef.current, 12, 12)
          suppressClickUntilRef.current = Date.now() + 700
        }}
        onDragEnd={(event) => {
          clearDragFeedback()
          releasePointerChip()
          onAttachmentChipDragChangeRef.current?.(null)
          localTextDragRef.current = false
          const chip = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-mention-key]') : null
          if (!chip || !event.currentTarget.contains(chip)) return
          event.stopPropagation()
          suppressClickUntilRef.current = Date.now() + 250
          pointerRef.current = null
        }}
        onDragEnter={(event) => {
          if (event.dataTransfer.types.some(type => type === ATTACHMENT_DRAG_TYPE || type === ATTACHMENT_CHIP_DRAG_TYPE)) {
            event.preventDefault(); event.stopPropagation()
          }
        }}
        onDragOver={(event) => {
          const internal = event.dataTransfer.types.includes(ATTACHMENT_CHIP_DRAG_TYPE)
          if (!internal && !event.dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE)) { hideDropCaret(); return }
          event.preventDefault(); event.stopPropagation()
          event.dataTransfer.dropEffect = disabled || composingRef.current ? 'none' : 'move'
          showDropCaret(event.clientX, event.clientY)
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          hideDropCaret()
        }}
        onDrop={(event) => {
          clearDragFeedback()
          const internal = event.dataTransfer.types.includes(ATTACHMENT_CHIP_DRAG_TYPE)
          if (!internal && !event.dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE)) {
            // Browser HTML from another surface must not acquire registered
            // chip keys. Ordinary in-editor text moves keep native selection.
            if (event.dataTransfer.files.length || !event.dataTransfer.types.includes('text/html') || localTextDragRef.current) return
            event.preventDefault(); event.stopPropagation()
            const box = boxRef.current, text = event.dataTransfer.getData('text/plain')
            if (disabled || composingRef.current || !box || !text) return
            const { range } = mentionDropTarget(box, event.clientX, event.clientY), selection = window.getSelection()
            selection?.removeAllRanges(); selection?.addRange(range)
            pasteAttachmentDraft({ text, mentions: [] })
            return
          }
          event.preventDefault(); event.stopPropagation()
          const box = boxRef.current
          if (disabled || composingRef.current || !box) return
          const { range } = mentionDropTarget(box, event.clientX, event.clientY)
          if (internal) {
            onAttachmentChipDragChangeRef.current?.(null)
            const key = attachmentDragKey(event.dataTransfer.getData(ATTACHMENT_CHIP_DRAG_TYPE), instanceRef.current)
            const chip = key ? [...box.querySelectorAll<HTMLElement>('[data-mention-key]')].find(node => node.dataset.mentionKey === key) : undefined
            if (chip && key && mentionsRef.current.has(key)) moveMentionChip(chip, range)
          } else {
            const reference = attachmentDropReference(event.dataTransfer.getData(ATTACHMENT_DRAG_TYPE), attachmentReferencesRef.current)
            if (reference && insertMentionAt(attachmentMention(reference), range, { preserveLineBreak: true })) {
              onMoveAttachmentToInlineRef.current?.(reference.id)
            }
          }
          closeCompletion()
        }}
        onClick={(event) => {
          if (!(event.target instanceof Element)) return
          const chip = event.target.closest<HTMLElement>('[data-mention-key]')
          const mention = chip ? mentionsRef.current.get(chip.dataset.mentionKey ?? '') : undefined
          if (mention) {
            if (Date.now() < suppressClickUntilRef.current || pointerRef.current?.moved) {
              event.preventDefault(); event.stopPropagation(); pointerRef.current = null; return
            }
            pointerRef.current = null
          }
          if (mention && mention.source !== 'toolkit' && !isResourceSource(mention.source) && onOpenMention) {
            event.stopPropagation()
            onOpenMention(mention)
          }
        }}
        onContextMenu={(event) => {
          const chip = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-mention-key]') : null
          const key = chip?.dataset.mentionKey
          if (!chip || !key || !event.currentTarget.contains(chip) || !mentionsRef.current.has(key)) return
          event.preventDefault(); event.stopPropagation(); releasePointerChip()
          pointerRef.current = null
          setChipMenu({ id: ++chipMenuSeqRef.current, chip, key, scope: draftScopeRef.current, x: event.clientX, y: event.clientY })
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || composingRef.current) return
          // The picker consumes its own navigation keys in capture. Keys that
          // reach the editor move the caret instead of requesting completion.
          if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(event.key)) closeCompletion()
          if ((event.ctrlKey || event.metaKey) && !event.altKey &&
            (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y')) {
            event.preventDefault(); event.stopPropagation()
            if (!disabled) restoreHistory(event.key.toLowerCase() === 'y' || event.shiftKey)
            return
          }
          const focusedChip = event.target instanceof HTMLElement
            ? event.target.closest<HTMLElement>('[data-mention-key]') : null
          const focusedMention = focusedChip ? mentionsRef.current.get(focusedChip.dataset.mentionKey ?? '') : undefined
          if (focusedChip && focusedMention && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
            event.preventDefault(); event.stopPropagation()
            const rect = focusedChip.getBoundingClientRect()
            setChipMenu({ id: ++chipMenuSeqRef.current, chip: focusedChip, key: focusedChip.dataset.mentionKey!, scope: draftScopeRef.current, x: rect.left, y: rect.bottom })
            return
          }
          if ((focusedMention?.source === 'toolkit' || isResourceSource(focusedMention?.source)) && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault(); event.stopPropagation(); return
          }
          if (focusedMention && onOpenMention && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            event.stopPropagation()
            onOpenMention(focusedMention)
            return
          }
          if (disabled) return
          if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowLeft') {
              if (caretPinRef.current) {
                event.preventDefault()
                unwrapCaretPin('before')
                return
              }
              const chip = chipAdjacentToCaret('before')
              if (chip && isChipSoftWrapped(chip)) {
                event.preventDefault()
                mountCaretPin(chip)
                return
              }
            } else if (event.key === 'ArrowRight') {
              if (caretPinRef.current) {
                event.preventDefault()
                unwrapCaretPin('after')
                return
              }
              const chip = chipAdjacentToCaret('after')
              if (chip && isChipSoftWrapped(chip)) {
                event.preventDefault()
                mountCaretPin(chip)
                return
              }
            } else if (caretPinRef.current) {
              if (event.key === 'Home') {
                event.preventDefault()
                return
              }
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'End') {
                unwrapCaretPin('before')
              }
            }
            if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && onArrowHistory && !completionRef.current && boxRef.current) {
              const el = boxRef.current
              const rawText = (el.textContent ?? '').replace(/\u200B/g, '')
              const empty = rawText.length === 0 && mentionsRef.current.size === 0
              let atStart = empty
              let atEnd = empty
              if (!empty) {
                const selection = window.getSelection()
                if (selection && selection.isCollapsed && selection.rangeCount > 0 && el.contains(selection.anchorNode)) {
                  const caretRange = selection.getRangeAt(0)
                  const before = document.createRange()
                  before.selectNodeContents(el)
                  before.setEnd(caretRange.startContainer, caretRange.startOffset)
                  const after = document.createRange()
                  after.selectNodeContents(el)
                  after.setStart(caretRange.endContainer, caretRange.endOffset)
                  const beforeText = before.toString().replace(/\u200B/g, '')
                  const afterText = after.toString().replace(/\u200B/g, '')
                  if (!beforeText.includes('\n')) {
                    const caretRect = caretRange.getBoundingClientRect()
                    const boxRect = el.getBoundingClientRect()
                    const lineHeight = parseFloat(window.getComputedStyle(el).lineHeight || '20') || 20
                    const paddingTop = parseFloat(window.getComputedStyle(el).paddingTop || '0') || 0
                    atStart = beforeText.length === 0 || (caretRect.height > 0 ? caretRect.top <= boxRect.top + paddingTop + lineHeight * 0.75 : true)
                  }
                  if (!afterText.includes('\n')) {
                    const caretRect = caretRange.getBoundingClientRect()
                    const boxRect = el.getBoundingClientRect()
                    const lineHeight = parseFloat(window.getComputedStyle(el).lineHeight || '20') || 20
                    const paddingBottom = parseFloat(window.getComputedStyle(el).paddingBottom || '0') || 0
                    atEnd = afterText.length === 0 || (caretRect.height > 0 ? caretRect.bottom >= boxRect.bottom - paddingBottom - lineHeight * 0.75 : true)
                  }
                }
              }
              if (onArrowHistory(event.key === 'ArrowUp' ? 'up' : 'down', { atStart, atEnd, empty })) {
                event.preventDefault()
                return
              }
            }
          }
          const enterAction = resolveComposerEnterAction(
            {
              key: event.key,
              shiftKey: event.shiftKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              isComposing: event.nativeEvent.isComposing
            },
            sendKeyMode,
            typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
          )
          if (enterAction === 'submit' || enterAction === 'submit-invert') {
            if (caretPinRef.current) unwrapCaretPin('before')
            event.preventDefault()
            onSubmit(enterAction === 'submit-invert' ? { invertDelivery: true } : undefined)
            return
          }
          // 引用 chip 的整枚删除（见 chipAdjacentToCaret 的说明）。
          // 组合输入中不接管，避免打断输入法候选。
          if (event.key === 'Backspace' || event.key === 'Delete') {
            if (caretPinRef.current) {
              const pinned = unwrapCaretPin(event.key === 'Backspace' ? 'before' : 'keep')
              if (event.key === 'Delete' && pinned) {
                event.preventDefault()
                removeChip(pinned)
              }
              return
            }
            const chip = focusedChip ?? chipAdjacentToCaret(event.key === 'Backspace' ? 'before' : 'after')
            if (chip) {
              event.preventDefault()
              removeChip(chip)
            }
          }
        }}
        onFocus={syncSelectedChips}
        onBlur={(event) => {
          unwrapCaretPin('keep')
          clearSelectedChips()
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('.completion-popover'))) closeCompletion()
        }}
        suppressContentEditableWarning
      />
      {attachmentReferences.filter(reference => reference.file.type.startsWith('image/')).map(reference =>
        <AttachmentImageSource key={attachmentImageKey(reference)} reference={reference} root={attachmentRoot} sessionId={attachmentSessionId}
          scope={imageScope} onImage={updateAttachmentImage} />)}
      {chipMenu && menuMention ? <ContextMenu key={chipMenu.id} x={chipMenu.x} y={chipMenu.y} anchor={chipMenu.chip} closeOnAnchorPointerDown
        items={menuItems} onClose={() => setChipMenu(current => current?.id === chipMenu.id ? null : current)} /> : null}
    </>)
  }
)

/** 导出类型守卫，方便其它模块判断 chip 类型 */
export function mentionHint(source: MentionSource): string {
  return MENTION_META[source].hint
}
