import { normalizeRelativeDotSegments } from '@shared/path-safety'
import { createContext, lazy, memo, Suspense, useContext, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Marked, type Token, type Tokens } from 'marked'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import { openArtifactFromChat, openFileFromChat } from './open-file'
import { useApp } from '@renderer/core/app-context'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { classifyChatLink, type ChatFileContext } from './chat-link'
import { IDLE_STREAM_REVEAL, revealText, tokenSources, useStreamReveal, type SourceRange, type StreamReveal } from './stream-reveal'
import { ChatImage } from './ChatImage'
import { classifyChatImage } from './chat-image-source'
import { openBrowser } from '@renderer/features/browser/browser-store'
import { ResizableBlock } from '../../../ui/ResizableBlock'
import { detectInlinePreviewKind, type InlinePreviewKind } from './inline-code-preview-utils'
import { highlightCodeHtml, normalizeHighlightLang, shouldSkipCodeHighlight } from './markdown-highlight'
import { createMathExtensions, type MathBlockToken, type MathInlineToken } from './markdown-math'
import { MathExpression } from './MathExpression'
import { analyzeTableColumns } from './table-layout'
import { useStreamSelectionPreserver } from './stream-selection'
import { observeViewportOnce, scheduleProgressiveWork } from './viewport-gate'
import { useExtensionMarkdownFences } from '@renderer/features/extensions/slots'
import { useExtensionContext } from '@renderer/features/extensions'
import { PluginFenceBlock } from '@renderer/features/extensions/workbench-slots'

const CODE_HIGHLIGHT_ROOT_MARGIN = '600px'

// Lazy-loaded so ordinary chats without SVG/HTML blocks pay zero bundle/parse cost.
const LazyInlineCodePreview = lazy(() => import('./InlineCodePreview'))

/** Nested Markdown links inherit their message's workspace instead of the active editor's. */
const FileContext = createContext<ChatFileContext | undefined>(undefined)
const RenderImages = createContext(true)
const InsideLink = createContext(false)
const ReadOnly = createContext(false)

/**
 * Markdown 渲染（助手正文专用）
 *
 * 项目没有引入 react-markdown 之类的重型方案：marked 把文本解析成 token 流，
 * 这里直接把 token 映射成 React 元素 —— 不经过 dangerouslySetInnerHTML，
 * XSS 面天然为零，代码高亮在渲染代码块时同步完成（highlight.js）。
 *
 * 每个组件实例独立持有一个 Marked 实例（不走全局单例），
 * 避免多个消息并发渲染时互相污染内部状态。
 */

function isUnclosedFencedCode(raw: string): boolean {
  const open = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(raw)
  if (!open) return false
  const marker = open[1]
  const fenceChar = marker[0]
  const rest = raw.slice(open[0].length)
  if (!rest) return true
  const closePattern = new RegExp(`^ {0,3}${fenceChar}{${marker.length},}[ \\t]*$`, 'm')
  return !closePattern.test(rest)
}

/** 复制代码到剪贴板；成功时临时把按钮切成对勾（由调用方通过 DOM 操作完成，不引入状态） */
function copyCode(event: React.MouseEvent<HTMLButtonElement>): void {
  const button = event.currentTarget
  const pre = button.closest('.md-code')?.querySelector('pre')
  const text = pre?.textContent ?? ''
  if (!text) return
  void writeClipboardText(text).then(() => {
    button.classList.add('md-code__copy--ok')
    window.setTimeout(() => button.classList.remove('md-code__copy--ok'), 1600)
  }, () => {
    toast.error('复制失败，请重试')
  })
}

function ChatLink({ token, prefix, source, reveal }: { token: Tokens.Link; prefix: string; source?: SourceRange; reveal: StreamReveal }): JSX.Element {
  const { engine } = useApp()
  const readOnly = useContext(ReadOnly)
  const context = useContext(FileContext)
  const href = token.href ?? ''
  // Linked thumbnails use the same preview as ordinary images, without nesting
  // a button inside a link or navigating away when the preview is opened.
  if (token.tokens.length === 1 && token.tokens[0].type === 'image') {
    return <ReplyImage token={token.tokens[0] as Tokens.Image} />
  }
  const target = classifyChatLink(href, context?.sessionId, engine.snapshot.baseUrl)
  // A code-styled label inside an explicit link must keep that link's target.
  const label = <InsideLink.Provider value={true}>{renderInline(token.tokens, prefix, source, reveal)}</InsideLink.Provider>
  if (readOnly) return <span>{label}</span>
  if (target.kind === 'artifact' || target.kind === 'invalid') {
    return <a href={href} title={target.kind === 'artifact' ? `在编辑器中打开 ${target.path}` : target.message} onClick={(event) => {
      event.preventDefault()
      if (target.kind === 'invalid' || !context) { toast.error(target.kind === 'invalid' ? target.message : '文件链接缺少会话信息。'); return }
      void openArtifactFromChat(target, context).catch(error => toast.error(`打开文件失败：${error instanceof Error ? error.message : String(error)}`))
    }}>{label}</a>
  }
  const remoteFile = !href.startsWith('#') && !/^(?:https?:|mailto:|tel:)/i.test(href)
  if (engine.snapshot.mode === 'remote' && remoteFile) {
    return <span title={`远端路径（尚未映射）：${href}`}>{label}</span>
  }
  if (target.kind === 'file') {
    const isPlainPathLabel = token.tokens.length === 1 && (token.tokens[0].type === 'text' || token.tokens[0].type === 'codespan')
      && normalizedLinkPath(token.text) === normalizedLinkPath(href)
    const displayLabel = isPlainPathLabel ? revealText(inlineFileLabel(token.text), prefix, source, reveal) : label
    return <a href={href} title={`在编辑器中打开 ${href}`} onClick={(event) => {
      event.preventDefault()
      void openFileFromChat(href, context, 'preview').catch(error => toast.error(`打开文件失败：${error instanceof Error ? error.message : String(error)}`))
    }}>{isPlainPathLabel && token.tokens[0].type === 'codespan' ? <code className="md-inline-code">{displayLabel}</code> : displayLabel}</a>
  }
  if (/^https?:/i.test(href)) return <ChatWebLink href={href} title={token.title ?? undefined}>{label}</ChatWebLink>
  return <a href={href} title={token.title ?? undefined} target="_blank" rel="noreferrer noopener">{label}</a>
}

function ChatWebLink({ href, title, children }: { href: string; title?: string; children: ReactNode }): JSX.Element {
  const nextMenu = useRef(0)
  const [menu, setMenu] = useState<{ id: number; x: number; y: number; anchor: HTMLAnchorElement } | null>(null)
  const openMenu = (anchor: HTMLAnchorElement, point?: { x: number; y: number }): void => {
    const bounds = anchor.getBoundingClientRect()
    setMenu({ id: ++nextMenu.current, anchor, x: point?.x ?? bounds.left, y: point?.y ?? bounds.bottom })
  }
  const openInAether = (): void => {
    void openBrowser(href, { reuse: true }).catch(error => toast.error(`打开网页失败：${error instanceof Error ? error.message : String(error)}`))
  }
  return <>
    <a href={href} title={title} onClick={event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      openInAether()
    }} onContextMenu={event => {
      event.preventDefault()
      event.stopPropagation()
      const fromKeyboard = event.detail === 0 && event.clientX === 0 && event.clientY === 0
      openMenu(event.currentTarget, fromKeyboard ? undefined : { x: event.clientX, y: event.clientY })
    }} onKeyDown={event => {
      if (event.nativeEvent.isComposing || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return
      event.preventDefault()
      event.stopPropagation()
      openMenu(event.currentTarget)
    }}>{children}</a>
    {menu && <ContextMenu key={menu.id} x={menu.x} y={menu.y} anchor={menu.anchor} closeOnAnchorPointerDown ariaLabel="网页链接打开方式"
      onClose={() => setMenu(current => current?.id === menu.id ? null : current)}
      items={[
        { id: 'aether', label: '打开', onSelect: openInAether },
        { id: 'system', label: '在系统默认浏览器中打开', onSelect: () => {
          void window.aether.browser.openInSystemBrowser(href).catch(error => toast.error(`无法在系统浏览器中打开：${error instanceof Error ? error.message : String(error)}`))
        } }
      ]} />}
  </>
}

function inlineFileLabel(text: string): string {
  const trimmed = text.trim()
  const lineMatch = /:(\d+(?::\d+)?)$/.exec(trimmed)
  const body = (lineMatch ? trimmed.slice(0, lineMatch.index) : trimmed).replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = body.lastIndexOf('/')
  if (slash < 0) return text
  const name = body.slice(slash + 1)
  return name ? `${name}${lineMatch?.[0] ?? ''}` : text
}

function normalizedLinkPath(value: string): string {
  return normalizeRelativeDotSegments(value.trim()).replace(/\/+$/, '')
}

function InlineCode({ text, prefix, source, reveal }: { text: string; prefix: string; source?: SourceRange; reveal: StreamReveal }): JSX.Element {
  const context = useContext(FileContext)
  const insideLink = useContext(InsideLink)
  const path = insideLink ? undefined : context?.resolveInlineFile?.(text)
  const display = path ? inlineFileLabel(text) : text
  const code = <code className="md-inline-code">{revealText(display, prefix, source, reveal)}</code>
  if (!path) return code
  return <a className="md-file-reference" href={path} data-work-file-path={path} title={`打开文件 ${path}`} onClick={event => {
    event.preventDefault()
    void openFileFromChat(path, context, 'preview').catch(error => toast.error(`打开文件失败：${error instanceof Error ? error.message : String(error)}`))
  }}>{code}</a>
}

function ReplyImage({ token }: { token: Tokens.Image }): JSX.Element | null {
  const { engine } = useApp()
  const readOnly = useContext(ReadOnly)
  const context = useContext(FileContext)
  const renderImages = useContext(RenderImages)
  if (!renderImages) return null
  const href = token.href ?? ''
  const target = classifyChatImage(href, context?.sessionId, engine.snapshot.baseUrl)
  if (target.kind === 'data') {
    return <ChatImage key={`${context?.sessionId ?? ''}:${context?.workspaceRoot ?? ''}`}
      href={href} alt={token.text} title={token.title} context={context} />
  }
  if (target.kind === 'file') {
    const displayName = inlineFileLabel(target.path) || token.text.trim() || token.title?.trim() || '查看图片'
    if (readOnly) {
      return <span className="md-image-link" title={target.path}>
        <Icon name="image" size={14} className="md-image-link__icon" />
        <span className="md-image-link__name">{displayName}</span>
      </span>
    }
    return <a
      className="md-image-link"
      href={target.path}
      data-work-file-path={target.path}
      title={`预览图片 ${target.path}`}
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
        void openFileFromChat(target.path, context, 'preview').catch(error =>
          toast.error(`打开图片失败：${error instanceof Error ? error.message : String(error)}`)
        )
      }}
    >
      <Icon name="image" size={14} className="md-image-link__icon" />
      <span className="md-image-link__name">{displayName}</span>
    </a>
  }
  const fallbackLabel = token.text.trim() || token.title?.trim() || '图片'
  return <span className="md-image-link md-image-link--unavailable" title={target.message}>
    <Icon name="image" size={14} className="md-image-link__icon" />
    <span className="md-image-link__name">{fallbackLabel}</span>
  </span>
}

function renderInline(tokens: Token[] | undefined, keyPrefix: string, parent: SourceRange | undefined, reveal: StreamReveal): React.ReactNode {
  if (!tokens) return null
  const sources = tokenSources(tokens.map(token => token.raw), parent, reveal)
  return tokens.map((token, index) => {
    const key = `${keyPrefix}-${index}`
    const source = sources[index]
    switch (token.type) {
      case 'text':
        return token.tokens ? renderInline(token.tokens, key, source, reveal) : revealText(token.text, key, source, reveal)
      case 'strong':
        return <strong key={key}>{renderInline(token.tokens, key, source, reveal)}</strong>
      case 'em':
        return <em key={key}>{renderInline(token.tokens, key, source, reveal)}</em>
      case 'del':
        return <del key={key}>{renderInline(token.tokens, key, source, reveal)}</del>
      case 'codespan':
        return <InlineCode key={key} text={token.text} prefix={key} source={source} reveal={reveal} />
      case 'link':
        return <ChatLink key={key} token={token as Tokens.Link} prefix={key} source={source} reveal={reveal} />
      case 'image':
        return <ReplyImage key={key} token={token as Tokens.Image} />
      case 'br':
        return <br key={key} />
      case 'escape':
        return revealText(token.text, key, source, reveal)
      case 'mathInline': {
        const math = token as MathInlineToken
        return <MathExpression key={key} tex={math.text} raw={math.raw} displayMode={math.displayMode} asBlock={false} />
      }
      default:
        return 'raw' in token ? revealText((token as { raw: string }).raw, key, source, reveal) : null
    }
  })
}

function renderSingleBlock(token: Token, key: string, keyPrefix: string, index: number, source: SourceRange | undefined, reveal: StreamReveal, inlineFirstText = false, deferCodeHighlight = false, resizeScope?: string): React.ReactNode {
  const wrap = (kind: InlinePreviewKind | 'code' | 'table', child: React.ReactNode) => {
    if (!resizeScope) return child
    const id = `${resizeScope}:${key}:${kind}`
    return <ResizableBlock key={id} cacheKey={id} kind={kind}>{child}</ResizableBlock>
  }
  switch (token.type) {
    case 'space':
      return null
    case 'heading':
      return (
        <HeadingBlock key={key} depth={token.depth}>
          {renderInline(token.tokens, key, source, reveal)}
        </HeadingBlock>
      )
    case 'text':
      // Tight list items keep their first line inline, but later blocks must
      // retain their own keys and source ranges instead of being discarded.
      if (inlineFirstText && index === 0) return renderInline(token.tokens, keyPrefix, source, reveal)
      return <p key={key}>{token.tokens ? renderInline(token.tokens, key, source, reveal) : revealText(token.text, key, source, reveal)}</p>
    case 'paragraph':
      return <p key={key}>{renderInline(token.tokens, key, source, reveal)}</p>
    case 'code':
      const codeToken = token as Tokens.Code
      const previewKind = detectInlinePreviewKind(codeToken.lang, codeToken.text)
      if (previewKind) {
        return wrap(previewKind, <InlinePreviewCodeBlock key={key} kind={previewKind} token={codeToken} deferHighlight={deferCodeHighlight} />)
      }
      return wrap('code', <CodeBlock key={key} token={codeToken} source={source} reveal={reveal} deferHighlight={deferCodeHighlight} />)
    case 'blockquote':
      return (
        <blockquote key={key}>
          {renderBlock((token as Tokens.Blockquote).tokens ?? [], key, source, reveal)}
        </blockquote>
      )
    case 'list':
      return <ListBlock key={key} token={token as Tokens.List} prefix={key} source={source} reveal={reveal} />
    case 'hr':
      return <hr key={key} />
    case 'table':
      return wrap('table', <TableBlock key={key} token={token as Tokens.Table} prefix={key} source={source} reveal={reveal} />)
    case 'html':
      // 原始 HTML 不注入（XSS 风险），原样当文本展示
      return (
        <p key={key}>
          <code className="md-inline-code">{revealText(token.text, key, source, reveal)}</code>
        </p>
      )
    case 'mathBlock': {
      const math = token as MathBlockToken
      return <MathExpression key={key} tex={math.text} raw={math.raw} displayMode={true} />
    }
    default:
      return 'raw' in token ? <p key={key}>{revealText((token as { raw: string }).raw, key, source, reveal)}</p> : null
  }
}

function renderBlock(tokens: Token[], keyPrefix: string, parent: SourceRange | undefined, reveal: StreamReveal, inlineFirstText = false): React.ReactNode {
  const sources = tokenSources(tokens.map(token => token.raw), parent, reveal)
  return tokens.map((token, index) => renderSingleBlock(token, `${keyPrefix}-${index}`, keyPrefix, index, sources[index], reveal, inlineFirstText))
}

const MarkdownTopBlock = memo(function MarkdownTopBlock({
  resizeScope,
  token,
  blockKey,
  index,
  source,
  reveal,
  deferCodeHighlight
}: {
  token: Token
  resizeScope?: string
  blockKey: string
  index: number
  source?: SourceRange
  reveal: StreamReveal
  deferCodeHighlight: boolean
}): JSX.Element {
  return <>{renderSingleBlock(token, blockKey, 'md', index, source, reveal, false, deferCodeHighlight, resizeScope)}</>
})

function HeadingBlock({
  depth,
  children
}: {
  depth: number
  children: React.ReactNode
}): JSX.Element {
  switch (depth) {
    case 1:
      return <h1>{children}</h1>
    case 2:
      return <h2>{children}</h2>
    case 3:
      return <h3>{children}</h3>
    case 4:
      return <h4>{children}</h4>
    case 5:
      return <h5>{children}</h5>
    default:
      return <h6>{children}</h6>
  }
}

type HighlightPart = { text: string; offset: number } | { className: string; children: HighlightPart[] }

function highlightedParts(html: string): HighlightPart[] {
  const template = document.createElement('template')
  template.innerHTML = html
  let offset = 0
  const walk = (nodes: NodeListOf<ChildNode>): HighlightPart[] => Array.from(nodes, node => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '', part = { text, offset }
      offset += text.length
      return part
    }
    return { className: node instanceof Element ? node.className : '', children: walk(node.childNodes) }
  })
  return walk(template.content.childNodes)
}

function renderHighlight(parts: HighlightPart[], prefix: string, source: SourceRange | undefined, reveal: StreamReveal): React.ReactNode {
  return parts.map((part, index) => {
    const key = `${prefix}-${index}`
    return 'text' in part
      ? revealText(part.text, key, source ? { start: source.start + part.offset, end: source.start + part.offset + part.text.length } : undefined, reveal)
      : <span key={key} className={part.className}>{renderHighlight(part.children, key, source, reveal)}</span>
  })
}

function InlinePreviewCodeBlock({ kind, token, deferHighlight = false }: { kind: InlinePreviewKind; token: Tokens.Code; deferHighlight?: boolean }): JSX.Element {
  const readOnly = useContext(ReadOnly)
  const streaming = deferHighlight && isUnclosedFencedCode(token.raw)
  return (
    <Suspense fallback={<div className="md-code"><pre className="md-code__pre"><code>{token.text}</code></pre></div>}>
      <LazyInlineCodePreview kind={kind} code={token.text} streaming={streaming} readOnly={readOnly} />
    </Suspense>
  )
}

function CodeBlock({ token, source, reveal, deferHighlight = false }: { token: Tokens.Code; source?: SourceRange; reveal: StreamReveal; deferHighlight?: boolean }): JSX.Element {
  const readOnly = useContext(ReadOnly)
  const extensionContext = useExtensionContext()
  const pluginFences = useExtensionMarkdownFences(readOnly ? undefined : token.lang, extensionContext)
  const lang = normalizeHighlightLang(token.lang)
  const streamingFence = deferHighlight && isUnclosedFencedCode(token.raw)
  const plainText = streamingFence || shouldSkipCodeHighlight(token.text, lang)
  const immediateHighlight = reveal !== IDLE_STREAM_REVEAL
  const [viewportReady, setViewportReady] = useState(() => immediateHighlight || typeof IntersectionObserver === 'undefined')
  const blockRef = useRef<HTMLDivElement>(null)
  if (immediateHighlight && !viewportReady) {
    setViewportReady(true)
  }
  const shouldHighlight = !plainText && (immediateHighlight || viewportReady)

  useEffect(() => {
    if (plainText || shouldHighlight) return
    const element = blockRef.current
    if (!element) return
    let cancelWork: (() => void) | null = null
    const stopObserve = observeViewportOnce(element, CODE_HIGHLIGHT_ROOT_MARGIN, () => {
      cancelWork = scheduleProgressiveWork(() => {
        cancelWork = null
        setViewportReady(true)
      })
    })
    return () => {
      stopObserve()
      cancelWork?.()
    }
  }, [plainText, shouldHighlight])

  const parts = useMemo<HighlightPart[] | null>(
    () => shouldHighlight ? highlightedParts(highlightCodeHtml(token.text, token.lang ?? '')) : null,
    [shouldHighlight, token.text, token.lang]
  )
  // A fenced code body's first word can also occur in its language label.
  const header = /^ {0,3}(?:`{3,}|~{3,})[^\n]*\n/.exec(token.raw)?.[0].length ?? 0
  const start = source ? reveal.source.indexOf(token.text, source.start + header) : -1
  const body = source && start >= source.start && start + token.text.length <= source.end
    ? { start, end: start + token.text.length } : undefined
  const highlightState = plainText ? 'plain' : shouldHighlight ? 'highlighted' : 'deferred'
  const renderSourceBlock = (): JSX.Element => (
    <div ref={blockRef} className="md-code" data-highlight-state={highlightState}>
      <div className="md-code__header">
        <span className="md-code__lang">{lang || 'text'}</span>
        {!readOnly ? <button
          type="button"
          className="md-code__copy"
          title="复制代码"
          aria-label="复制代码"
          onClick={copyCode}
        >
          <Icon name="copy" size={16} />
        </button> : null}
      </div>
      {/* Keep highlight spans while revealing only new text, including code appends.
          Off-screen blocks mount plain text first with identical monospace metrics
          so scrollHeight stays exact, then progressively upgrade before entering view. */}
      <pre data-scroll-axis="x">
        <code>{parts ? renderHighlight(parts, 'code', body, reveal) : reveal === IDLE_STREAM_REVEAL ? token.text : renderHighlight([{ text: token.text, offset: 0 }], 'code', body, reveal)}</code>
      </pre>
    </div>
  )
  if (pluginFences.length > 0 && !readOnly) {
    return (
      <PluginFenceBlock
        fences={pluginFences}
        lang={token.lang ?? lang}
        code={token.text}
        streaming={streamingFence}
        context={extensionContext}
        renderSource={renderSourceBlock}
      />
    )
  }
  return renderSourceBlock()
}

function ListBlock({ token, prefix, source, reveal }: { token: Tokens.List; prefix: string; source?: SourceRange; reveal: StreamReveal }): JSX.Element {
  const sources = tokenSources(token.items.map(item => item.raw), source, reveal)
  const items = token.items.map((item, index) => (
    <li key={`${prefix}-${index}`} className={item.task ? 'md-task' : undefined}>
      {item.task ? (
        <input type="checkbox" checked={item.checked ?? false} disabled readOnly />
      ) : null}
      {renderBlock(item.tokens, `${prefix}-${index}`, sources[index], reveal, true)}
    </li>
  ))
  return token.ordered ? (
    <ol start={typeof token.start === 'number' && token.start > 0 ? token.start : undefined}>
      {items}
    </ol>
  ) : (
    <ul>{items}</ul>
  )
}

function TableBlock({ token, prefix, source, reveal }: { token: Tokens.Table; prefix: string; source?: SourceRange; reveal: StreamReveal }): JSX.Element {
  const sources = tokenSources([...token.header, ...token.rows.flat()].map(cell => cell.text), source, reveal)
  const columns = useMemo(() => analyzeTableColumns(token), [token])
  return (
    <div className="md-table-wrap" data-scroll-axis="x">
      <table>
        <thead>
          <tr>
            {token.header.map((cell, index) => {
              const col = columns[index]
              return (
                <th
                  key={`${prefix}-h-${index}`}
                  className={col?.numeric ? 'md-table-cell--numeric' : undefined}
                  data-col-size={col?.size}
                  style={{ textAlign: col?.align ?? token.align?.[index] ?? 'left' }}
                >
                  {renderInline(cell.tokens, `${prefix}-h-${index}`, sources[index], reveal)}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {token.rows.map((row, rowIndex) => (
            <tr key={`${prefix}-r-${rowIndex}`}>
              {row.map((cell, cellIndex) => {
                const col = columns[cellIndex]
                return (
                  <td
                    key={`${prefix}-r-${rowIndex}-c-${cellIndex}`}
                    className={col?.numeric ? 'md-table-cell--numeric' : undefined}
                    data-col-size={col?.size}
                    style={{ textAlign: col?.align ?? token.align?.[cellIndex] ?? 'left' }}
                  >
                    {renderInline(cell.tokens, `${prefix}-r-${rowIndex}-c-${cellIndex}`, sources[token.header.length + rowIndex * token.header.length + cellIndex], reveal)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const FENCE_LINE_RE = /^ {0,3}(?:`{3,}|~{3,})/
const MATH_DOLLAR_OPEN_RE = /^ {0,3}\$\$/
const MATH_DOLLAR_CLOSE_RE = /^ {0,3}\$\$[ \t]*$/
const MATH_BRACKET_OPEN_RE = /^ {0,3}\\\[/
const MATH_BRACKET_CLOSE_RE = /^ {0,3}\\\][ \t]*$/
const LINK_REF_DEF_RE = /^ {0,3}\[[^\]]+\]:/m

/**
 * 找稳定切点：最后一个「后面紧跟非空内容、且此前围栏与多行数学块全闭合」的双换行位置。
 * 单趟 O(L) 扫描，避免每遇到 `\n\n` 就重扫整段前缀造成 O(L²) 退化。
 */
export function stablePrefixLength(text: string): number {
  let cut = 0
  let inFence = false
  let inMathBlock: 'dollar' | 'bracket' | null = null
  let index = 0
  const length = text.length
  while (index < length) {
    let lineEnd = text.indexOf('\n', index)
    if (lineEnd === -1) lineEnd = length
    if (lineEnd > index) {
      const first = text.charCodeAt(index)
      // Fast precheck before regex: fence/math block lines start with space, backtick, tilde, `$`, or `\`.
      if (!inMathBlock && (first === 32 || first === 96 || first === 126) && FENCE_LINE_RE.test(text.slice(index, lineEnd))) {
        inFence = !inFence
      } else if (!inFence && (first === 32 || first === 36 || first === 92)) {
        const line = text.slice(index, lineEnd)
        if (inMathBlock === 'dollar') {
          if (MATH_DOLLAR_CLOSE_RE.test(line)) inMathBlock = null
        } else if (inMathBlock === 'bracket') {
          if (MATH_BRACKET_CLOSE_RE.test(line)) inMathBlock = null
        } else if (MATH_DOLLAR_OPEN_RE.test(line)) {
          const rest = line.replace(MATH_DOLLAR_OPEN_RE, '')
          if (!rest.includes('$$')) inMathBlock = 'dollar'
        } else if (MATH_BRACKET_OPEN_RE.test(line)) {
          const rest = line.replace(MATH_BRACKET_OPEN_RE, '')
          if (!rest.includes('\\]')) inMathBlock = 'bracket'
        }
      }
    }
    if (lineEnd < length && lineEnd + 1 < length && text.charCodeAt(lineEnd + 1) === 10) {
      // Absorb contiguous blank lines (\n\n, \n\n\n, ...) so the cut stays at the end of the blank-line cluster.
      let end = lineEnd + 2
      while (end < length && text.charCodeAt(end) === 10) end += 1
      if (end < length && !inFence && !inMathBlock) cut = end
      index = end
    } else {
      index = lineEnd + 1
    }
  }
  return cut
}

/** 单例 lexer：Marked 实例无可变状态依赖文本，可安全复用 */
const sharedMarked = new Marked({ gfm: true, breaks: false })
sharedMarked.use({ extensions: createMathExtensions() })

function lex(text: string): Token[] {
  return sharedMarked.lexer(text)
}

/** 解析缓存：前缀文本 → 前缀 tokens（用 Map 做简易 LRU，上限 16 条防内存膨胀） */
const prefixCache = new Map<string, Token[]>()
const PREFIX_CACHE_LIMIT = 16

function cachedLexPrefix(prefix: string): Token[] {
  const hit = prefixCache.get(prefix)
  if (hit) {
    // LRU：命中后移到末尾
    prefixCache.delete(prefix)
    prefixCache.set(prefix, hit)
    return hit
  }
  // When streaming seals one more paragraph onto an already-cached stable
  // prefix, append only the new delta's tokens so earlier blocks keep their
  // exact Token references and stay memo-skipped.
  let bestPrefix = ''
  let bestTokens: Token[] | undefined
  for (const [cachedPrefix, cachedTokens] of prefixCache) {
    if (cachedPrefix.length < prefix.length && cachedPrefix.length > bestPrefix.length && prefix.startsWith(cachedPrefix)) {
      bestPrefix = cachedPrefix
      bestTokens = cachedTokens
    }
  }
  let tokens: Token[]
  if (bestTokens && bestPrefix.length > 0) {
    const delta = prefix.slice(bestPrefix.length)
    tokens = LINK_REF_DEF_RE.test(delta) ? lex(prefix) : [...bestTokens, ...lex(delta)]
  } else {
    tokens = lex(prefix)
  }
  prefixCache.set(prefix, tokens)
  if (prefixCache.size > PREFIX_CACHE_LIMIT) {
    // 删最旧（Map 迭代按插入序）
    const oldest = prefixCache.keys().next().value
    if (oldest !== undefined) prefixCache.delete(oldest)
  }
  return tokens
}

/**
 * 增量 tokenize：稳定前缀走缓存，尾部实时解析，拼成完整 token 流。
 * 非流式（一次性文本）时前缀就是全文减去最后一段，同样受益。
 */
function tokenizeIncremental(text: string): { tokens: Token[]; stableCount: number; stableCut: number } {
  if (!text) return { tokens: [], stableCount: 0, stableCut: 0 }
  const cut = stablePrefixLength(text)
  if (cut === 0) return { tokens: lex(text), stableCount: 0, stableCut: 0 }
  const prefix = text.slice(0, cut)
  const tail = text.slice(cut)
  const head = cachedLexPrefix(prefix)
  const tailTokens = tail ? lex(tail) : []
  return { tokens: [...head, ...tailTokens], stableCount: head.length, stableCut: cut }
}

export const Markdown = memo(function Markdown({ text, fileContext, streaming = false, renderImages = true, readOnly = false, resizeScope }: { resizeScope?: string; text: string; fileContext?: ChatFileContext; streaming?: boolean; renderImages?: boolean; readOnly?: boolean }): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const { tokens, stableCount, stableCut } = useMemo(() => tokenizeIncremental(text), [text])
  const reveal = useStreamReveal(text, streaming)
  useStreamSelectionPreserver(containerRef, streaming, text)
  const hasReveal = reveal.births.length > 0
  const minBirthStart = hasReveal ? reveal.births.reduce((min, birth) => Math.min(min, birth.start), Infinity) : Infinity
  // Stable prefix blocks are already settled when every active reveal birth sits
  // in the trailing tail; only scan tail tokens instead of the full transcript.
  const tailOnlySources = hasReveal && stableCount > 0 && minBirthStart >= stableCut
  const sources = hasReveal
    ? tailOnlySources
      ? tokenSources(tokens.slice(stableCount).map(token => token.raw), { start: stableCut, end: text.length }, reveal)
      : tokenSources(tokens.map(token => token.raw), { start: 0, end: text.length }, reveal)
    : null
  return <ReadOnly.Provider value={readOnly}><FileContext.Provider value={fileContext}><RenderImages.Provider value={renderImages}><div ref={containerRef} className="md">{tokens.map((token, index) => {
    if (token.type === 'space') return null
    const blockKey = `md-${index}`
    const source = tailOnlySources
      ? (index >= stableCount ? sources?.[index - stableCount] : undefined)
      : sources?.[index]
    const needsReveal = hasReveal && (tailOnlySources ? index >= stableCount : true) && (!source || source.end > minBirthStart)
    const deferCodeHighlight = streaming && index >= stableCount && token.type === 'code'
    return <MarkdownTopBlock
      resizeScope={resizeScope}
      key={blockKey}
      token={token}
      blockKey={blockKey}
      index={index}
      source={needsReveal ? source : undefined}
      reveal={needsReveal ? reveal : IDLE_STREAM_REVEAL}
      deferCodeHighlight={deferCodeHighlight}
    />
  })}</div></RenderImages.Provider></FileContext.Provider></ReadOnly.Provider>
})
