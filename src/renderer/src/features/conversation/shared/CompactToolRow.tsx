import { memo, useId, useLayoutEffect, useMemo, useRef, type JSX, type ReactNode } from 'react'
import { cleanTerminalOutput } from '@shared/ansi'
import { isCommandTool } from '@shared/command-receipt'
import { readGuardianApproval } from '@renderer/core/engine/chat-history'
import {
  guardianReviewToDecisionMeta,
  type GuardianDecisionMeta,
  type ToolGuardianReviewState
} from '@renderer/core/engine/security'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isTaskPlanControl } from '@renderer/core/engine/task-plan'
import { isNotExecutedTool, toolStatusLabel } from '@renderer/core/engine/subagent-state'
import { commandInvocation, toolFailureMessage } from '@renderer/core/engine/tool-feedback'
import { Icon } from '@renderer/ui/icons'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import type { ChatFileContext } from './chat-link'
import { toolDisplayName, toolParamSummary } from './tool-names'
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
import { useExtensionContext, useExtensionToolRenderer } from '../../extensions'
import { PluginToolResultCard, resolvePluginToolSummary } from '../../extensions/workbench-slots'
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

interface RunningCommandDetails {
  invocation?: string
  cwd?: string
  timeoutMs?: number
  pty?: boolean
}

function parseRunningCommandDetails(args: string): RunningCommandDetails {
  const invocation = commandInvocation(args)
  let parsed: Record<string, unknown> | undefined
  try {
    const raw = JSON.parse(args)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>
    }
  } catch {
    // Streaming toolArgs may still be incomplete JSON before toolStart settles.
  }
  const cwd = typeof parsed?.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : undefined
  const timeoutMs = typeof parsed?.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
    ? parsed.timeoutMs
    : undefined
  const pty = parsed?.pty === true
  return { invocation, cwd, timeoutMs, pty }
}

function formatTimeoutLabel(timeoutMs: number): string {
  if (timeoutMs < 1000) return `${timeoutMs}ms`
  const seconds = Math.round(timeoutMs / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`
}

function RunningCommandPreview({
  args,
  fallbackCommand,
  state,
  guardianReview,
  liveOutput,
  liveOutputTruncated,
  liveOutputDroppedBytes
}: {
  args: string
  fallbackCommand?: string
  state: ToolActivity['state']
  guardianReview?: ToolGuardianReviewState
  liveOutput?: string
  liveOutputTruncated?: boolean
  liveOutputDroppedBytes?: number
}): JSX.Element {
  const details = useMemo(() => parseRunningCommandDetails(args), [args])
  const commandText = details.invocation || fallbackCommand?.trim() || ''
  const metaParts: string[] = []
  if (details.cwd) metaParts.push(`工作目录：${details.cwd}`)
  if (details.timeoutMs) metaParts.push(`超时 ${formatTimeoutLabel(details.timeoutMs)}`)
  if (details.pty) metaParts.push('PTY')
  const emptyMessage = guardianReview?.phase === 'started'
    ? 'Guardian 正在进行安全评估，完成后自动执行…'
    : state === 'waiting'
      ? '等待确认后开始执行…'
      : '命令正在运行，暂未收到输出（可能尚未写入或正在缓冲）…'

  return (
    <div className="command-live-preview" data-running-command-preview="true">
      {commandText ? <div className="command-live-preview__command"><code>{commandText}</code></div> : null}
      {metaParts.length > 0 ? <div className="command-live-preview__meta">{metaParts.join(' · ')}</div> : null}
      {state === 'running' && liveOutput ? (
        <LiveCommandOutputPreview
          output={liveOutput}
          truncated={liveOutputTruncated}
          droppedBytes={liveOutputDroppedBytes}
        />
      ) : (
        <div className="command-live-preview__empty" role="status">{emptyMessage}</div>
      )}
    </div>
  )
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

/** One-line receipt with details rendered only while expanded. */
export const CompactToolRow = memo(function CompactToolRow({
  tool, deferredStatus, memoryKey, summary: summaryOverride, summaryDetail, state = tool.state,
  fileContext, revealRevision, recovered = false, detailFooter, readRange, readFiles, active = true
}: {
  tool: ToolActivity
  deferredStatus?: ReactNode
  memoryKey?: string
  summary?: string
  /** Full target for hover details, before display shortening or workspace relativization. */
  summaryDetail?: string
  state?: ToolActivity['state']
  fileContext?: ChatFileContext
  /** A fresh navigation request opens this receipt once, without locking it open. */
  revealRevision?: number
  /** 模型后续已自行纠正的参数校验失败，过程流弱化展示。 */
  recovered?: boolean
  detailFooter?: ReactNode
  readRange?: ReadActivityLineRange
  readFiles?: ReadActivityFileSummary[]
  active?: boolean
}): JSX.Element {
  const [memory, setMemory] = useCollapseMemory(memoryKey ?? `tool:${tool.id}`)
  const detailId = useId()
  // Collaboration receipts can include entire child replies, even on errors. Do not
  // feed them to the generic media, diagnostic, hover or copy renderers.
  const collaboration = tool.name === 'subagent' || tool.name.startsWith('subagent_') || Boolean(tool.subagent || tool.subagentRef)
  const guardianBadge = useMemo(
    () => resolveToolGuardianBadge({ metadata: tool.metadata, guardianReview: tool.guardianReview }),
    [tool.metadata, tool.guardianReview]
  )
  const baseOutcome = isTaskPlanControl(tool.name) || isNotExecutedTool(tool) || state === 'cancelled' || state === 'error' || !collaboration ? sessionToolFeedback(tool, state) : directoryListingFeedback(tool, state)
  const outcome = recovered && baseOutcome && isInvalidArgumentFailure(tool, state)
    ? { ...baseOutcome, label: '已重试', detail: '参数校验未通过，模型已自动调整并重新执行。', routine: true, summaryOnly: true }
    : baseOutcome
  const summaryOnly = outcome?.kind === 'not-executed' || outcome?.summaryOnly
  const feedback = collaboration && outcome?.kind !== 'denied' && !summaryOnly ? null : outcome
  const result: ReturnType<typeof toolPresentation> = collaboration || summaryOnly ? { text: '', images: [] } : toolPresentation(tool)
  const open = memory ?? false
  const revealed = useRef<{ sessionId: string | undefined; toolId: string; revision: number } | null>(null)
  useLayoutEffect(() => {
    if (revealRevision === undefined) return
    const previous = revealed.current
    if (previous?.sessionId === fileContext?.sessionId && previous?.toolId === tool.id && previous?.revision === revealRevision) return
    revealed.current = { sessionId: fileContext?.sessionId, toolId: tool.id, revision: revealRevision }
    setMemory(true)
  }, [fileContext?.sessionId, tool.id, revealRevision, setMemory])
  const delivery = tool.name === 'deliver_files' && state === 'done' && !feedback && !tool.error &&
    !tool.deferredBody && !deferredStatus && !tool.metadata?.code && tool.metadata?.success !== false
  const extensionContext = useExtensionContext()
  const pluginOwner = useMemo(() => {
    const raw = tool.metadata?.plugin
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as { id?: unknown; revision?: unknown; tool?: unknown }
      if (typeof rec.id === 'string') {
        const prefix = `plugin_${rec.id.replace(/-/g, '_')}_`
        const localTool = typeof rec.tool === 'string'
          ? rec.tool
          : (tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : undefined)
        const revision = typeof rec.revision === 'number' ? rec.revision : undefined
        return localTool ? { pluginId: rec.id, revision, localTool } : null
      }
    }
    return null
  }, [tool.metadata, tool.name])
  const pluginToolRenderer = useExtensionToolRenderer(
    pluginOwner?.pluginId,
    pluginOwner?.revision,
    pluginOwner?.localTool,
    extensionContext,
  )
  const pluginResultProjectionInput = useMemo(() => ({
    rawResult: tool.result,
    rawArgs: tool.args,
    status: (state === 'error' ? 'error' : state === 'cancelled' ? 'cancelled' : 'done') as 'done' | 'error' | 'cancelled',
    durationMs: tool.durationMs,
    error: tool.error,
  }), [tool.result, tool.args, state, tool.durationMs, tool.error])
  const pluginSummary = useMemo(
    () => state === 'done' && !summaryOnly ? resolvePluginToolSummary(pluginToolRenderer, pluginResultProjectionInput) : undefined,
    [state, summaryOnly, pluginToolRenderer, pluginResultProjectionInput],
  )
  const label = toolDisplayName(tool.name)
  const visibleFiles = !summaryOnly && readFiles?.length ? readFiles : undefined
  const fileStateLabel = (file: ReadActivityFileSummary): string => file.state === 'error' ? '失败' : file.state === 'cancelled' ? '已取消' : file.state === 'pending' ? '未读取' : ''
  const summary = feedback?.summaryOnly || feedback?.kind === 'denied' ? '' : collaboration ? (tool.name === 'subagent_wait' || tool.name === 'subagent_cancel' ? subagentWaitSummary(tool.args) : '')
    : visibleFiles ? visibleFiles.map(file => [file.label, file.range, fileStateLabel(file)].filter(Boolean).join(' ')).join(' · ')
    : pluginSummary ?? summaryOverride ?? toolParamSummary(tool.args, tool.name)
  const failure = collaboration ? undefined : toolFailureMessage(tool)
  const partialSuccess = feedback?.kind === 'partial-success'
  const missingDirectory = feedback?.kind === 'missing-directory'
  // Multi-root lists carry useful per-root sections even when all roots are empty.
  const explainedOutput = feedback?.diagnosticOnly || missingDirectory || (feedback?.kind === 'empty-directory' && tool.result === 'Directory is empty')
  const includeStatus = (collaboration || state !== 'done' || tool.name === 'generate_image' || tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio') || Boolean(feedback)
  // Only omit an exact, fully visible one-line duplicate. Multiline errors
  // and long logs must remain readable here without copying them elsewhere.
  const duplicateSessionFailure = Boolean(failure && feedback?.detail === failure.trim()
    && !/[\r\n]/.test(failure) && result.text.trim() === failure.trim() && !result.images.length && !result.browserSnapshots?.length)
  const isRunningCommand = !summaryOnly && !collaboration && isCommandTool(tool.name) && (state === 'running' || state === 'waiting')
  const hasDetail = summaryOnly ? Boolean(feedback?.detail) : collaboration ? Boolean(feedback || (tool.name !== 'subagent_send' && (tool.result || tool.error || tool.durationMs !== undefined))) : Boolean(tool.deferredBody || result.text || result.images.length || result.browserSnapshots?.length || failure || feedback || detailFooter || isRunningCommand)
  const statusLabel = feedback?.label ?? toolStatusLabel(state !== tool.state ? { ...tool, state } : tool)
  const visibleReadRange = !summaryOnly && state === 'done' && !visibleFiles ? readRange : undefined
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: !delivery && !feedback?.summaryOnly && feedback?.kind !== 'denied' && !collaboration && Boolean(visibleFiles || summaryDetail || summary), label, preferredSide: 'above',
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
  if (delivery) return <DeliveryReceipt id={tool.id} result={tool.result} />
  return (
    <div className={`logline-wrap compact-tool-row compact-tool-row--quiet${visibleFiles ? ' compact-tool-row--files' : ''}`} data-tool-id={tool.id} data-tool-state={partialSuccess ? 'partial' : state}>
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
        <span className={`logline__icon logline__icon--${state}`} aria-hidden="true">
          {state === 'waiting' ? <Icon size={13} name="clock-outline" /> : state === 'cancelled' ? <Icon size={13} name="stop" /> : state === 'unknown' ? <Icon size={13} name="info" /> : <ToolIcon name={tool.name} size={13} />}
        </span>
        <span className="logline__name">{label}</span>
        {visibleFiles ? <span className="logline__files">
          {visibleFiles.map((file, index) => <span className="logline__file" key={`${index}:${file.path}`}>
            <FileGlyph name={file.path} size={14} /><span className="logline__file-name">{file.label}</span>
            {file.range ? <> <span className="logline__file-range">{file.range}</span></> : null}
            {file.state ? <> <span className="logline__file-state">{fileStateLabel(file)}</span></> : null}
          </span>)}
        </span> : summary ? <span className="logline__summary">{summary}</span> : null}
        {/* “命令跑完但退出码非零”属于正常迭代：行内不再重复失败文案，
            退出码与诊断仍保留在展开后的处理结果里。未启动/超时/被终止仍要提示。 */}
        {includeStatus && !feedback?.routine ? <span className="logline__status">{statusLabel}</span> : null}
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
        {hasDetail ? <Icon name="chevron-right" size={12} className="logline__chevron" /> : null}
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
          {!deferredStatus && isRunningCommand ? (
            <RunningCommandPreview
              args={tool.args}
              fallbackCommand={summaryDetail || summary}
              state={state}
              guardianReview={tool.guardianReview}
              liveOutput={tool.liveOutput}
              liveOutputTruncated={tool.liveOutputTruncated}
              liveOutputDroppedBytes={tool.liveOutputDroppedBytes}
            />
          ) : null}
          {!deferredStatus && !explainedOutput && !duplicateSessionFailure && (result.text || result.images.length || result.browserSnapshots?.length) ? (
            pluginToolRenderer && state === 'done' ? (
              <PluginToolResultCard
                renderer={pluginToolRenderer}
                input={pluginResultProjectionInput}
                context={extensionContext}
                fallback={<ToolResult parsed={result} toolId={tool.id} toolName={tool.name} toolArgs={tool.args} metadata={tool.metadata} fileContext={fileContext} active={active && open} />}
              />
            ) : (
              <ToolResult parsed={result} toolId={tool.id} toolName={tool.name} toolArgs={tool.args} metadata={tool.metadata} fileContext={fileContext} active={active && open} />
            )
          ) : null}
          {detailFooter}
        </div>
      ) : null}
    </div>
  )
})
