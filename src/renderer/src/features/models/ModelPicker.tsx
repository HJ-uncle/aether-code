import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useEffect,
  useSyncExternalStore,
  type JSX
} from 'react'
import {
  audioModelRole,
  directMediaSlotOf,
  groupModelsByKind,
  isAudioModel,
  isImageModel,
  isVideoModel,
  modelKindOf,
  type AudioMediaConfig,
  type VideoMediaConfig,
  type VideoOperation
} from '@shared/model-kind'
import { useApp } from '@renderer/core/app-context'
import {
  COMPOSER_MEDIA_DELEGATE_SLOTS,
  canDelegateMediaSlot,
  composerMediaSelectionOf,
  isComposerMediaDelegateSlot,
  mediaDelegateSlotOf,
  resolveExplicitMediaDelegate,
  resolveMediaDelegate,
  type ComposerMediaDelegateSlot,
  type ComposerMediaSelections,
  type ComposerMediaSlotSelection
} from '@renderer/core/engine/image-delegate'
import { getModelState, useModels } from '@renderer/core/engine/model-store'
import { getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import { Select, type SelectAction, type SelectOption } from '@renderer/ui/Select'
import { ModelFormDialog } from './ModelFormDialog'
import './model-picker.css'
import { isSelectableModel, selectionValue } from '@renderer/core/engine/model-selection'
import { canOfferDirectMedia } from '@renderer/core/engine/model-settings-request'
import { modelPickerHint, modelPickerPresentation, modelPickerTrigger } from './model-picker-state'

export interface ModelPickerProps {
  /** Empty selects the mode controller's default; unavailable historical IDs remain visibly unavailable. */
  value: string
  disabled?: boolean
  onChange: (modelId: string) => void
  onManage: () => void
  ariaLabel?: string
  /** Keep-alive views close their menu and dialog immediately when the mode changes. */
  active?: boolean
  /** Session/task ownership must also close dialogs and reject late selection callbacks. */
  scopeKey?: string
  /** Only a model confirmed by the request controller belongs here, never models[0]. */
  defaultModelId?: string
  /** Session-scoped media generation overrides; never alter the primary chat/image model. */
  mediaSelections?: ComposerMediaSelections
  onMediaChange?: (slot: ComposerMediaDelegateSlot, selection: ComposerMediaSlotSelection) => void
}

function displayName(model: EngineModel | undefined, fallback: string): string {
  return model?.displayName?.trim() || model?.modelId || fallback
}

function providerName(model: EngineModel): string {
  return PROVIDERS.find(provider => provider.value === model.provider)?.label || model.provider.trim() || '未提供供应商'
}

function compactProviderName(model: EngineModel): string {
  const provider = providerName(model)
  return provider.startsWith('gateway:') ? provider.slice('gateway:'.length) : provider
}

function videoOperationSummary(operation: VideoOperation | undefined): { short: string; detail: string } {
  if (operation === 'text-to-video') return { short: '文生视频', detail: '文生视频（无需首帧）' }
  if (operation === 'first-last-frame-to-video') return { short: '首尾帧生视频', detail: '首尾帧生视频（需要首尾帧）' }
  return { short: '图生视频 · 需首帧', detail: '图生视频（需要首帧参考图）' }
}

const COMPOSER_MEDIA_GROUP_META: Record<
  ComposerMediaDelegateSlot,
  { group: string; activeHint: string; offDesc: string; slotNoun: string }
> = {
  video: { group: '视频模型', activeHint: '仅影响视频生成', offDesc: '不委派视频', slotNoun: '视频' },
  'audio-tts': { group: '音频模型 · 配音', activeHint: '仅影响语音配音', offDesc: '不委派配音', slotNoun: '配音' },
  'audio-music': { group: '音频模型 · 音乐', activeHint: '仅影响音乐生成', offDesc: '不委派音乐', slotNoun: '音乐' }
}

const CAPABILITY_LABELS = [
  ['thinking', '思考'], ['vision', '图片理解'], ['video', '视频'], ['audio', '音频']
] as const

function positiveNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function ModelDetails({ model, direct = false }: { model: EngineModel; direct?: boolean }): JSX.Element {
  // Expose only named, non-sensitive fields. Capability absence is unknown,
  // never evidence of support, and a generic window fallback is not model data.
  if (isImageModel(model)) return <div className="model-picker-detail">
    <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
    <dl className="model-picker-detail__facts">
      <div><dt>用途</dt><dd>文字生成图片</dd></div><div><dt>图像模型 ID</dt><dd>{model.modelId}</dd></div>
      <div><dt>出图方式</dt><dd>{model.imageHostModel ? 'Responses 出图工具' : 'Images API'}</dd></div>
      {model.imageHostModel && <div><dt>调用模型</dt><dd>{model.imageHostModel}</dd></div>}
    </dl>
  </div>
  if (isVideoModel(model)) {
    const cfg = model.mediaConfig as VideoMediaConfig | null | undefined
    const op = videoOperationSummary(cfg?.operation ?? (direct ? 'text-to-video' : undefined))
    return <div className="model-picker-detail">
      <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
      <dl className="model-picker-detail__facts">
        <div><dt>用途</dt><dd>{op.detail}</dd></div>
        <div><dt>视频模型 ID</dt><dd>{model.modelId}</dd></div>
        {cfg?.aspectRatio ? <div><dt>画面比例</dt><dd>{cfg.aspectRatio}</dd></div> : null}
        {cfg?.resolution ? <div><dt>分辨率</dt><dd>{cfg.resolution}</dd></div> : null}
        {cfg?.duration ? <div><dt>默认时长</dt><dd>{cfg.duration}</dd></div> : null}
        <div><dt>作用范围</dt><dd>{direct ? '作为主模型直接生成，不使用对话委派' : '仅本会话视频生成，不改对话模型'}</dd></div>
      </dl>
    </div>
  }
  if (isAudioModel(model)) {
    const cfg = model.mediaConfig as AudioMediaConfig | null | undefined
    const role = audioModelRole(model)
    const purpose = role === 'music' ? '文生音乐 / 配乐' : role === 'transcription' ? '语音转写' : '文本配音（TTS）'
    return <div className="model-picker-detail">
      <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
      <dl className="model-picker-detail__facts">
        <div><dt>用途</dt><dd>{purpose}</dd></div>
        <div><dt>音频模型 ID</dt><dd>{model.modelId}</dd></div>
        {role === 'tts' && cfg?.voiceId ? <div><dt>默认音色</dt><dd>{cfg.voiceId}</dd></div> : null}
        {cfg?.duration ? <div><dt>默认时长</dt><dd>{cfg.duration}</dd></div> : null}
        {cfg?.outputFormat ? <div><dt>输出格式</dt><dd>{cfg.outputFormat}</dd></div> : null}
        <div><dt>作用范围</dt><dd>{direct ? '作为主模型直接生成，不使用对话委派' : role === 'music' ? '仅本会话音乐生成，不改对话模型' : '仅本会话语音配音，不改对话模型'}</dd></div>
      </dl>
    </div>
  }
  const capabilities = { ...model.capabilities, ...model.resolvedCapabilities }
  const declaredCapabilities = CAPABILITY_LABELS.filter(([key]) => typeof capabilities[key] === 'boolean')
  const configuredWindow = positiveNumber(capabilities.contextWindow)
  const effectiveWindow = positiveNumber(model.effectiveContextWindow)
  const maxOutput = positiveNumber(capabilities.maxOutputTokens)
  const facts: Array<[string, string]> = []
  const tokens = (value: number): string => `${value.toLocaleString('en-US')} tokens`
  if (effectiveWindow) facts.push([configuredWindow === effectiveWindow ? '上下文' : '有效上下文', tokens(effectiveWindow)])
  if (configuredWindow && configuredWindow !== effectiveWindow) facts.push([effectiveWindow ? '模型上下文' : '上下文', tokens(configuredWindow)])
  if (maxOutput) facts.push(['最大输出', tokens(maxOutput)])
  if (typeof capabilities.defaultTemperature === 'number' && Number.isFinite(capabilities.defaultTemperature)) {
    facts.push(['默认温度', String(capabilities.defaultTemperature)])
  }
  if (capabilities.defaultReasoningEffort) {
    facts.push(['默认思考强度', { low: '低', medium: '中', high: '高' }[capabilities.defaultReasoningEffort]])
  }
  if (model.apiFormat) facts.push(['接口格式', { auto: '自动识别', openai: 'OpenAI 兼容', anthropic: 'Anthropic', 'openai-responses': 'OpenAI Responses' }[model.apiFormat]])
  if (model.version?.trim()) facts.push(['版本', model.version.trim()])
  return <div className="model-picker-detail">
    <div className="model-picker-detail__header">
      <strong>{displayName(model, model.modelId)}</strong>
      <span>{providerName(model)}</span>
    </div>
    {facts.length ? <dl className="model-picker-detail__facts">
      {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl> : null}
    {declaredCapabilities.length ? <div className="model-picker-detail__capabilities">
      <span className="model-picker-detail__heading">能力</span>
      <dl className="model-picker-detail__facts">
        {declaredCapabilities.map(([key, label]) => <div key={key}>
          <dt>{label}</dt><dd className={capabilities[key] === true ? undefined : 'is-unavailable'}>
            {capabilities[key] === true ? '支持' : '不支持'}
          </dd>
        </div>)}
      </dl>
    </div> : null}
  </div>
}

/** Both modes use the same quiet Select, with management actions inside its menu. */
export function ModelPicker({
  value,
  disabled = false,
  onChange,
  onManage,
  ariaLabel = '选择模型',
  active = true,
  scopeKey = '',
  defaultModelId,
  mediaSelections,
  onMediaChange
}: ModelPickerProps): JSX.Element {
  const { settings } = useApp()
  const { models, loading, error, loaded, refresh } = useModels()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const storageKey = getEngineStorageKey()
  const [adding, setAdding] = useState(false)
  const [directMediaProbe, setDirectMediaProbe] = useState<{ source: number; available: boolean }>()
  const directMediaAvailable = directMediaProbe?.source === source ? directMediaProbe.available : undefined
  useEffect(() => {
    let cancelled = false
    void canOfferDirectMedia(source).then(available => {
      if (!cancelled) setDirectMediaProbe({ source, available })
    }, () => {
      // Engine handoff invalidates an optional probe; the next source starts a fresh one.
    })
    return () => { cancelled = true }
  }, [source])
  const scope = `${source}:${active}:${scopeKey}`
  const [scopeGeneration, setScopeGeneration] = useState(0)
  const liveScope = useRef(scopeGeneration)
  useLayoutEffect(() => {
    liveScope.current = scopeGeneration
    return () => {
      liveScope.current = -1
    }
  }, [scopeGeneration])
  const [previousScope, setPreviousScope] = useState(scope)
  if (scope !== previousScope) {
    setPreviousScope(scope)
    setScopeGeneration(scopeGeneration + 1)
    setAdding(false)
  }

  const { missingSelection, needsCredential, needsSelection, displayedModel, selectedValue, label, selectedDescription } =
    modelPickerPresentation(models, value, defaultModelId, loaded)
  const isImageMainModel = Boolean(displayedModel && isImageModel(displayedModel))
  const isDirectMediaMainModel = directMediaAvailable === true && Boolean(displayedModel && directMediaSlotOf(displayedModel))
  const { options, selectableCount, needsRepairCount, directMediaCandidateCount } = useMemo(() => {
    const selectable = models.filter(model => isSelectableModel(model) &&
      (modelKindOf(model) === 'chat' || modelKindOf(model) === 'image' ||
        directMediaAvailable === true && model.isEnabled !== false && directMediaSlotOf(model) !== null))
    const groups = groupModelsByKind(selectable)
    const primaryOptions: SelectOption[] = groups.flatMap(group => group.models.map(model => {
      const optionValue = selectionValue(model, models)
      const optionLabel = displayName(model, model.modelId)
      const provider = providerName(model)
      const directSlot = directMediaSlotOf(model)
      const direct = directMediaAvailable === true && directSlot !== null
      const directDescription = directSlot === 'video' ? '文生视频' : directSlot === 'audioTts' ? '文本配音' : directSlot === 'audioMusic' ? '文生音乐' : ''
      return {
        group: direct ? `${group.label} · 直接生成` : group.label,
        groupHint: direct ? '主模型，直接发送当前输入' : undefined,
        value: optionValue,
        label: optionLabel,
        description: direct ? `${directDescription} · ${compactProviderName(model)}` : compactProviderName(model),
        accessibleLabel: `${group.label} ${optionLabel} ${directDescription} ${provider}`,
        detail: <ModelDetails model={model} direct={direct} />,
        detailLabel: `${optionLabel}详情`
      }
    }))

    const mediaOptions: SelectOption[] = []
    if (onMediaChange) {
      const mediaSettings = {
        videoDelegates: settings.videoDelegates,
        audioTtsDelegates: settings.audioTtsDelegates,
        audioMusicDelegates: settings.audioMusicDelegates
      }
      for (const slot of COMPOSER_MEDIA_DELEGATE_SLOTS) {
        const slotModels = models.filter(model => canDelegateMediaSlot(model, slot))
        const selection = composerMediaSelectionOf(mediaSelections, slot)
        if (!slotModels.length && selection.kind === 'default') continue
        const meta = COMPOSER_MEDIA_GROUP_META[slot]
        const groupHint = isDirectMediaMainModel
          ? '切回对话模型后作为工具委派生效'
          : isImageMainModel ? '切回对话模型后生效' : `对话委派 · ${meta.activeHint}`
        const defaultDelegate = resolveMediaDelegate(slot, mediaSettings, storageKey, models)
        const defaultDesc = defaultDelegate ? displayName(defaultDelegate, defaultDelegate.modelId) : '未配置可用默认'
        mediaOptions.push({
          group: `${meta.group} · 对话委派`,
          groupHint,
          value: `media:${slot}:default`,
          label: '跟随设置默认',
          description: defaultDesc,
          accessibleLabel: `${meta.group} 跟随设置默认 ${defaultDesc}`,
          secondary: true,
          selected: selection.kind === 'default',
          onSelect: () => onMediaChange(slot, { kind: 'default' })
        })

        if (selection.kind === 'explicit') {
          const lookup = resolveExplicitMediaDelegate(slot, selection.connectionId, { models, loaded })
          if (!lookup.model) {
            const brokenName = lookup.matched ? displayName(lookup.matched, lookup.matched.modelId) : '原已选连接'
            const statusText = lookup.reason === 'disabled'
              ? '已停用'
              : lookup.reason === 'credential'
                ? '密钥需更新'
                : lookup.reason === 'wrong-slot'
                  ? '用途已变更'
                  : '已不可用'
            mediaOptions.push({
              group: `${meta.group} · 对话委派`,
              groupHint,
              value: `media:${slot}:invalid:${selection.connectionId}`,
              label: brokenName,
              description: statusText,
              accessibleLabel: `${meta.group} ${brokenName} ${statusText}`,
              secondary: true,
              selected: true,
              disabled: true,
              tone: 'danger'
            })
          }
        }

        for (const model of slotModels) {
          const optionLabel = displayName(model, model.modelId)
          const provider = compactProviderName(model)
          const opSummary = slot === 'video'
            ? videoOperationSummary((model.mediaConfig as VideoMediaConfig | null | undefined)?.operation).short
            : provider
          const accessibleDetail = slot === 'video' ? `${opSummary} ${providerName(model)}` : providerName(model)
          mediaOptions.push({
            group: `${meta.group} · 对话委派`,
            groupHint,
            value: `media:${slot}:${model.id}`,
            label: optionLabel,
            description: opSummary,
            accessibleLabel: `${meta.group} ${optionLabel} ${accessibleDetail}`,
            secondary: true,
            selected: selection.kind === 'explicit' && selection.connectionId === model.id,
            onSelect: () => onMediaChange(slot, { kind: 'explicit', connectionId: model.id }),
            detail: <ModelDetails model={model} />,
            detailLabel: `${optionLabel}详情`
          })
        }

        mediaOptions.push({
          group: `${meta.group} · 对话委派`,
          groupHint,
          value: `media:${slot}:off`,
          label: '本轮不使用',
          description: meta.offDesc,
          accessibleLabel: `${meta.group} 本轮不使用 ${meta.offDesc}`,
          secondary: true,
          selected: selection.kind === 'off',
          onSelect: () => onMediaChange(slot, { kind: 'off' })
        })
      }
    }

    const unavailableCount = models.filter(model => !isSelectableModel(model)).length
    return {
      options: [...primaryOptions, ...mediaOptions],
      selectableCount: selectable.length,
      needsRepairCount: unavailableCount,
      directMediaCandidateCount: models.filter(model => isSelectableModel(model) && directMediaSlotOf(model) !== null).length
    }
  }, [models, loaded, onMediaChange, mediaSelections, settings.videoDelegates, settings.audioTtsDelegates, settings.audioMusicDelegates, storageKey, isImageMainModel, isDirectMediaMainModel, directMediaAvailable])

  const handleOpen = useCallback(
    (open: boolean): void => {
      if (open && !loaded && !loading) void refresh()
    },
    [loaded, loading, refresh]
  )
  const actions: SelectAction[] = [
    ...(error
      ? [
          {
            id: 'reload',
            label: '重新加载模型',
            icon: 'restart' as const,
            onSelect: () => {
              void refresh()
            }
          }
        ]
      : []),
    { id: 'add', label: '添加模型…', icon: 'plus', onSelect: () => setAdding(true) },
    { id: 'manage', label: '管理模型…', icon: 'settings', onSelect: onManage }
  ]
  const trigger = modelPickerTrigger(isImageMainModel || isDirectMediaMainModel ? displayedModel : undefined)
  const hint = modelPickerHint({ loading, loaded, error, missingSelection, modelCount: selectableCount, needsCredential, needsSelection, needsRepairCount, directMediaAvailable, directMediaCandidateCount })

  return (
    <>
      <Select
        key={scope}
        className="model-picker"
        panelClassName="model-select-menu"
        presentation="picker"
        value={selectedValue}
        options={options}
        triggerLabel={error && !displayedModel ? '模型列表未就绪' : label}
        triggerIcon={trigger.icon}
        compactTriggerLabel={trigger.compactLabel}
        title={error && !displayedModel ? '暂时无法读取模型列表' : selectedDescription}
        ariaLabel={ariaLabel}
        placement="up"
        align="end"
        width={320}
        disabled={disabled || !active}
        onChange={onChange}
        onOpenChange={handleOpen}
        actions={actions}
        hint={hint}
      />
      {adding && active ? (
        <ModelFormDialog
          onClose={() => setAdding(false)}
          onSaved={(model) => {
            if (!active || liveScope.current !== scopeGeneration || source !== getEngineSource()) return
            const kind = modelKindOf(model)
            if (kind === 'chat' || kind === 'image' || directMediaAvailable === true && directMediaSlotOf(model) !== null) {
              onChange(selectionValue(model, getModelState().models))
              return
            }
            const slot = mediaDelegateSlotOf(model)
            if (onMediaChange && isComposerMediaDelegateSlot(slot) && canDelegateMediaSlot(model, slot)) {
              onMediaChange(slot, { kind: 'explicit', connectionId: model.id })
            }
          }}
        />
      ) : null}
    </>
  )
}

