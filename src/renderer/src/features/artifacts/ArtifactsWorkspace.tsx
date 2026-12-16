import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX } from 'react'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { listMediaAssets, type MediaAssetRecord } from '@renderer/core/engine/media'
import { Icon } from '@renderer/ui/icons'
import { SessionPanelDivider } from '@renderer/ui/PaneDivider'
import { Select } from '@renderer/ui/Select'
import { FileGlyph } from '../explorer/FileGlyph'
import { SessionArtifacts, type SessionArtifactsProps } from './SessionArtifacts'
import { FinalResult } from './FinalResult'
import { RevertNotice } from './RevertNotice'
import { FinalDeliverables } from './FinalDeliverables'
import { MediaAssetPlayer } from './MediaAssetPlayer'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { sessionFinalResultCatalog, type FinalResultSelection } from './final-results'
import { finalResultPreviewFormat, publishedMediaFormat } from './final-result-preview-format'
import './final-result.css'

export type { FinalResultSelection } from './final-results'
export interface ArtifactsWorkspaceProps extends SessionArtifactsProps {
  finalSelection?: FinalResultSelection | null
}

export function ArtifactsWorkspace(props: ArtifactsWorkspaceProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  return <ScopedArtifactsWorkspace key={JSON.stringify([source, props.sessionId])} {...props} />
}

function ScopedArtifactsWorkspace({ finalSelection, ...props }: ArtifactsWorkspaceProps): JSX.Element {
  const { sessionId, messages, selection, active = true } = props
  const localPositions = useRef(new Map<string, number>()).current
  const positions = localPositions
  const catalog = useMemo(() => sessionFinalResultCatalog(messages, sessionId), [messages, sessionId])
  const canvas = useSessionCanvas()
  const publicationVersion = canvas?.sessionId === sessionId ? canvas.version : 0
  const archivedMediaResults = useMemo(() => {
    const results = new Map<string, (typeof catalog.results)[number]>()
    const publications = canvas?.sessionId === sessionId ? [...canvas.publications(), ...catalog.results] : catalog.results
    for (const result of publications) for (const item of result.items) {
      if (item.mediaAssetId) results.set(`${item.mediaAssetId}:${item.sha256}`, { ...result, items: [item] })
    }
    return results
  }, [catalog.results, canvas, sessionId, publicationVersion])
  const archivedMediaResult = (asset: MediaAssetRecord) => archivedMediaResults.get(`${asset.assetId}:${asset.sha256}`)
  const [mediaAssets, setMediaAssets] = useState<MediaAssetRecord[]>([])
  const [mediaVersion, setMediaVersion] = useState(0)
  const [viewMediaDeliverables, setViewMediaDeliverables] = useState(false)
  const [manualView, setManualView] = useState<{ scopeKey: string; view: 'deliverables' | 'changes' }>()
  useEffect(() => {
    const onUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail
      if (!detail?.sessionId || detail.sessionId === sessionId) {
        setMediaVersion(v => v + 1)
      }
    }
    window.addEventListener('aether:media-assets-updated', onUpdated)
    return () => window.removeEventListener('aether:media-assets-updated', onUpdated)
  }, [sessionId])
  const [navOpen, setNavOpen] = useState<boolean>(() => {
    try { return window.localStorage.getItem('aether:work-artifacts-nav-open') !== 'false' } catch { return true }
  })
  const [navRatio, setNavRatioState] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('aether:work-artifacts-nav-ratio'))
      if (Number.isFinite(saved) && saved >= 20 && saved <= 52) return saved
    } catch { /* ignore storage errors */ }
    return 30
  })
  const toggleNav = useCallback((open: boolean) => {
    setNavOpen(open)
    try { window.localStorage.setItem('aether:work-artifacts-nav-open', open ? 'true' : 'false') } catch { /* ignore storage errors */ }
  }, [])
  const setNavRatio = useCallback((next: number | ((previous: number) => number)) => {
    setNavRatioState(previous => {
      const raw = typeof next === 'function' ? next(previous) : next
      const clamped = Math.min(52, Math.max(20, Math.round(raw * 10) / 10))
      try { window.localStorage.setItem('aether:work-artifacts-nav-ratio', String(clamped)) } catch { /* ignore storage errors */ }
      return clamped
    })
  }, [])
  useEffect(() => {
    if (!active || !props.ready) return
    let mounted = true
    const source = getEngineSource()
    void listMediaAssets(sessionId)
      .then(list => {
        if (mounted && source === getEngineSource()) {
          setMediaAssets(list.filter(a => a.kind === 'video' || a.kind === 'audio'))
        }
      })
      .catch(() => {
        if (mounted && source === getEngineSource()) setMediaAssets([])
      })
    return () => { mounted = false }
  }, [active, props.ready, sessionId, mediaVersion])
  const requestKey = JSON.stringify(finalSelection?.sessionId === sessionId ? finalSelection : null)
  const reviewKey = JSON.stringify(selection?.sessionId === sessionId ? selection : null)
  const viewScopeKey = `${requestKey}|${reviewKey}`
  const deliverableResults = useMemo(() => catalog.results.filter(entry => entry.items.length > 0), [catalog.results])
  const hasDeliverables = deliverableResults.length > 0
  const hasMedia = mediaAssets.length > 0
  const [choice, setChoice] = useState<{ requestKey: string; deliveryKey: string; runId: string; itemId?: string }>()
  const local = choice?.requestKey === requestKey && choice.deliveryKey === catalog.deliveryKey &&
    deliverableResults.some(result => result.runId === choice.runId &&
      (!choice.itemId || result.items.some(item => item.id === choice.itemId))) ? choice : undefined
  const requested = finalSelection?.sessionId === sessionId ? finalSelection : null
  const defaultResult = deliverableResults.find(entry => entry.runId === catalog.latestDelivery?.runId) ?? deliverableResults[0]
  const validRequest = requested && deliverableResults.some(result => result.runId === requested.runId &&
    result.items.some(item => item.id === requested.itemId)) ? requested : null
  const selectedRun = local?.runId ?? validRequest?.runId ?? defaultResult?.runId
  const result = selectedRun ? deliverableResults.find(candidate => candidate.runId === selectedRun) : undefined
  const selectedItemId = local ? local.itemId : validRequest?.itemId
  const invalidRequest = !local && !!requested && !validRequest
  const firstItem = result?.items[0]
  const item = selectedItemId
    ? result?.items.find(candidate => candidate.id === selectedItemId)
    : !invalidRequest && firstItem && !publishedMediaFormat(firstItem) ? firstItem : undefined
  const hasAnyFinalOutput = hasDeliverables || hasMedia || !!requested

  // No actual file deliverables or media assets: show file changes directly
  // without an empty final-delivery screen or a dead-end back button.
  if (!hasAnyFinalOutput) {
    return <section className="work-artifacts-workspace work-artifacts-workspace--changes-fallback"
      aria-label="本会话成果" data-final-result-session={sessionId} data-final-result-fallback="changes">
      <RevertNotice sessionId={sessionId} />
      <SessionArtifacts {...props} />
    </section>
  }

  const defaultView: 'deliverables' | 'changes' = !requested && selection?.sessionId === sessionId ? 'changes' : 'deliverables'
  const activeView = manualView?.scopeKey === viewScopeKey ? manualView.view : defaultView
  const switchView = (view: 'deliverables' | 'changes'): void => setManualView({ scopeKey: viewScopeKey, view })
  const viewTabs = <div className="work-artifacts-workspace__tabs" role="group" aria-label="成果视图切换">
    <button type="button" className="work-artifacts-workspace__tab" aria-pressed={activeView === 'deliverables'} onClick={() => switchView('deliverables')}>
      成果
    </button>
    <button type="button" className="work-artifacts-workspace__tab" aria-pressed={activeView === 'changes'} onClick={() => switchView('changes')}>
      文件改动
    </button>
  </div>

  if (activeView === 'changes') {
    return <section className="work-artifacts-workspace work-artifacts-workspace--review"
      aria-label="本会话成果" data-final-result-session={sessionId}>
      <header className="work-artifacts-workspace__toolbar">
        {viewTabs}
      </header>
      <RevertNotice sessionId={sessionId} />
      <SessionArtifacts {...props} />
    </section>
  }

  if (!hasDeliverables && hasMedia && !requested) {
    return <section className="work-artifacts-workspace" aria-label="本会话成果" data-final-result-session={sessionId} data-media-deliverables="true">
      <header className="work-artifacts-workspace__toolbar">
        {viewTabs}
        <span>{mediaAssets.length} 项音视频成果</span>
      </header>
      <RevertNotice sessionId={sessionId} />
      <div className="work-artifacts-workspace__media-list">
        {mediaAssets.map(asset => {
          const mediaResult = archivedMediaResult(asset)
          return mediaResult ? <FinalDeliverables key={asset.assetId} result={mediaResult} positions={positions} />
            : <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} positions={positions} />
        })}
      </div>
    </section>
  }

  const options = defaultResult ? [
    { value: '', label: defaultResult.runId === catalog.current?.runId ? '本轮成果' : '最近成果', description: `${defaultResult.items.length} 个交付物` },
    ...deliverableResults.filter(entry => entry.runId !== defaultResult.runId).map(entry => ({ value: entry.runId,
      label: new Date(entry.publishedAt).toLocaleString(),
      description: entry.items.map(file => file.name).join('、') })),
  ] : []
  const selectRun = (runId: string): void => { setViewMediaDeliverables(false); setChoice({ requestKey, deliveryKey: catalog.deliveryKey, runId: runId || defaultResult?.runId || '' }) }
  return <section className="work-artifacts-workspace" aria-label="本会话成果" data-final-result-session={sessionId}>
    <header className="work-artifacts-workspace__toolbar">
      {viewTabs}
      {options.length > 0 && (
        <Select ariaLabel="选择交付轮次" value={result?.runId === defaultResult?.runId ? '' : result?.runId ?? ''} options={options} onChange={selectRun} disabled={!active} />
      )}
      <span>{result?.items.length ?? 0} 个交付物</span>
      {hasMedia && (
        <button
          type="button"
          className={`btn btn--sm${viewMediaDeliverables ? ' btn--primary' : ''}`}
          onClick={() => setViewMediaDeliverables(v => !v)}
          data-testid="toggle-media-deliverables"
        >
          音视频成果 ({mediaAssets.length})
        </button>
      )}
    </header>
    <RevertNotice sessionId={sessionId} />
    {viewMediaDeliverables && mediaAssets.length > 0 ? (
      <div className="work-artifacts-workspace__media-list">
        {mediaAssets.map(asset => {
          const result = archivedMediaResult(asset)
          return result ? <FinalDeliverables key={asset.assetId} result={result} positions={positions} />
            : <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} positions={positions} />
        })}
      </div>
    ) : result?.items.length ? <div className={`work-artifacts-workspace__split${navOpen ? '' : ' work-artifacts-workspace__split--collapsed'}`} data-split-container="true" style={{ '--work-panel-split-ratio': `${navRatio}%` } as CSSProperties}>
      {navOpen ? (
        <>
          <nav className="work-artifacts-workspace__files" data-scroll-axis="x" aria-label="本轮交付物">
            {result.items.map(entry => <button key={entry.id} type="button" data-final-result-item={entry.id} aria-current={entry.id === item?.id ? 'true' : undefined}
              title={entry.path} disabled={!active} onClick={() => setChoice({ requestKey, deliveryKey: catalog.deliveryKey, runId: result.runId, itemId: entry.id })}>
              <FileGlyph name={finalResultPreviewFormat(entry)} size={16} /><span>{entry.name}</span>
            </button>)}
          </nav>
          <div className="work-files-workspace__divider-wrap">
            <SessionPanelDivider ratio={navRatio} setRatio={setNavRatio} label="调整交付物列表与预览宽度" min={20} max={52} />
            <button
              type="button"
              className="work-files-workspace__tree-toggle"
              title="收起成果列表"
              aria-label="收起成果列表"
              onClick={() => toggleNav(false)}
            >
              <Icon name="chevron-left" size={13} />
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          className="work-files-workspace__tree-toggle work-files-workspace__tree-toggle--collapsed"
          title="展开成果列表"
          aria-label="展开成果列表"
          onClick={() => toggleNav(true)}
        >
          <Icon name="chevron-right" size={13} />
        </button>
      )}
      {item ? <FinalResult result={result} itemId={item.id} active={active && props.ready} /> : <div className="work-final-result__status" role="status">
        {invalidRequest ? '所选交付物不在本轮发布清单中。' : '选择交付物以预览。'}
      </div>}
    </div> : <div className="work-artifacts-workspace__empty" role="status"><Icon name="file-check" size={28} />
      <strong>{result ? '本轮没有文件交付物' : '本轮尚无成果'}</strong>
      <span>{result ? '本轮结果已在对话中回复。' : props.streaming ? '完成后，最终交付的文件和图片会显示在这里。' : '明确交付的文件和图片会显示在这里。'}</span>
    </div>}
  </section>
}
