import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { MAX_WORKSPACE_FILE_DOWNLOAD_BYTES, type DeliveryFallbackCandidate } from '@shared/delivery-fallback-contract'
import { MAX_FINAL_RESULT_ASSET_BYTES } from '@shared/final-result'
import { copyFilePaths, revealFile } from '@renderer/core/editor/file-context-actions'
import { getEngineSource, isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { captureSessionFileTarget, saveSessionFile, statSessionDeliveryOriginal, type SessionFileTarget } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'

interface DeliveryOriginal extends DeliveryFallbackCandidate {
  absolutePath: string
  size: number
}

function meetsLimitFailure(candidate: DeliveryFallbackCandidate, size: number): boolean {
  return candidate.reason === 'total-size' || size > MAX_FINAL_RESULT_ASSET_BYTES
}

export function DeliveryOriginalFiles({ sessionId, workspaceRoot, candidates }: {
  sessionId: string
  workspaceRoot?: string | null
  candidates: readonly DeliveryFallbackCandidate[]
}) {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const key = JSON.stringify(candidates)
  const request = useMemo(() => ({ candidates: JSON.parse(key) as DeliveryFallbackCandidate[], sessionId, workspaceRoot, source, ready }), [key, sessionId, workspaceRoot, source, ready])
  const [verified, setVerified] = useState<{ request: typeof request; target: SessionFileTarget; originals: DeliveryOriginal[] }>()
  const currentRequest = useRef<typeof request | undefined>(undefined)
  const saving = useRef(false)

  useEffect(() => {
    if (!request.ready) return
    let disposed = false
    currentRequest.current = request
    void (async () => {
      const target = await captureSessionFileTarget(request.sessionId)
      if (disposed || !target.expectedEngine || target.source !== request.source) return
      const checked = await Promise.allSettled(request.candidates.map(async candidate => {
        const file = await statSessionDeliveryOriginal(target, candidate.path, request.workspaceRoot)
        return meetsLimitFailure(candidate, file.size) ? { ...candidate, absolutePath: file.path, size: file.size } : null
      }))
      const originals = new Map<string, DeliveryOriginal>()
      for (const entry of checked) if (entry.status === 'fulfilled' && entry.value) {
        const file = entry.value
        originals.set(file.absolutePath, file)
      }
      if (!disposed) setVerified({ request, target, originals: [...originals.values()] })
    })().catch(() => { if (!disposed) setVerified(undefined) })
    return () => { disposed = true; currentRequest.current = undefined }
  }, [request])

  if (!verified || verified.request !== request || !verified.target.expectedEngine || !verified.originals.length) return null
  const { target, originals } = verified
  const remote = verified.target.expectedEngine.mode === 'remote'

  const operate = (original: DeliveryOriginal, action: 'copy' | 'save' | 'reveal'): void => {
    if (action === 'save' && saving.current) return
    if (action === 'save') saving.current = true
    void (async () => {
      const file = await statSessionDeliveryOriginal(target, original.path, workspaceRoot)
      if (currentRequest.current !== request || !meetsLimitFailure(original, file.size)) throw new Error('会话或原件已变化，请重新查看文件。')
      if (action === 'copy') await copyFilePaths([file.path])
      else if (action === 'reveal') await revealFile(file.path)
      else {
        if (file.size > MAX_WORKSPACE_FILE_DOWNLOAD_BYTES) throw new Error('远端原件超过 50 MiB，不能在此另存。')
        if ((await saveSessionFile(sessionId, file.path, undefined, target)).saved) toast.success('原件已保存')
      }
    })().catch(error => toast.error(error instanceof Error ? error.message : '无法访问原件，请重试。'))
      .finally(() => { if (action === 'save') saving.current = false })
  }

  return <section className="work-message__body work-delivery-originals" aria-label="登记超限的原件">
    <p className="work-delivery-originals__header">
      <strong className="work-delivery-originals__title">交付登记超限</strong>
      <span className="work-delivery-originals__hint">以下是工作区原件，未登记为成果卡片。</span>
    </p>
    <ul className="work-delivery-originals__list">
      {originals.map(original => {
        const oversizeRemote = remote && original.size > MAX_WORKSPACE_FILE_DOWNLOAD_BYTES
        return <li key={original.absolutePath} className="work-delivery-originals__item">
          <Icon name="file" size={14} className="work-delivery-originals__icon" />
          <div className="work-delivery-originals__meta">
            <span title={original.absolutePath} className="work-message__original-path">{original.path}</span>
            {oversizeRemote ? <span className="work-delivery-originals__note">超过 50 MiB，请在远端工作区取用</span> : null}
          </div>
          <div className="work-delivery-originals__actions">
            {remote
              ? !oversizeRemote
                ? <button type="button" className="work-delivery-originals__action work-delivery-originals__action--primary" onClick={() => operate(original, 'save')}>
                    <Icon name="download" size={13} />
                    <span>另存原件…</span>
                  </button>
                : null
              : <button type="button" className="work-delivery-originals__action work-delivery-originals__action--primary" onClick={() => operate(original, 'reveal')}>
                  <Icon name="folder-outline" size={13} />
                  <span>在资源管理器中显示</span>
                </button>}
            <button type="button" className="work-delivery-originals__action" onClick={() => operate(original, 'copy')}>
              <Icon name="copy" size={13} />
              <span>复制路径</span>
            </button>
          </div>
        </li>
      })}
    </ul>
  </section>
}
