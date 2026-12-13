import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import type { FinalResult, FinalResultItem, ImageAssetLocator } from '@shared/final-result'
import { ActionMenu, type ActionMenuItem } from '@renderer/ui/ActionMenu'
import { Icon } from '@renderer/ui/icons'
import { useFinalAssetUrl, useFinalResultAsset, useFinalResultThumbnail } from '../artifacts/useFinalResultAsset'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import {
  canvasPublishedImageLinks,
  chooseImagePreviewBranch,
  imagePreviewNeighbors,
  imagePreviewReference,
  imagePreviewTrail,
  type CanvasBoard,
  type ImagePreviewChoices
} from './canvas-board'
import './canvas-viewer-related.css'

type StartingImage =
  { initialId: string; initialRef?: never } | { initialRef: ImageAssetLocator; initialId?: never }
type Props = StartingImage & {
  board: CanvasBoard
  sessionId?: string
  /** 对话交付组按清单顺序导航；未提供时保留画布的来源链与分支选择。 */
  delivery?: { result: FinalResult; items: FinalResultItem[]; selectedIndex: number }
  onClose: () => void
}
type Route = { anchor: string; current: string; choices?: ImagePreviewChoices }
type OriginalImage = { id: string; result: FinalResult; item: FinalResultItem }

export function CanvasImageViewer({
  board,
  initialId,
  initialRef,
  sessionId,
  delivery,
  onClose
}: Props): JSX.Element | null {
  const getImages = useCallback(() => board.previewImages(sessionId), [board, sessionId])
  const images = useSyncExternalStore(board.subscribe, getImages)
  const links = useMemo(() => canvasPublishedImageLinks(images), [images])
  const start = initialRef ? imagePreviewReference(images, initialRef)?.id : initialId
  const [route, setRoute] = useState<Route>()
  const anchor = route?.anchor ?? start
  const sourceTrail = useMemo(
    () => (anchor ? imagePreviewTrail(images, anchor, route?.choices, links) : []),
    [images, anchor, route?.choices, links]
  )
  const deliveryTrail = useMemo<OriginalImage[]>(
    () => delivery?.items.map(item => ({
      id: `${delivery.result.runId}:${item.assetId}`,
      result: delivery.result,
      item
    })) ?? [],
    [delivery]
  )
  const [deliveryIndex, setDeliveryIndex] = useState(delivery?.selectedIndex ?? 0)
  const index = sourceTrail.findIndex((node) => node.id === (route?.current ?? start))
  useEffect(() => {
    if (!delivery && index < 0) onClose()
  }, [delivery, index, onClose])
  if (delivery) {
    return <Original
      trail={deliveryTrail}
      index={deliveryIndex}
      onChoose={(id) => setDeliveryIndex(deliveryTrail.findIndex(node => node.id === id))}
      onClose={onClose}
    />
  }
  if (index < 0 || !anchor) return null
  const selected = sourceTrail[index]
  return (
    <Original
      trail={sourceTrail.map(node => ({ id: node.id, result: node.result, item: node.result.items[0] }))}
      index={index}
      neighbors={imagePreviewNeighbors(links, selected.id)}
      onChoose={(current) => setRoute({ anchor, choices: route?.choices, current })}
      onBranch={(current) => {
        const choices = chooseImagePreviewBranch(sourceTrail, selected.id, current, links)
        if (choices) setRoute({ current, anchor: current, choices })
      }}
      onClose={onClose}
    />
  )
}

function Original({
  trail,
  index,
  neighbors,
  onChoose,
  onBranch,
  onClose
}: {
  trail: OriginalImage[]
  index: number
  neighbors?: ReturnType<typeof imagePreviewNeighbors>
  onChoose: (id: string) => void
  onBranch?: (id: string) => void
  onClose: () => void
}): JSX.Element {
  const node = trail[index],
    item = node.item
  const { asset, error, current, retry } = useFinalResultAsset(node.result, item, true),
    src = useFinalAssetUrl(asset)
  const { url: thumbnailSrc } = useFinalResultThumbnail(node.result, item, false, true)
  const items: ActionMenuItem[] = []
  for (const direction of ['previous', 'next'] as const) {
    if (!neighbors || neighbors[direction].length < 2) continue
    const prefix = direction === 'previous' ? '来源' : '派生'
    for (const [offset, neighbor] of neighbors[direction].entries()) {
      const original = neighbor.result.items[0],
        prompt = (original.imageFrame?.prompt ?? neighbor.legacyPrompt)
          ?.replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
      items.push({
        id: direction + ':' + neighbor.id,
        label: prefix + ' ' + (offset + 1) + ' · ' + (prompt || original.name),
        icon: direction === 'previous' ? 'chevron-left' : 'chevron-right',
        description: prompt ? original.name : undefined,
        separatorBefore: offset === 0 && items.length > 0,
        onSelect: () => onBranch?.(neighbor.id)
      })
    }
  }
  const nav =
    trail.length > 1
      ? {
          canPrevious: index > 0,
          canNext: index + 1 < trail.length,
          onPrevious: () => {
            if (index > 0) onChoose(trail[index - 1].id)
          },
          onNext: () => {
            if (index + 1 < trail.length) onChoose(trail[index + 1].id)
          },
          positionLabel: index + 1 + ' / ' + trail.length
        }
      : {}
  return (
    <ImageViewerDialog
      src={src ?? null}
      placeholderSrc={thumbnailSrc ?? null}
      title={item.name}
      immutableAssetKey={JSON.stringify([
        node.result.sessionId,
        node.result.runId,
        item.assetId,
        item.sha256
      ])}
      imageIdentity={node.id}
      originalReference={
        asset && current
          ? {
              bytes: asset.bytes,
              mimeType: asset.mimeType,
              source: { runId: node.result.runId, assetId: item.assetId }
            }
          : undefined
      }
      filePath={item.path}
      onClose={onClose}
      loadError={error}
      onRetry={current && error ? retry : undefined}
      relatedControl={
        items.length ? (
          <span className="canvas-viewer-related">
            <ActionMenu
              label="关联图片"
              items={items}
              panelClassName="canvas-viewer-related__menu"
              icon={
                <>
                  <Icon name="source-branch" size={14} />
                  <span>关联图片</span>
                  <Icon name="chevron-down" size={11} />
                </>
              }
            />
          </span>
        ) : undefined
      }
      {...nav}
    />
  )
}
