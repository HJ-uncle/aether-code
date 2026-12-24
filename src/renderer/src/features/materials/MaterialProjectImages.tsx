import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { isImageReferenceMime } from '@shared/model-kind'
import { MATERIAL_KINDS, MATERIAL_MAX_FILE_BYTES, type MaterialCard, type MaterialMedia, type MaterialOrigin } from '@shared/project-material-contract'
import { captureSessionFileTarget, listSessionReferenceFiles, readFile } from '@renderer/core/workspace/fs-client'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { readFinalResultAsset, useFinalResultThumbnail } from '../artifacts/useFinalResultAsset'
import type { CanvasImage, CanvasNode } from '../canvas/canvas-board'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { sessionWorkspacePathKey } from '../workspace/workspace-history'
import { MaterialThumbnail } from './MaterialPreview'
import { materialError, verifyMaterialTarget, type MaterialTarget } from './material-ui-scope'
import type { MaterialScope } from './material-store'

const EMPTY_NODES: readonly CanvasNode[] = []
const subscribeEmpty = (): (() => void) => () => {}

const imageMime = (path: string): string | undefined => /\.png$/i.test(path) ? 'image/png' : /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.webp$/i.test(path) ? 'image/webp' : undefined

// List names only after the user chooses this source, then read just the chosen file against the captured binding.
async function readProjectImage(scope: MaterialScope, target: MaterialTarget, path: string): Promise<File> {
  await verifyMaterialTarget(target, scope)
  const mime = imageMime(path), fileTarget = await captureSessionFileTarget(scope.sessionId)
  if (!mime || fileTarget.source !== target.source || fileTarget.bindingEpoch !== scope.bindingEpoch || sessionWorkspacePathKey(fileTarget.root) !== sessionWorkspacePathKey(scope.root)) throw new Error('所选图片不在当前项目绑定中。')
  const file = await readFile(path, fileTarget)
  await verifyMaterialTarget(target, scope)
  if (!file.isBinary || file.truncated || file.tooLarge || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MATERIAL_MAX_FILE_BYTES) throw new Error('图片为空、超出读取上限或内容不完整。请从本地选择完整原件。')
  let bytes = file.bytes
  if (!bytes && file.base64 && file.base64.length === Math.ceil(file.size / 3) * 4) bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0)).buffer
  if (!bytes || bytes.byteLength !== file.size) throw new Error('项目图片内容不完整。')
  return new File([bytes], path.split(/[\\/]/).at(-1) || '参考图', { type: mime })
}

async function readCanvasImage(scope: MaterialScope, target: MaterialTarget, result: FinalResult, item: FinalResultItem, prompt?: string): Promise<{ file: File; origin: MaterialOrigin }> {
  if (result.sessionId !== scope.sessionId || !result.items.includes(item) || item.kind !== 'image') throw new Error('这张图片不属于当前会话的输出。')
  if (!isImageReferenceMime(item.mimeType) || item.size > MATERIAL_MAX_FILE_BYTES) throw new Error('素材仅支持不超过 20 MiB 的 PNG、JPEG 或 WebP 原图。')
  await verifyMaterialTarget(target, scope)
  const asset = await readFinalResultAsset(result, item, target.source)
  await verifyMaterialTarget(target, scope)
  return {
    file: new File([asset.bytes], item.name, { type: asset.mimeType }),
    origin: { sessionId: result.sessionId, runId: result.runId, assetId: item.assetId, prompt }
  }
}

interface CanvasAssetCandidate {
  key: string
  result: FinalResult
  item: FinalResultItem
  prompt?: string
  title: string
}

function CanvasAssetTile({ candidate, disabled, onPick }: {
  candidate: CanvasAssetCandidate
  disabled: boolean
  onPick: () => void
}): JSX.Element {
  const thumb = useFinalResultThumbnail(candidate.result, candidate.item, true)
  return (
    <button type="button" className="material-asset-card" disabled={disabled} onClick={onPick} title={candidate.title}>
      <span className="material-asset-card__thumb">
        {thumb.url ? <img src={thumb.url} alt={candidate.title} draggable={false} /> : <Icon name="image" size={18} aria-hidden="true" />}
      </span>
      <span className="material-asset-card__meta">
        <strong>{candidate.title}</strong>
        <small>{candidate.prompt ? candidate.prompt.slice(0, 36) : '画布输出图'}</small>
      </span>
    </button>
  )
}

type AssetSourceTab = 'canvas' | 'library' | 'files'

export function MaterialAssetPickerDialog({ open, scope, target, cards, existingSha256s, disabled, onClose, onReuse, onFile }: {
  open: boolean
  scope: MaterialScope
  target: MaterialTarget
  cards: readonly MaterialCard[]
  existingSha256s: ReadonlySet<string>
  disabled: boolean
  onClose: () => void
  onReuse: (media: MaterialMedia) => void
  onFile: (getFile: () => Promise<{ file: File; origin?: MaterialOrigin }>) => void
}): JSX.Element | null {
  const canvas = useSessionCanvas(open)
  const board = canvas?.board ?? null
  const nodes = useSyncExternalStore(
    listener => board ? board.subscribe(listener) : subscribeEmpty(),
    () => board ? board.snapshot().nodes : EMPTY_NODES
  )
  const canvasItems = useMemo<CanvasAssetCandidate[]>(() => {
    const seen = new Set<string>()
    const list: CanvasAssetCandidate[] = []
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]
      if (node.kind !== 'image' || node.input || node.result.sessionId !== scope.sessionId) continue
      const imgNode = node as CanvasImage
      for (const item of imgNode.result.items) {
        if (item.kind !== 'image' || !isImageReferenceMime(item.mimeType) || item.size > MATERIAL_MAX_FILE_BYTES) continue
        const key = `${imgNode.result.runId}:${item.assetId}`
        if (seen.has(key)) continue
        seen.add(key)
        list.push({
          key,
          result: imgNode.result,
          item,
          prompt: item.imageFrame?.prompt ?? imgNode.legacyPrompt,
          title: item.name
        })
      }
    }
    return list
  }, [nodes, scope.sessionId])

  const defaultTab: AssetSourceTab = canvasItems.length > 0 ? 'canvas' : cards.some(c => !c.archived) ? 'library' : 'files'
  const [tab, setTab] = useState<AssetSourceTab>(defaultTab)
  const [query, setQuery] = useState('')
  const [paths, setPaths] = useState<string[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setQuery('')
    setError('')
    setTab(canvasItems.length > 0 ? 'canvas' : cards.some(c => !c.archived) ? 'library' : 'files')
  }, [open])

  useEffect(() => {
    if (!open || tab !== 'files') return
    const scan = new AbortController()
    setPaths(null); setError('')
    void (async () => {
      await verifyMaterialTarget(target, scope); scan.signal.throwIfAborted()
      const entries = await listSessionReferenceFiles(scope.sessionId, scan.signal)
      await verifyMaterialTarget(target, scope); scan.signal.throwIfAborted()
      setPaths(entries.filter(path => imageMime(path) && !path.split(/[\\/]/).some(part => part.startsWith('.'))))
    })().catch(err => { if (!scan.signal.aborted) setError(materialError(err)) })
    return () => scan.abort()
  }, [open, tab, scope, target])

  if (!open) return null
  const needle = query.trim().toLocaleLowerCase()

  const filteredCanvas = canvasItems.filter(item =>
    !needle || item.title.toLocaleLowerCase().includes(needle) || (item.prompt?.toLocaleLowerCase().includes(needle) ?? false)
  ).slice(0, 60)

  const libraryItems = cards
    .filter(card => !card.archived)
    .flatMap(card => card.images.map(image => ({
      key: `${card.id}/${image.id}`,
      cardName: card.name,
      kindLabel: MATERIAL_KINDS[card.kind],
      caption: image.label || image.name,
      alreadyAdded: existingSha256s.has(image.sha256),
      image
    })))
    .filter(item => !needle || `${item.cardName} ${item.kindLabel} ${item.caption}`.toLocaleLowerCase().includes(needle))
    .slice(0, 80)

  const filteredFiles = (paths ?? []).filter(path => !needle || path.toLocaleLowerCase().includes(needle)).slice(0, 100)
  const loadingFiles = tab === 'files' && !paths && !error

  return (
    <Dialog title="从资产添加" width={640} open onClose={onClose} className="material-asset-dialog">
      <div className="material-asset-picker">
        <div className="material-asset-tabs" role="tablist" aria-label="资产来源">
          <button type="button" role="tab" aria-selected={tab === 'canvas'} className={`material-kind-tab${tab === 'canvas' ? ' is-active' : ''}`} onClick={() => { setTab('canvas'); setError('') }}>
            当前画布 <span>{canvasItems.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'library'} className={`material-kind-tab${tab === 'library' ? ' is-active' : ''}`} onClick={() => { setTab('library'); setError('') }}>
            素材库图片 <span>{cards.filter(c => !c.archived).reduce((sum, c) => sum + c.images.length, 0)}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'files'} className={`material-kind-tab${tab === 'files' ? ' is-active' : ''}`} onClick={() => { setTab('files'); setError('') }}>
            {scope.isDefault ? '工作区图片' : '项目图片'}
          </button>
        </div>

        <input
          type="search"
          className="material-input"
          aria-label="筛选资产图片"
          placeholder={tab === 'canvas' ? '按文件名或提示词筛选画布输出图' : tab === 'library' ? '按素材名称或类型筛选' : '按路径筛选工作区图片'}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />

        {error && <div className="material-error-bar" role="alert"><span className="material-error"><ErrorText message={error} /></span></div>}

        <div className="material-asset-body">
          {tab === 'canvas' && (
            filteredCanvas.length ? (
              <div className="material-asset-grid">
                {filteredCanvas.map(candidate => (
                  <CanvasAssetTile
                    key={candidate.key}
                    candidate={candidate}
                    disabled={disabled}
                    onPick={() => {
                      onClose()
                      onFile(() => readCanvasImage(scope, target, candidate.result, candidate.item, candidate.prompt))
                    }}
                  />
                ))}
              </div>
            ) : (
              <div className="material-empty-card">
                <strong>当前画布暂无可选输出图</strong>
                <span>在当前会话的 AI 画布生成图片后，可在这里一键添加为素材参考图。</span>
              </div>
            )
          )}

          {tab === 'library' && (
            libraryItems.length ? (
              <div className="material-asset-grid">
                {libraryItems.map(item => (
                  <button
                    key={item.key}
                    type="button"
                    className="material-asset-card"
                    disabled={disabled || item.alreadyAdded}
                    title={item.alreadyAdded ? '这张图已经在当前素材卡中' : `${item.cardName} · ${item.caption}`}
                    onClick={() => {
                      onReuse(item.image)
                      onClose()
                    }}
                  >
                    <MaterialThumbnail scope={scope} target={target} media={item.image} className="material-asset-card__thumb" />
                    <span className="material-asset-card__meta">
                      <strong>{item.cardName}</strong>
                      <small>{item.alreadyAdded ? '已在当前卡中' : `${item.kindLabel} · ${item.caption}`}</small>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="material-empty-card">
                <strong>素材库暂无可复用的图片</strong>
                <span>可以先从本地或当前画布添加图片。</span>
              </div>
            )
          )}

          {tab === 'files' && (
            loadingFiles ? (
              <div className="material-empty-card" role="status">正在读取工作区图片列表…</div>
            ) : filteredFiles.length ? (
              <div className="material-asset-file-list">
                {filteredFiles.map(path => (
                  <button
                    key={path}
                    type="button"
                    className="material-asset-file-row"
                    disabled={disabled}
                    onClick={() => {
                      onClose()
                      onFile(async () => ({ file: await readProjectImage(scope, target, path) }))
                    }}
                  >
                    <Icon name="image" size={14} />
                    <span title={path}>{path}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="material-empty-card">
                <strong>没有匹配的工作区图片</strong>
                <span>仅展示当前工作区内的 PNG、JPEG 或 WebP 图片。</span>
              </div>
            )
          )}
        </div>
      </div>
    </Dialog>
  )
}
