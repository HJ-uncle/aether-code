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
  directMediaSlotOf,
  groupModelsByKind,
  isImageModel,
  modelKindOf
} from '@shared/model-kind'
import { getModelState, useModels } from '@renderer/core/engine/model-store'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { compactProviderName, displayName, ModelDetails, providerName } from './ModelOptionDetails'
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
  /** Tooltip shown on the trigger when disabled (e.g. explaining how to change models for the next turn). */
  disabledReason?: string
  onChange: (modelId: string) => void
  onManage: () => void
  ariaLabel?: string
  /** Keep-alive views close their menu and dialog immediately when the mode changes. */
  active?: boolean
  /** Session/task ownership must also close dialogs and reject late selection callbacks. */
  scopeKey?: string
  /** Only a model confirmed by the request controller belongs here, never models[0]. */
  defaultModelId?: string
  continuing?: boolean
  thinkingPanel?: JSX.Element | null
}

/** Both modes use the same quiet Select, with management actions inside its menu. */
export function ModelPicker({
  value,
  disabled = false,
  disabledReason,
  onChange,
  onManage,
  ariaLabel = '选择模型',
  active = true,
  scopeKey = '',
  defaultModelId,
  thinkingPanel,
  continuing = false
}: ModelPickerProps): JSX.Element {
  const { models, loading, error, loaded, refresh } = useModels()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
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
    const selectable = models.filter(model => isSelectableModel(model) && (continuing
      ? modelKindOf(model) === 'chat' && model.isEnabled !== false &&
        (model.resolvedCapabilities?.toolCalling ?? model.capabilities?.toolCalling) !== false
      : modelKindOf(model) === 'chat' || modelKindOf(model) === 'image' ||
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

    const unavailableCount = models.filter(model => !isSelectableModel(model)).length
    return {
      options: primaryOptions,
      selectableCount: selectable.length,
      needsRepairCount: unavailableCount,
      directMediaCandidateCount: models.filter(model => isSelectableModel(model) && directMediaSlotOf(model) !== null).length
    }
  }, [models, directMediaAvailable, continuing])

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
        title={disabled && disabledReason ? disabledReason : error && !displayedModel ? '暂时无法读取模型列表' : selectedDescription}
        hoverPanel={thinkingPanel && displayedModel && modelKindOf(displayedModel) === 'chat'
          ? { label: '思考档位', content: thinkingPanel, width: 276 } : undefined}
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
            }
          }}
        />
      ) : null}
    </>
  )
}

