import { useEffect, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { observeIndex, reactivateProject } from '@renderer/core/engine/codegraph-activation'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from '@renderer/core/git/work-repository-selection'
import type { SessionController } from '../sessions/session-presentation'
import './codegraph-settings.css'

interface Status {
  root: string
  initialized: boolean
  indexing: boolean
  run?: { phase: string; error?: string; progress?: { current: number; total: number } }
  stats?: { fileCount: number; nodeCount: number; edgeCount: number; dbSizeBytes: number }
  sync?: { enabled?: boolean; watching: boolean; syncing: boolean; pending: boolean; error?: string; lastSyncAt?: number | string }
}
type Action = 'auto' | 'sync' | 'index' | 'retry' | 'read'

export function CodeGraphSettingsView({ controller }: { controller: SessionController }): JSX.Element {
  const { ready } = useApp()
  const path = controller.workspacePath
  const sessionId = controller.activeTask?.id
  const source = getEngineSource()
  const projectKey = path && isSharedGitWorkspace(path) ? normalizeGitWorkspaceKey(path) : path
  return <section className="cg-page">
    <p>为当前项目建立索引，帮助具备「代码图查询」权限的 Agent 查找定义、追踪调用关系并分析修改影响。</p>
    {!ready ? <p>请先连接引擎。</p> : !path || !sessionId ? <p>打开项目会话后即可管理索引。</p> :
      <Project key={JSON.stringify([source, projectKey])} {...{ source, path, pathKey: projectKey ?? path, sessionId }} />}
  </section>
}

function Project({ source, path, pathKey, sessionId }: { source: number; path: string; pathKey: string; sessionId: string }): JSX.Element {
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const [expectedEngine] = useState(getExpectedEngine)
  const [status, setStatus] = useState<Status>()
  const [failure, setFailure] = useState<{ action: Action; message: string }>()
  const [busy, setBusy] = useState<Action>()
  const [note, setNote] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const perform = useRef<(action: Action) => void>(() => {})
  useEffect(() => {
    let disposed = false
    let working = false
    let generation = 0
    let snapshot: Status | undefined
    let building = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const live = (): boolean => !disposed && source === getEngineSource()
    const body = (): { path: string; sessionId: string } => ({ path, sessionId: sessionIdRef.current })
    const post = <T,>(action: string, extra = {}): Promise<T> => requestOrThrow<T>({ method: 'POST', path: `/codegraph/${action}`, expectedEngine, body: { ...body(), ...extra } })
    async function run(action: Action): Promise<void> {
      if (!live() || working) return
      const token = ++generation
      clearTimeout(timer)
      if (action !== 'read') { working = true; setBusy(action); setNote('') }
      let stage = action
      try {
        if (action === 'auto') {
          const result = await post<{ enabled: boolean }>('auto', { enabled: !snapshot?.sync?.enabled })
          await reactivateProject(source, path, sessionIdRef.current)
          if (live()) setNote(result.enabled ? '已开启自动更新' : '已关闭自动更新')
        } else if (action === 'retry') {
          // A lease refresh alone cannot restart a degraded watcher.
          if (snapshot?.sync?.enabled && snapshot.sync.error) await post('auto', { enabled: true })
          await reactivateProject(source, path, sessionIdRef.current)
        } else if (action === 'sync') {
          const result = await post<{ filesChanged: number; durationMs: number }>('sync')
          if (live()) setNote(result.filesChanged ? `已同步 ${result.filesChanged} 个文件 · ${result.durationMs} ms` : '已是最新')
        } else if (action === 'index') {
          const result = await post<{ started: boolean; alreadyRunning?: boolean; alreadyInitialized?: boolean }>('index', { force: !!snapshot?.initialized })
          if (!result.started && !result.alreadyRunning && !result.alreadyInitialized) throw new Error('无法启动索引任务')
          building = true
          observeIndex(source, path, sessionIdRef.current, true)
        }
        if (!live()) return
        stage = 'read'
        const next = await requestOrThrow<Status>({ method: 'GET', path: '/codegraph/status', query: body(), expectedEngine })
        if (!live() || generation !== token) return
        if (building || next.indexing) observeIndex(source, path, sessionIdRef.current, next.indexing)
        if (building && !next.indexing && next.initialized && next.run?.phase !== 'failed') setNote('索引已更新')
        building = next.indexing
        snapshot = next
        setStatus(next)
        setFailure(undefined)
        const active = next.indexing || next.sync?.syncing || next.sync?.pending
        if (active || next.sync?.enabled) timer = setTimeout(() => void run('read'), active ? 1500 : 10000)
      } catch (error) {
        if (live() && token === generation) setFailure({ action: stage, message: error instanceof Error ? error.message : '请求失败' })
      } finally {
        if (live() && token === generation) { working = false; setBusy(undefined) }
      }
    }
    perform.current = action => void run(action)
    void run('read')
    return () => { disposed = true; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, pathKey, expectedEngine])
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 3800)
    return () => clearTimeout(timer)
  }, [note])

  const sync = status?.sync
  const stats = status?.stats
  const legacy = typeof sync?.enabled !== 'boolean'
  const indexed = status?.initialized
  const indexing = status?.indexing
  const blocked = !!busy || !!indexing || !!sync?.syncing
  const failedBuild = !indexing && status?.run?.phase === 'failed'
  const problem = failure?.message || (failedBuild ? status?.run?.error || '索引失败' : sync?.error)
  const state = failure?.action === 'read' ? '状态未知' : !status ? '正在读取' : indexing ? '正在建立索引' : failedBuild ? '索引失败' : !indexed ? '未创建' : sync?.syncing || busy === 'sync' ? '同步中' : sync?.error ? '同步异常' : sync?.pending ? '待同步' : legacy ? '已创建' : !sync?.enabled ? '手动更新' : sync.watching && sync.lastSyncAt ? '已同步' : '等待监听'
  const root = status?.root || path
  const progress = status?.run?.progress
  const time = sync?.lastSyncAt ? new Date(sync.lastSyncAt) : null
  const build = (): void => { if (indexed) dialog.current?.showModal(); else perform.current('index') }
  const retry = failure?.action ?? (failedBuild ? 'index' : 'retry')
  return <>
    <article className="cg-card">
      <header>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path strokeLinejoin="round" d="M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        <div className="cg-name" title={root}><strong>{root.split(/[\\/]/).filter(Boolean).at(-1) || root}</strong><small>{root}</small></div>
        <div className="cg-state">{state}{time && Number.isFinite(time.getTime()) && <small>上次同步 {time.toLocaleString()}</small>}</div>
      </header>
      {indexed && <dl className="cg-stats">{Object.entries({ 文件: stats?.fileCount, 符号: stats?.nodeCount, 关系: stats?.edgeCount, 索引大小: stats?.dbSizeBytes == null ? undefined : `${(stats.dbSizeBytes / 1048576).toFixed(1)} MB` }).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value?.toLocaleString() ?? '—'}</dd></div>)}</dl>}
      {problem && <div role="alert"><span>{problem}</span><button disabled={!!busy} onClick={() => retry === 'index' ? build() : perform.current(retry)}>重试</button></div>}
      {indexed && !legacy && <div className="cg-auto"><div>自动更新索引<small>项目打开时监听文件变化，自动同步变更。关闭后仍可手动同步。</small></div>
        <button role="switch" aria-label="自动更新索引" aria-checked={!!sync?.enabled} disabled={blocked || failure?.action === 'read'} onClick={() => perform.current('auto')} /></div>}
      {status && <footer>
        <span role="status">{indexing && progress?.total ? `${progress.current} / ${progress.total}` : note}</span>
        {indexed && <button disabled={blocked || failure?.action === 'read'} onClick={build}>重建索引</button>}
        {(!indexed || !legacy) && <button className="cg-outline" disabled={blocked || failure?.action === 'read'} onClick={() => indexed ? perform.current('sync') : build()}>{indexed ? '立即同步' : '创建索引'}</button>}
      </footer>}
    </article>
    <p>{indexed && legacy ? '升级引擎后可管理自动更新和手动同步。' : '索引保存在项目的 .codegraph 目录中。创建或重建索引不会修改源代码。'}</p>
    <dialog ref={dialog} aria-label="重建索引"><h3>重建索引？</h3><p>将删除当前索引并重新扫描整个项目。大型项目可能需要几分钟。</p>
      <footer><button autoFocus onClick={() => dialog.current?.close()}>取消</button><button className="cg-outline" disabled={blocked} onClick={() => { dialog.current?.close(); perform.current('index') }}>确认重建</button></footer>
    </dialog>
  </>
}
