import { useMemo, useRef, useState, type JSX } from 'react'
import type { EngineSnapshot } from '@shared/ipc'
import { useApp } from '@renderer/core/app-context'
import { accountConnectionIssue, connectionDescription, connectionLabel, installProgressSummary, portDescription, runtimeSourceLabel } from '@renderer/core/engine/connection-status'
import { clearEngineLogs, useEngineLogs } from '@renderer/core/engine/log-store'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import type { SessionTask } from '../sessions/state'
import { EngineResourceHealth } from './EngineResourceHealth'
import './engine-monitor-view.css'

function snapshotState(snapshot: EngineSnapshot): 'ready' | 'busy' | 'error' | 'idle' {
  if (snapshot.phase === 'ready') return 'ready'
  if (snapshot.phase === 'error') return accountConnectionIssue(snapshot) ? 'idle' : 'error'
  if (snapshot.phase === 'starting' || snapshot.phase === 'installing' || snapshot.phase === 'stopping') return 'busy'
  return 'idle'
}

function formatTime(value: number | null | undefined): string {
  if (!value) return '—'
  return new Date(value).toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function Fact({ label, value, hint, busy }: { label: string; value: string; hint?: string; busy?: boolean }): JSX.Element {
  return <div className="engine-monitor__fact" data-state={busy ? 'busy' : undefined}>
    <dt>{label}</dt><dd title={hint}>{value}{hint ? <span className="engine-monitor__fact-hint">{hint}</span> : null}</dd>
  </div>
}

function formatLogTime(value: number): string {
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
}

function EngineOutput({ mode }: { mode: EngineSnapshot['mode'] }): JSX.Element {
  const logs = useEngineLogs(true)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const text = logs.entries.map(entry => `[${formatLogTime(entry.ts)}] ${entry.level.toUpperCase()} ${entry.line}`).join('\n')

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  return <details className="engine-disclosure engine-monitor__logs" role="region" aria-label="引擎输出">
    <summary>引擎输出 <small>{mode === 'remote' ? '远程引擎' : logs.entries.length ? `${logs.entries.length} 条` : '暂无日志'}</small></summary>
    <div className="engine-disclosure__body">
      {mode === 'remote' ? <p className="engine-monitor__logs-empty">远程引擎不提供本机 stdout/stderr。</p> : <>
        <div className="engine-monitor__log-actions">
          <button type="button" className="btn btn--sm" disabled={!logs.entries.length} onClick={() => void copy()}>
            <Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size={14} />{copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败，请重试' : '复制日志'}
          </button>
          <button type="button" className="btn btn--sm" disabled={!logs.entries.length} onClick={() => {
            clearEngineLogs()
            setCopyStatus('idle')
          }}>清空输出</button>
        </div>
        {logs.discarded ? <p className="engine-monitor__logs-note">已丢弃较早的 {logs.discarded} 条日志。</p> : null}
        <div className="engine-monitor__log-output" role="log" aria-label="引擎 stdout/stderr">
          {logs.entries.length ? logs.entries.map(entry => <div key={entry.id} className="engine-monitor__log-line" data-level={entry.level}>
            <time>{formatLogTime(entry.ts)}</time>
            <span>{entry.level.toUpperCase()}</span>
            <code>{entry.line}</code>
          </div>) : <p className="engine-monitor__logs-empty">暂无引擎输出。启动或重启引擎后会显示 stdout/stderr。</p>}
        </div>
      </>}
    </div>
  </details>
}

/** Resource monitoring reuses the existing connection and Work snapshots. */
export function EngineMonitorView({ tasks }: { tasks: readonly SessionTask[] }): JSX.Element {
  const { engine } = useApp()
  const snapshot = engine.snapshot
  const state = snapshotState(snapshot)
  const installProgress = installProgressSummary(snapshot)
  const refresh = useRef<(() => Promise<void>) | null>(null)
  const [busy, setBusy] = useState(false)
  const [heartbeat, setHeartbeat] = useState<{ failures: number; threshold: number } | null>(null)
  const { running, waiting } = useMemo(() => {
    let running = 0, waiting = 0
    for (const task of tasks) {
      if (task.archived) continue
      if (task.status === 'running') running += 1
      else if (task.status === 'waiting') waiting += 1
    }
    return { running, waiting }
  }, [tasks])

  return <div className="work-page work-page--monitor">
    <div className="work-page__inner">
      <header className="engine-monitor__heading">
        <div><span className="engine-monitor__eyebrow">ENGINE · 只读监控</span><h1>引擎监控</h1></div>
        <div className="engine-resource__heading-actions" role="group" aria-label="监控操作">
          <button type="button" className="btn btn--sm engine-monitor__refresh-all" disabled={busy || snapshot.phase !== 'ready'} aria-busy={busy} onClick={() => void refresh.current?.()}>
            <Icon name="refresh" size={14} />{busy ? '正在采样' : '刷新监控数据'}
          </button>
        </div>
      </header>

      <dl className="engine-monitor__overview" role="region" aria-label="引擎概览">
        <div className="engine-monitor__status" data-state={state}>
          <dt>状态</dt><dd><span className="engine-monitor__status-dot" aria-hidden="true" />{connectionLabel(snapshot)}<span className="engine-monitor__status-mode"> · {snapshot.mode === 'embedded' ? '本机引擎' : '其他引擎'}</span></dd>
        </div>
        <Fact label="PID" value={snapshot.mode === 'embedded' && snapshot.phase === 'ready' && snapshot.pid ? String(snapshot.pid) : '—'} hint={snapshot.mode === 'remote' ? '服务端进程不可见' : snapshot.adopted ? '复用已有进程' : snapshot.pid && snapshot.phase === 'ready' ? '由当前应用启动' : '没有可用的本机进程'} />
        <Fact label="端口" value={snapshot.port ? String(snapshot.port) : '—'} hint={portDescription(snapshot)} />
        <Fact label="活动任务" value={String(running)} hint={`${waiting} 项等待处理`} busy={running > 0} />
        <Fact label="版本" value={snapshot.phase === 'ready' ? snapshot.version || '未知' : '—'} hint={snapshot.buildId || undefined} />
        <Fact label="连续失败" value={heartbeat ? `${heartbeat.failures} / ${heartbeat.threshold}` : '—'} hint="引擎心跳连续失败次数 / 判定失联的阈值" />
      </dl>

      {installProgress ? <div className="engine-monitor__install" role="status" aria-live="polite">
        <div className="engine-monitor__install-head">
          <span>{installProgress.message}</span>
          {installProgress.percent !== null ? <span className="engine-monitor__install-percent">{installProgress.percent}%</span> : null}
        </div>
        <div
          className="engine-monitor__install-track"
          role="progressbar"
          aria-label="引擎初始化进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={installProgress.percent ?? undefined}
        >
          <div className="engine-monitor__install-fill" style={{ width: `${installProgress.percent ?? 100}%` }} />
        </div>
      </div> : null}
      {connectionDescription(snapshot) ? <p className="sg__note" role="status">{connectionDescription(snapshot)}</p> : null}
      {snapshot.error ? <div className="engine-monitor__error" role="alert"><Icon name="alert-circle" size={14} /><ErrorText message={snapshot.error} fallback="引擎连接异常，请检查连接状态。" /></div> : null}

      <EngineResourceHealth snapshot={snapshot} refreshRef={refresh} onBusy={setBusy} onHeartbeat={setHeartbeat} />

      <EngineOutput mode={snapshot.mode} />

      <details className="engine-disclosure engine-monitor__identity" role="region" aria-label="引擎身份">
        <summary>实例与连接详情 <span className="engine-disclosure__hint" data-open="false">展开查看</span><span className="engine-disclosure__hint" data-open="true">收起</span></summary>
        <div className="engine-disclosure__body">
          <dl>
            <div><dt>实例</dt><dd>{snapshot.phase === 'ready' ? snapshot.instanceId || '—' : '—'}</dd></div>
            <div><dt>数据库文件</dt><dd title={snapshot.phase === 'ready' && snapshot.mode === 'embedded' ? snapshot.dataDir || undefined : undefined}>{snapshot.mode === 'remote' ? '服务端未提供' : snapshot.phase === 'ready' ? snapshot.dataDir || '—' : '—'}</dd></div>
            <div><dt>运行时来源</dt><dd>{snapshot.mode === 'remote' || snapshot.phase === 'ready' ? runtimeSourceLabel(snapshot) : '—'}</dd></div>
            <div><dt>连接状态更新时间</dt><dd>{formatTime(snapshot.updatedAt)}</dd></div>
          </dl>
        </div>
      </details>
    </div>
  </div>
}
