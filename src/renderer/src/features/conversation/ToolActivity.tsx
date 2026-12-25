import { memo, useEffect, useMemo, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { getMessageBody } from '@renderer/core/engine/client'
import { normalizeTool } from '@renderer/core/engine/chat-history'
import type { EngineFileChange } from '@shared/ipc'
import type { ToolActivity as ToolActivityRecord } from '@renderer/core/engine/useChat'
import { toolDenial } from '@renderer/core/engine/tool-feedback'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import type { ChatFileContext } from './shared/chat-link'
import { CompactToolRow } from './shared/CompactToolRow'
import { CommandJobCard } from './shared/CommandJobCard'
import { SessionSubagentCompactContext, SubagentCard } from '../collaboration/SubagentCard'
import { readActivityFiles, readActivityPreview } from './activity-presentation'
import { sessionActivityState } from './inline-activity-state'
import { sessionToolTarget } from './message-timeline'
import { sessionToolChanges, sessionToolHasImages, sessionToolKind } from './tool-presentation'
import { FileChangeRow } from '../artifacts/FileChangeRow'
import { Icon } from '@renderer/ui/icons'
import { isCommandTool } from '@shared/command-receipt'
import { presentDirectoryListing } from './tool-feedback'
import './inline-activity.css'

interface ToolActivityProps {
  tool: ToolActivityRecord
  fileContext: ChatFileContext
  onOpenChange?: (change: EngineFileChange) => void
  revealRevision?: number
  turnRunning?: boolean
  active?: boolean
  readOnly?: boolean
  recovered?: boolean
}

export const COMMAND_FILE_CHANGES_COLLAPSE_THRESHOLD = 3

/** Recorded file changes already landed on disk; parent command/batch failures must not mark them failed. */
export function recordedFileChangeState(state: ToolActivityRecord['state']): ToolActivityRecord['state'] {
  return state === 'running' || state === 'waiting' ? state : 'done'
}

function CommandFileChanges({ changes, state, onOpenChange }: {
  changes: EngineFileChange[]
  state: ToolActivityRecord['state']
  onOpenChange?: (change: EngineFileChange) => void
}): JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  if (!changes.length) return null
  const collapsible = changes.length > COMMAND_FILE_CHANGES_COLLAPSE_THRESHOLD
  return <div className="work-command-changes">
    {collapsible ? <button type="button" className="work-command-changes__toggle"
      aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
      <span>命令附带 {changes.length} 个文件变更</span>
    </button> : null}
    {!collapsible || expanded ? changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />) : null}
  </div>
}

/** Timeline and inspector use the same cards, including their task-scoped actions. */
export const ToolActivity = memo(function ToolActivity(props: ToolActivityProps): JSX.Element {
  return props.tool.deferredBody ? <DeferredActivity {...props} /> : <Activity {...props} />
})

function DeferredActivity(props: ToolActivityProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource, getEngineSource)
  const body = props.tool.deferredBody!
  const key = JSON.stringify([source, props.fileContext.sessionId, body.sessionId, body.messageId, props.tool.id])
  return <DeferredReceipt key={key} {...props} />
}

function DeferredReceipt(props: ToolActivityProps): JSX.Element {
  const [result, setResult] = useState<string>()
  const tool = useMemo(() => result === undefined ? props.tool : { ...props.tool, result }, [props.tool, result])
  // Only the open disclosure mounts the reader. Keep successful reads local to this receipt.
  return <Activity {...props} tool={tool} deferredStatus={result === undefined
    ? <BodyReader {...props} onLoaded={setResult} /> : undefined} />
}

function BodyReader({ tool, fileContext, active = true, onLoaded }: ToolActivityProps & { onLoaded: (result: string) => void }): JSX.Element {
  const { sessionId, messageId } = tool.deferredBody!
  const [failed, setFailed] = useState(false)
  const belongs = sessionId === fileContext.sessionId
  useEffect(() => {
    if (!active || failed || !belongs) return
    let current = true
    const source = getEngineSource()
    void getMessageBody(sessionId, messageId).then(row => {
      if (!current || source !== getEngineSource()) return
      if (row.toolCallId !== tool.id) {
        throw new Error('工具输出与当前记录不匹配')
      }
      onLoaded(normalizeTool(row).result ?? '')
    }).catch(() => { if (current && source === getEngineSource()) setFailed(true) })
    return () => { current = false }
  }, [active, belongs, failed, sessionId, messageId, tool.id, onLoaded])
  if (!belongs) return <span role="alert">工具输出不属于当前会话。</span>
  return failed ? <div className="work-tool-outcome__summary" role="alert">工具输出加载失败。
    <button type="button" onClick={() => setFailed(false)}>重试</button>
  </div> : <span role="status">正在加载工具输出…</span>
}

function Activity({ tool, fileContext, onOpenChange, revealRevision, turnRunning, active = true, readOnly = false, recovered = false, deferredStatus }: ToolActivityProps & { deferredStatus?: ReactNode }): JSX.Element {
  const displayListing = useMemo(() => presentDirectoryListing(tool, fileContext), [tool, fileContext])
  const kind = sessionToolKind(displayListing)
  const outputOnly = displayListing.metadata?.archiveOutputOnly === true
  const imagePreview = kind === 'visual' || kind === 'file-change' && sessionToolHasImages(displayListing)
  // A completed turn starts closed even if its live preview was manually
  // opened. Separate memory also handles completion while this row is unmounted.
  const previewScope = tool.deferredBody ? `:body:${tool.deferredBody.messageId}` : imagePreview && turnRunning !== undefined ? `:preview:${turnRunning ? 'running' : 'settled'}` : ''
  const state = sessionActivityState(displayListing)
  const fileChangeState = recordedFileChangeState(state)
  const changes = useMemo(() => sessionToolChanges(displayListing, fileContext.sessionId, fileContext.receiptParentSessionId),
    [displayListing.change, displayListing.changes, fileContext.sessionId, fileContext.receiptParentSessionId])
  // The version envelope is useful for diagnostics, but the receipt's readable
  // file content is what belongs in the inline preview. The source stays intact.
  const readPreview = useMemo(() => readActivityPreview(displayListing), [displayListing])
  const readFiles = useMemo(() => outputOnly ? undefined : readActivityFiles(displayListing), [displayListing, outputOnly])
  const displayTool = useMemo(() => readPreview ? { ...displayListing, result: readPreview.content || '文件内容为空' } : displayListing, [displayListing, readPreview])
  // An image invocation produces a file as a side effect. Its receipt remains the same action
  // after completion, with the recorded file accessible inside its disclosure.
  const imageOutput = (displayListing.name === 'generate_image' || displayListing.name === 'generate_video' || displayListing.name === 'generate_audio' || displayListing.name === 'generate_music') && changes.length > 0
  const imageFiles = imageOutput ? changes.map(change => <FileChangeRow key={change.id} change={change} state={fileChangeState} onOpenChange={onOpenChange} />) : undefined
  const toolMemoryKey = `work-tool:${getEngineSource()}:${fileContext.sessionId}:${tool.id}${previewScope}`
  const details = <CompactToolRow tool={displayTool} deferredStatus={deferredStatus} state={state} summary={outputOnly ? '调用记录未载入' : sessionToolTarget(displayListing, fileContext.workspaceRoot)}
    summaryDetail={outputOnly ? '调用记录未载入' : sessionToolTarget(displayListing, undefined, true)}
    memoryKey={toolMemoryKey} fileContext={fileContext}
    readRange={readPreview?.range} readFiles={readFiles} recovered={recovered} detailFooter={imageFiles}
    revealRevision={revealRevision} active={active} />
  return <div className="work-tool-activity" data-tool-kind={kind} data-work-tool-id={tool.id}>
    {imageOutput ? details : outputOnly ? <>
      {changes.map(change => <FileChangeRow key={change.id} change={change} state={fileChangeState} onOpenChange={onOpenChange} />)}
      {details}
    </> : isCommandTool(displayListing.name) && !displayListing.commandJob ? <>
      {details}
      <CommandFileChanges changes={changes} state={fileChangeState} onOpenChange={onOpenChange} />
    </> : kind === 'subagent' && !toolDenial(displayListing) ? <SessionSubagentCompactContext.Provider value><SubagentCard tool={displayListing} fileContext={fileContext} active={active} /></SessionSubagentCompactContext.Provider>
      : kind === 'command' && displayListing.commandJob && !displayListing.commandJob.background ? <><CommandJobCard job={displayListing.commandJob} sessionId={fileContext.sessionId} active={active} readOnly={readOnly} guardianReview={displayListing.guardianReview} memoryKey={toolMemoryKey} liveOutput={displayListing.liveOutput} liveOutputTruncated={displayListing.liveOutputTruncated} liveOutputDroppedBytes={displayListing.liveOutputDroppedBytes} /><CommandFileChanges changes={changes} state={fileChangeState} onOpenChange={onOpenChange} /></>
        : kind === 'command' && displayListing.commandJob ? <div className="work-tool-activity__service-row" data-service-job-id={displayListing.commandJob.jobId}>{details}</div>
        : kind === 'file-change' && changes.length ? <div data-tool-id={tool.id}>
          {changes.map(change => <FileChangeRow key={change.id} change={change} state={fileChangeState} onOpenChange={onOpenChange} />)}
          {tool.deferredBody || readOnly || imagePreview || displayListing.error || state === 'error' || state === 'interrupted' ? details : null}
        </div>
          : details}
  </div>
}
