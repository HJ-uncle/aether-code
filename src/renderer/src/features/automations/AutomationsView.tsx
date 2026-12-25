import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import type { CronAutomationRun, CronCapabilities, CronThinkingMode } from '@shared/automation'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Toggle } from '../settings/SettingsGroup'
import { automationCapabilities, deleteAutomation, getAutomation, getAutomationNotifications, listAutomations, runAutomationNow, setAutomationEnabled,
  type AutomationJob, type AutomationSession } from './automation-client'
import { automationTimeoutLabel, scheduleLabel } from './automation-draft'
import { AutomationEditor } from './AutomationEditor'
import { AutomationInbox } from './AutomationInbox'
import './automations.css'

export function AutomationsView(props: {
  ready: boolean
  sessions: AutomationSession[]
  currentSessionId?: string
  currentWorkspacePath?: string | null
  currentAgentId?: string
  thinkingMode?: CronThinkingMode
  openRequest?: { jobId: string; revision: number } | null
  openInboxRequest?: number
  onOpenRun: (run: CronAutomationRun) => void | Promise<void>
  onManageAgent: () => void
  onUnreadCountChange?: (count: number) => void
  newRequest?: number
}): JSX.Element {
  const { ready, sessions, currentSessionId, currentWorkspacePath, currentAgentId, thinkingMode, openRequest, openInboxRequest, onOpenRun, onManageAgent, onUnreadCountChange } = props
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [jobs, setJobs] = useState<AutomationJob[]>([]), [capabilities, setCapabilities] = useState<CronCapabilities | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [query, setQuery] = useState('')
  const [editor, setEditor] = useState<{ job?: AutomationJob; tab: 'settings' | 'runs'; key: number } | null>(null)
  const [removing, setRemoving] = useState<AutomationJob | null>(null), [busy, setBusy] = useState<string | null>(null), [runningNowId, setRunningNowId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; job?: AutomationJob } | null>(null)
  const [inbox, setInbox] = useState(false), [unreadCount, setUnreadCount] = useState(0)
  const [loadedSource, setLoadedSource] = useState<number | null>(null)
  const handledRequest = useRef<number | null>(null)
  const generation = useRef(0), owned = useRef(true), mutationPending = useRef<{ source: number } | null>(null), editorKey = useRef(0)
  const loadedOnce = useRef(false)
  const togglingIds = useRef(new Set<string>())
  const refresh = useCallback(async (silent = false): Promise<void> => {
    const id = ++generation.current, stamp = getEngineSource()
    if (!ready) { setLoading(false); return }
    if (!silent && !loadedOnce.current) setLoading(true)
    try {
      const [caps, list] = await Promise.all([automationCapabilities(), listAutomations()])
      if (!owned.current || id !== generation.current || stamp !== getEngineSource()) return
      loadedOnce.current = true
      setCapabilities(caps); setJobs(list); setLoadedSource(stamp); setError('')
      if (caps?.persistentNotifications) {
        const feed = await getAutomationNotifications()
        if (owned.current && id === generation.current && stamp === getEngineSource()) {
          setUnreadCount(feed.unreadCount)
          onUnreadCountChange?.(feed.unreadCount)
        }
      }
    } catch (cause) { if (owned.current && id === generation.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : '无法读取自动化') }
    finally { if (owned.current && id === generation.current && stamp === getEngineSource()) setLoading(false) }
  }, [ready])
  useEffect(() => subscribeResourceCatalogueChanges(['automation'], () => { void refresh(true) }), [refresh, source])
  useEffect(() => {
    const unsubscribe = window.aether?.engine?.onNotification?.(notification => {
      if (notification.method === 'cron.run.updated' || notification.method === 'cron.notification.created') {
        void refresh(true)
      }
    })
    return () => unsubscribe?.()
  }, [refresh, source])
  useEffect(() => {
    if (openInboxRequest) setInbox(true)
  }, [openInboxRequest])
  useEffect(() => { setBusy(null) }, [source])
  useEffect(() => {
    owned.current = true; loadedOnce.current = false; setJobs([]); setCapabilities(null); setLoadedSource(null); setEditor(null); setRemoving(null); setInbox(false); setUnreadCount(0); setError(''); handledRequest.current = null
    void refresh()
    return () => { owned.current = false; generation.current += 1 }
  }, [source, refresh])
  const updateJob = useCallback((job: AutomationJob): void => setJobs(previous => previous.some(item => item.id === job.id) ? previous.map(item => item.id === job.id ? job : item) : [job, ...previous]), [])
  useEffect(() => {
    if (!openRequest || !ready || loading || handledRequest.current === openRequest.revision) return
    handledRequest.current = openRequest.revision
    let alive = true
    const stamp = getEngineSource()
    const known = jobs.find(job => job.id === openRequest.jobId)
    if (known) { setEditor({ job: known, tab: 'settings', key: ++editorKey.current }); return }
    void getAutomation(openRequest.jobId).then(job => {
      if (alive && stamp === getEngineSource()) { updateJob(job); setEditor({ job, tab: 'settings', key: ++editorKey.current }) }
    }).catch(cause => { if (alive && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : '无法打开自动化') })
    return () => { alive = false }
    // Requests are explicit navigation events; list refreshes must not reopen a closed draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.revision, ready, loading])
  const toggleJob = (job: AutomationJob, nextEnabled: boolean): void => {
    const stamp = getEngineSource()
    if (togglingIds.current.has(job.id)) return
    togglingIds.current.add(job.id)
    setError('')
    updateJob({ ...job, enabled: nextEnabled })
    void setAutomationEnabled(job.id, nextEnabled)
      .then(updated => { if (owned.current && stamp === getEngineSource()) updateJob(updated) })
      .catch(cause => {
        if (owned.current && stamp === getEngineSource()) {
          updateJob(job)
          setError(cause instanceof Error ? cause.message : '切换状态失败')
        }
      })
      .finally(() => { togglingIds.current.delete(job.id) })
  }
  const mutate = async (job: AutomationJob, remove = false): Promise<void> => {
    const stamp = getEngineSource()
    if (mutationPending.current?.source === stamp) return
    // A new connection can act immediately; a late result must only release its own lock.
    const operation = { source: stamp }
    mutationPending.current = operation; setBusy(job.id)
    try {
      if (remove) {
        await deleteAutomation(job.id)
        if (owned.current && stamp === getEngineSource()) { setJobs(previous => previous.filter(item => item.id !== job.id)); setRemoving(null) }
      } else {
        const updated = await setAutomationEnabled(job.id, !job.enabled)
        if (owned.current && stamp === getEngineSource()) updateJob(updated)
      }
      if (owned.current && stamp === getEngineSource()) setError('')
    } catch (cause) { if (owned.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : '操作失败') }
    finally { if (mutationPending.current === operation) mutationPending.current = null; if (owned.current && stamp === getEngineSource()) setBusy(null) }
  }
  const runNow = async (job: AutomationJob): Promise<void> => {
    const stamp = getEngineSource()
    if (runningNowId) return
    setRunningNowId(job.id); setError(''); setNotice(null)
    try {
      await runAutomationNow(job.id)
      if (!owned.current || stamp !== getEngineSource()) return
      setNotice({ text: `已开始试跑“${job.name}”`, job })
      void refresh(true)
    } catch (cause) {
      if (owned.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : '立即运行失败')
    } finally {
      if (owned.current && stamp === getEngineSource()) setRunningNowId(null)
    }
  }
  const currentScope = loadedSource === source
  const visibleJobs = currentScope ? jobs.filter(job => !query.trim() || `${job.name} ${job.description ?? ''} ${job.message}`.toLowerCase().includes(query.trim().toLowerCase())) : []
  const open = (job?: AutomationJob, tab: 'settings' | 'runs' = 'settings'): void => setEditor({ job, tab, key: ++editorKey.current })
  useEffect(() => {
    if (props.newRequest && ready && currentScope && !loading && (capabilities || currentSessionId)) open()
  }, [props.newRequest, ready, currentScope, loading, capabilities, currentSessionId])
  return <section className="automations-view" aria-label="自动化管理">
    <header className="automations-toolbar"><div><p>让重复工作按计划完成，运行与结果随时可查看。</p></div><div>
      {capabilities?.persistentNotifications ? <button className="btn" type="button" aria-pressed={inbox} onClick={() => setInbox(value => !value)}>通知{unreadCount ? <span className="automation-unread">{unreadCount}</span> : null}</button> : null}
      <button className="btn" type="button" disabled={!ready || loading} onClick={() => void refresh()} aria-label="刷新自动化"><Icon name="refresh" size={14} /></button>
      <button className="btn btn--primary" type="button" disabled={!ready || loading || !currentScope || (!capabilities && !currentSessionId)} title={!capabilities && !currentSessionId ? '旧版引擎需要已有聊天，新版引擎支持独立新建' : undefined} onClick={() => open()}><Icon name="plus" size={15} />新建自动化</button>
    </div></header>
    {error ? <div className="automation-error" role="alert"><span><ErrorText message={error} /></span><button className="btn btn--sm" type="button" disabled={loading} onClick={() => void refresh()}>重试</button><DismissButton onDismiss={() => setError('')} /></div> : null}
    {notice ? <div className="automation-notice" role="status"><span>{notice.text}</span>{notice.job && capabilities?.runHistory ? <button className="btn btn--sm" type="button" onClick={() => { const targetJob = notice.job!; setNotice(null); open(targetJob, 'runs') }}>查看运行记录</button> : null}<DismissButton onDismiss={() => setNotice(null)} /></div> : null}
    {!ready ? <div className="automation-empty"><Icon name="engine" size={26} /><h3>引擎尚未就绪</h3><p>连接引擎后即可创建、查看与管理计划。</p></div> : inbox && capabilities?.persistentNotifications ? <AutomationInbox key={source} onUnreadCount={count => { setUnreadCount(count); onUnreadCountChange?.(count) }} onOpenRun={onOpenRun} /> : loading && !jobs.length ? <p className="automation-loading" role="status"><Spinner size={18} />正在读取自动化…</p> : <>
      {jobs.length ? <label className="automations-search ui-input-shell ui-input-shell--compact"><Icon name="search" size={15} /><input className="ui-input-field" aria-label="搜索自动化" value={query} placeholder="搜索名称或任务内容" onChange={event => setQuery(event.target.value)} /></label> : null}
      {visibleJobs.length ? <div className="automation-list">{visibleJobs.map(job => {
        const needsToolConfirm = job.configuration?.toolProfile === 'code'
        const nextLabel = needsToolConfirm
          ? '请编辑计划并确认执行 Agent'
          : job.enabled
            ? job.nextRunAt ? `下次 ${new Date(job.nextRunAt).toLocaleString()}` : '下次时间待确认'
            : '已暂停'
        const lastLabel = job.lastRunAt ? ` · 最近 ${new Date(job.lastRunAt).toLocaleString()}` : ''
        const toggleDisabled = !job.enabled && (needsToolConfirm || capabilities?.executionSupported === false)
        const canRunNow = Boolean(capabilities?.manualRun && capabilities.executionSupported && !needsToolConfirm)
        return <article className="automation-list-row" data-job-id={job.id} key={job.id}>
          <span className="automation-list-row__icon"><Icon name="clock-outline" size={20} /></span>
          <button className="automation-list-row__main" type="button" onClick={() => open(job)} aria-label={`编辑自动化 ${job.name}`}>
            <span className="automation-list-row__name"><strong>{job.name}</strong><span className="automation-state" data-enabled={job.enabled}>{needsToolConfirm ? '待确认' : job.enabled ? '已启用' : '已暂停'}</span></span>
            <span className="automation-list-row__description">{job.description || job.message}</span>
            <span className="automation-list-row__schedule">{scheduleLabel(job)} · 最长 {automationTimeoutLabel(job.timeoutSeconds)} · {nextLabel}{lastLabel}</span>
          </button>
          <div className="automation-list-row__actions">
            {canRunNow ? <button className="btn btn--sm" type="button" disabled={Boolean(runningNowId) || busy === job.id} title="立即试跑（不影响原定时计划）" aria-label={`立即试跑 ${job.name}`} onClick={() => void runNow(job)}>{runningNowId === job.id ? <Spinner size={13} /> : <Icon name="play" size={13} />}试跑</button> : null}
            <Toggle label={`${job.name} 启用`} checked={job.enabled} disabled={toggleDisabled} onChange={enabled => toggleJob(job, enabled)} />
            <ActionMenu label={`自动化 ${job.name} 更多操作`} disabled={busy === job.id} items={[
              ...(canRunNow ? [{ id: 'run-now', label: '立即试跑', icon: 'play' as const, onSelect: () => void runNow(job) }] : []),
              { id: 'edit', label: '编辑计划', icon: 'pencil', onSelect: () => open(job) },
              ...(capabilities?.runHistory ? [{ id: 'runs', label: '运行记录', icon: 'output' as const, onSelect: () => open(job, 'runs') }] : []),
              { id: 'delete', label: '删除计划', icon: 'trash', danger: true, separatorBefore: true, onSelect: () => setRemoving(job) }
            ]} />
          </div>
        </article>
      })}</div> : <div className="automation-empty"><Icon name="clock-outline" size={28} /><h3>{jobs.length ? '没有匹配的自动化' : '还没有自动化'}</h3><p>{jobs.length ? '换一个名称或关键词试试。' : capabilities?.targets.includes('standalone') ? '写下重复任务，选择时间即可开始，无需先打开项目。' : '从已有聊天创建定时计划。'}</p></div>}
    </>}
    {editor && currentScope ? <AutomationEditor key={`${source}:${editor.key}`} job={editor.job} capabilities={capabilities} sessions={sessions} currentSessionId={currentSessionId} currentWorkspacePath={currentWorkspacePath} currentAgentId={currentAgentId} thinkingMode={thinkingMode} initialTab={editor.tab} onClose={() => setEditor(null)} onSaved={updateJob} onOpenRun={onOpenRun} onManageAgent={() => { setEditor(null); onManageAgent() }} /> : null}
    {currentScope ? <AutomationRemovalDialog key={source} job={removing} busy={Boolean(busy)} onClose={() => setRemoving(null)} onRemove={job => mutate(job, true)} /> : null}
  </section>
}

function AutomationRemovalDialog({ job, busy, onClose, onRemove }: {
  job: AutomationJob | null; busy: boolean; onClose: () => void; onRemove: (job: AutomationJob) => Promise<void>
}): JSX.Element | null {
  const retained = useMotionValue(job)
  const motion = useMotionPresence(Boolean(job))
  if (!motion.present || !retained) return null
  return <Dialog open={Boolean(job)} title="删除自动化" closeDisabled={busy} onClose={() => { if (!busy) onClose() }} footer={<>
    <button className="btn" type="button" disabled={busy} onClick={onClose}>取消</button>
    <button className="btn btn--danger" type="button" disabled={busy} onClick={() => void onRemove(retained)}>{busy ? <Spinner size={14} /> : null}删除计划</button>
  </>}><p>删除“{retained.name}”后不再按计划触发。已有运行与记录保留，停止当前运行请在运行记录中操作。</p></Dialog>
}
