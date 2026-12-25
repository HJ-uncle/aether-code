import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { GitBranchCompareFile, GitCommitFileChange, GitFileDiff } from '@shared/git-types'
import { loadGitCommitDiff } from '@renderer/core/git/git-commit-diff'
import type { GitStore } from '@renderer/core/git/git-store-instance'
import {
  dispatchComposerQuote,
  formatReviewCommentsForAi,
  loadGitBranchCompareDiff,
  type GitReviewComment
} from './git-review'
import { languageForPath, monaco, setupMonacoEnvironment } from '@renderer/core/editor/monaco-setup'
import { currentEditorThemeName, refreshEditorTheme } from '@renderer/core/editor/editor-theme'
import {
  getEditorDisplayOptions,
  onEditorDisplayOptionsChanged,
  toMonacoEditorOptions
} from '@renderer/core/editor/editor-display-options'
import { watchTheme } from '@renderer/core/theme/palette'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { toast } from '@renderer/core/toast'
import { useExtensionContext, useExtensionDiffAnnotations } from '@renderer/features/extensions'
import { useDiffAnnotationsController, type DiffAnnotationLine } from '@renderer/features/extensions/workbench-slots'

/** Snapshot models stay outside the shared editor registry and workspace resolver. */
export function GitDiff({
  store,
  path,
  staged,
  commit,
  branchCompare,
  comments = [],
  onAddComment,
  onRemoveComment,
  onClose,
  onOpenFile
}: {
  store: GitStore
  path: string
  staged: boolean
  commit?: { hash: string; file: GitCommitFileChange }
  branchCompare?: { baseRef: string; mergeBase: string; file: GitBranchCompareFile }
  comments?: GitReviewComment[]
  onAddComment?: (comment: GitReviewComment) => void
  onRemoveComment?: (id: string) => void
  onClose: () => void
  onOpenFile?: (path: string) => void
}): JSX.Element {
  const container = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const models = useRef<{ original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel } | null>(null)
  const decorationIds = useRef<{ original: string[]; modified: string[] }>({ original: [], modified: [] })
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const extensionContext = useExtensionContext()
  const diffAnnotationProviders = useExtensionDiffAnnotations(extensionContext)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [sideBySide, setSideBySide] = useState(false)
  const [draftComment, setDraftComment] = useState<{
    startLine: number
    endLine: number
    side: 'modified' | 'original'
    excerpt: string
    body: string
  } | null>(null)
  const fileComments = useMemo(
    () => comments.filter((item) => item.path === path),
    [comments, path]
  )
  useEffect(() => {
    setDraftComment(null)
  }, [path, staged, commit?.hash, branchCompare?.mergeBase])
  useEffect(() => {
    let current = true
    setLoading(true)
    setDiff(null)
    setError('')
    void store
      .readClient(async (client) => {
        if (branchCompare) {
          return loadGitBranchCompareDiff(client, branchCompare.mergeBase, branchCompare.file)
        }
        if (commit) return loadGitCommitDiff(client, commit.hash, commit.file)
        const result = await client.gitDiff(path, staged)
        if (!result.success || !result.diff) throw new Error(result.error || '无法读取文件差异')
        return result.diff
      })
      .then((result) => {
        if (current) setDiff(result)
      })
      .catch((reason) => {
        if (current) setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [store, path, staged, commit, branchCompare, revision])
  useEffect(() => {
    if (!container.current) return
    setupMonacoEnvironment()
    refreshEditorTheme()
    const view = monaco.editor.createDiffEditor(container.current, {
      ...toMonacoEditorOptions(getEditorDisplayOptions()),
      theme: currentEditorThemeName(),
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: sideBySide,
      diffAlgorithm: 'advanced',
      hideUnchangedRegions: { enabled: true },
      // The explicit layout choice must survive Monaco's narrow-pane breakpoint.
      useInlineViewWhenSpaceIsLimited: false,
      scrollBeyondLastLine: false,
      renderIndicators: true
    })
    editor.current = view
    const theme = watchTheme(refreshEditorTheme)
    const preferences = onEditorDisplayOptionsChanged((options) =>
      view.updateOptions(toMonacoEditorOptions(options))
    )
    return () => {
      theme()
      preferences()
      // Detach models before disposing them so DiffEditor never reads a disposed TextModel.
      view.setModel(null)
      models.current?.original.dispose()
      models.current?.modified.dispose()
      models.current = null
      view.dispose()
      editor.current = null
    }
  }, [])
  useEffect(() => {
    const view = editor.current
    if (!view) return
    const previous = models.current
    if (!diff || diff.binary) {
      view.setModel(null)
      previous?.original.dispose()
      previous?.modified.dispose()
      models.current = null
      return
    }
    const language = languageForPath(path)
    const next = {
      original: monaco.editor.createModel(diff.oldContent, language),
      modified: monaco.editor.createModel(diff.newContent, language)
    }
    view.setModel(next)
    previous?.original.dispose()
    previous?.modified.dispose()
    models.current = next
  }, [diff, path])
  useEffect(() => {
    editor.current?.updateOptions({ renderSideBySide: sideBySide })
  }, [sideBySide])
  const diffLinesForPlugins = useMemo<DiffAnnotationLine[]>(() => {
    if (!diff || diff.binary || !diffAnnotationProviders.length) return []
    const oldLines = diff.oldContent.split(/\r?\n/)
    const newLines = diff.newContent.split(/\r?\n/)
    const result: DiffAnnotationLine[] = []
    const maxLen = Math.min(Math.max(oldLines.length, newLines.length), 2000)
    for (let i = 0; i < maxLen; i++) {
      const oldLine = oldLines[i]
      const newLine = newLines[i]
      if (oldLine === newLine) {
        if (newLine !== undefined) result.push({ kind: 'context', oldNo: i + 1, newNo: i + 1, text: newLine })
      } else {
        if (oldLine !== undefined) result.push({ kind: 'remove', oldNo: i + 1, text: oldLine })
        if (newLine !== undefined) result.push({ kind: 'add', newNo: i + 1, text: newLine })
      }
    }
    return result
  }, [diff, diffAnnotationProviders.length])
  const {
    byLine: pluginAnnotationsByLine,
    hasToolProviders: hasPluginDiffTools,
    running: pluginDiffRunning,
    runManualCheck: runPluginDiffCheck,
  } = useDiffAnnotationsController({
    contributions: diffAnnotationProviders,
    filePath: path,
    language: languageForPath(path),
    source: 'git',
    lines: diffLinesForPlugins,
    context: extensionContext,
  })
  useEffect(() => {
    const view = editor.current
    if (!view || !models.current) return
    const originalEd = view.getOriginalEditor()
    const modifiedEd = view.getModifiedEditor()
    const originalDecs: monaco.editor.IModelDeltaDecoration[] = []
    const modifiedDecs: monaco.editor.IModelDeltaDecoration[] = []
    for (const [key, items] of pluginAnnotationsByLine.entries()) {
      const [side, lineStr] = key.split(':')
      const line = Number(lineStr)
      if (!Number.isInteger(line) || line < 1 || !items.length) continue
      const targetModel = side === 'original' ? models.current.original : models.current.modified
      if (line > targetModel.getLineCount()) continue
      const primary = items.reduce((a, b) => (a.severity === 'error' || (a.severity === 'warning' && b.severity === 'info')) ? a : b)
      const label = items.length === 1 ? primary.badge : `${primary.badge} +${items.length - 1}`
      const col = targetModel.getLineMaxColumn(line)
      const dec: monaco.editor.IModelDeltaDecoration = {
        range: new monaco.Range(line, col, line, col),
        options: {
          after: { content: ` ${label} `, inlineClassName: `monaco-diff-annotation--${primary.severity}` },
          hoverMessage: items.map(item => ({ value: `[${item.pluginId}] ${item.badge}: ${item.message}`, isTrusted: false })),
        },
      }
      if (side === 'original') originalDecs.push(dec)
      else modifiedDecs.push(dec)
    }
    decorationIds.current.original = originalEd.deltaDecorations(decorationIds.current.original, originalDecs)
    decorationIds.current.modified = modifiedEd.deltaDecorations(decorationIds.current.modified, modifiedDecs)
  }, [pluginAnnotationsByLine, diff, path])
  const openInlineComment = (): void => {
    const view = editor.current
    const originalEd = view?.getOriginalEditor()
    const modifiedEd = view?.getModifiedEditor()
    const useOriginal = Boolean(originalEd?.hasTextFocus()) || diff?.changeType === 'deleted'
    const targetEd = useOriginal ? originalEd : modifiedEd
    const model = targetEd?.getModel()
    const selection = targetEd?.getSelection()
    const position = targetEd?.getPosition()
    const startLine = Math.max(1, selection?.startLineNumber ?? position?.lineNumber ?? 1)
    const endLine = Math.max(startLine, selection?.endLineNumber ?? startLine)
    let excerpt = ''
    if (model) {
      const clampedStart = Math.min(startLine, model.getLineCount())
      const clampedEnd = Math.min(Math.max(clampedStart, endLine), model.getLineCount(), clampedStart + 5)
      const lines: string[] = []
      for (let line = clampedStart; line <= clampedEnd; line += 1) {
        lines.push(model.getLineContent(line))
      }
      excerpt = lines.join('\n')
    }
    setDraftComment({
      startLine,
      endLine,
      side: useOriginal ? 'original' : 'modified',
      excerpt,
      body: ''
    })
  }
  const commitDraftComment = (sendNow: boolean): void => {
    if (!draftComment || !draftComment.body.trim()) return
    const item: GitReviewComment = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      path,
      startLine: draftComment.startLine,
      endLine: draftComment.endLine,
      side: draftComment.side,
      excerpt: draftComment.excerpt,
      body: draftComment.body.trim(),
      baseRef: branchCompare?.baseRef
    }
    if (sendNow) {
      const formatted = formatReviewCommentsForAi([item], { baseRef: branchCompare?.baseRef })
      if (dispatchComposerQuote(formatted)) toast.success('已发送到对话输入框')
    } else {
      onAddComment?.(item)
      toast.success('已加入审阅清单')
    }
    setDraftComment(null)
  }
  const revealCommentLine = (item: GitReviewComment): void => {
    const view = editor.current
    const target = item.side === 'original' ? view?.getOriginalEditor() : view?.getModifiedEditor()
    target?.revealLineInCenter(item.startLine)
    target?.setPosition({ lineNumber: item.startLine, column: 1 })
    target?.focus()
  }
  return (
    <section className="work-git-diff" aria-label="任务文件差异">
      <header className="work-git-diff__header">
        <div className="work-git-diff__identity">
          <strong title={path}>{path}</strong>
          <span>
            {branchCompare
              ? `${branchCompare.baseRef} ↔ HEAD`
              : commit
                ? `父提交 ↔ ${commit.hash.slice(0, 8)}`
                : staged
                  ? 'HEAD ↔ 暂存区'
                  : '暂存区 ↔ 工作区'}
          </span>
        </div>
        <div className="work-git-diff__actions">
          {!diff?.binary && diff ? (
            <>
              {hasPluginDiffTools ? (
                <button
                  type="button"
                  title="运行已安装插件对当前文件差异进行行级检查"
                  disabled={pluginDiffRunning}
                  onClick={runPluginDiffCheck}
                >
                  <Icon name="puzzle" size={13} />
                  {pluginDiffRunning ? '检查中…' : '插件检查'}
                </button>
              ) : null}
              <button
                type="button"
                className="work-git-diff__comment-btn"
                title="对当前选中行或光标所在行添加审阅意见"
                onClick={openInlineComment}
              >
                <Icon name="chat" size={13} />
                评论当前行
              </button>
            </>
          ) : null}
          <button
            type="button"
            aria-pressed={sideBySide}
            onClick={() => setSideBySide((value) => !value)}
          >
            {sideBySide ? '行内比较' : '并排比较'}
          </button>
          <button
            type="button"
            title="上一处差异"
            aria-label="上一处差异"
            onClick={() => editor.current?.goToDiff('previous')}
          >
            <Icon name="chevron-up" size={14} />
          </button>
          <button
            type="button"
            title="下一处差异"
            aria-label="下一处差异"
            onClick={() => editor.current?.goToDiff('next')}
          >
            <Icon name="chevron-down" size={14} />
          </button>
          <button
            type="button"
            title="刷新差异"
            aria-label="刷新差异"
            onClick={() => setRevision((value) => value + 1)}
          >
            <Icon name="refresh" size={14} />
          </button>
          {onOpenFile && diff?.changeType !== 'deleted' ? (
            <button type="button" onClick={() => onOpenFile(path)}>
              打开文件
            </button>
          ) : null}
          <button type="button" title="关闭差异" aria-label="关闭差异" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>
      {draftComment ? (
        <div className="work-git-diff__review-composer" aria-label="添加行内审阅意见">
          <div className="work-git-diff__review-meta">
            <span>
              {draftComment.endLine > draftComment.startLine
                ? `L${draftComment.startLine}-L${draftComment.endLine}`
                : `L${draftComment.startLine}`}
              {draftComment.side === 'original' ? ' · 变更前' : ''}
            </span>
            <button type="button" onClick={() => setDraftComment(null)}>
              取消
            </button>
          </div>
          <textarea
            className="work-git-diff__review-input"
            rows={2}
            autoFocus
            placeholder="写下这条代码审阅意见（Ctrl+Enter 立即发给 AI）…"
            value={draftComment.body}
            onChange={(event) =>
              setDraftComment((prev) => (prev ? { ...prev, body: event.target.value } : null))
            }
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setDraftComment(null)
              } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                commitDraftComment(true)
              }
            }}
          />
          <div className="work-git-diff__review-actions">
            {onAddComment ? (
              <button
                type="button"
                disabled={!draftComment.body.trim()}
                onClick={() => commitDraftComment(false)}
              >
                加入审阅清单
              </button>
            ) : null}
            <button
              type="button"
              className="work-git-diff__review-send"
              disabled={!draftComment.body.trim()}
              onClick={() => commitDraftComment(true)}
            >
              发给 AI
            </button>
          </div>
        </div>
      ) : null}
      {fileComments.length > 0 ? (
        <div className="work-git-diff__comments" aria-label="本文件已记审阅意见">
          {fileComments.map((item) => (
            <div key={item.id} className="work-git-diff__comment-item">
              <button
                type="button"
                className="work-git-diff__comment-jump"
                onClick={() => revealCommentLine(item)}
              >
                {item.endLine > item.startLine
                  ? `L${item.startLine}-L${item.endLine}`
                  : `L${item.startLine}`}
              </button>
              <span className="work-git-diff__comment-body" title={item.body}>
                {item.body}
              </span>
              {onRemoveComment ? (
                <button
                  type="button"
                  aria-label="删除此条审阅意见"
                  onClick={() => onRemoveComment(item.id)}
                >
                  <Icon name="close" size={12} />
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {loading ? (
        <p className="work-git-diff__notice">
          <Spinner size={14} />
          正在加载差异…
        </p>
      ) : null}
      {error ? (
        <p className="work-git-diff__notice" role="alert">
          {error}
        </p>
      ) : null}
      {diff?.binary ? <p className="work-git-diff__notice">二进制文件无法显示文本差异。</p> : null}
      <div ref={container} className="work-git-diff__editor" />
    </section>
  )
}
