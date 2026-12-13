import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { listMediaAssets, type MediaAssetRecord } from '@renderer/core/engine/media'
import { Icon } from '@renderer/ui/icons'
import { Select } from '@renderer/ui/Select'
import { FileGlyph } from '../explorer/FileGlyph'
import { SessionArtifacts, type SessionArtifactsProps } from './SessionArtifacts'
import { FinalResult } from './FinalResult'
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
  const [viewFallbackChanges, setViewFallbackChanges] = useState(false)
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
  const [dismissedReview, setDismissedReview] = useState('')
  const [choice, setChoice] = useState<{ requestKey: string; deliveryKey: string; runId: string; itemId?: string }>()
  const local = choice?.requestKey === requestKey && choice.deliveryKey === catalog.deliveryKey &&
    catalog.results.some(result => result.runId === choice.runId &&
      (!choice.itemId || result.items.some(item => item.id === choice.itemId))) ? choice : undefined
  const requested = finalSelection?.sessionId === sessionId ? finalSelection : null
  const defaultResult = catalog.latestDelivery ?? catalog.current ?? catalog.results[0]
  const validRequest = requested && catalog.results.some(result => result.runId === requested.runId &&
    result.items.some(item => item.id === requested.itemId)) ? requested : null
  const selectedRun = local?.runId ?? validRequest?.runId ?? defaultResult?.runId
  const result = selectedRun ? catalog.results.find(candidate => candidate.runId === selectedRun) : undefined
  const selectedItemId = local ? local.itemId : validRequest?.itemId
  const invalidRequest = !local && !!requested && !validRequest
  const firstItem = result?.items[0]
  const item = selectedItemId
    ? result?.items.find(candidate => candidate.id === selectedItemId)
    : !invalidRequest && firstItem && !publishedMediaFormat(firstItem) ? firstItem : undefined
  const reviewing = !requested && selection?.sessionId === sessionId && reviewKey !== dismissedReview
  if (reviewing) return <div className="work-artifacts-workspace work-artifacts-workspace--review">
    <SessionArtifacts {...props} onBackToResults={() => setDismissedReview(reviewKey)} />
  </div>
  // A session can contain real file changes even when the model did not
  // publish a `deliver_files` manifest (for example an interrupted run or a
  // legacy engine). Keep those files reachable from 成果 instead of showing
  // an empty final-delivery panel. The change ledger remains the source of
  // truth here; it is deliberately labelled as file changes rather than as a
  // fabricated final delivery.
  if (!requested && !catalog.current && !catalog.results.length) {
    if (mediaAssets.length > 0 && !viewFallbackChanges) {
      return <section className="work-artifacts-workspace" aria-label="本会话成果" data-final-result-session={sessionId} data-media-deliverables="true">
        <header className="work-artifacts-workspace__toolbar">
          <span className="work-artifacts-workspace__mode">媒体成片与音视频成果</span>
          <span>{mediaAssets.length} 项</span>
          <button type="button" className="btn btn--sm" onClick={() => setViewFallbackChanges(true)}>查看文件改动</button>
        </header>
        <div className="work-artifacts-workspace__media-list">
          {mediaAssets.map(asset => {
            const result = archivedMediaResult(asset)
            return result ? <FinalDeliverables key={asset.assetId} result={result} positions={positions} />
              : <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} positions={positions} />
          })}
        </div>
      </section>
    }
    return <section className="work-artifacts-workspace work-artifacts-workspace--changes-fallback"
      aria-label="本会话成果" data-final-result-fallback="changes">
      {mediaAssets.length > 0 && (
        <header className="work-artifacts-workspace__toolbar">
          <span className="work-artifacts-workspace__mode">工作区文件改动</span>
          <button type="button" className="btn btn--sm btn--primary" onClick={() => setViewFallbackChanges(false)}>
            音视频成果 ({mediaAssets.length})
          </button>
        </header>
      )}
      <SessionArtifacts {...props} />
    </section>
  }
  const options = [{ value: '', label: defaultResult && defaultResult.runId === catalog.current?.runId ? '本轮成果' : '最近成果', description: defaultResult ? `${defaultResult.items.length} 个交付物` : '本轮尚未发布交付物' },
    ...catalog.results.filter(entry => entry.runId !== defaultResult?.runId).map(entry => ({ value: entry.runId,
      label: new Date(entry.publishedAt).toLocaleString(),
      description: entry.items.length ? entry.items.map(file => file.name).join('、') : '本轮仅有文字回复' }))]
  const selectRun = (runId: string): void => { setViewMediaDeliverables(false); setChoice({ requestKey, deliveryKey: catalog.deliveryKey, runId: runId || defaultResult?.runId || '' }) }
  return <section className="work-artifacts-workspace" aria-label="本会话成果" data-final-result-session={sessionId}>
    <header className="work-artifacts-workspace__toolbar">
      <span className="work-artifacts-workspace__mode">交付成果</span>
      <Select ariaLabel="选择交付轮次" value={result?.runId === defaultResult?.runId ? '' : result?.runId ?? ''} options={options} onChange={selectRun} disabled={!active} />
      <span>{result?.items.length ?? 0} 个交付物</span>
      {mediaAssets.length > 0 && (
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
    {viewMediaDeliverables && mediaAssets.length > 0 ? (
      <div className="work-artifacts-workspace__media-list">
        {mediaAssets.map(asset => {
          const result = archivedMediaResult(asset)
          return result ? <FinalDeliverables key={asset.assetId} result={result} positions={positions} />
            : <MediaAssetPlayer key={asset.assetId} sessionId={sessionId} asset={asset} positions={positions} />
        })}
      </div>
    ) : result?.items.length ? <div className="work-artifacts-workspace__split">
      <nav className="work-artifacts-workspace__files" data-scroll-axis="x" aria-label="本轮交付物">
        {result.items.map(entry => <button key={entry.id} type="button" data-final-result-item={entry.id} aria-current={entry.id === item?.id ? 'true' : undefined}
          title={entry.path} disabled={!active} onClick={() => setChoice({ requestKey, deliveryKey: catalog.deliveryKey, runId: result.runId, itemId: entry.id })}>
          <FileGlyph name={finalResultPreviewFormat(entry)} size={16} /><span>{entry.name}</span>
        </button>)}
      </nav>
      {item ? <FinalResult result={result} itemId={item.id} active={active && props.ready} /> : <div className="work-final-result__status" role="status">
        {invalidRequest ? '所选交付物不在本轮发布清单中。' : '选择交付物以预览。'}
      </div>}
    </div> : <div className="work-artifacts-workspace__empty" role="status"><Icon name="file-check" size={28} />
      <strong>{result ? '本轮没有文件交付物' : '本轮尚无成果'}</strong>
      <span>{result ? '本轮结果已在对话中回复。' : props.streaming ? '完成后，最终交付的文件和图片会显示在这里。' : '明确交付的文件和图片会显示在这里。'}</span>
    </div>}
  </section>
}
