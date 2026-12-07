import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX
} from 'react'
import { groupModelsByKind, isImageModel, modelKindOf } from '@shared/model-kind'
import { getModelState, useModels } from '@renderer/core/engine/model-store'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import { Select, type SelectAction, type SelectOption } from '@renderer/ui/Select'
import { ModelFormDialog } from './ModelFormDialog'
import './model-picker.css'
import { isSelectableModel, selectionValue } from '@renderer/core/engine/model-selection'
import { modelPickerHint, modelPickerPresentation } from './model-picker-state'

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
}

function displayName(model: EngineModel | undefined, fallback: string): string {
  return model?.displayName?.trim() || model?.modelId || fallback
}

function providerName(model: EngineModel): string {
  return PROVIDERS.find(provider => provider.value === model.provider)?.label || model.provider.trim() || '未提供供应商'
}

const CAPABILITY_LABELS = [
  ['thinking', '思考'], ['vision', '图片理解'], ['video', '视频'], ['audio', '音频']
] as const

function positiveNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function ModelDetails({ model }: { model: EngineModel }): JSX.Element {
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
  const capabilities = { ...model.capabilities, ...model.resolvedCapabilities }
  const configuredWindow = positiveNumber(capabilities.contextWindow)
  const effectiveWindow = positiveNumber(model.effectiveContextWindow)
  const facts: Array<[string, string]> = []
  const tokens = (value: number): string => `${value.toLocaleString('en-US')} tokens`
  if (effectiveWindow) facts.push([configuredWindow === effectiveWindow ? '上下文' : '有效上下文', tokens(effectiveWindow)])
  if (configuredWindow && configuredWindow !== effectiveWindow) facts.push([effectiveWindow ? '模型上下文' : '上下文', tokens(configuredWindow)])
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
    <div className="model-picker-detail__capabilities">
      <span className="model-picker-detail__heading">能力</span>
      <dl className="model-picker-detail__facts">
        {CAPABILITY_LABELS.map(([key, label]) => <div key={key}>
          <dt>{label}</dt><dd className={capabilities[key] === true ? undefined : 'is-unavailable'}>
            {capabilities[key] === true ? '支持' : capabilities[key] === false ? '不支持' : '未声明'}
          </dd>
        </div>)}
      </dl>
    </div>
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
  defaultModelId
}: ModelPickerProps): JSX.Element {
  const { models, loading, error, loaded, refresh } = useModels()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [adding, setAdding] = useState(false)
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
  const { options, selectableCount } = useMemo(() => {
    // Video and audio models run inside canvas media nodes and must not be mixed into the chat composer picker.
    const selectable = models.filter(model => isSelectableModel(model) && (modelKindOf(model) === 'chat' || modelKindOf(model) === 'image'))
    const groups = groupModelsByKind(selectable), hasImageModels = groups.some(group => group.kind === 'image')
    const options: SelectOption[] = groups.flatMap(group => group.models.map(model => {
      const value = selectionValue(model, models)
      const label = displayName(model, model.modelId)
      const provider = providerName(model)
      return {
        group: hasImageModels ? group.label : undefined,
        value,
        label,
        description: provider.startsWith('gateway:') ? provider.slice('gateway:'.length) : provider,
        accessibleLabel: `${label} ${provider}`,
        detail: <ModelDetails model={model} />,
        detailLabel: `${label}详情`
      }
    }))
    return { options, selectableCount: selectable.length }
  }, [models])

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
  const hint = modelPickerHint({ loading, loaded, error, missingSelection, modelCount: selectableCount, needsCredential, needsSelection, needsRepairCount: models.length - selectableCount })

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
        triggerIcon={displayedModel && isImageModel(displayedModel) ? 'image' : undefined}
        compactTriggerLabel={displayedModel && isImageModel(displayedModel) ? '出图' : '模型'}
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
            const kind = modelKindOf(model)
            if ((kind === 'chat' || kind === 'image') && active && liveScope.current === scopeGeneration && source === getEngineSource())
              onChange(selectionValue(model, getModelState().models))
          }}
        />
      ) : null}
    </>
  )
}
