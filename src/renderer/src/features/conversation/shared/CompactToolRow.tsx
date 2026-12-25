import { memo, useId, useLayoutEffect, useMemo, useRef, type JSX, type ReactNode } from 'react'
import { cleanTerminalOutput } from '@shared/ansi'
import { isCommandTool } from '@shared/command-receipt'
import { useApp } from '@renderer/core/app-context'
import { readGuardianApproval } from '@renderer/core/engine/chat-history'
import {
  guardianReviewToDecisionMeta,
  type GuardianDecisionMeta,
  type ToolGuardianReviewState
} from '@renderer/core/engine/security'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isTaskPlanControl } from '@renderer/core/engine/task-plan'
import { isNotExecutedTool, toolStatusLabel } from '@renderer/core/engine/subagent-state'
import { toolFailureMessage } from '@renderer/core/engine/tool-feedback'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import type { ChatFileContext } from './chat-link'
import { openFileFromChat } from './open-file'
import { toolDisplayName, toolParamSummary, toolPathArg } from './tool-names'
import { toolPresentation } from './tool-presentation'
import { subagentWaitSummary } from './subagent-wait-summary'
import { ToolResult } from './ToolResult'
import { DeliveryReceipt } from './DeliveryReceipt'
import { useCollapseMemory } from './useCollapseMemory'
import { ToolOutcome } from '../ToolOutcome'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { directoryListingFeedback, isInvalidArgumentFailure, sessionToolFeedback } from '../tool-feedback'
import type { ReadActivityFileSummary, ReadActivityLineRange } from '../activity-presentation'
import { ToolIcon } from './tool-icon'
import { FileGlyph } from '../../explorer/FileGlyph'
import { isPluginDeliveryCardData, PluginDeliveryCard } from '../../plugins/PluginDeliveryCard'
import './command-receipt.css'

const LIVE_OUTPUT_PIN_THRESHOLD_PX = 24
const GUARDIAN_RISK_TEXT: Record<GuardianDecisionMeta['riskLevel'], string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
  unknown: '未知风险'
}
const GUARDIAN_BADGE_STYLE = {
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 6px',
  borderRadius: 'var(--radius-round)',
  border: '1px solid color-mix(in srgb, var(--ok) 32%, transparent)',
  background: 'var(--ok-soft)',
  color: 'var(--ok-fg)',
  fontSize: '10.5px',
  fontWeight: 500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap' as const
}

export interface ToolGuardianBadge {
  kind: 'reviewing' | 'approved'
  label: string
  title: string
}

function guardianApprovalTitle(approval: GuardianDecisionMeta): string {
  const risk = GUARDIAN_RISK_TEXT[approval.riskLevel] ?? GUARDIAN_RISK_TEXT.unknown
  const duration = approval.durationMs > 0
    ? ` · ${approval.durationMs >= 1000 ? `${(approval.durationMs / 1000).toFixed(1)}s` : `${approval.durationMs}ms`}`
    : ''
  return approval.reason
    ? `Guardian 自动放行 · ${risk}${duration}：${approval.reason}`
    : `Guardian 自动放行 · ${risk}${duration}`
}

export function resolveToolGuardianBadge(tool: {
  metadata?: Record<string, unknown>
  guardianReview?: ToolGuardianReviewState
}): ToolGuardianBadge | null {
  if (tool.guardianReview?.phase === 'started') {
    return {
      kind: 'reviewing',
      label: 'Guardian 正在安全评估…',
      title: 'Guardian 正在对该操作进行实时安全评估…'
    }
  }
  if (
    tool.guardianReview?.phase === 'completed' &&
    tool.guardianReview.decision === 'approve' &&
    !tool.guardianReview.fallback
  ) {
    const meta = guardianReviewToDecisionMeta(tool.guardianReview)
    if (meta) {
      return {
        kind: 'approved',
        label: 'Guardian 已放行',
        title: guardianApprovalTitle(meta)
      }
    }
  }
  const approval = readGuardianApproval(tool.metadata)
  if (approval) {
    return {
      kind: 'approved',
      label: 'Guardian 已放行',
      title: guardianApprovalTitle(approval)
    }
  }
  return null
}

function LiveCommandOutputPreview({
  output,
  truncated,
  droppedBytes
}: {
  output: string
  truncated?: boolean
  droppedBytes?: number
}): JSX.Element {
  const preRef = useRef<HTMLPreElement | null>(null)
  const pinnedRef = useRef(true)
  const cleaned = useMemo(() => cleanTerminalOutput(output), [output])

  useLayoutEffect(() => {
    const el = preRef.current
    if (!el || !pinnedRef.current) return
    el.scrollTop = el.scrollHeight
  }, [cleaned])

  const handleScroll = (): void => {
    const el = preRef.current
    if (!el) return
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= LIVE_OUTPUT_PIN_THRESHOLD_PX
  }

  const droppedKb = droppedBytes && droppedBytes > 0 ? Math.max(1, Math.round(droppedBytes / 1024)) : 0
  const notices: string[] = []
  if (truncated) notices.push('仅展示最近 64KB 实时输出')
  if (droppedKb > 0) notices.push(`已省略 ${droppedKb} KB 高频中间输出，完整日志已落盘`)

  return (
    <div className="command-live-output" data-live-output="true">
      {notices.length > 0 ? <div className="command-live-output__notice">{notices.join(' · ')}</div> : null}
      <pre
        ref={preRef}
        className="command-live-output__log"
        tabIndex={0}
        aria-label="命令实时输出"
        onScroll={handleScroll}
      >
        {cleaned}
      </pre>
    </div>
  )
}

/** Code and Work share the same one-line receipt and result-only disclosure. */
export const CompactToolRow = memo(function CompactToolRow({
  tool, deferredStatus, memoryKey, summary: summaryOverride, summaryDetail, state = tool.state,
  fileContext, onOpenFile, defaultOpen, revealRevision, structuredResult = false, quiet = false, recovered = false, detailFooter, readRange, readFiles, active = true
}: {
  tool: ToolActivity
  deferredStatus?: ReactNode
  memoryKey?: string
  summary?: string
  /** Full target for hover details, before display shortening or workspace relativization. */
  summaryDetail?: string
  state?: ToolActivity['state']
  fileContext?: ChatFileContext
  onOpenFile?: (path: string) => void
  defaultOpen?: boolean
  /** A fresh navigation request opens this receipt once, without locking it open. */
  revealRevision?: number
  structuredResult?: boolean
  /** Work keeps routine receipts quiet while retaining the full Code presentation. */
  quiet?: boolean
  /** 模型后续已自行纠正的参数校验失败，过程流弱化展示。 */
  recovered?: boolean
  detailFooter?: ReactNode
  readRange?: ReadActivityLineRange
  readFiles?: ReadActivityFileSummary[]
  active?: boolean
}): JSX.Element {
  const { engine } = useApp()
  const [memory, setMemory] = useCollapseMemory(memoryKey ?? `tool:${tool.id}`)
  const detailId = useId()
  // Collaboration receipts can include entire child replies, even on errors. Do not
  // feed them to the generic media, diagnostic, hover or copy renderers.
  const collaboration = tool.name === 'subagent' || tool.name.startsWith('subagent_') || Boolean(tool.subagent || tool.subagentRef)
  const guardianBadge = useMemo(
    () => resolveToolGuardianBadge({ metadata: tool.metadata, guardianReview: tool.guardianReview }),
    [tool.metadata, tool.guardianReview]
  )
  const baseOutcome = isTaskPlanControl(tool.name) || isNotExecutedTool(tool) || state === 'cancelled' || state === 'error' || (!collaboration && quiet) ? sessionToolFeedback(tool, state) : directoryListingFeedback(tool, state)
  const outcome = recovered && baseOutcome && isInvalidArgumentFailure(tool, state)
    ? { ...baseOutcome, label: '已重试', detail: '参数校验未通过，模型已自动调整并重新执行。', routine: true, summaryOnly: true }
    : baseOutcome
  const skipped = outcome?.kind === 'not-executed'
  const summaryOnly = skipped || outcome?.summaryOnly
  const feedback = collaboration && outcome?.kind !== 'denied' && !summaryOnly ? null : outcome
  const result: ReturnType<typeof toolPresentation> = collaboration || summaryOnly ? { text: '', images: [] } : toolPresentation(tool)
  // Work process rows stay compact even when a renderer returns a large image.
  // Code keeps its existing image-preview default and explicit choices win.
  const open = memory ?? defaultOpen ?? (!quiet && result.images.length > 0)
  const revealed = useRef<{ sessionId: string | undefined; toolId: string; revision: number } | null>(null)
  useLayoutEffect(() => {
    if (revealRevision === undefined) return
    const previous = revealed.current
    if (previous?.sessionId === fileContext?.sessionId && previous?.toolId === tool.id && previous?.revision === revealRevision) return
    revealed.current = { sessionId: fileContext?.sessionId, toolId: tool.id, revision: revealRevision }
    setMemory(true)
  }, [fileContext?.sessionId, tool.id, revealRevision, setMemory])
  const delivery = quiet && tool.name === 'deliver_files' && state === 'done' && !feedback && !tool.error &&
    !tool.deferredBody && !deferredStatus && !tool.metadata?.code && tool.metadata?.success !== false
  const label = toolDisplayName(tool.name)
  const visibleFiles = !summaryOnly && quiet && readFiles?.length ? readFiles : undefined
  const fileStateLabel = (file: ReadActivityFileSummary): string => file.state === 'error' ? '失败' : file.state === 'cancelled' ? '已取消' : file.state === 'pending' ? '未读取' : ''
  const summary = feedback?.summaryOnly || feedback?.kind === 'denied' ? '' : collaboration ? (tool.name === 'subagent_wait' || tool.name === 'subagent_cancel' ? subagentWaitSummary(tool.args) : '')
    : visibleFiles ? visibleFiles.map(file => [file.label, file.range, fileStateLabel(file)].filter(Boolean).join(' ')).join(' · ')
    : summaryOverride ?? toolParamSummary(tool.args, tool.name)
  const failure = collaboration ? undefined : toolFailureMessage(tool)
  const partialSuccess = feedback?.kind === 'partial-success'
  const missingDirectory = feedback?.kind === 'missing-directory'
  // Multi-root lists carry useful per-root sections even when all roots are empty.
  const explainedOutput = feedback?.diagnosticOnly || missingDirectory || (feedback?.kind === 'empty-directory' && tool.result === 'Directory is empty')
  const includeStatus = quiet && (collaboration || state !== 'done' || tool.name === 'generate_image' || tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio') || Boolean(feedback)
  // Only omit an exact, fully visible one-line duplicate. Multiline errors
  // and long logs must remain readable here without copying them elsewhere.
  const duplicateSessionFailure = Boolean(quiet && failure && feedback?.detail === failure.trim()
    && !/[\r\n]/.test(failure) && result.text.trim() === failure.trim() && !result.images.length && !result.browserSnapshots?.length)
  const hasLiveCommandOutput = !summaryOnly && !collaboration && isCommandTool(tool.name) && state === 'running' && Boolean(tool.liveOutput)
  const hasDetail = summaryOnly ? Boolean(feedback?.detail) : collaboration ? Boolean(feedback || ((!quiet || tool.name !== 'subagent_send') && (tool.result || tool.error || tool.durationMs !== undefined))) : Boolean(tool.deferredBody || result.text || result.images.length || result.browserSnapshots?.length || failure || feedback || detailFooter || hasLiveCommandOutput)
  const pathArg = collaboration || summaryOnly ? undefined : toolPathArg(tool.args)
  // Routine Work targets describe an operation; only explicit change receipts
  // navigate to its artifacts. Code retains its editor and remote policy.
  const openablePath = !quiet && pathArg && (fileContext ? onOpenFile && tool.name === 'read_file' : engine.snapshot.mode !== 'remote' && summary === pathArg) ? pathArg : null
  const statusLabel = feedback?.label ?? toolStatusLabel(quiet && state !== tool.state ? { ...tool, state } : tool)
  const visibleReadRange = !summaryOnly && quiet && state === 'done' && !visibleFiles ? readRange : undefined
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: !delivery && !feedback?.summaryOnly && feedback?.kind !== 'denied' && !collaboration && quiet && Boolean(visibleFiles || summaryDetail || summary), label, preferredSide: 'above',
    content: <>
      <div className="logline-hover__heading"><strong>{label}</strong>{visibleFiles ? <span>{visibleFiles.length} 个文件</span> : null}</div>
      {visibleFiles ? <ul className="logline-hover__files">{visibleFiles.map((file, index) => <li key={`${index}:${file.path}`}>
        <FileGlyph name={file.path} size={16} />
        <div><strong>{file.label}</strong><span className="logline-hover__path">{file.path}</span>
          {file.title !== file.path ? <span>{file.title.startsWith(file.path + '\n') ? file.title.slice(file.path.length + 1) : file.title}</span> : null}
        </div>
      </li>)}</ul> : <div className="logline-hover__target">{summaryDetail || summary}{visibleReadRange ? `\n${visibleReadRange.title}` : ''}</div>}
    </>
  })
  const dot = feedback?.summaryOnly ? 'error' : state === 'running' ? 'running' : state === 'done' ? 'done'
    : (state === 'error' || state === 'interrupted') && !skipped && !partialSuccess ? 'error' : state === 'waiting' ? 'waiting' : 'neutral'
  const openPath = async (): Promise<void> => {
    if (!openablePath) return
    try {
      if (onOpenFile) onOpenFile(openablePath)
      else await openFileFromChat(openablePath, fileContext)
    } catch (error) {
      toast.error(`打开文件失败：${presentClientIssue(error, { operation: 'session-run', intent: 'user-read', hasContent: true }).message}`)
    }
  }

  if (delivery) return <DeliveryReceipt id={tool.id} result={tool.result} />
  return (
    <div className={`logline-wrap compact-tool-row${quiet ? ' compact-tool-row--quiet' : ''}${visibleFiles ? ' compact-tool-row--files' : ''}`} data-tool-id={tool.id} data-tool-state={partialSuccess ? 'partial' : state}>
      <button
        {...triggerProps}
        type="button"
        className={`logline${hasDetail ? '' : ' logline--static'}`}
        aria-label={`${hasDetail ? `${open ? '收起' : '展开'} ${label}${summary ? ` · ${summary}` : ''}${includeStatus ? ` · ${statusLabel}` : ''}` : `${label}${summary ? ` · ${summary}` : ''} · ${toolStatusLabel(tool)}`}${visibleReadRange ? ` · ${visibleReadRange.label}` : ''}`}
        aria-expanded={open}
        aria-controls={hasDetail ? detailId : undefined}
        disabled={!hasDetail}
        onClick={() => setMemory(!open)}
      >
        {quiet ? <span className={`logline__icon logline__icon--${state}`} aria-hidden="true">
          {state === 'waiting' ? <Icon size={13} name="clock-outline" /> : state === 'cancelled' ? <Icon size={13} name="stop" /> : state === 'unknown' ? <Icon size={13} name="info" /> : <ToolIcon name={tool.name} size={13} />}
        </span> : <span className={`logline__dot logline__dot--${dot}`} title={statusLabel} aria-hidden="true" />}
        <span className={`logline__name${!quiet && state === 'error' && !skipped && !partialSuccess ? ' logline__name--error' : ''}`}>{label}</span>
        {!quiet ? <span className="pending-card__hint">{statusLabel}{tool.durationMs !== undefined ? ` · ${tool.durationMs} ms` : ''}</span> : null}
        {visibleFiles ? <span className="logline__files">
          {visibleFiles.map((file, index) => <span className="logline__file" key={`${index}:${file.path}`}>
            <FileGlyph name={file.path} size={14} /><span className="logline__file-name">{file.label}</span>
            {file.range ? <> <span className="logline__file-range">{file.range}</span></> : null}
            {file.state ? <> <span className="logline__file-state">{fileStateLabel(file)}</span></> : null}
          </span>)}
        </span> : summary ? (
          openablePath ? (
            <span
              role="button"
              tabIndex={-1}
              className="logline__summary logline__summary--link"
              title={`${onOpenFile ? '在成果中打开' : '在编辑器中打开'} ${openablePath}`}
              onClick={event => { event.stopPropagation(); void openPath() }}
              onKeyDown={event => {
                if (event.key === 'Enter') { event.stopPropagation(); void openPath() }
              }}
            >{summary}</span>
          ) : <span className="logline__summary" title={quiet ? undefined : summary}>{summary}</span>
        ) : null}
        {/* Work 把“命令跑完但退出码非零”当正常迭代：行内不再重复失败文案，
            退出码与诊断仍保留在展开后的处理结果里。未启动/超时/被终止仍要提示。 */}
        {quiet && includeStatus && !feedback?.routine ? <span className="logline__status">{statusLabel}</span> : null}
        {guardianBadge ? (
          <span
            className={`logline__guardian-badge logline__guardian-badge--${guardianBadge.kind}`}
            title={guardianBadge.title}
            role={guardianBadge.kind === 'reviewing' ? 'status' : undefined}
            aria-live={guardianBadge.kind === 'reviewing' ? 'polite' : undefined}
            style={guardianBadge.kind === 'approved' ? GUARDIAN_BADGE_STYLE : undefined}
          >
            {guardianBadge.kind === 'reviewing' ? <span className="logline__guardian-dot" aria-hidden="true" /> : null}
            {guardianBadge.label}
          </span>
        ) : null}
        {visibleReadRange ? <span className="logline__read-range">{visibleReadRange.label}</span> : null}
        {hasDetail ? <Icon name={quiet ? 'chevron-right' : 'chevron'} size={quiet ? 12 : 16} className="logline__chevron" /> : null}
      </button>
      {tooltip}
      {isPluginDeliveryCardData(tool.metadata?.pluginDeliveryCard) ? (
        <div className="logline__detail"><PluginDeliveryCard card={tool.metadata.pluginDeliveryCard} /></div>
      ) : null}
      {open && hasDetail && summaryOnly ? (
        <div id={detailId} className="logline__detail"><ToolOutcome tool={tool} feedback={feedback} /></div>
      ) : open && hasDetail && collaboration && !feedback ? (
        <div id={detailId} className="logline__detail">
          {label} · {statusLabel}{typeof tool.durationMs === 'number' ? ` · 用时 ${tool.durationMs} ms` : ''}
          <p>具体过程请在子代理对话中查看。</p>
        </div>
      ) : open && hasDetail ? (
        <div id={detailId} className="logline__detail">
          {deferredStatus ?? (feedback ? <ToolOutcome tool={tool} feedback={feedback} includeOutput={missingDirectory} /> : failure ? (
            <IssueNotice compact issue={presentClientIssue(failure, {
              operation: 'session-run', intent: 'execution', hasContent: true,
              code: typeof tool.metadata?.code === 'string' || typeof tool.metadata?.code === 'number' ? tool.metadata.code : undefined
            })} />
          ) : null)}
          {!deferredStatus && hasLiveCommandOutput ? (
            <LiveCommandOutputPreview
              output={tool.liveOutput!}
              truncated={tool.liveOutputTruncated}
              droppedBytes={tool.liveOutputDroppedBytes}
            />
          ) : null}
          {!deferredStatus && !explainedOutput && !duplicateSessionFailure && (result.text || result.images.length || result.browserSnapshots?.length) ? <ToolResult parsed={result} toolId={tool.id} toolName={tool.name} toolArgs={tool.args} metadata={tool.metadata} fileContext={fileContext} active={active && open} structured={structuredResult} surfaceMode={quiet ? 'work' : 'code'} /> : null}
          {detailFooter}
        </div>
      ) : null}
    </div>
  )
})
