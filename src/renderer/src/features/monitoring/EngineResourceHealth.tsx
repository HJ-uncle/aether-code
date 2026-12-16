import { useEffect, useMemo, useRef, useState, type JSX, type RefObject } from 'react'
import type { EngineSnapshot } from '@shared/ipc'
import type { EngineDiagnostics } from '@shared/engine-diagnostics'
import { request } from '@renderer/core/engine/client'
import { getEngineSource } from '@renderer/core/engine/source'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { getWorkbenchVisible, onWorkbenchVisibility } from '@renderer/core/platform/workbench-visibility'
import { EngineRuntimeHealth } from './EngineRuntimeHealth'
import { EngineProcessTable } from './EngineProcessTable'
import { EngineMonitorRefreshButton } from './EngineMonitorRefreshButton'
import { createManualDiagnosticsReader } from './manual-diagnostics'
import { ResourceSparkline } from './monitor-charts'
import { appendMonitorSample, appendRuntimeSample, MONITOR_HISTORY_LIMIT, type MonitorResourceSample, type MonitorRuntimeSample } from './monitor-series'
import { parseEngineRuntimeDiagnostics } from './engine-runtime'
import {
  engineDiagnosticsIdentity, formatResourceBytes, formatResourcePercent,
  formatResourceRate, formatResourceTimestamp, healthProbeFreshness,
  resourceFraction, resourceSampleIsStale,
  storageCategoryLabel, storageCategorySegments, usableResourceNumber
} from './engine-resource-presentation'
import './engine-resource-health.css'

const PULSE_SLOTS = 60

function Metric({ label, value, peak, detail, values, className, fixedMax, pending }: {
  label: string
  value: string
  peak: string
  detail?: string
  values: readonly (number | null)[]
  className: string
  fixedMax?: number
  pending?: boolean
}): JSX.Element {
  return <article className="engine-resource__metric" title={detail}>
    <header><span>{label}</span><em>{peak}</em></header>
    <div className="engine-resource__metric-body">
      <strong data-pending={pending ? 'true' : undefined}>{value}</strong>
      <ResourceSparkline label={label} values={values} className={className} current={value} fixedMax={fixedMax} />
    </div>
  </article>
}

function peak(values: readonly (number | null)[], format: (value: number) => string): string {
  const usable = values.filter((value): value is number => usableResourceNumber(value))
  return usable.length ? `峰值 ${format(Math.max(...usable))}` : '等待采样'
}

/** Automatic reads only refresh process resources. Storage stays an explicit
 * action, and the event-loop trend reads the engine's cached runtime sample so
 * a visible page never opens an on-demand measurement window. */
export function EngineResourceHealth({ snapshot, refreshRef, onBusy, onHeartbeat }: {
  snapshot: EngineSnapshot
  refreshRef: RefObject<(() => Promise<void>) | null>
  onBusy: (busy: boolean) => void
  onHeartbeat: (value: { failures: number; threshold: number } | null) => void
}): JSX.Element {
  const identity = engineDiagnosticsIdentity(snapshot)
  const [diagnostics, setDiagnostics] = useState<EngineDiagnostics | null>(null)
  const [history, setHistory] = useState<MonitorResourceSample[]>([])
  const [runtimeHistory, setRuntimeHistory] = useState<MonitorRuntimeSample[]>([])
  const [runtimeIssue, setRuntimeIssue] = useState<{ identity: string; message: string; unsupported: boolean } | null>(null)
  const [error, setError] = useState<{ identity: string; message: string } | null>(null)
  const [collecting, setCollecting] = useState(false)
  const [runtimeCollecting, setRuntimeCollecting] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const collect = useRef<() => Promise<void>>(async () => {})
  const storageRefresh = useRef<() => Promise<void>>(async () => {})
  const runtimeRefresh = useRef<(() => Promise<void>) | null>(null)
  const latestIdentity = useRef(identity)
  const lastHeartbeat = useRef('')
  latestIdentity.current = identity

  useEffect(() => {
    setDiagnostics(null)
    setHistory([])
    setRuntimeHistory([])
    setError(null)
    setCollecting(false)
    if (snapshot.phase !== 'ready') {
      collect.current = async () => {}
      storageRefresh.current = async () => {}
      return
    }
    const reader = createManualDiagnosticsReader({
      current: () => latestIdentity.current === identity,
      intervalMs: 5000,
      read: async (refresh, storageOnly) => {
        const [result] = await Promise.all([
          window.aether.engine.diagnostics(refresh ? { refresh: true } : storageOnly ? { refreshStorage: true } : { refreshResources: true }),
          refresh ? runtimeRefresh.current?.() : undefined
        ])
        return result
      },
      publish: result => {
        if (result.identity !== identity) return
        setDiagnostics(result)
        setHistory(current => appendMonitorSample(current, result))
        setError(null)
        setNow(Date.now())
      },
      error: cause => {
        setError({ identity, message: cause instanceof Error ? cause.message : '无法读取引擎资源，请重试。' })
        setNow(Date.now())
      },
      busy: setCollecting
    })
    collect.current = reader.refresh
    storageRefresh.current = reader.refreshStorage
    const onVisibility = (): void => reader.setVisible(getWorkbenchVisible())
    const offVisibility = onWorkbenchVisibility(onVisibility)
    onVisibility()
    return () => {
      reader.dispose()
      offVisibility()
      if (collect.current === reader.refresh) collect.current = async () => {}
      if (storageRefresh.current === reader.refreshStorage) storageRefresh.current = async () => {}
    }
  }, [identity, snapshot.mode, snapshot.phase, snapshot.entryPath, snapshot.runtimeSource])

  useEffect(() => {
    if (snapshot.phase !== 'ready') return
    const source = getEngineSource()
    const expectedEngine = { mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId }
    const target = { instanceId: snapshot.instanceId, pid: snapshot.pid }
    const reader = createManualDiagnosticsReader<MonitorRuntimeSample | null>({
      current: () => latestIdentity.current === identity && getEngineSource() === source,
      intervalMs: 5000,
      read: async () => {
        const result = await request<unknown>({ method: 'GET', path: '/performance/runtime', expectedEngine })
        if (!result.ok) {
          // An engine without the endpoint is "unavailable"; anything else is a
          // real failure and must say so instead of looking like missing data.
          const unsupported = [404, 40400, 501, 50100].includes(result.code)
          throw Object.assign(new Error(unsupported ? '此引擎未提供运行时指标接口。' : result.message || `无法读取引擎运行时指标（code ${result.code}）`), { unsupported })
        }
        const parsed = parseEngineRuntimeDiagnostics(result.data, target)
        return { sampledAt: parsed.sampledAt, utilization: parsed.eventLoop.utilization === null ? null : parsed.eventLoop.utilization * 100 }
      },
      publish: sample => {
        setRuntimeIssue(null)
        if (sample) setRuntimeHistory(current => appendRuntimeSample(current, sample))
      },
      error: cause => {
        setRuntimeIssue({ identity, message: cause instanceof Error ? cause.message : '无法读取引擎运行时指标。',
          unsupported: cause instanceof Error && (cause as { unsupported?: boolean }).unsupported === true })
      },
      busy: () => {}
    })
    const onVisibility = (): void => reader.setVisible(getWorkbenchVisible())
    const offVisibility = onWorkbenchVisibility(onVisibility)
    onVisibility()
    return () => { reader.dispose(); offVisibility() }
  }, [identity, snapshot.phase, snapshot.entryPath, snapshot.runtimeSource])

  useEffect(() => { refreshRef.current = () => collect.current(); return () => { refreshRef.current = null } }, [refreshRef])
  useEffect(() => { onBusy(collecting || runtimeCollecting) }, [collecting, runtimeCollecting, onBusy])
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [])

  const currentDiagnostics = diagnostics?.identity === identity ? diagnostics : null
  const currentError = error?.identity === identity ? error.message : ''
  const resources = currentDiagnostics?.resources
  const storage = currentDiagnostics?.storage
  const health = currentDiagnostics?.health
  const heartbeat = healthProbeFreshness(health, now)
  const available = resources?.state === 'available'
  const stale = Boolean(available && resourceSampleIsStale(resources.sampledAt, now))
  const diskUsed = resources && usableResourceNumber(resources.disk.totalBytes) && usableResourceNumber(resources.disk.availableBytes)
    ? Math.max(0, resources.disk.totalBytes - resources.disk.availableBytes) : null
  const diskPercent = resourceFraction(diskUsed, resources?.disk.totalBytes)
  const hostMemoryUsed = resources && usableResourceNumber(resources.hostMemory.totalBytes) && usableResourceNumber(resources.hostMemory.availableBytes)
    ? Math.max(0, resources.hostMemory.totalBytes - resources.hostMemory.availableBytes) : null
  const hostMemoryPercent = resourceFraction(hostMemoryUsed, resources?.hostMemory.totalBytes)
  const segments = useMemo(() => storage ? storageCategorySegments(storage) : [], [storage])
  const busy = collecting || runtimeCollecting
  // Before the first read lands, nothing is known yet. That is not the same as
  // an engine that cannot report a counter, so the page must not answer
  // "unavailable" everywhere while it is still loading.
  const pending = !currentDiagnostics && !currentError
  const reading = '正在读取…'
  const unavailable = pending ? reading : '不可用'
  const warming = available ? '需再次采样' : unavailable
  const cpu = available ? resources.cpu.percent === null ? warming : formatResourcePercent(resources.cpu.percent) : unavailable
  const read = available && usableResourceNumber(resources.io.readBytes) ? resources.io.readBytesPerSecond === null ? warming : formatResourceRate(resources.io.readBytesPerSecond) : unavailable
  const write = available && usableResourceNumber(resources.io.writeBytes) ? resources.io.writeBytesPerSecond === null ? warming : formatResourceRate(resources.io.writeBytesPerSecond) : unavailable
  const probes = health?.history ?? []
  const shownProbes = probes.slice(-PULSE_SLOTS)
  const successes = probes.filter(probe => probe.ok && usableResourceNumber(probe.latencyMs))
  const averageLatency = successes.length ? successes.reduce((sum, probe) => sum + Number(probe.latencyMs), 0) / successes.length : null
  const slowestLatency = successes.length ? Math.max(...successes.map(probe => Number(probe.latencyMs))) : null
  const latency = probes.at(-1)
  const latencyValue = !health ? unavailable : !latency ? '等待探测' : latency.ok && usableResourceNumber(latency.latencyMs) ? `${Math.round(latency.latencyMs)} ms` : '失败'
  const loopValues = runtimeHistory.map(sample => sample.utilization)
  const loopValue = loopValues.at(-1)
  const loopIssue = runtimeIssue?.identity === identity ? runtimeIssue : null
  const loop = loopValue === undefined ? (loopIssue && !loopIssue.unsupported ? '读取失败' : unavailable) : loopValue === null ? '需再次采样' : formatResourcePercent(loopValue)
  const values = (key: keyof Omit<MonitorResourceSample, 'sampledAt'>): (number | null)[] => history.map(sample => sample[key])

  useEffect(() => {
    const next = health ? `${health.consecutiveFailures}/${health.failureThreshold}` : ''
    if (lastHeartbeat.current === next) return
    lastHeartbeat.current = next
    onHeartbeat(health ? { failures: health.consecutiveFailures, threshold: health.failureThreshold } : null)
  }, [health, onHeartbeat])

  return <section className="engine-resource" aria-label="引擎资源与健康监控" aria-busy={busy} data-pending={pending ? 'true' : undefined}>
    <section className="engine-pulse" aria-label="探测脉冲">
      <div className="engine-pulse__label">
        <strong>探测脉冲</strong>
        <span data-state={health && health.consecutiveFailures >= health.failureThreshold && health.failureThreshold > 0 ? 'danger' : health && health.consecutiveFailures > 0 ? 'warn' : undefined}>{probes.length ? `${(successes.length / probes.length * 100).toFixed(1)}% 成功` : '等待探测样本'}</span>
      </div>
      <div className="engine-pulse__bars" role="img" aria-label={`最近 ${shownProbes.length} 次连接探测，柱高为延迟，红色为失败`}>
        {Array.from({ length: PULSE_SLOTS - shownProbes.length }, (_, index) => <i key={`empty-${index}`} data-state="empty" />)}
        {shownProbes.map(probe => <i key={probe.checkedAt} data-state={!probe.ok ? 'fail' : Number(probe.latencyMs) > 20 ? 'slow' : 'ok'}
          style={{ height: `${!probe.ok ? 100 : Math.round(30 + 70 * Math.min(1, Number(probe.latencyMs) / 60))}%` }}
          title={`${formatResourceTimestamp(probe.checkedAt)} · ${probe.ok && usableResourceNumber(probe.latencyMs) ? `${Math.round(probe.latencyMs)} ms` : '探测失败'}`} />)}
      </div>
      <span className="engine-pulse__stat">{averageLatency === null ? '暂无成功探测' : `平均 ${Math.round(averageLatency)} ms · 最慢 ${Math.round(Number(slowestLatency))} ms`}</span>
    </section>

    <div className="engine-resource__metrics" aria-label="引擎资源趋势">
      <Metric label="CPU" value={cpu} peak={peak(values('cpuPercent'), formatResourcePercent)} detail={available ? `${stale ? '样本已过期 · ' : ''}PID ${resources.pid ?? '—'} · 引擎主进程` : '引擎主进程'} values={values('cpuPercent')} fixedMax={100} className="engine-sparkline--cpu" pending={pending} />
      <Metric label="内存 · 工作集 RSS" value={available ? formatResourceBytes(resources.memory.rssBytes) : unavailable} peak={peak(values('rssBytes'), formatResourceBytes)} detail={available ? `私有 ${formatResourceBytes(resources.memory.privateBytes)}` : '工作集驻留内存'} values={values('rssBytes')} className="engine-sparkline--memory" pending={pending} />
      <Metric label="进程读取 I/O" value={read} peak={peak(values('readBytesPerSecond'), formatResourceRate)} detail={available ? `累计 ${formatResourceBytes(resources.io.readBytes)}` : '进程读取速率'} values={values('readBytesPerSecond')} className="engine-sparkline--read" pending={pending} />
      <Metric label="进程写入 I/O" value={write} peak={peak(values('writeBytesPerSecond'), formatResourceRate)} detail={available ? `累计 ${formatResourceBytes(resources.io.writeBytes)}` : '进程写入速率'} values={values('writeBytesPerSecond')} className="engine-sparkline--write" pending={pending} />
      <Metric label="事件循环利用率" value={loop} peak={loopIssue && loopValue === undefined ? '未取得样本' : peak(loopValues, formatResourcePercent)} detail={loopIssue ? loopIssue.unsupported ? loopIssue.message : '暂时无法读取事件循环指标。' : '引擎自身的事件循环，读取引擎缓存样本'} values={loopValues} fixedMax={100} className="engine-sparkline--loop" pending={pending && loopValue === undefined} />
      <Metric label="心跳延迟" value={latencyValue} peak={peak(probes.map(probe => probe.latencyMs), value => `${Math.round(value)} ms`)} detail={health ? `${heartbeat.label} · 桌面活动流 ${health.activeStreams}` : '引擎心跳探测延迟'} values={probes.map(probe => probe.latencyMs)} className="engine-sparkline--heartbeat" pending={pending} />
    </div>
    <p className="engine-resource__scope">{pending ? '正在读取首份样本…' : `趋势窗口固定 ${MONITOR_HISTORY_LIMIT} 次采样（约 ${Math.round(MONITOR_HISTORY_LIMIT * 5 / 60)} 分钟），已有 ${history.length} 次，线条始终从 0 起步、向左生长`} · 页面可见时每 5 秒更新，离开后停止 · 柱高 = 延迟，红色 = 探测失败 · CPU 与事件循环利用率以单逻辑核 100% 为满刻度，其余指标按窗口峰值缩放。</p>

    {loopIssue && !loopIssue.unsupported ? <div className="engine-resource__message"><ErrorText message={loopIssue.message} fallback="暂时无法读取事件循环指标。" /></div> : null}
    {resources?.reason ? <div className="engine-resource__message"><Icon name="info" size={14} /><ErrorText message={resources.reason} fallback="暂时无法读取引擎资源。" /></div> : null}
    {currentError ? <div className="engine-resource__message engine-resource__message--error" role="alert"><Icon name="alert-circle" size={14} /><ErrorText message={currentError} fallback="无法读取引擎资源，请重试。" /><div className="ui-inline-notice__actions"><button type="button" className="btn btn--sm" disabled={busy} onClick={() => void collect.current()}>重试</button><DismissButton onDismiss={() => setError(null)} /></div></div> : null}

    <div className="engine-resource__grid">
      <EngineProcessTable processTree={resources?.processTree} collecting={collecting} />
      <section className="engine-panel engine-resource__storage" aria-label="宿主容量与引擎数据存储">
        <header className="engine-panel__heading"><h2>容量与存储</h2><p>宿主资源与数据目录占用</p><EngineMonitorRefreshButton label="刷新存储用量" busy={busy} disabled={snapshot.phase !== 'ready' || snapshot.mode === 'remote'} onRefresh={() => storageRefresh.current()} /></header>
        <div className="engine-resource__capacity" data-pending={pending ? 'true' : undefined}>
          <div><span>宿主内存</span><strong>{available ? `${formatResourceBytes(resources.hostMemory.availableBytes)} 可用 / ${formatResourceBytes(resources.hostMemory.totalBytes)}` : unavailable}</strong>{hostMemoryPercent !== null ? <meter min="0" max="100" value={hostMemoryPercent} aria-label="宿主内存已用比例" /> : null}</div>
          <div><span>数据磁盘</span><strong>{available ? `已用 ${formatResourceBytes(diskUsed)} · ${formatResourceBytes(resources.disk.availableBytes)} 可用 / ${formatResourceBytes(resources.disk.totalBytes)}` : unavailable}</strong>{diskPercent !== null ? <meter min="0" max="100" value={diskPercent} aria-label="数据磁盘已用比例" /> : null}{pending ? null : <small title={resources?.disk.path || undefined}>{resources?.disk.path || '未提供磁盘位置'}</small>}</div>
        </div>
        <div className="engine-resource__storage-content" aria-busy={collecting}>
          <div className="engine-resource__storage-heading"><span>数据存储</span><strong>{pending ? reading : storage?.state === 'available' ? `${formatResourceBytes(storage.totalBytes)} · ${storage.files.toLocaleString('zh-CN')} 个文件${storage.partial ? ' · 部分统计' : ''}` : '按实际文件占用分类'}</strong></div>
          {storage?.state === 'available' ? <>
            {segments.length && storage.totalBytes ? <div className="engine-resource__storage-bar" aria-hidden="true">{segments.map((segment, index) => <span key={segment.category} data-color={index % 6} style={{ width: `${segment.percent}%` }} />)}</div> : null}
            <ul className="engine-resource__storage-legend">{segments.map((segment, index) => <li key={segment.category}><span className="engine-resource__storage-dot" data-color={index % 6} aria-hidden="true" /><span>{storageCategoryLabel(segment.category)}</span><strong>{formatResourceBytes(segment.bytes)}</strong></li>)}</ul>
            <p className="engine-resource__storage-note">{storage.partial ? `${storage.partialReasons?.join('；') || '达到采集预算或部分文件不可读'}，当前仅包含已统计用量。` : '按文件逻辑大小统计；文件数不代表会话数。'} · 上次统计 {formatResourceTimestamp(storage.scannedAt)}{storage.cached ? ' · 缓存样本' : ' · 新采样'}</p>
            <details className="engine-resource__sqlite"><summary>SQLite 内部占用与维护收据</summary>
              {storage.sqlite?.state === 'available' ? <>
                <dl className="engine-resource__sqlite-facts"><div><dt>数据库逻辑页</dt><dd>{storage.sqlite.pageCount?.toLocaleString('zh-CN') ?? '不可用'} 页</dd></div><div><dt>空闲页（可复用）</dt><dd>{formatResourceBytes(storage.sqlite.freeBytes)} · {storage.sqlite.freelistPages?.toLocaleString('zh-CN') ?? '不可用'} 页</dd></div><div><dt>页大小</dt><dd>{formatResourceBytes(storage.sqlite.pageSize)}</dd></div></dl>
                <p className="engine-resource__storage-note">空闲页已包含在数据库文件内，不与文件总量重复相加；可复用不表示已归还磁盘空间。</p>
                {storage.sqlite.maintenance ? <p className="engine-resource__storage-note">历史维护收据：待提交 {storage.sqlite.maintenance.pending.toLocaleString('zh-CN')} · 已提交 {storage.sqlite.maintenance.committed.toLocaleString('zh-CN')} · 已失效 {storage.sqlite.maintenance.invalidated.toLocaleString('zh-CN')}{storage.sqlite.maintenance.other ? ` · 其他 ${storage.sqlite.maintenance.other.toLocaleString('zh-CN')}` : ''}</p> : null}
                {storage.sqlite.objects.length > 0 ? <div className="engine-resource__sqlite-table-wrap" data-scroll-axis="x"><table className="engine-resource__sqlite-table"><caption>表与索引占用最多的 {storage.sqlite.objects.length} 项</caption><thead><tr><th scope="col">对象</th><th scope="col">类型</th><th scope="col">分配页占用</th></tr></thead><tbody>{storage.sqlite.objects.map(object => <tr key={`${object.kind}:${object.name}`}><th scope="row" title={`${object.name} · 所属表 ${object.tableName}`}>{object.name}</th><td>{object.kind === 'index' ? '索引' : '表'}</td><td>{formatResourceBytes(object.bytes)}</td></tr>)}</tbody></table></div> : null}
              </> : <div className="engine-resource__storage-note">{storage.sqlite?.reason ? <ErrorText message={storage.sqlite.reason} fallback="暂时无法读取 SQLite 内部统计，文件用量仍可使用。" /> : '当前版本尚未提供 SQLite 内部统计，文件用量仍可使用。'}</div>}
            </details>
          </> : <div className="engine-resource__storage-note">{storage?.reason ? <ErrorText message={storage.reason} fallback="暂时无法统计数据用量。" /> : collecting ? '正在统计数据用量…' : '尚无存储样本。'}</div>}
        </div>
      </section>
    </div>

    <EngineRuntimeHealth snapshot={snapshot} refreshRef={runtimeRefresh} onCollecting={setRuntimeCollecting} refreshing={runtimeCollecting} />
    <footer className="engine-resource__footer"><span>{pending ? '正在读取首份资源样本…' : `资源采样 ${available ? formatResourceTimestamp(resources.sampledAt) : '暂无样本'}${available ? ` · 采集 ${Math.round(resources.collection.durationMs)} ms${resources.collection.cached ? ' · 缓存' : ''}` : ''} · 最近心跳 ${formatResourceTimestamp(health?.lastCheckedAt)}`}</span><span>I/O 包括文件、管道和设备传输</span></footer>
  </section>
}
