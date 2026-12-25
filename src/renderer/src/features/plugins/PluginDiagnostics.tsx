import { useCallback, useEffect, useState, type JSX } from 'react'
import {
  getPluginRuntimeDiagnostics,
  resetPluginDiagnostics,
  type PluginRuntimeDiagnostics,
} from '@renderer/core/engine/plugins'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'

export function PluginDiagnostics({ ready }: { ready: boolean }): JSX.Element {
  const [data, setData] = useState<PluginRuntimeDiagnostics | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async (): Promise<void> => {
    if (!ready) return
    setLoading(true)
    setError('')
    try {
      setData(await getPluginRuntimeDiagnostics())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [ready])

  useEffect(() => { void load() }, [load])

  const handleReset = async (pluginId: string): Promise<void> => {
    setError('')
    setNotice('')
    try {
      await resetPluginDiagnostics(pluginId)
      setNotice(`已回收「${pluginId}」热进程并刷新状态。`)
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const totalCalls = (data?.workerPool.hitCount ?? 0) + (data?.workerPool.coldStartCount ?? 0)
  const hitRate = totalCalls > 0 ? Math.round(((data?.workerPool.hitCount ?? 0) / totalCalls) * 100) : 0

  return (
    <div className="work-plugins__surface work-plugins__diagnostics">
      <div className="work-plugins__toolbar">
        <strong>插件运行诊断（按需读取，零后台轮询）</strong>
        <button type="button" className="btn btn--ghost" disabled={loading || !ready} onClick={() => { void load() }}>
          <Icon name="refresh" size={14} />刷新
        </button>
      </div>
      {error ? <InlineNotice tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      {notice ? <InlineNotice onDismiss={() => setNotice('')}>{notice}</InlineNotice> : null}
      {data ? (
        <>
          <div className="work-plugins__diag-metrics">
            <span>活跃热进程：<strong>{data.workerPool.activeWorkers} / {data.workerPool.maxWorkers}</strong></span>
            <span>热池复用率：<strong>{hitRate}%</strong>（命中 {data.workerPool.hitCount} / 冷启 {data.workerPool.coldStartCount}）</span>
            <span>后台调度项：<strong>{data.background.length}</strong></span>
          </div>
          {data.workerPool.workers.length ? (
            <ul className="work-plugins__source-list">
              {data.workerPool.workers.map((w, idx) => (
                <li key={`${w.pluginId}-${w.revision}-${idx}`} className="work-plugins__source-row">
                  <strong>{w.pluginId}</strong>
                  <code>r{w.revision}</code>
                  <span>PID {w.pid ?? '—'}</span>
                  <button type="button" className="btn btn--ghost" onClick={() => { void handleReset(w.pluginId) }}>回收进程</button>
                </li>
              ))}
            </ul>
          ) : <p className="work-plugins__note">当前没有常驻热进程（空闲超过 60s 将自动回收）。</p>}
        </>
      ) : loading ? <p className="work-plugins__note">正在读取诊断快照…</p> : null}
    </div>
  )
}
