import { useContext, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import type { editor } from 'monaco-editor'
import { languageForPath, monaco, setupMonacoEnvironment } from '@renderer/core/editor/monaco-setup'
import { currentEditorThemeName, refreshEditorTheme } from '@renderer/core/editor/editor-theme'
import { getEditorDisplayOptions, onEditorDisplayOptionsChanged, toMonacoEditorOptions } from '@renderer/core/editor/editor-display-options'
import { cssColor, watchTheme } from '@renderer/core/theme/palette'
import type { TextPreviewReveal } from '@renderer/core/editor/TextPreview'
import type { Mention, MentionOrigin } from '../conversation/shared/mention-context'
import { sessionCodeReference } from './code-reference'
import { publishExtensionEvent, registerExtensionTarget, useExtensionEditorDecorations, useExtensionMenuItems } from '../extensions'
import { isEngineReady } from '@renderer/core/engine/source'
import { extensionIcon } from '@renderer/app/navigation'
import { Icon } from '@renderer/ui/icons'
import { PreviewHeaderTargets } from '../documents/preview-controls'
import { registerWorkspaceEditorMenuTarget } from './workspace-menu'
import {
  matchesDiffContent,
  nextPreviewChangeLine,
  previewChangeMinimapToken,
  previewChangeRanges,
  shouldDegradePreviewLanguage,
  shouldUseBlockMinimap,
  type PreviewChangeRange
} from './preview-change-ranges'
import {
  PreviewDiffCache,
  PreviewModelCache,
  previewDiffCacheKey,
  previewModelCacheKey,
  type PreviewFileConflict
} from './preview-model-cache'
import { registerUnsavedPreviewHandler } from './unsaved-preview-guard'
import { requestOrThrow } from '@renderer/core/engine/client'
import { createGitClient } from '@renderer/core/git/git-client'
import { captureSessionGitTarget } from '@renderer/core/git/git-target'
import { captureSessionFileTarget, paths } from '@renderer/core/workspace/fs-client'
import { openSessionFileResource } from './resource-store'
import {
  buildWorkspaceDefinitionRegex,
  findLocalDefinitions,
  rankDefinitionCandidates,
  type PreviewDefinitionCandidate
} from './preview-definition'
import {
  PreviewHoverCache,
  findLocalHoverInfo,
  formatHoverMarkdown
} from './preview-hover'
import './code-preview.css'

async function sha256Text(text: string): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return undefined
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `sha256:${hex}`
}

function previewEditorOptions(
  contentLength: number,
  lineCount: number,
  displayOptions = getEditorDisplayOptions()
): editor.IEditorOptions & editor.IGlobalEditorOptions {
  const base = toMonacoEditorOptions(displayOptions)
  return {
    ...base,
    renderValidationDecorations: 'off',
    wordBasedSuggestions: 'currentDocument',
    occurrencesHighlight: 'singleFile',
    hover: { enabled: 'on', delay: 350 },
    minimap: {
      ...base.minimap,
      renderCharacters: !shouldUseBlockMinimap(contentLength, lineCount)
    }
  }
}

function previewLanguage(name: string, content: string): string {
  return shouldDegradePreviewLanguage(content) ? 'plaintext' : languageForPath(name)
}

function buildGitChangeDecorations(ranges: readonly PreviewChangeRange[]): editor.IModelDeltaDecoration[] {
  return ranges.map(({ start, end, kind }) => {
    const color = cssColor(previewChangeMinimapToken(kind))
    return {
      range: new monaco.Range(start, 1, end, 1),
      options: {
        isWholeLine: true,
        linesDecorationsClassName: `work-code-git-mark work-code-git-mark--${kind}`,
        minimap: {
          color,
          position: monaco.editor.MinimapPosition.Gutter
        },
        overviewRuler: {
          color,
          position: monaco.editor.OverviewRulerLane.Left
        }
      }
    }
  })
}

/** A preview owns a temporary read-only model; remote paths never acquire a
 * writable local workspace model. Plugin actions use that same scoped preview. */
export function CodePreview({ content, name, path, sessionId, workspacePath, origin = 'workspace', reveal, active = true, extensionAccess = true, showGitChanges = false, editable = false, onDirtyChange, onSave, onAddToConversation, onSelectionChange }: {
  content: string
  name: string
  path: string
  sessionId?: string | null
  workspacePath?: string | null
  origin?: MentionOrigin
  reveal?: TextPreviewReveal
  active?: boolean
  extensionAccess?: boolean
  showGitChanges?: boolean
  editable?: boolean
  onDirtyChange?: (dirty: boolean, dirtyCount: number) => void
  onSave?: (content: string, targetPath?: string) => Promise<void>
  onAddToConversation?: (reference?: Mention) => void
  onSelectionChange?: (references: Mention[]) => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const instanceRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const modelCacheRef = useRef<PreviewModelCache<editor.ITextModel, editor.ICodeEditorViewState> | null>(null)
  const diffCacheRef = useRef<PreviewDiffCache<PreviewChangeRange> | null>(null)
  const hoverCacheRef = useRef<PreviewHoverCache | null>(null)
  const activeModelKeyRef = useRef<string>('')
  const gitRangesRef = useRef<PreviewChangeRange[]>([])
  const gitDecorationsRef = useRef<editor.IEditorDecorationsCollection | null>(null)
  const [gitChangeCount, setGitChangeCount] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState<PreviewFileConflict>(null)
  const [diffRefreshVersion, setDiffRefreshVersion] = useState(0)
  const [definitions, setDefinitions] = useState<{ symbol: string; items: PreviewDefinitionCandidate[] } | null>(null)
  const targetId = useId()
  const [selectionText, setSelectionText] = useState('')
  const extensionContext = useMemo(() => ({
    sessionId: extensionAccess ? sessionId : undefined,
    workspacePath: extensionAccess ? workspacePath : undefined,
    filePath: extensionAccess ? path : undefined,
    selectionText: extensionAccess ? selectionText : '',
    engineReady: extensionAccess && active && isEngineReady(), targetId: `editor:${targetId}`
  }), [sessionId, workspacePath, path, selectionText, active, targetId, extensionAccess])
  const contextMenuItems = useExtensionMenuItems('editor.context', extensionContext)
  const toolbarItems = useExtensionMenuItems('editor.toolbar', extensionContext)
  const editorDecorations = useExtensionEditorDecorations(extensionContext)
  const pluginMenu = extensionAccess ? contextMenuItems : []
  const pluginToolbar = extensionAccess ? toolbarItems : []
  const decorations = extensionAccess ? editorDecorations : []
  const extensionLive = useRef({ context: extensionContext, menu: pluginMenu })
  extensionLive.current = { context: extensionContext, menu: pluginMenu }
  const pluginMenuContext = useRef<typeof extensionContext | null>(null)
  const referenceEnabled = useRef<monaco.editor.IContextKey<boolean> | null>(null)
  const latest = useRef({ content, name, path, sessionId, workspacePath, origin, reveal, active, editable, onDirtyChange, onSave, onAddToConversation, onSelectionChange })
  latest.current = { content, name, path, sessionId, workspacePath, origin, reveal, active, editable, onDirtyChange, onSave, onAddToConversation, onSelectionChange }

  const openDefinitionCandidate = useRef<(candidate: PreviewDefinitionCandidate) => Promise<void>>(async () => {})
  openDefinitionCandidate.current = async (candidate: PreviewDefinitionCandidate): Promise<void> => {
    setDefinitions(null)
    const instance = instanceRef.current
    const currentPath = latest.current.path.replace(/\\/g, '/').toLowerCase()
    const targetPath = candidate.path.replace(/\\/g, '/').toLowerCase()
    if (instance && currentPath === targetPath) {
      instance.setPosition({ lineNumber: candidate.line, column: candidate.column })
      instance.revealLineInCenter(candidate.line)
      instance.focus()
      return
    }
    const currentSession = latest.current.sessionId
    const currentWorkspace = latest.current.workspacePath
    if (!currentSession || !currentWorkspace) return
    const target = await captureSessionFileTarget(currentSession, currentWorkspace)
    if (!paths.contains(target.root, candidate.path)) return
    openSessionFileResource(candidate.path, target, { reveal: { line: candidate.line, column: candidate.column, revision: Date.now() } })
  }

  const gotoDefinitionAt = useRef<(position: monaco.IPosition | null) => Promise<void>>(async () => {})
  gotoDefinitionAt.current = async (position: monaco.IPosition | null): Promise<void> => {
    const instance = instanceRef.current, activeModel = instance?.getModel()
    if (!instance || !activeModel || !position) return
    const word = activeModel.getWordAtPosition(position)?.word?.trim()
    if (!word) return
    const currentPath = latest.current.path
    const currentSession = latest.current.sessionId
    const currentWorkspace = latest.current.workspacePath
    const collected: PreviewDefinitionCandidate[] = []

    if (currentSession && currentWorkspace) {
      try {
        const searchParams = new URLSearchParams({ sessionId: currentSession, path: currentWorkspace, query: word, limit: '16' })
        const response = await requestOrThrow<{ indexed: boolean; root?: string; items: Array<{ name: string; kind?: string; filePath: string; startLine: number }> }>({
          method: 'GET',
          path: `/codegraph/search?${searchParams.toString()}`
        })
        if (response.indexed && response.items.length > 0) {
          const baseRoot = response.root || currentWorkspace
          for (const item of response.items) {
            if (item.name !== word) continue
            const absolutePath = /^(?:[A-Za-z]:[\\/]|\/)/.test(item.filePath) ? item.filePath : paths.join(baseRoot, item.filePath)
            collected.push({
              path: absolutePath,
              name: paths.basename(absolutePath),
              line: Math.max(1, item.startLine),
              column: 1,
              kind: item.kind
            })
          }
        }
      } catch { /* CodeGraph unavailable: fall back to lightweight local/workspace matching. */ }
    }

    if (collected.length === 0) {
      collected.push(...findLocalDefinitions(activeModel.getValue(), word, currentPath))
    }

    if (collected.length === 0 && currentWorkspace && window.aether?.search?.query) {
      try {
        const outcome = await window.aether.search.query(currentWorkspace, buildWorkspaceDefinitionRegex(word), {
          caseSensitive: true,
          wholeWord: false,
          useRegex: true,
          include: '',
          exclude: 'node_modules,dist,out,.git'
        }, {})
        for (const hit of outcome.hits.slice(0, 16)) {
          const absolutePath = /^(?:[A-Za-z]:[\\/]|\/)/.test(hit.path) ? hit.path : paths.join(currentWorkspace, hit.path)
          collected.push({
            path: absolutePath,
            name: paths.basename(absolutePath),
            line: hit.line,
            column: Math.max(1, hit.column ?? 1),
            preview: hit.text.trim().slice(0, 120)
          })
        }
      } catch { /* Search unavailable: keep silent without blocking editing. */ }
    }

    const ranked = rankDefinitionCandidates(collected, currentPath, position.lineNumber)
    if (ranked.length === 0) {
      setDefinitions(null)
      return
    }
    if (ranked.length === 1) {
      await openDefinitionCandidate.current(ranked[0])
      return
    }
    setDefinitions({ symbol: word, items: ranked.slice(0, 12) })
  }

  const saveCurrentModel = useRef<(force?: boolean) => Promise<void>>(async () => {})
  saveCurrentModel.current = async (force = false): Promise<void> => {
    const instance = instanceRef.current, modelCache = modelCacheRef.current
    const activeModel = instance?.getModel(), key = activeModelKeyRef.current
    const entry = key ? modelCache?.get(key) : undefined
    if (!activeModel || !entry || !latest.current.editable || !latest.current.onSave) return
    if (!force && entry.conflict === 'modified') return
    const nextContent = activeModel.getValue()
    setSaving(true)
    setSaveError('')
    try {
      await latest.current.onSave(nextContent, entry.path)
      modelCache?.markSaved(key, nextContent)
      diffCacheRef.current?.clear()
      setDirty(false)
      setConflict(null)
      setDiffRefreshVersion(version => version + 1)
      latest.current.onDirtyChange?.(false, modelCache?.dirtyEntries().length ?? 0)
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    setupMonacoEnvironment()
    refreshEditorTheme()
    const current = latest.current
    const modelCache = new PreviewModelCache<editor.ITextModel, editor.ICodeEditorViewState>(target => target.dispose())
    const diffCache = new PreviewDiffCache<PreviewChangeRange>()
    const hoverCache = new PreviewHoverCache({ maxEntries: 64, ttlMs: 60_000 })
    modelCacheRef.current = modelCache
    diffCacheRef.current = diffCache
    hoverCacheRef.current = hoverCache
    const initialLanguage = previewLanguage(current.name, current.content)
    const initialKey = previewModelCacheKey(current.sessionId, current.workspacePath, current.path)
    const initialModel = monaco.editor.createModel(current.content, initialLanguage,
      monaco.Uri.from({ scheme: 'aether-work-preview', authority: crypto.randomUUID(), path: `/${current.name}` }))
    initialModel.updateOptions({ tabSize: getEditorDisplayOptions().tabSize })
    modelCache.put({ key: initialKey, model: initialModel, content: current.content, language: initialLanguage, viewState: null }, initialKey)
    activeModelKeyRef.current = initialKey
    const instance = monaco.editor.create(container, {
      ...previewEditorOptions(current.content.length, initialModel.getLineCount()), model: initialModel, theme: currentEditorThemeName(),
      readOnly: !current.editable, domReadOnly: !current.editable, automaticLayout: true, contextmenu: true,
      ariaLabel: `${current.name} 代码预览`,
      scrollBeyondLastLine: false, fixedOverflowWidgets: true,
      renderWhitespace: 'selection', padding: { top: 8, bottom: 8 }
    })
    instanceRef.current = instance
    const contentChanged = instance.onDidChangeModelContent(() => {
      const activeModel = instance.getModel(), key = activeModelKeyRef.current
      const entry = key ? modelCache.get(key) : undefined
      if (!activeModel || !entry) return
      const nextDirty = activeModel.getValue() !== entry.savedContent
      if (nextDirty !== entry.dirty) {
        modelCache.setDirty(key, nextDirty)
        setDirty(nextDirty)
        if (!nextDirty) setConflict(null)
        latest.current.onDirtyChange?.(nextDirty, modelCache.dirtyEntries().length)
      }
    })
    const capturePluginMenu = (): void => {
      const activeModel = instance.getModel()
      const selected = instance.getSelection()
      pluginMenuContext.current = { ...extensionLive.current.context, selectionText: activeModel && selected ? activeModel.getValueInRange(selected).slice(0, 8000) : '' }
    }
    let keyboardMenu = false
    // Menu focus may collapse Monaco's selection. Pin the actual model text
    // before keyboard opening; right-click captures after Monaco positions it.
    const menuKey = (event: KeyboardEvent): void => {
      if (event.target instanceof Element && event.target.closest('[role="menu"]')) return
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
        keyboardMenu = true; capturePluginMenu()
      } else { keyboardMenu = false; pluginMenuContext.current = null }
    }
    const menuPointer = (event: PointerEvent): void => {
      if (event.target instanceof Element && event.target.closest('[role="menu"]')) return
      keyboardMenu = false; pluginMenuContext.current = null
    }
    container.addEventListener('keydown', menuKey, true)
    container.addEventListener('pointerdown', menuPointer, true)
    const menuOpening = instance.onContextMenu(() => { if (!keyboardMenu) capturePluginMenu() })
    const enabled = instance.createContextKey('aetherWorkCanReference', Boolean(current.active && current.onAddToConversation))
    referenceEnabled.current = enabled
    const selectedReferences = (): Mention[] => {
      const value = latest.current, activeModel = instance.getModel()
      if (!value.active || !activeModel) return []
      return (instance.getSelections() ?? []).filter(selection => !selection.isEmpty())
        .map(selection => sessionCodeReference(activeModel, selection, value.path, value.origin))
    }
    let selectionTimer: ReturnType<typeof setTimeout> | undefined
    const selection = instance.onDidChangeCursorSelection(() => {
      latest.current.onSelectionChange?.(selectedReferences())
      const activeModel = instance.getModel()
      const range = instance.getSelection(), text = activeModel && range ? activeModel.getValueInRange(range) : ''
      setSelectionText(text.slice(0, 8000))
      clearTimeout(selectionTimer)
      if (latest.current.active && extensionLive.current.context.sessionId) selectionTimer = setTimeout(() => {
        if (latest.current.active && extensionLive.current.context.sessionId) publishExtensionEvent('editor.selectionChanged', { ...extensionLive.current.context, selectionText: text.slice(0, 4000) }, { range, truncated: text.length > 4000 })
      }, 150)
    })
    const mouseDown = instance.onMouseDown(event => {
      if (!(event.event.ctrlKey || event.event.metaKey)) return
      if (event.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return
      if (!event.target.position) return
      void gotoDefinitionAt.current(event.target.position)
    })
    const hoverProvider = monaco.languages.registerHoverProvider('*', {
      provideHover: async (model, position, token) => {
        if (instance.getModel() !== model || !latest.current.active) return null
        const wordInfo = model.getWordAtPosition(position)
        const word = wordInfo?.word?.trim()
        if (!word || word.length < 2) return null
        const currentPath = latest.current.path
        const cacheKey = `${currentPath}:${word}:${model.getVersionId()}`
        const cached = hoverCache.get(cacheKey)
        const toRange = (): monaco.IRange => ({
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: wordInfo!.startColumn,
          endColumn: wordInfo!.endColumn
        })
        if (cached !== undefined) {
          return cached ? { range: toRange(), contents: [{ value: cached }] } : null
        }
        const language = model.getLanguageId()
        const local = findLocalHoverInfo(model.getValue(), word, currentPath)
        if (local) {
          const markdown = formatHoverMarkdown(local, language)
          hoverCache.set(cacheKey, markdown)
          return { range: toRange(), contents: [{ value: markdown }] }
        }
        const currentSession = latest.current.sessionId
        const currentWorkspace = latest.current.workspacePath
        if (currentSession && currentWorkspace && !token.isCancellationRequested) {
          try {
            const searchParams = new URLSearchParams({ sessionId: currentSession, path: currentWorkspace, query: word, limit: '6' })
            const response = await requestOrThrow<{
              indexed: boolean
              items: Array<{ name: string; kind?: string; filePath: string; startLine: number; signature?: string | null }>
            }>({ method: 'GET', path: `/codegraph/search?${searchParams.toString()}` })
            if (token.isCancellationRequested) return null
            const exact = response.indexed ? response.items.find(item => item.name === word) : undefined
            if (exact) {
              const markdown = formatHoverMarkdown({
                symbol: exact.name,
                signature: exact.signature?.trim() || `${exact.kind ?? 'symbol'} ${exact.name}`,
                kind: exact.kind,
                fileName: paths.basename(exact.filePath),
                line: Math.max(1, exact.startLine)
              }, language)
              hoverCache.set(cacheKey, markdown)
              return { range: toRange(), contents: [{ value: markdown }] }
            }
          } catch { /* Keep hover silent when index is unavailable. */ }
        }
        hoverCache.set(cacheKey, null)
        return null
      }
    })
    const actions = [
      instance.addAction({
        id: 'aether.work.gotoDefinition', label: '跳转到定义',
        keybindings: [monaco.KeyCode.F12],
        run: target => { if (latest.current.active) void gotoDefinitionAt.current(target.getPosition()) }
      }),
      instance.addAction({
        id: 'aether.work.addSelectionToChat', label: '添加选区到对话',
        precondition: 'aetherWorkCanReference && editorHasSelection',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL],
        contextMenuGroupId: 'navigation', contextMenuOrder: 1,
        run: () => {
          if (!latest.current.active) return
          for (const reference of selectedReferences()) latest.current.onAddToConversation?.(reference)
        }
      }),
      instance.addAction({
        id: 'aether.work.addFileToChat', label: '添加到对话',
        precondition: 'aetherWorkCanReference', contextMenuGroupId: 'navigation', contextMenuOrder: 1.1,
        run: () => { if (latest.current.active) latest.current.onAddToConversation?.() }
      }),
      instance.addAction({
        id: 'aether.work.find', label: '查找', contextMenuGroupId: '9_cutcopypaste', contextMenuOrder: 4,
        run: target => target.getAction('actions.find')?.run()
      }),
      instance.addAction({
        id: 'aether.work.nextGitChange', label: '下一处 Git 变更',
        keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.F5],
        run: target => {
          const line = nextPreviewChangeLine(gitRangesRef.current, target.getPosition()?.lineNumber ?? 1, 'next')
          if (line === null) return
          target.setPosition({ lineNumber: line, column: 1 })
          target.revealLineInCenter(line)
        }
      }),
      instance.addAction({
        id: 'aether.work.previousGitChange', label: '上一处 Git 变更',
        keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.F5],
        run: target => {
          const line = nextPreviewChangeLine(gitRangesRef.current, target.getPosition()?.lineNumber ?? 1, 'previous')
          if (line === null) return
          target.setPosition({ lineNumber: line, column: 1 })
          target.revealLineInCenter(line)
        }
      }),
      instance.addAction({
        id: 'aether.work.saveFile', label: '保存文件',
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: () => { if (latest.current.active && latest.current.editable) void saveCurrentModel.current(false) }
      }),
      instance.addAction({
        id: 'aether.work.selectAll', label: '全选', contextMenuGroupId: '9_cutcopypaste', contextMenuOrder: 5,
        run: target => {
          const activeModel = target.getModel()
          if (!activeModel) return
          target.focus(); target.setSelection(activeModel.getFullModelRange())
        }
      })
    ]
    const unwatchTheme = watchTheme(() => {
      refreshEditorTheme()
      const ranges = gitRangesRef.current
      if (ranges.length > 0 && gitDecorationsRef.current) {
        gitDecorationsRef.current.set(buildGitChangeDecorations(ranges))
      }
    })
    const unwatchOptions = onEditorDisplayOptionsChanged(options => {
      const activeModel = instance.getModel()
      instance.updateOptions(previewEditorOptions(latest.current.content.length, activeModel?.getLineCount() ?? 1, options))
      activeModel?.updateOptions({ tabSize: options.tabSize })
    })
    const unregisterUnsaved = registerUnsavedPreviewHandler({
      getDirtyFiles: () => modelCache.dirtyEntries().map(entry => ({
        key: entry.key, path: entry.path, name: entry.name, conflict: entry.conflict
      })),
      saveAll: async () => {
        const save = latest.current.onSave
        if (!save) return { ok: false, error: '当前视图不支持保存' }
        for (const entry of modelCache.dirtyEntries()) {
          if (entry.conflict === 'modified') {
            return { ok: false, conflictPath: entry.path, conflictName: entry.name }
          }
          try {
            const nextContent = entry.model.getValue()
            await save(nextContent, entry.path)
            modelCache.markSaved(entry.key, nextContent)
          } catch (reason) {
            return { ok: false, error: reason instanceof Error ? reason.message : '保存失败' }
          }
        }
        diffCache.clear()
        setDirty(false)
        setConflict(null)
        setDiffRefreshVersion(version => version + 1)
        latest.current.onDirtyChange?.(false, 0)
        return { ok: true }
      },
      discardAll: () => {
        for (const entry of modelCache.dirtyEntries()) {
          entry.model.setValue(entry.savedContent)
          modelCache.markSaved(entry.key, entry.savedContent)
        }
        setDirty(false)
        setConflict(null)
        setSaveError('')
        latest.current.onDirtyChange?.(false, 0)
      }
    })
    return () => {
      unregisterUnsaved()
      actions.forEach(action => action.dispose())
      container.removeEventListener('keydown', menuKey, true); container.removeEventListener('pointerdown', menuPointer, true)
      menuOpening.dispose(); pluginMenuContext.current = null
      clearTimeout(selectionTimer)
      selection.dispose(); contentChanged.dispose(); mouseDown.dispose(); hoverProvider.dispose(); hoverCache.clear(); hoverCacheRef.current = null; enabled.reset(); unwatchTheme(); unwatchOptions()
      referenceEnabled.current = null; instanceRef.current = null
      activeModelKeyRef.current = ''
      // Detach active model before disposing cached models to avoid Monaco accessing disposed text models.
      instance.setModel(null)
      modelCache.disposeAll()
      diffCache.clear()
      modelCacheRef.current = null
      diffCacheRef.current = null
      instance.dispose()
    }
  }, [])

  useEffect(() => {
    const instance = instanceRef.current
    if (!instance || !active || !extensionAccess) return
    return registerExtensionTarget('editor', extensionContext, (action, args) => {
      const model = instance.getModel(), selection = instance.getSelection()
      if (!model) throw new Error('编辑器已关闭。')
      if (action === 'get' || action === 'editor.get') return { path, content: model.getValue(), selectionText: selection ? model.getValueInRange(selection) : '', range: selection, readOnly: true }
      if (action === 'replaceSelection' || action === 'editor.replaceSelection') throw new Error('当前是只读文件预览，不能替换选区；请使用工作区文件接口修改文件。')
      if (action !== 'reveal' && action !== 'editor.reveal') throw new Error('编辑器不支持此操作。')
      const line = Number(args.line ?? args.startLineNumber), column = Number(args.column ?? args.startColumn ?? 1)
      if (!Number.isFinite(line) || line < 1 || !Number.isFinite(column) || column < 1) throw new Error('请提供有效的行号和列号。')
      const position = model.validatePosition({ lineNumber: Math.floor(line), column: Math.floor(column) })
      instance.setPosition(position); instance.revealPositionInCenter(position); instance.focus()
      return { revealed: true, ...position }
    })
  }, [active, extensionContext, path, extensionAccess])
  useEffect(() => {
    const instance = instanceRef.current
    if (!instance || !active) return
    return registerWorkspaceEditorMenuTarget({
      isActive: () => latest.current.active,
      hasAction: action => Boolean(instance.getAction(action)),
      runAction: async action => {
        if (!latest.current.active) return
        instance.focus()
        await instance.getAction(action)?.run()
      },
      zoom: direction => {
        if (!latest.current.active) return
        if (direction === 0) instance.trigger('menu', 'editor.action.fontZoomReset', null)
        else instance.trigger('menu', direction > 0 ? 'editor.action.fontZoomIn' : 'editor.action.fontZoomOut', null)
      },
      focus: () => { if (latest.current.active) instance.focus() }
    })
  }, [active])
  const menuSignature = JSON.stringify(pluginMenu.map(item => [item.id, item.label, item.disabled]))
  useEffect(() => {
    const instance = instanceRef.current
    if (!instance || !active) return
    const registered = extensionLive.current.menu.filter(item => !item.disabled).map((item, index) => instance.addAction({
      id: `aether.plugin.${item.id}`, label: item.label, contextMenuGroupId: '8_plugins', contextMenuOrder: index,
      run: () => {
        const current = extensionLive.current, selected = instance.getSelection(), model = instance.getModel()
        const captured = pluginMenuContext.current
        pluginMenuContext.current = null
        if (!latest.current.active) return
        const action = current.menu.find(value => value.id === item.id && !value.disabled)
        const context = captured && captured.targetId === current.context.targetId && captured.sessionId === current.context.sessionId && captured.filePath === current.context.filePath
          ? captured : { ...current.context, selectionText: model && selected ? model.getValueInRange(selected).slice(0, 8000) : '' }
        action?.onSelectWithContext?.(context)
      }
    }))
    return () => registered.forEach(item => item.dispose())
  }, [active, menuSignature])
  useEffect(() => {
    instanceRef.current?.updateOptions({ readOnly: !editable, domReadOnly: !editable })
  }, [editable])
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!modelCacheRef.current?.hasDirty()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])
  useEffect(() => {
    const instance = instanceRef.current, modelCache = modelCacheRef.current
    if (!instance || !modelCache) return
    const nextKey = previewModelCacheKey(sessionId, workspacePath, path)
    const previousKey = activeModelKeyRef.current
    const language = previewLanguage(name, content)
    if (previousKey && previousKey !== nextKey) {
      modelCache.saveViewState(previousKey, instance.saveViewState())
    }
    let entry = modelCache.get(nextKey)
    let modelChanged = false
    if (!entry) {
      const nextModel = monaco.editor.createModel(content, language,
        monaco.Uri.from({ scheme: 'aether-work-preview', authority: crypto.randomUUID(), path: `/${name}` }))
      nextModel.updateOptions({ tabSize: getEditorDisplayOptions().tabSize })
      entry = modelCache.put({ key: nextKey, path, name, model: nextModel, content, savedContent: content, language, viewState: null }, nextKey)
      modelChanged = true
    } else {
      if (entry.savedContent !== content) {
        if (!entry.dirty) {
          entry.model.setValue(content)
          modelCache.updateContent(nextKey, content, language, nextKey)
          modelCache.markSaved(nextKey, content)
          latest.current.onSelectionChange?.([])
        } else if (entry.model.getValue() === content) {
          modelCache.markSaved(nextKey, content)
        } else {
          // Never overwrite unsaved user edits when an external writer (such as the AI agent) updates disk.
          modelCache.markConflict(nextKey, 'modified', content)
        }
      }
      if (entry.model.getLanguageId() !== language) {
        monaco.editor.setModelLanguage(entry.model, language)
        entry.language = language
      }
      entry.model.updateOptions({ tabSize: getEditorDisplayOptions().tabSize })
    }
    if (instance.getModel() !== entry.model) {
      instance.setModel(entry.model)
      modelChanged = true
      latest.current.onSelectionChange?.([])
    }
    activeModelKeyRef.current = nextKey
    modelCache.releaseEphemeral(nextKey)
    setDirty(entry.dirty)
    setConflict(entry.conflict)
    setSaveError('')
    setDefinitions(null)
    latest.current.onDirtyChange?.(entry.dirty, modelCache.dirtyEntries().length)
    instance.updateOptions(previewEditorOptions(content.length, entry.model.getLineCount()))
    if (modelChanged && !latest.current.reveal && entry.viewState) {
      instance.restoreViewState(entry.viewState)
    }
  }, [sessionId, workspacePath, path, content, name])
  useEffect(() => {
    const instance = instanceRef.current, model = instance?.getModel()
    gitRangesRef.current = []
    setGitChangeCount(0)
    if (!instance || !model || !active || !showGitChanges || !sessionId || !workspacePath ||
        content.length > 512 * 1024 || !paths.contains(workspacePath, path)) return
    let current = true
    const collection = instance.createDecorationsCollection()
    gitDecorationsRef.current = collection
    void (async () => {
      const contentHash = await sha256Text(content)
      if (!current) return
      const diffCache = diffCacheRef.current
      const cacheKey = contentHash ? previewDiffCacheKey(sessionId, workspacePath, path, contentHash) : null
      const cached = cacheKey ? diffCache?.get(cacheKey) : undefined
      if (cached) {
        gitRangesRef.current = [...cached]
        setGitChangeCount(cached.length)
        collection.set(buildGitChangeDecorations(cached))
        return
      }
      const target = await captureSessionGitTarget(sessionId, workspacePath)
      if (!current || !paths.contains(target.root, path)) return
      const result = await createGitClient(target).gitDiff(paths.relative(target.root, path), false, 'head', false)
      const diff = result.diff
      // Preview reads can be cached, so never paint line numbers from another revision.
      if (!current || !result.success || !diff || diff.binary || !matchesDiffContent(diff, content, contentHash)) return
      const ranges = previewChangeRanges(diff.hunks, model.getLineCount())
      if (cacheKey) diffCache?.set(cacheKey, ranges)
      gitRangesRef.current = ranges
      setGitChangeCount(ranges.length)
      collection.set(buildGitChangeDecorations(ranges))
    })().catch(() => { /* No repo or no readable Git diff: keep the source preview usable. */ })
    return () => {
      current = false
      gitRangesRef.current = []
      setGitChangeCount(0)
      if (gitDecorationsRef.current === collection) gitDecorationsRef.current = null
      collection.clear()
    }
  }, [active, showGitChanges, sessionId, workspacePath, path, content, diffRefreshVersion])
  useEffect(() => {
    const instance = instanceRef.current, model = instance?.getModel()
    if (!instance || !model || !active) return
    const ranges: editor.IModelDeltaDecoration[] = []
    for (const decoration of decorations) {
      if (!decoration.pattern || decoration.pattern.length > 2000) continue
      for (const match of model.findMatches(decoration.pattern, false, false, false, null, false, 100)) {
        ranges.push({ range: match.range, options: { inlineClassName: `work-code-plugin-mark work-code-plugin-mark--${decoration.severity === 'error' ? 'error' : decoration.severity === 'warning' ? 'warning' : 'info'}`,
          hoverMessage: { value: (decoration.tooltip ?? decoration.text).replace(/[\\`*_{}[\]()#+.!<>]/g, '\\$&'), isTrusted: false, supportHtml: false } } })
      }
    }
    const collection = instance.createDecorationsCollection(ranges)
    return () => collection.clear()
  }, [active, content, decorations])

  useEffect(() => {
    referenceEnabled.current?.set(Boolean(active && onAddToConversation))
    if (active) instanceRef.current?.layout()
  }, [active, onAddToConversation])
  useEffect(() => {
    const instance = instanceRef.current, model = instance?.getModel()
    if (!active || !instance || !model || !reveal || !Number.isFinite(reveal.line)) return
    const start = model.validatePosition({ lineNumber: Math.max(1, Math.floor(reveal.line)), column: Math.max(1, Math.floor(reveal.column ?? 1)) })
    const end = model.getPositionAt(model.getOffsetAt(start) + Math.max(0, Math.floor(reveal.length ?? 0)))
    const range = new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column)
    instance.setSelection(range)
    instance.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate)
  }, [active, content, reveal?.revision])
  const jumpToGitChange = (direction: 'next' | 'previous'): void => {
    const instance = instanceRef.current
    if (!instance) return
    const line = nextPreviewChangeLine(gitRangesRef.current, instance.getPosition()?.lineNumber ?? 1, direction)
    if (line === null) return
    instance.setPosition({ lineNumber: line, column: 1 })
    instance.revealLineInCenter(line)
    instance.focus()
  }
  const acceptDiskVersion = (): void => {
    const instance = instanceRef.current, modelCache = modelCacheRef.current
    const key = activeModelKeyRef.current, entry = key ? modelCache?.get(key) : undefined
    if (!instance || !modelCache || !entry || entry.diskContent === null) return
    entry.model.setValue(entry.diskContent)
    modelCache.markSaved(key, entry.diskContent)
    setDirty(false)
    setConflict(null)
    setSaveError('')
    latest.current.onDirtyChange?.(false, modelCache.dirtyEntries().length)
  }
  const headerTargets = useContext(PreviewHeaderTargets)
  const toolbarContent = active && (dirty || gitChangeCount > 0 || pluginToolbar.length > 0) ? <>
    {editable && dirty ? <button type="button" className="btn btn--ghost" disabled={saving} title="保存 (Ctrl+S)" onClick={() => void saveCurrentModel.current(false)}>
      <span className="work-code-preview__dirty-dot" aria-hidden="true" />{saving ? '保存中…' : '保存'}
    </button> : null}
    {gitChangeCount > 0 ? <div className="work-code-preview__change-nav" role="group" aria-label="Git 变更导航">
      <button type="button" className="btn btn--icon btn--ghost" aria-label="上一处变更" aria-keyshortcuts="Shift+Alt+F5" title="上一处变更 (Shift+Alt+F5)" onClick={() => jumpToGitChange('previous')}>
        <Icon name="chevron-up" size={15} />
      </button>
      <button type="button" className="btn btn--icon btn--ghost" aria-label="下一处变更" aria-keyshortcuts="Alt+F5" title="下一处变更 (Alt+F5)" onClick={() => jumpToGitChange('next')}>
        <Icon name="chevron-down" size={15} />
      </button>
    </div> : null}
    {pluginToolbar.map(item => <button key={item.id} type="button" className="btn btn--icon btn--ghost" aria-label={item.label} title={item.label} disabled={item.disabled} onClick={item.onSelect}><Icon name={extensionIcon(item.icon ?? 'puzzle')} size={15} /></button>)}
  </> : null

  return <div className="work-code-preview" role="region" aria-label={`${name} 代码预览`}>
    {active && conflict ? <div className="work-code-preview__conflict" role="alert">
      <span>{conflict === 'deleted' ? '原文件已被外部删除，当前保留你的未保存内容。' : '文件已被外部（如 AI）修改，未覆盖你的更改。'}</span>
      <div className="work-code-preview__conflict-actions">
        {conflict === 'modified' ? <button type="button" className="btn btn--ghost" onClick={acceptDiskVersion}>采用磁盘版本</button> : null}
        <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => void saveCurrentModel.current(true)}>保留我的并保存</button>
      </div>
    </div> : null}
    {active && saveError ? <div className="work-code-preview__conflict" role="alert">
      <span>保存失败：{saveError}</span>
      <button type="button" className="btn btn--ghost" onClick={() => setSaveError('')}>关闭</button>
    </div> : null}
    {active && definitions ? <div className="work-code-preview__definitions" role="region" aria-label={`${definitions.symbol} 定义候选`}>
      <div className="work-code-preview__definitions-head">
        <span>「{definitions.symbol}」找到 {definitions.items.length} 处定义</span>
        <button type="button" className="btn btn--ghost" onClick={() => setDefinitions(null)}>关闭</button>
      </div>
      <ul className="work-code-preview__definitions-list">
        {definitions.items.map(item => <li key={`${item.path}:${item.line}`}>
          <button type="button" className="work-code-preview__definitions-item" onClick={() => void openDefinitionCandidate.current(item)}>
            <span>{item.name}</span>
            <span className="work-code-preview__definitions-loc">:{item.line}</span>
            {item.preview ? <span className="work-code-preview__definitions-preview">{item.preview}</span> : null}
          </button>
        </li>)}
      </ul>
    </div> : null}
    {toolbarContent ? (headerTargets
      ? (headerTargets.toolbar ? createPortal(<div className="work-code-preview__header-toolbar" role="toolbar" aria-label="编辑器操作">{toolbarContent}</div>, headerTargets.toolbar) : null)
      : <div className="work-code-preview__plugin-toolbar" role="toolbar" aria-label="编辑器操作">{toolbarContent}</div>) : null}
    <div ref={containerRef} className="work-code-preview__editor" />
    {active && decorations.length ? <div className="work-code-preview__plugin-status" aria-label="编辑器插件提示">{decorations.map(item => <span key={item.id} title={item.tooltip} data-severity={item.severity}>{item.text}</span>)}</div> : null}
  </div>
}
