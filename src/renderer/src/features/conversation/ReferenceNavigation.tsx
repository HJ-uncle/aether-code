import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { getEngineSource } from '@renderer/core/engine/source'
import { TextPreview } from '@renderer/core/editor/TextPreview'
import { mimeFor } from '@renderer/core/editor/preview'
import { paths } from '@renderer/core/workspace/fs-client'
import { DocumentMenuProvider } from '@renderer/core/editor/useDocumentContextMenu'
import { Dialog } from '@renderer/ui/Dialog'
import { requestOrThrow } from '@renderer/core/engine/client'
import { BUILTIN_AGENTS, parseBuiltinAgentReference } from '@shared/builtin-agents'
import { isManagedAttachmentPath } from '@shared/attachments'
import type { AgentReferenceIdentity } from './shared/agent-references'
import { isResourceSource, type Mention } from './shared/mention-context'
import type { ChatFileContext } from './shared/chat-link'
import { FileGlyph } from '../explorer/FileGlyph'
import { DirectoryReferencePreview } from './shared/DirectoryReferencePreview'
import { SessionSourceImageDialog, SourcePreview } from '../workspace/SourcePreview'
import { sessionChangePathKey } from '../artifacts/file-changes'
import type { useSessionController } from '../sessions/runtime'

interface SourceSelection {
  sessionId: string
  source: ChatAttachment
  revision: number
}
interface ReferenceNavigation {
  openMention: (mention: Mention, context?: ChatFileContext, receipt?: ChatAttachment) => void
  openSources: () => void
  sourceSelection: SourceSelection | null
}
const NavigationContext = createContext<ReferenceNavigation | null>(null)
export const useSessionReferenceNavigation = (): ReferenceNavigation | null => useContext(NavigationContext)

/** Keep original snapshots and session-owned files distinct from live workspace files. */
export function SessionReferenceProvider({ controller, onSources, onWorkspaceFile, onArtifact, onBrowser, onAgent, onConversation, children }: {
  controller: ReturnType<typeof useSessionController>
  onSources: () => void
  onWorkspaceFile: (path: string) => void
  onArtifact: (id: string) => void
  onBrowser: (tabId: string) => void
  onAgent: () => void
  onConversation: (url: string) => void
  children: ReactNode
}): JSX.Element {
  const scope = JSON.stringify([getEngineSource(), controller.activeTask?.id ?? null, controller.securitySessionId, controller.workspacePath])
  const dialogRevision = useRef(0)
  const [library, setLibrary] = useState<{ scope: string; revision: number } | null>(null)
  const [selection, setSelection] = useState<{ scope: string; value: SourceSelection } | null>(null)
  const [preview, setPreview] = useState<{ scope: string; revision: number; mention: Mention; source: ChatAttachment; root: string | null;
    readSessionId?: string; editable: boolean; images: ChatAttachment[] } | null>(null)
  // Keep navigation callbacks stable across streaming controller updates so
  // every message row consuming ReferenceNavigation does not re-render on deltas.
  const liveRef = useRef({ controller, onSources, onWorkspaceFile, onArtifact, onBrowser, onConversation })
  liveRef.current = { controller, onSources, onWorkspaceFile, onArtifact, onBrowser, onConversation }
  const openMention = useCallback((mention: Mention, context?: ChatFileContext, receipt?: ChatAttachment): void => {
    const {
      controller: currentController,
      onSources: handleSources,
      onWorkspaceFile: handleWorkspaceFile,
      onArtifact: handleArtifact,
      onBrowser: handleBrowser,
      onConversation: handleConversation
    } = liveRef.current
    if (mention.source === 'toolkit' || isResourceSource(mention.source)) return
    if (mention.source === 'conversation') { handleConversation(mention.path ?? ''); return }
    const sessionId = context?.sessionId ?? currentController.securitySessionId ?? undefined
    const root = context ? context.workspaceRoot ?? null : currentController.workspacePath ?? null
    const currentTask = Boolean(currentController.activeTask && sessionId === currentController.activeTask.id)
    const path = mention.path ?? ''
    const samePath = (file: { path: string }): boolean => sessionChangePathKey(file.path, root) === sessionChangePathKey(path, root)
    const knownSource = sessionId === currentController.securitySessionId ? [...currentController.sources, ...currentController.attachments].find(samePath) : undefined
    const source: ChatAttachment = receipt ?? knownSource ?? { path, name: paths.basename(path) || mention.displayText, type: mimeFor(path) ?? 'text/plain', size: 0 }
    const sessionImage = mention.origin === 'attachment' && source.type.startsWith('image/') && isManagedAttachmentPath(source.path)
    const showOriginal = (): void => setPreview({ scope, revision: ++dialogRevision.current, mention, source, root,
      readSessionId: !currentController.remote && root && !context && !sessionImage ? undefined : sessionId,
      editable: !context && currentController.attachments.some(samePath),
      images: !context && knownSource ? currentController.attachments.filter(file => file.type.startsWith('image/')) : [source] })

    // A snapshot must continue to show what was sent even after its original tab changes.
    if (mention.content !== undefined) { showOriginal(); return }
    if (mention.source === 'agent') { showOriginal(); return }
    if (mention.source === 'browser') { handleBrowser(path); return }
    if (mention.source === 'dir' || source.type.startsWith('image/')) { showOriginal(); return }
    if (currentTask && knownSource && (!mention.origin || mention.origin === 'attachment')) {
      setSelection(previous => ({ scope, value: { sessionId: sessionId!, source, revision: (previous?.value.revision ?? 0) + 1 } }))
      handleSources()
      return
    }
    if (mention.origin === 'attachment') { showOriginal(); return }
    if (currentTask && path) {
      const artifact = mention.origin === 'artifact' ? currentController.artifacts.find(samePath) : undefined
      if (artifact) handleArtifact(artifact.id)
      else handleWorkspaceFile(path)
      return
    }
    // Home drafts and child transcripts have their own file ownership; do not open the parent's workspace.
    showOriginal()
  }, [scope])
  const openSources = useCallback((): void => {
    const { controller: currentController, onSources: handleSources } = liveRef.current
    if (currentController.activeTask) handleSources()
    else setLibrary({ scope, revision: ++dialogRevision.current })
  }, [scope])
  const activeSelection = selection?.scope === scope ? selection.value : null
  const value = useMemo(() => ({ openMention, openSources, sourceSelection: activeSelection }), [openMention, openSources, activeSelection])
  const visiblePreview = preview?.scope === scope ? preview : null
  const imagePreview = visiblePreview?.mention.content === undefined && visiblePreview?.mention.source !== 'dir' && visiblePreview?.source.type.startsWith('image/') ? visiblePreview : null
  return <NavigationContext.Provider value={value}>
    {children}
    {library?.scope === scope ? <Dialog key={library.revision} title="任务附件" width={640} onClose={() => setLibrary(current => current === library ? null : current)}>
      <div className="work-reference-library">
        {controller.sources.map(file => <div key={file.path} className="work-reference-library__row">
          <button type="button" className="work-quiet-button" onClick={() => openMention({ source: 'file', origin: 'attachment', path: file.path, displayText: file.name }, undefined, file)}><FileGlyph name={file.name} size={16} />{file.name}</button>
          <button type="button" className="work-quiet-button" onClick={() => { controller.addSourceReference(file); setLibrary(null) }}>添加到对话</button>
          <button type="button" className="work-quiet-button" aria-label={`移除附件 ${file.name}`} onClick={() => controller.removeSource(file.path)}>移除</button>
        </div>)}
        {!controller.sources.length ? <p>还没有添加附件</p> : null}
      </div>
    </Dialog> : null}
    {imagePreview ? <SessionSourceImageDialog key={imagePreview.revision} source={imagePreview.source} root={imagePreview.root}
      sessionId={imagePreview.readSessionId} images={imagePreview.images}
      onNavigate={source => setPreview(current => current === imagePreview ? { ...current, source } : current)}
      onApply={imagePreview.editable ? file => controller.addImage(file, imagePreview.source.path) : undefined}
      onClose={() => setPreview(current => current === imagePreview ? null : current)} />
      : visiblePreview ? <Dialog key={visiblePreview.revision} title={visiblePreview.mention.displayText}
      width={860} className="work-reference-preview" onClose={() => setPreview(current => current === visiblePreview ? null : current)}
      footer={visiblePreview.mention.source === 'browser' ? <button type="button" className="work-quiet-button" onClick={() => { onBrowser(visiblePreview.mention.path ?? ''); setPreview(null) }}>打开浏览器</button>
        : visiblePreview.mention.source === 'agent' ? <button type="button" className="work-quiet-button" onClick={() => { onAgent(); setPreview(null) }}>管理 Agent</button> : undefined}>
      <div className="work-reference-preview__body">
        {visiblePreview.mention.content !== undefined
          ? visiblePreview.mention.source === 'file' || visiblePreview.mention.source === 'code'
            ? <DocumentMenuProvider value={{ identity: JSON.stringify([visiblePreview.scope, visiblePreview.revision]),
              path: visiblePreview.mention.path, root: visiblePreview.root }}>
              <TextPreview content={visiblePreview.mention.content} name={visiblePreview.mention.displayText} />
            </DocumentMenuProvider>
            : <TextPreview content={visiblePreview.mention.content} name={visiblePreview.mention.displayText} />
          : visiblePreview.mention.source === 'agent' ? <AgentReferencePreview id={visiblePreview.mention.path ?? ''} />
          : visiblePreview.mention.source === 'dir' ? <DirectoryReferencePreview path={visiblePreview.mention.path ?? ''}
            root={visiblePreview.root} sessionId={visiblePreview.readSessionId}
            onOpenFile={entry => setPreview(current => current === visiblePreview ? { ...current, revision: ++dialogRevision.current,
              mention: { source: 'file', origin: 'workspace', path: entry.path, displayText: entry.name },
              source: { path: entry.path, name: entry.name, type: mimeFor(entry.name) ?? 'text/plain', size: entry.size }, editable: false, images: [] } : current)} />
          : <SourcePreview source={visiblePreview.source} root={visiblePreview.root} sessionId={visiblePreview.readSessionId} />}
      </div>
    </Dialog> : null}
  </NavigationContext.Provider>
}

export function AgentReferencePreview({ id }: { id: string }): JSX.Element {
  const builtin = BUILTIN_AGENTS.find(item => item.role === parseBuiltinAgentReference(id)?.builtinRole)
  const [agent, setAgent] = useState<AgentReferenceIdentity | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (builtin) return
    let current = true
    const source = getEngineSource()
    setAgent(null); setError('')
    void requestOrThrow<AgentReferenceIdentity[] | { list?: AgentReferenceIdentity[] }>({ method: 'GET', path: '/agents' }).then(result => {
      if (!current || source !== getEngineSource()) return
      const match = (Array.isArray(result) ? result : result.list ?? []).find(item => item.id === id)
      if (match) setAgent(match)
      else setError('此 Agent 已不存在，历史引用仍保留。')
    }).catch(reason => { if (current && source === getEngineSource()) setError(reason instanceof Error ? reason.message : '无法读取 Agent') })
    return () => { current = false }
  }, [id, builtin])
  if (error) return <p role="alert">{error}</p>
  if (builtin) return <p>{builtin.description}</p>
  if (!agent) return <p role="status">正在读取 Agent…</p>
  return <div className="work-reference-agent"><p>{agent.description || agent.name}</p>
    {agent.model ? <p>模型：{agent.model}</p> : null}
    {agent.systemPrompt ? <TextPreview content={agent.systemPrompt} name="Agent 指令.txt" /> : null}
  </div>
}
