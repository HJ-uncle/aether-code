import { memo, useMemo, type JSX } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { ToolActivity as ToolActivityRecord } from '@renderer/core/engine/useChat'
import { toolDenial } from '@renderer/core/engine/tool-feedback'
import { getEngineSource } from '@renderer/core/engine/source'
import type { ChatFileContext } from './shared/chat-link'
import { CompactToolRow } from './shared/CompactToolRow'
import { CommandJobCard } from './shared/CommandJobCard'
import { SubagentCard } from '../collaboration/SubagentCard'
import { readActivityFiles, readActivityPreview } from './activity-presentation'
import { sessionActivityState } from './inline-activity-state'
import { sessionToolTarget } from './message-timeline'
import { sessionToolChanges, sessionToolHasImages, sessionToolKind } from './tool-presentation'
import { FileChangeRow } from '../artifacts/FileChangeRow'
import { isCommandTool } from '@shared/command-receipt'
import { presentDirectoryListing } from './tool-feedback'
import './inline-activity.css'

/** Timeline and inspector use the same cards, including their task-scoped actions. */
export const ToolActivity = memo(function ToolActivity({ tool, fileContext, onOpenFile, onOpenChange, revealRevision, turnRunning, active = true, readOnly = false }: {
  tool: ToolActivityRecord
  fileContext: ChatFileContext
  onOpenFile?: (path: string) => void
  onOpenChange?: (change: EngineFileChange) => void
  revealRevision?: number
  turnRunning?: boolean
  active?: boolean
  readOnly?: boolean
}): JSX.Element {
  const displayListing = useMemo(() => presentDirectoryListing(tool, fileContext), [tool, fileContext])
  const kind = sessionToolKind(displayListing)
  const outputOnly = displayListing.metadata?.archiveOutputOnly === true
  const imagePreview = kind === 'visual' || kind === 'file-change' && sessionToolHasImages(displayListing)
  // A completed turn starts closed even if its live preview was manually
  // opened. Separate memory also handles completion while this row is unmounted.
  const previewScope = imagePreview && turnRunning !== undefined ? `:preview:${turnRunning ? 'running' : 'settled'}` : ''
  const state = sessionActivityState(displayListing)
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
  const imageFiles = imageOutput ? changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />) : undefined
  const details = <CompactToolRow tool={displayTool} state={state} summary={outputOnly ? '调用记录未载入' : sessionToolTarget(displayListing, fileContext.workspaceRoot)}
    summaryDetail={outputOnly ? '调用记录未载入' : sessionToolTarget(displayListing, undefined, true)}
    memoryKey={`work-tool:${getEngineSource()}:${fileContext.sessionId}:${tool.id}${previewScope}`} fileContext={fileContext} onOpenFile={onOpenFile}
    structuredResult={tool.name !== 'read_file'} readRange={readPreview?.range} readFiles={readFiles} quiet
    defaultOpen={false} detailFooter={imageFiles}
    revealRevision={revealRevision} active={active} />
  return <div className="work-tool-activity" data-tool-kind={kind} data-work-tool-id={tool.id}>
    {imageOutput ? details : outputOnly ? <>
      {changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />)}
      {details}
    </> : isCommandTool(displayListing.name) && !displayListing.commandJob ? <>
      {details}
      {changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />)}
    </> : kind === 'subagent' && !toolDenial(displayListing) ? <SubagentCard tool={displayListing} fileContext={fileContext} active={active} />
      : kind === 'command' && displayListing.commandJob && !displayListing.commandJob.background ? <><CommandJobCard job={displayListing.commandJob} sessionId={fileContext.sessionId} active={active} readOnly={readOnly} />{changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />)}</>
        : kind === 'command' && displayListing.commandJob ? <div className="work-tool-activity__service-row" data-service-job-id={displayListing.commandJob.jobId}>{details}</div>
        : kind === 'file-change' && changes.length ? <div data-tool-id={tool.id}>
          {changes.map(change => <FileChangeRow key={change.id} change={change} state={state} onOpenChange={onOpenChange} />)}
          {readOnly || imagePreview || displayListing.error || state === 'error' || state === 'interrupted' ? details : null}
        </div>
          : details}
  </div>
})
