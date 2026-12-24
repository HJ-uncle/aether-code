import { useId, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import type { EngineModel } from '@renderer/core/engine/models'
import { MEDIA_ASPECT_RATIOS, mediaPixelPresets, type ResolutionPreset } from '@renderer/core/engine/media-resolution-contract'
import { mediaTurnFieldLimit, type MediaTurnDraft, type MediaTurnModels } from '@renderer/core/engine/media-turn-draft'
import { mediaAspectPair, mediaPixelPair, readMediaResolutionDraft, sameMediaRatio } from '@shared/media-resolution'
import { MEDIA_TURN_FIELDS, MEDIA_TURN_SLOTS, type MediaTurnField, type MediaTurnSlot } from '@shared/media-turn-overrides-contract'
import { VIDEO_OPERATION_CONSTRAINTS, directMediaSlotOf, type AudioMediaConfig, type ImageMediaConfig, type VideoMediaConfig } from '@shared/model-kind'
import { MediaPresetInput, mediaAspectPresets, mediaQualityPresets, mediaTextPresets } from '@renderer/features/models/MediaPresetInput'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import './media-turn-parameters.css'

const slotLabels: Record<MediaTurnSlot, string> = { image: '图像', video: '视频', audioTts: '配音', audioMusic: '音乐' }
const fieldLabels: Record<MediaTurnField, string> = {
  aspectRatio: '画幅', size: '像素尺寸', quality: '画质', resolution: '清晰度', duration: '时长', voiceId: '音色 ID', speed: '语速', outputFormat: '输出格式'
}
const optionalFields: Partial<Record<MediaTurnSlot, readonly MediaTurnField[]>> = {
  image: ['quality'], video: ['resolution'], audioTts: ['speed'], audioMusic: ['outputFormat']
}

function correction(checked: ReturnType<typeof readMediaResolutionDraft>, options: readonly ResolutionPreset[]): ResolutionPreset | undefined {
  if (checked.problem?.field !== 'resolution') return undefined
  const ratio = mediaAspectPair(checked.aspectRatio), pixels = mediaPixelPair(checked.resolution)
  if (!ratio || !pixels) return undefined
  const [width, height] = pixels, area = width * height
  return options.find(item => {
    const pair = mediaPixelPair(item.value)
    return pair && sameMediaRatio(pair, ratio) && pair[0] * pair[1] === area
  })
}

const INLINE_FIELD_GAP = 6
const FALLBACK_MORE_WIDTH = 76
const FALLBACK_BADGE_EXTRA = 22
const FALLBACK_FIELD_WIDTHS: Record<MediaTurnField, number> = {
  aspectRatio: 102,
  size: 166,
  resolution: 166,
  duration: 102,
  voiceId: 174,
  quality: 112,
  speed: 112,
  outputFormat: 130
}

function inlineVisibleFieldCount(
  availableWidth: number,
  fields: readonly MediaTurnField[],
  measuredWidths: Readonly<Partial<Record<MediaTurnField, number>>>,
  hasAlwaysMore: boolean,
  moreWidth: number
): number {
  if (!fields.length || availableWidth <= 0) return 0
  const widths = fields.map(field => measuredWidths[field] ?? FALLBACK_FIELD_WIDTHS[field])
  if (!hasAlwaysMore) {
    const total = widths.reduce((sum, width, index) => sum + width + (index > 0 ? INLINE_FIELD_GAP : 0), 0)
    if (total <= availableWidth) return fields.length
  }
  const budget = availableWidth - moreWidth - INLINE_FIELD_GAP
  let used = 0
  let count = 0
  for (const width of widths) {
    const next = used + (count > 0 ? INLINE_FIELD_GAP : 0) + width
    if (next > budget) break
    used = next
    count += 1
  }
  return count
}

function MediaMore({ slot, activeCount, invalid, open, disabled, onOpenChange, children }: {
  slot: MediaTurnSlot
  activeCount: number
  invalid?: boolean
  open: boolean
  disabled: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}): JSX.Element {
  const button = useRef<HTMLButtonElement>(null)
  const label = `本轮${slotLabels[slot]}更多参数`
  return <Popover className="media-turn-parameters__more" panelClassName="media-turn-parameters__more-panel"
    label={label} placement="up" align="start" width={340} flush open={open} disabled={disabled}
    onOpenChange={onOpenChange} trigger={({ open: expanded }) => <>
      <button ref={button} type="button" className="media-turn-parameters__more-toggle" disabled={disabled}
        data-invalid={invalid ? 'true' : undefined}
        aria-label={label} aria-expanded={expanded} aria-haspopup="dialog"
        onKeyDown={event => {
          if (event.key === 'ArrowDown' && !expanded) {
            event.preventDefault()
            onOpenChange(true)
          } else if (event.key === 'Escape' && expanded) {
            event.preventDefault()
            event.stopPropagation()
            onOpenChange(false)
          }
        }}>
        <Icon name="settings" size={14} />
        <span>更多</span>
        {activeCount > 0 && <span className="media-turn-parameters__more-badge">{activeCount}</span>}
        <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
      </button>
    </>}>
    <div className="media-turn-parameters__more-popup">
      <header className="media-turn-parameters__more-header">
        <h3>更多{slotLabels[slot]}参数</h3>
        <button type="button" className="media-turn-parameters__more-close" aria-label={`关闭${label}`} title="关闭"
          onClick={() => { onOpenChange(false); button.current?.focus({ preventScroll: true }) }}><Icon name="close" size={16} /></button>
      </header>
      <div className="media-turn-parameters__more-fields">{children}</div>
    </div>
  </Popover>
}

function options(values: readonly string[]): ResolutionPreset[] {
  return mediaTextPresets(values)
}

function dimensionOptions(declared: readonly string[] | undefined, aspect: string, extra: readonly string[]): ResolutionPreset[] {
  const presets = mediaPixelPresets(aspect)
  const ratio = mediaAspectPair(aspect)
  const seen = new Set<string>()
  const merged: ResolutionPreset[] = []
  const push = (item: ResolutionPreset): void => {
    if (seen.has(item.value)) return
    seen.add(item.value)
    merged.push(item)
  }
  for (const value of declared ?? []) {
    const checked = readMediaResolutionDraft('', value)
    if (checked.problem) continue
    const pixels = mediaPixelPair(checked.resolution)
    if (pixels && ratio && !sameMediaRatio(pixels, ratio)) continue
    if (ratio && value === 'auto') continue
    push(presets.find(preset => preset.value === checked.resolution) ?? options([checked.resolution])[0])
  }
  for (const item of options(extra)) push(item)
  for (const item of presets) push(item)
  return merged
}

function modelFields(slot: MediaTurnSlot, model: EngineModel, aspect: string, imageEdit: boolean, directMode: boolean): {
  defaults: Partial<Record<MediaTurnField, string | number>>
  presets: Partial<Record<MediaTurnField, ResolutionPreset[]>>
} {
  const operations = model.declaredMediaCapabilities?.operations
  if (slot === 'image') {
    const config = model.mediaConfig as ImageMediaConfig | null | undefined
    const declared = operations?.find(item => item.operation === (imageEdit ? 'image-edit' : 'image-generation'))
    return { defaults: config ?? {}, presets: {
      aspectRatio: mediaAspectPresets([...new Set(['auto', ...(declared?.aspectRatios ?? []), ...MEDIA_ASPECT_RATIOS])]),
      size: dimensionOptions(declared?.resolutions, aspect, aspect ? [] : ['auto']),
      quality: mediaQualityPresets(['auto', 'low', 'medium', 'high', 'hd', 'standard'])
    } }
  }
  if (slot === 'video') {
    const config = model.mediaConfig as VideoMediaConfig | null | undefined
    const declared = operations?.find(item => item.operation === 'text-to-video')
    const known = directMode && directMediaSlotOf(model) ? VIDEO_OPERATION_CONSTRAINTS['text-to-video'] : config?.operation ? VIDEO_OPERATION_CONSTRAINTS[config.operation] : undefined
    return { defaults: config ?? {}, presets: {
      aspectRatio: mediaAspectPresets([...new Set(['auto', ...(declared?.aspectRatios ?? []), ...(known?.aspectRatios ?? []), ...MEDIA_ASPECT_RATIOS])]),
      resolution: dimensionOptions(declared?.resolutions, aspect, ['480p', ...(known?.resolutions ?? ['720p', '1080p'])]),
      duration: options([...new Set([...(declared?.durations ?? []), ...(known?.durations ?? ['4s', '6s', '8s']), '5s', '10s'])])
    } }
  }
  const config = model.mediaConfig as AudioMediaConfig | null | undefined
  if (slot === 'audioTts') {
    const direct = directMode && directMediaSlotOf(model) === 'audioTts'
    const speeds = direct ? ['0.7', '0.8', '1', '1.2'] : ['0.75', '1', '1.25', '1.5', '2']
    return { defaults: config ?? {}, presets: {
      speed: speeds.map(value => ({
        value,
        label: value + '×',
        note: direct ? '支持 0.7–1.2×，可输入自定义倍率' : { '0.75': '稍慢', '1': '标准', '1.25': '稍快', '1.5': '较快', '2': '很快' }[value]
      }))
    } }
  }
  const declared = operations?.find(item => item.operation === 'text-to-music')
  return { defaults: config ?? {}, presets: {
    duration: options([...new Set([...(declared?.durations ?? []), '10s', '30s', '60s'])]),
    outputFormat: options([...new Set([...(declared?.outputFormats ?? []), 'mp3', 'wav', 'flac'])])
  } }
}

function MediaTurnParameterGroup({ slot, model, draft, issue, issueId, imageEdit, directMode, inline, disabled, onEdit, onClear }: {
  issue: string
  issueId: string
  slot: MediaTurnSlot
  model: EngineModel
  draft: MediaTurnDraft | undefined
  imageEdit: boolean
  directMode: boolean
  inline?: boolean
  disabled: boolean
  onEdit: (slot: MediaTurnSlot, connectionId: string, field: MediaTurnField, value: string) => void
  onClear?: () => void
}): JSX.Element {
  const [moreOpen, setMoreOpen] = useState(false)
  const fieldsRef = useRef<HTMLDivElement>(null)
  const fieldWidthsRef = useRef<Partial<Record<MediaTurnField, number>>>({})
  const moreWidthRef = useRef<number>(FALLBACK_MORE_WIDTH)
  const modelDraft = draft?.[slot]
  const values = modelDraft?.connectionId === model.id ? modelDraft.values : undefined
  const dimension = slot === 'image' ? 'size' : 'resolution'
  const checked = readMediaResolutionDraft(values?.aspectRatio ?? '', values?.[dimension] ?? '')
  const localIssueId = useId()
  const localIssue = checked.problem?.message !== issue ? checked.problem?.message : undefined
  const { defaults, presets } = modelFields(slot, model, checked.aspectRatio, imageEdit, directMode)
  const suggestion = slot === 'image' ? correction(checked, presets.size ?? []) : undefined
  const optional = optionalFields[slot] ?? []
  const primary = MEDIA_TURN_FIELDS[slot].filter(field => !optional.includes(field))
  const [visiblePrimaryCount, setVisiblePrimaryCount] = useState<number>(primary.length)

  useLayoutEffect(() => {
    if (!inline) {
      setVisiblePrimaryCount(primary.length)
      return
    }
    const container = fieldsRef.current
    if (!container) return
    const recompute = (): void => {
      for (const el of container.querySelectorAll<HTMLElement>('[data-media-field]')) {
        const key = el.dataset.mediaField as MediaTurnField | undefined
        if (key && el.offsetWidth > 0) fieldWidthsRef.current[key] = el.offsetWidth
      }
      const moreEl = container.querySelector<HTMLElement>('.media-turn-parameters__more-toggle')
      if (moreEl && moreEl.offsetWidth > 0) moreWidthRef.current = moreEl.offsetWidth
      const hasBadge = [...primary, ...optional].some(field => Boolean(values?.[field]?.trim()))
      const reserve = Math.max(moreWidthRef.current, FALLBACK_MORE_WIDTH + (hasBadge ? FALLBACK_BADGE_EXTRA : 0))
      const next = inlineVisibleFieldCount(container.clientWidth, primary, fieldWidthsRef.current, optional.length > 0, reserve)
      setVisiblePrimaryCount(prev => prev === next ? prev : next)
    }
    recompute()
    const observer = new ResizeObserver(recompute)
    observer.observe(container)
    return () => observer.disconnect()
  }, [inline, slot, primary.join(','), optional.join(','), values])

  const inlineFields = inline ? primary.slice(0, visiblePrimaryCount) : primary
  const overflowFields = inline ? primary.slice(visiblePrimaryCount) : []
  const moreFields = [...overflowFields, ...optional]
  const activeMoreCount = moreFields.filter(field => Boolean(values?.[field]?.trim())).length
  const invalidField: MediaTurnField | undefined = checked.problem
    ? (checked.problem.field === 'aspectRatio' ? 'aspectRatio' : dimension)
    : undefined
  const moreInvalid = Boolean(invalidField && moreFields.includes(invalidField))
  const localIssueInMore = Boolean(localIssue && invalidField && moreFields.includes(invalidField))

  function fieldInput(field: MediaTurnField): JSX.Element {
    const hint = defaults[field]
    const label = fieldLabels[field]
    const invalid = checked.problem && field === (checked.problem.field === 'aspectRatio' ? 'aspectRatio' : dimension)
    return <div key={field} data-media-field={field} className={`media-turn-parameters__field media-turn-parameters__${field === dimension ? 'dimension' : field}`}>
      <div className="media-turn-parameters__control" data-custom={Boolean(values?.[field]?.trim())}>
      <span className="media-turn-parameters__label" aria-hidden="true">{label}</span>
      <MediaPresetInput ariaLabel={`本轮${slotLabels[slot]}${label}`} value={values?.[field] ?? ''}
        placeholder={hint !== undefined && hint !== '' ? `默认：${hint}` : field === 'voiceId' ? '输入音色 ID' : '默认'}
        presets={presets[field] ?? []} disabled={disabled} maxLength={mediaTurnFieldLimit(field)}
        problemId={invalid ? (localIssue ? localIssueId : issueId) : undefined}
        clearLabel="恢复模型默认" clearButton placement="up" onChange={value => onEdit(slot, model.id, field, value)} />
      </div>
      {field === 'size' && suggestion && <button type="button" className="media-turn-parameters__correction"
        disabled={disabled} onClick={() => onEdit(slot, model.id, field, suggestion.value)}>
        修正为 {suggestion.label}
      </button>}
    </div>
  }

  return <div className="media-turn-parameters__group" role="group" aria-label={`本轮${slotLabels[slot]}参数`}>
    {!inline && <span className="media-turn-parameters__title">{slotLabels[slot]}</span>}
    <div className="media-turn-parameters__fields" ref={fieldsRef}>
      {inlineFields.map(fieldInput)}
      {moreFields.length > 0 && <MediaMore slot={slot} activeCount={activeMoreCount} invalid={moreInvalid} open={moreOpen} disabled={disabled}
        onOpenChange={setMoreOpen}>
        {moreFields.map(fieldInput)}
        {localIssueInMore && <div className="media-turn-parameters__notice" id={localIssueId} role="status">{localIssue}</div>}
        {draft && onClear && <button className="media-turn-parameters__clear" type="button" disabled={disabled} onClick={() => { onClear(); setMoreOpen(false) }}>清空本轮参数</button>}
      </MediaMore>}
      {localIssue && !localIssueInMore && !inline && <div className="media-turn-parameters__notice" id={localIssueId} role="status">{localIssue}</div>}
    </div>
  </div>
}

export function MediaTurnParameters({ models, draft, issue, imageEdit, directMode = false, inline = false, disabled, onEdit, onClear }: {
  models: MediaTurnModels
  draft: MediaTurnDraft | undefined
  issue: string
  imageEdit: boolean
  directMode?: boolean
  inline?: boolean
  disabled: boolean
  onEdit: (slot: MediaTurnSlot, connectionId: string, field: MediaTurnField, value: string) => void
  onClear: () => void
}): JSX.Element | null {
  const issueId = useId()
  const activeSlots = MEDIA_TURN_SLOTS.filter(slot => Boolean(models[slot]))
  if (!draft && !activeSlots.length) return null
  const compactInline = inline && activeSlots.length <= 1
  const clearButton = draft ? <button className="media-turn-parameters__clear" type="button" disabled={disabled} onClick={onClear}>清空本轮参数</button> : null
  const showNotice = Boolean(issue) || (Boolean(draft) && !activeSlots.length)
  return <div className={`media-turn-parameters${compactInline ? ' media-turn-parameters--inline' : ''}`} role="group" aria-label="本轮媒体参数">
    {activeSlots.map(slot => {
      const model = models[slot]!
      return <MediaTurnParameterGroup key={`${slot}:${model.id}`} slot={slot} model={model}
        draft={draft} issue={issue} issueId={issueId} imageEdit={imageEdit} directMode={directMode} inline={compactInline} disabled={disabled} onEdit={onEdit} onClear={onClear} />
    })}
    {showNotice && <div className="media-turn-parameters__notice">
      {issue && <span id={issueId} role="status">{issue}</span>}
      {!activeSlots.length && clearButton}
    </div>}
  </div>
}
