import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { formatReasoningEffortLabel, parseReasoningEffortListInput } from '@shared/reasoning-effort'
import {
  PROVIDERS,
  detectCapabilities,
  testModel,
  type EngineModel,
  type MediaVoiceOption,
  type ModelCapabilities
} from '@renderer/core/engine/models'
import {
  initialModelForm,
  canDiscoverCatalog,
  catalogFormDefaults,
  findModelConflict,
  buildGatewayModelUpdate,
  buildMediaConfigFromForm,
  buildModelUpdate,
  draftModelCredentials,
  mediaResolutionDraftFromForm,
  newModelCredentials,
  newModelOverrides,
  reportedChatCapability,
  validateChatCapabilityForm,
  videoEndpointProblem,
  type ModelFormState
} from '@renderer/core/engine/model-form'
import { addModel, getModelState, refreshModels, saveModel, useModels } from '@renderer/core/engine/model-store'
import { MODEL_CONFLICT_MESSAGE, ModelAlreadyExistsError } from '@renderer/core/engine/model-save-error'
import {
  modelKindOf,
  VIDEO_ENDPOINT_BY_OPERATION,
  VIDEO_OPERATION_CONSTRAINTS,
  type AudioProtocol,
  type ModelKind,
  type VideoOperation
} from '@shared/model-kind'
import { imageHostProblem, imageProtocolOptions } from '@renderer/core/engine/image-model-routing'
import { MEDIA_ASPECT_RATIOS, mediaPixelPresets } from '@renderer/core/engine/media-resolution-contract'
import { imageHeaderLimit } from '@renderer/core/engine/model-request-headers'
import { assertEngineSource, getEngineSource } from '@renderer/core/engine/source'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Segmented, SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import { ContextWindowInput } from './ContextWindowInput'
import { ModelCatalogRow } from './ModelCatalogRow'
import { MediaPresetInput, mediaAspectPresets, mediaQualityPresets, mediaTextPresets } from './MediaPresetInput'
import { modelConnectionError, modelConnectionFeedback, type ModelConnectionFeedback } from './model-connection-feedback'
import './model-form.css'

function normalizeEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

interface ModelFormDialogProps {
  /** 传入则为编辑模式，不传为新增 */
  model?: EngineModel
  /** 传入则为复制模式：预填来源配置，保存时新建记录并沿用已保存的密钥 */
  copyFrom?: EngineModel
  onClose: () => void
  onSaved?: (model: EngineModel) => void
}

export function ModelFormDialog({ model, copyFrom, onClose: dismiss, onSaved }: ModelFormDialogProps): JSX.Element {
  const { show, close: onClose } = useMotionDismiss(dismiss)
  const [existingToEdit, setExistingToEdit] = useState<EngineModel | undefined>()
  const editingModel = model ?? existingToEdit
  const isEdit = Boolean(editingModel)
  const isGatewayEdit = Boolean(editingModel?.provider.startsWith('gateway:'))
  const gatewayChat = Boolean(isGatewayEdit && editingModel && modelKindOf(editingModel) === 'chat')
  const gatewayMedia = Boolean(isGatewayEdit && editingModel && modelKindOf(editingModel) !== 'chat')
  const copySource = editingModel ? undefined : copyFrom
  const isCopy = Boolean(copySource)
  // 复制模式的密钥沿用来源记录，凭据校验与测试都应以来源为基准。
  const credentialModel = editingModel ?? copySource
  const reportedVision = reportedChatCapability(credentialModel, 'vision')
  const reportedThinking = reportedChatCapability(credentialModel, 'thinking')
  const reportedToolCalling = reportedChatCapability(credentialModel, 'toolCalling')
  const repairingCredential = editingModel?.credentialStatus === 'unavailable'
  const apiKeyInput = useRef<HTMLInputElement>(null)
  const { models, loading } = useModels()
  const conflictId = useId()
  const hostHintId = useId()
  const videoTaskHintId = useId()
  const providerSelectId = useId()
  const modelIdInput = useRef<HTMLInputElement>(null)
  const displayNameInput = useRef<HTMLInputElement>(null)
  const feedbackRef = useRef<HTMLDivElement>(null)
  // State alone cannot stop two Enter/click handlers before React commits.
  const saveInFlight = useRef(false)
  const testRevision = useRef(0)
  const detectionRevision = useRef(0)

  const [draft, setForm] = useState<ModelFormState>(() => {
    const initial = initialModelForm(model ?? copySource)
    if (!model && copySource) {
      // 复制是新建记录，模型 ID 必须与其他记录区分，否则会被身份冲突拦下。
      initial.modelId = copySource.modelId ? `${copySource.modelId}-copy` : ''
      const name = copySource.displayName?.trim() || copySource.modelId
      initial.displayName = name ? `${name} 副本` : ''
    }
    return initial
  })
  const [touched, setTouched] = useState<ReadonlySet<keyof ModelFormState>>(() => new Set())
  const catalog = canDiscoverCatalog(draft, editingModel)
  const form = useMemo(() => catalog ? catalogFormDefaults(draft, credentialModel, touched) : draft,
    [catalog, draft, credentialModel, touched])
  const [draftSource] = useState(getEngineSource)
  const nextHeaderId = useRef(form.requestHeaders.length)
  const kind = modelKindOf(form)
  const chatModel = kind === 'chat'
  const imageModel = kind === 'image'
  const videoModel = kind === 'video'
  const videoTaskProblem = videoModel ? videoEndpointProblem(form) : undefined
  const dimensionProblem = mediaResolutionDraftFromForm(form, editingModel)?.problem
  const aspectProblem = dimensionProblem?.field === 'aspectRatio' ? dimensionProblem.message : undefined
  const resolutionProblem = dimensionProblem?.field === 'resolution' ? dimensionProblem.message : undefined
  const audioModel = kind === 'audio'
  const responses = imageModel && form.imageHostModel !== null
  const images = imageModel && !responses
  const allowsHeaders = chatModel || images
  const usesHeaders = form.headersOnly || form.requestHeaders.length > 0 || Boolean(credentialModel?.extraHeaderNames?.length)
  const hostProblem = responses ? imageHostProblem(form.modelId.trim(), form.imageHostModel,
    models.filter(row => row.provider === form.provider && row.baseUrl.replace(/\/+$/, '') === form.baseUrl.trim().replace(/\/+$/, ''))) : null

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ModelConnectionFeedback | null>(null)
  const [probedVoices, setProbedVoices] = useState<MediaVoiceOption[]>([])
  const [error, setError] = useState<string | null>(null)
  const [serverConflict, setServerConflict] = useState<ModelAlreadyExistsError | null>(null)
  const [caps, setCaps] = useState<ModelCapabilities | null>(null)
  const duplicate = !isEdit ? findModelConflict(models, form) : undefined
  const hasConflict = !isEdit && Boolean(duplicate || serverConflict)
  useLayoutEffect(() => {
    // The first text box is optional; keyboard users should start with the required choice.
    if (show && repairingCredential) apiKeyInput.current?.focus()
    else if (show && isCopy) displayNameInput.current?.focus({ preventScroll: true })
    else if (show && !isEdit) document.getElementById(providerSelectId)?.focus({ preventScroll: true })
  }, [show, isEdit, isCopy, repairingCredential, providerSelectId])
  useEffect(() => {
    if (serverConflict && !saving) modelIdInput.current?.focus()
  }, [serverConflict, saving])
  useEffect(() => {
    if (existingToEdit && !repairingCredential) displayNameInput.current?.focus()
  }, [existingToEdit, repairingCredential])
  useEffect(() => {
    // Footer actions remain reachable while the feedback is below the fold.
    if (testResult || caps || error) feedbackRef.current?.scrollIntoView({ block: 'nearest' })
  }, [testResult, caps, error])

  const providerMeta = useMemo(
    () => PROVIDERS.find((item) => item.value === form.provider),
    [form.provider]
  )

  const resetTest = (): void => {
    // An earlier lookup must not report success for a model or credential that has just changed.
    ++testRevision.current
    setTestResult(null)
    setTesting(false)
  }

  const clearDetection = (): void => {
    ++detectionRevision.current
    setCaps(null)
  }

  const DEFAULT_MODEL_IDS_BY_KIND = new Set([
    'fal-ai/veo3.1/image-to-video',
    'fal-ai/veo3.1',
    'fal-ai/veo3.1/first-last-frame-to-video',
    'eleven_multilingual_v2',
    'whisper-1',
    'minimax/music-3'
  ])

  const patch = (next: Partial<ModelFormState>): void => {
    if (saveInFlight.current) return
    for (const key of ['vision', 'thinking', 'toolCalling', 'contextWindow'] as const) {
      if (next[key] !== undefined && !touched.has(key)) setTouched(prev => new Set(prev).add(key))
    }
    if (next.modelKind !== undefined || next.audioProtocol !== undefined || next.baseUrl !== undefined || next.apiKey !== undefined) {
      setProbedVoices([])
    }
    setForm(prev => {
      const draft = { ...prev, ...next }
      const nextKind = modelKindOf(draft)
      if (nextKind !== 'chat' && (nextKind !== 'image' || draft.imageHostModel !== null)) draft.headersOnly = false
      if (next.videoOperation && next.videoOperation !== prev.videoOperation && nextKind === 'video') {
        if (!isEdit) {
          const prevIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
          if (prevIsDefault) {
            draft.modelId = VIDEO_ENDPOINT_BY_OPERATION[next.videoOperation]
          }
        }
      }
      if (!isEdit && next.audioProtocol && next.audioProtocol !== prev.audioProtocol && nextKind === 'audio') {
        const prevIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
        if (prevIsDefault) {
          draft.modelId = next.audioProtocol === 'fal-queue'
            ? 'minimax/music-3'
            : next.audioProtocol === 'openai-audio-transcription'
              ? 'whisper-1'
              : 'eleven_multilingual_v2'
        }
      }
      if (!isEdit && next.modelKind && nextKind !== modelKindOf(prev)) {
        const currentMeta = PROVIDERS.find(item => item.value === draft.provider)
        const allowedForKind = currentMeta && (!currentMeta.kinds || currentMeta.kinds.includes(nextKind))
        const suggestedUrl = currentMeta?.baseUrl ?? ''
        const modelIdIsDefault = !draft.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim())
        const untouchedDefault = (!draft.baseUrl || draft.baseUrl === suggestedUrl) && modelIdIsDefault
        if (!allowedForKind || (nextKind === 'audio' && untouchedDefault && draft.provider === 'openai')) {
          const defaultProvider = nextKind === 'video' ? 'fal' : nextKind === 'audio' ? 'elevenlabs' : 'openai'
          const nextMeta = PROVIDERS.find(item => item.value === defaultProvider)
          return {
            ...draft,
            provider: defaultProvider,
            baseUrl: !draft.baseUrl || draft.baseUrl === suggestedUrl ? (nextMeta?.baseUrl ?? '') : draft.baseUrl,
            ...(nextKind === 'video' && modelIdIsDefault ? { modelId: 'fal-ai/veo3.1/image-to-video' } : {}),
            ...(nextKind === 'audio' && modelIdIsDefault ? { modelId: 'eleven_multilingual_v2', audioProtocol: 'elevenlabs-tts' as AudioProtocol } : {}),
            ...((nextKind === 'chat' || nextKind === 'image') && DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim()) ? { modelId: '' } : {})
          }
        }
        if (nextKind === 'audio') {
          const nextAudioProtocol: AudioProtocol =
            draft.provider === 'fal'
              ? 'fal-queue'
              : draft.provider === 'openai'
                ? 'openai-audio-transcription'
                : 'elevenlabs-tts'
          return {
            ...draft,
            audioProtocol: nextAudioProtocol,
            ...(modelIdIsDefault
              ? {
                modelId: nextAudioProtocol === 'fal-queue'
                  ? 'minimax/music-3'
                  : nextAudioProtocol === 'openai-audio-transcription'
                    ? 'whisper-1'
                    : 'eleven_multilingual_v2'
              }
              : {})
          }
        }
        if ((nextKind === 'chat' || nextKind === 'image') && DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim())) {
          return { ...draft, modelId: '' }
        }
      }
      return draft
    })
    resetTest()
    setError(null)
    if (next.modelId !== undefined || next.provider !== undefined) setServerConflict(null)
    if (next.modelId !== undefined || next.baseUrl !== undefined || next.apiFormat !== undefined || next.modelKind !== undefined) clearDetection()
  }

  /** 切换 Provider 时同步推荐 baseUrl（仅当当前值仍是上一个 Provider 的默认值） */
  const changeProvider = (value: string): void => {
    if (saveInFlight.current) return
    setProbedVoices([])
    const previousDefault = providerMeta?.baseUrl ?? ''
    const nextDefault = PROVIDERS.find((item) => item.value === value)?.baseUrl ?? ''
    setForm((prev) => {
      const nextAudioProtocol = (
        value === 'fal'
          ? 'fal-queue'
          : value === 'openai'
            ? 'openai-audio-transcription'
            : 'elevenlabs-tts'
      ) as AudioProtocol
      const modelIdIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
      return {
        ...prev,
        provider: value,
        baseUrl: !prev.baseUrl || prev.baseUrl === previousDefault ? nextDefault : prev.baseUrl,
        ...(modelKindOf(prev) === 'audio'
          ? {
            audioProtocol: nextAudioProtocol,
            ...(modelIdIsDefault
              ? {
                modelId: nextAudioProtocol === 'fal-queue'
                  ? 'minimax/music-3'
                  : nextAudioProtocol === 'openai-audio-transcription'
                    ? 'whisper-1'
                    : 'eleven_multilingual_v2'
              }
              : {})
          }
          : {})
      }
    })
    resetTest()
    setError(null)
    setServerConflict(null)
    clearDetection()
  }

  const editExisting = (): void => {
    if (!duplicate || saveInFlight.current) return
    // This explicit action opens the saved record with an empty key field.
    // Never merge the failed create draft into the existing credentials.
    setExistingToEdit(duplicate)
    setTouched(new Set())
    const draft = initialModelForm(duplicate)
    nextHeaderId.current = draft.requestHeaders.length
    setForm(draft)
    setServerConflict(null)
    setError(null)
    resetTest()
    clearDetection()
  }

  const refreshConflicts = async (): Promise<void> => {
    if (saveInFlight.current) return
    await refreshModels()
    const state = getModelState()
    if (!state.error) setServerConflict(null)
    else setError('模型列表刷新失败，请稍后重试。')
  }

  // 表单校验：与服务端规则保持一致，提前拦截避免无谓请求
  const needsProvider = !isEdit && !form.provider
  const identityHint = needsProvider ? '请先选择供应商' : !form.modelId.trim() ? '请填写模型 ID' : null
  const validation = useMemo((): string | null => {
    if (identityHint) return identityHint
    if (hostProblem) return hostProblem
    if (isGatewayEdit) {
      if (form.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(form.displayName)) {
        return '显示名称须为 0–128 个字符，不能包含控制字符。'
      }
      try {
        if (gatewayChat) validateChatCapabilityForm(form)
        else buildMediaConfigFromForm(form, editingModel)
      } catch (error) {
        return error instanceof Error ? error.message : gatewayChat ? '能力与参数配置无效' : '默认参数配置无效'
      }
      return null
    }
    if (!form.baseUrl.trim()) return '请填写接口地址'
    try {
      const url = new URL(form.baseUrl.trim())
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        return '接口地址必须是 http(s) 链接'
    } catch {
      return '接口地址格式不正确'
    }
    try {
      draftModelCredentials(form, credentialModel)
      if (copySource && !form.apiKey.trim() && !form.headersOnly && normalizeEndpoint(form.baseUrl) !== normalizeEndpoint(copySource.baseUrl)) {
        return '复制模型时修改了接口地址，请重新填写 API Key。'
      }
      if (chatModel) validateChatCapabilityForm(form)
      else buildMediaConfigFromForm(form, editingModel)
    } catch (error) {
      return error instanceof Error ? error.message : '连接配置无效'
    }
    return null
  }, [form, credentialModel, editingModel, copySource, identityHint, chatModel, isGatewayEdit, gatewayChat, hostProblem])

  const runTest = async (): Promise<void> => {
    if (validation) {
      setError(validation)
      return
    }

    const revision = ++testRevision.current
    setError(null)
    setTesting(true)
    setTestResult(null)
    try {
      if (usesHeaders) assertEngineSource(draftSource)
      const mediaConfig = chatModel ? undefined : buildMediaConfigFromForm(form, editingModel)
      const result = await testModel(credentialModel && (usesHeaders || !form.apiKey.trim()) ? credentialModel : 'new', {
        provider: form.provider,
        modelId: form.modelId.trim(),
        modelKind: kind,
        ...(imageModel && (responses || credentialModel?.imageHostModel) ? { imageHostModel: form.imageHostModel } : {}),
        ...(mediaConfig ? { mediaConfig } : {}),
        ...draftModelCredentials(form, credentialModel),
        baseUrl: form.baseUrl.trim(),
        apiFormat: form.apiFormat
      })
      if (revision === testRevision.current && draftSource === getEngineSource()) {
        if (result.voices) setProbedVoices(result.voices)
        setTestResult(modelConnectionFeedback(result, kind))
      }
    } catch (cause) {
      if (revision === testRevision.current && draftSource === getEngineSource()) setTestResult(modelConnectionError(cause))
    } finally {
      if (revision === testRevision.current) setTesting(false)
    }
  }

  const runDetect = async (): Promise<void> => {
    if (identityHint) {
      setError(identityHint)
      return
    }
    const revision = ++detectionRevision.current
    try {
      assertEngineSource(draftSource)
      const inferred = await detectCapabilities({
        provider: form.provider,
        modelId: form.modelId.trim(),
        baseUrl: form.baseUrl.trim(),
        apiFormat: form.apiFormat
      })
      if (revision !== detectionRevision.current || draftSource !== getEngineSource()) return
      setCaps(inferred)
      setError(null)
    } catch (err) {
      if (revision === detectionRevision.current && draftSource === getEngineSource()) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }

  /**
   * 文本输入框回车即提交（对齐 PromptDialog）。
   * 中文输入法组合期间的回车属于确认候选词，不能当作提交。
   */
  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      void save()
    }
  }

  const save = async (): Promise<void> => {
    if (saveInFlight.current) return
    if (needsProvider) {
      document.getElementById(providerSelectId)?.focus()
      return
    }
    if (hasConflict) {
      modelIdInput.current?.focus()
      return
    }
    if (validation) {
      setError(validation)
      return
    }
    saveInFlight.current = true
    setSaving(true)
    setError(null)
    try {
      if (usesHeaders) assertEngineSource(draftSource)
      if (isGatewayEdit) {
        const gatewayPatch = buildGatewayModelUpdate(editingModel!, form)
        if (Object.keys(gatewayPatch).length) {
          const updated = await saveModel(editingModel!, gatewayPatch)
          onSaved?.(updated)
        } else onSaved?.(editingModel!)
      } else if (isEdit) {
        const updated = await saveModel(editingModel!, buildModelUpdate(editingModel!, form))
        onSaved?.(updated)
      } else {
        const mediaConfig = chatModel ? undefined : buildMediaConfigFromForm(form)
        const created = await addModel({
          provider: form.provider,
          modelId: form.modelId.trim(),
          ...newModelCredentials(form, credentialModel),
          ...(copySource ? { copyFromId: copySource.id } : {}),
          baseUrl: form.baseUrl.trim(),
          ...(responses ? { imageHostModel: form.imageHostModel } : {}),
          ...(mediaConfig ? { mediaConfig } : {}),
          ...(form.modelKind || !chatModel ? { modelKind: form.modelKind ?? kind } : {}),
          apiFormat: form.apiFormat,
          displayName: form.displayName.trim() || undefined,
          ...(catalog ? { discoverCapabilities: true } : {}),
          capabilityOverrides: newModelOverrides(form)
        })
        onSaved?.(created)
      }
      onClose()
    } catch (err) {
      if (!isEdit && err instanceof ModelAlreadyExistsError) {
        setServerConflict(err)
        modelIdInput.current?.focus()
        // A different window may have created the record after our cached list.
        // Refresh only for recovery; this never retries or converts POST into PUT.
        void refreshModels()
      } else {
        setError(isGatewayEdit && err instanceof Error && /不支持的网关模型更新|MODEL_GATEWAY_UNSUPPORTED|只有 chat 模型可以设置|not found/i.test(err.message)
          ? '当前引擎不支持编辑此网关模型的参数配置。请更新配套引擎后重试。'
          : err instanceof Error ? err.message : String(err))
      }
    } finally {
      saveInFlight.current = false
      setSaving(false)
    }
  }

  const catalogRow = catalog ? (
    <ModelCatalogRow model={editingModel} form={form} draftSource={draftSource} saving={saving} />
  ) : undefined

  return (
    <Dialog
      open={show}
      className="modal--model-form"
      title={isEdit ? '编辑模型' : isCopy ? '复制模型' : '添加模型'}
      footer={
        <>
          <div className="model-form__secondary-actions">
            {!isGatewayEdit ? <>
            <button
              type="button"
              className="btn"
              disabled={testing || saving || Boolean(validation)}
              title={
                validation ??
                (chatModel
                  ? '会向供应商发送一条测试消息，可能产生费用'
                  : videoModel
                    ? '仅做只读端点探测，不发起付费视频生成'
                    : audioModel
                      ? '仅查询只读音色列表或模型信息，不发起付费音频生成'
                      : '只查询模型信息，不生成图片')
              }
              onClick={() => void runTest()}
            >
              {testing ? '测试中…' : '测试连接'}
            </button>
            {chatModel && <button type="button" className="btn" disabled={saving || Boolean(identityHint)} title={identityHint ?? '根据模型资料推断，不调用供应商'} onClick={() => void runDetect()}>
              检测能力
            </button>}
            </> : null}
          </div>
          <div className="model-form__primary-actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={saving || hasConflict || Boolean(validation)}
              title={hasConflict ? MODEL_CONFLICT_MESSAGE : validation ?? undefined}
              onClick={() => void save()}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </>
      }
      onClose={onClose}
    >
      {isGatewayEdit ? (
        <SettingsGroup title="基本信息">
          <SettingsContent>
            <p className="sg__note">
              {`${editingModel?.displayName?.trim() || editingModel?.modelId} · ${editingModel?.provider.replace(/^gateway:/, '')}（仅编辑此模型自身的参数，不改变所属网关的地址和凭据）`}
            </p>
          </SettingsContent>
          <SettingsRow label="显示名称" description="列表中展示的名字，留空则显示模型 ID">
            <input
              ref={displayNameInput}
              className="field__input sg__input sg__input--wide"
              value={form.displayName}
              aria-label="显示名称"
              disabled={saving}
              placeholder="可选"
              onChange={(event) => patch({ displayName: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      {gatewayChat ? (
        <ChatCapabilitiesGroup
          form={form}
          catalogRow={catalogRow}
          saving={saving}
          reportedVision={reportedVision}
          reportedThinking={reportedThinking}
          reportedToolCalling={reportedToolCalling}
          onPatch={patch}
          onSubmit={submitOnEnter}
        />
      ) : null}
      {gatewayMedia && imageModel ? (
        <SettingsGroup title="出图路由">
          <SettingsRow label="出图方式">
            <Select className="sg__select-field" panelClassName="model-form__popover" ariaLabel="出图方式"
              disabled={saving} value={responses ? 'responses' : 'images'} options={imageProtocolOptions}
              onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
            />
          </SettingsRow>
          {responses && <SettingsRow label="调用模型" description={<span id={hostHintId}>{hostProblem || '此网关中支持 image_generation 工具的对话模型。'}</span>}>
            <input className="field__input sg__input sg__input--wide" aria-label="调用模型 ID" aria-describedby={hostHintId}
              aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined} required value={form.imageHostModel ?? ''} disabled={saving}
              placeholder="对话模型 ID" onChange={event => patch({ imageHostModel: event.target.value })} onKeyDown={submitOnEnter} />
          </SettingsRow>}
        </SettingsGroup>
      ) : null}
      {gatewayChat && error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}
      {!isGatewayEdit ? <>
      <SettingsGroup title="基本信息">
        {isCopy ? (
          <SettingsContent>
            <p className="sg__note">
              复制自「{copySource?.displayName?.trim() || copySource?.modelId}」。保存时会新建一条记录，并沿用原模型已保存的密钥
              {copySource?.extraHeaderNames?.length ? '和自定义请求头' : ''}；修改下面任意配置后再保存即可。
            </p>
          </SettingsContent>
        ) : null}
        <SettingsRow
          label="模型类型"
          description={
            imageModel
              ? '在对话或画布中生成与编辑图像。'
              : videoModel
                ? '在画布视频节点中按选定帧生成视频片段，不混入普通对话默认模型。'
                : audioModel
                  ? '在对话或画布中生成语音、音乐或执行音频转写，不混入普通对话默认模型。'
                  : undefined
          }
        >
          <Segmented<ModelKind>
            ariaLabel="模型类型" disabled={isEdit || saving} value={kind}
            options={[
              { value: 'chat', label: '对话' },
              { value: 'image', label: '图像' },
              { value: 'video', label: '视频' },
              { value: 'audio', label: '音频' }
            ]}
            onChange={modelKind => patch({ modelKind })}
          />
        </SettingsRow>
        <SettingsRow
          label="供应商"
          description={
            imageModel
              ? '选择提供图像生成接口的供应商；自建网关可选「自定义」。'
              : videoModel
                ? '首版支持 fal.ai 队列式视频生成；兼容网关可选「自定义」。'
                : audioModel
                  ? '支持 ElevenLabs 配音、OpenAI 音频转写与 fal 队列音乐生成；兼容网关可选「自定义」。'
                  : providerMeta?.hint ?? (needsProvider ? '自建网关可选「自定义」。' : undefined)
          }
        >
          <Select
            className="sg__select-field"
            panelClassName="model-form__popover"
            id={providerSelectId}
            ariaLabel="供应商"
            triggerLabel={form.provider ? undefined : isEdit ? '未设置' : '选择供应商'}
            value={form.provider}
            disabled={isEdit || saving}
            options={PROVIDERS.filter(item => !item.kinds || item.kinds.includes(kind) || (isEdit && item.value === form.provider)).map((item) => ({ value: item.value, label: item.label }))}
            onChange={changeProvider}
          />
        </SettingsRow>
        <SettingsRow label="显示名称" description="列表中展示的名字，留空则显示模型 ID">
          <input
            ref={displayNameInput}
            className="field__input sg__input sg__input--wide"
            value={form.displayName}
            aria-label="显示名称"
            disabled={saving}
            placeholder="可选"
            onChange={(event) => patch({ displayName: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>
        <SettingsRow
          label={videoModel || (audioModel && form.audioProtocol === 'fal-queue') ? '端点 / 模型 ID' : '模型 ID'}
          description={
            imageModel
              ? '填写负责生成图片的模型 ID。'
              : videoModel
                ? '填写视频端点 ID，如 fal-ai/veo3.1/image-to-video。'
                : audioModel
                  ? form.audioProtocol === 'fal-queue'
                    ? '填写 fal 队列音乐模型 ID，如 minimax/music-3。'
                    : form.audioProtocol === 'elevenlabs-tts'
                      ? '填写语音模型 ID，如 eleven_multilingual_v2。'
                      : '填写音频转写模型 ID，如 whisper-1 或 gpt-4o-transcribe。'
                  : undefined
          }
        >
          <input
            ref={modelIdInput}
            className="field__input sg__input sg__input--wide"
            value={form.modelId}
            placeholder={
              videoModel
                ? '例如 fal-ai/veo3.1/image-to-video'
                : audioModel
                  ? form.audioProtocol === 'fal-queue'
                    ? '例如 minimax/music-3'
                    : form.audioProtocol === 'openai-audio-transcription'
                      ? '例如 whisper-1'
                      : '例如 eleven_multilingual_v2'
                  : '供应商提供的模型 ID'
            }
            aria-label="模型 ID"
            aria-invalid={hasConflict || undefined}
            aria-describedby={hasConflict ? conflictId : undefined}
            disabled={isEdit || saving}
            onChange={(event) => patch({ modelId: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>
        {hasConflict ? (
          <SettingsContent>
            <div id={conflictId} role="alert" className="notice notice--error">
              <div>{MODEL_CONFLICT_MESSAGE}</div>
              <span className="chip-row">
                {duplicate ? (
                  <button type="button" className="btn btn--sm" onClick={editExisting}>
                    编辑已有模型
                  </button>
                ) : null}
                <button type="button" className="btn btn--sm" disabled={loading || saving} onClick={() => void refreshConflicts()}>
                  {loading ? '刷新中…' : '刷新模型列表'}
                </button>
              </span>
            </div>
          </SettingsContent>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="连接">
        {imageModel && <SettingsRow label="出图方式">
          <Select className="sg__select-field" panelClassName="model-form__popover" ariaLabel="出图方式"
            disabled={saving} value={responses ? 'responses' : 'images'} options={imageProtocolOptions}
            onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
          />
        </SettingsRow>}
        {responses && <SettingsRow label="调用模型" description={<span id={hostHintId}>{hostProblem || '此网关中支持 image_generation 工具的对话模型。'}</span>}>
          <input className="field__input sg__input sg__input--wide" aria-label="调用模型 ID" aria-describedby={hostHintId}
            aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined} required value={form.imageHostModel ?? ''} disabled={saving}
            placeholder="对话模型 ID" onChange={event => patch({ imageHostModel: event.target.value })} onKeyDown={submitOnEnter} />
        </SettingsRow>}
        {videoModel && (
          <SettingsRow label="协议与任务" description={<span id={videoTaskHintId}>{videoTaskProblem ?? '预设端点须与视频任务对应。自定义端点可手动选择任务。'}</span>}>
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel="视频任务"
              ariaDescribedBy={videoTaskHintId}
              ariaInvalid={Boolean(videoTaskProblem) || undefined}
              disabled={saving}
              value={form.videoOperation}
              options={[
                { value: 'image-to-video', label: 'fal 队列 · 图生视频' },
                { value: 'text-to-video', label: 'fal 队列 · 文生视频' },
                { value: 'first-last-frame-to-video', label: 'fal 队列 · 首尾帧生视频' }
              ]}
              onChange={(value) => {
                if (value === 'image-to-video' || value === 'text-to-video' || value === 'first-last-frame-to-video') {
                  patch({ videoOperation: value as VideoOperation })
                }
              }}
            />
          </SettingsRow>
        )}
        {audioModel && (
          <SettingsRow label="协议与任务" description="配音、音乐生成与转写使用独立协议，不混用参数。">
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel="音频协议"
              disabled={saving}
              value={form.audioProtocol}
              options={[
                { value: 'elevenlabs-tts', label: 'ElevenLabs · 语音合成（Speech）' },
                { value: 'openai-audio-transcription', label: 'OpenAI · 音频转写（Transcriptions）' },
                { value: 'fal-queue', label: 'fal 队列 · 音乐生成（Text-to-Music）' }
              ]}
              onChange={(value) => {
                if (value === 'elevenlabs-tts' || value === 'openai-audio-transcription' || value === 'fal-queue') {
                  patch({ audioProtocol: value as AudioProtocol })
                }
              }}
            />
          </SettingsRow>
        )}
        <SettingsRow
          label="接口地址"
          description={
            imageModel
              ? `填写支持 ${responses ? '/responses 出图工具' : '/images/generations'} 的 API 前缀，例如 https://api.openai.com/v1。`
              : videoModel
                ? '填写 fal 队列服务前缀，例如 https://queue.fal.run。'
                : audioModel
                  ? form.audioProtocol === 'fal-queue'
                    ? '填写 fal 队列服务前缀，例如 https://queue.fal.run 或兼容的本机网关地址。'
                    : form.audioProtocol === 'elevenlabs-tts'
                      ? '填写 ElevenLabs API 前缀，例如 https://api.elevenlabs.io/v1。'
                      : '填写支持 /audio/transcriptions 的 API 前缀，例如 https://api.openai.com/v1。'
                  : '支持公网、内网和本机的 http(s) 模型接口'
          }
        >
          <input
            className="field__input sg__input sg__input--wide"
            value={form.baseUrl}
            aria-label="接口地址"
            disabled={saving}
            placeholder="输入完整的接口地址"
            onChange={(event) => patch({ baseUrl: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>
        {imageModel ? <SettingsRow label="密钥发送方式" description={form.headersOnly
          ? isEdit && editingModel?.apiKey ? '保存后将清除原有 API Key，只发送配置的自定义请求头。' : '不发送 API Key，只发送配置的自定义请求头。'
          : '图像服务通常使用 Bearer；按网关要求选择，也可在下方添加其他请求头。'}>
          <Select className="sg__select-field" panelClassName="model-form__popover" ariaLabel="密钥发送方式"
            value={form.headersOnly ? 'headers' : form.apiFormat === 'anthropic' ? 'anthropic' : 'openai'} disabled={saving}
            options={[{ value: 'openai', label: 'Bearer' }, { value: 'anthropic', label: 'x-api-key' },
              ...(images ? [{ value: 'headers', label: '仅自定义请求头' }] : [])]}
            onChange={value => {
              if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
              else if (value === 'openai' || value === 'anthropic') patch({ apiFormat: value, headersOnly: false })
            }}
          />
        </SettingsRow> : chatModel ? <>
          <SettingsRow
            label="API 格式"
            description="默认按供应商和地址识别；第三方网关可手动指定，以所选格式为准"
          >
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel="API 格式"
              value={form.apiFormat}
              disabled={saving}
              options={[
                { value: 'auto', label: '自动识别' },
                { value: 'openai', label: 'OpenAI', description: 'Chat Completions 格式' },
                { value: 'openai-responses', label: 'OpenAI Responses', description: 'Responses 格式（推荐用于推理模型）' },
                { value: 'google', label: 'Google / Gemini', description: 'Gemini 原生格式（generateContent）' },
                { value: 'anthropic', label: 'Anthropic', description: 'Messages 格式' }
              ]}
              onChange={(value) => {
                if (value === 'auto' || value === 'openai' || value === 'openai-responses' || value === 'google' || value === 'anthropic') patch({ apiFormat: value })
              }}
            />
          </SettingsRow>
          <SettingsRow
            label="鉴权方式"
            description={form.headersOnly
              ? isEdit && editingModel?.apiKey ? '保存后将清除原有 API Key，不发送默认鉴权头，仅发送下方配置的自定义请求头。' : '不发送默认鉴权头，仅发送下方配置的自定义请求头。'
              : '默认使用 API Key 鉴权；也可在下方按需添加自定义 HTTP 请求头。'}
          >
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel="鉴权方式"
              value={form.headersOnly ? 'headers' : 'api-key'}
              disabled={saving}
              options={[
                { value: 'api-key', label: 'API Key' },
                { value: 'headers', label: '仅自定义请求头' }
              ]}
              onChange={(value) => {
                if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
                else if (value === 'api-key') patch({ headersOnly: false })
              }}
            />
          </SettingsRow>
        </> : null}
        {!form.headersOnly && <SettingsRow
          label="API Key"
          description={repairingCredential ? '原密钥无法使用。填写新的 API Key 后保存，即可继续使用这个模型。' : isEdit ? '仅在更换密钥时填写，留空表示不修改' : isCopy ? '留空则沿用原模型已保存的密钥；填写后以新密钥保存。' : undefined}
        >
          <input
            className="field__input sg__input sg__input--wide"
            type="password"
            autoComplete="off"
            aria-label="API Key"
            ref={apiKeyInput}
            disabled={saving}
            value={form.apiKey}
            placeholder={
              repairingCredential ? '输入新的 API Key' : isEdit ? `留空表示不修改（当前 ${editingModel?.apiKey || '未设置'}）` : isCopy ? `留空沿用原密钥（当前 ${copySource?.apiKey || '未设置'}）` : '输入 API Key'
            }
            onChange={(event) => patch({ apiKey: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>}
        {(allowsHeaders || form.requestHeaders.length > 0) && <SettingsContent>
          <div className="model-form__headers" role="group" aria-label="自定义请求头">
            <div className="field__hint">作为自定义 HTTP 请求头随请求一并发送给上游接口。已保存的值不会显示，留空将保留原值。</div>
            {form.requestHeaders.map((row, index) => (
              <div key={row.id} className="model-form__header">
                <input className="field__input" aria-label={`请求头名称 ${index + 1}`} placeholder="请求头名称"
                  value={row.name} readOnly={row.saved} disabled={saving} autoComplete="off" spellCheck={false}
                  onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, name: event.target.value } : item) })}
                  onKeyDown={submitOnEnter} />
                <input className="field__input" aria-label={`请求头值 ${index + 1}`} type="password" autoComplete="off"
                  placeholder={row.saved ? '留空保留原值' : '请求头值'} value={row.value} disabled={saving}
                  onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, value: event.target.value } : item) })}
                  onKeyDown={submitOnEnter} />
                <button type="button" className="btn btn--sm" aria-label={`移除请求头 ${index + 1}`} disabled={saving}
                  onClick={() => patch({ requestHeaders: form.requestHeaders.filter(item => item.id !== row.id) })}>移除</button>
              </div>
            ))}
            {allowsHeaders && <button type="button" className="btn btn--sm" disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
              onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}>添加请求头</button>}
          </div>
        </SettingsContent>}
      </SettingsGroup>

      {chatModel && (
        <ChatCapabilitiesGroup
          form={form}
          catalogRow={catalogRow}
          saving={saving}
          reportedVision={editingModel ? reportedVision : undefined}
          reportedThinking={editingModel ? reportedThinking : undefined}
          reportedToolCalling={editingModel ? reportedToolCalling : undefined}
          onPatch={patch}
          onSubmit={submitOnEnter}
        />
      )}
      </> : null}

      {!gatewayChat ? <>
      {imageModel && <SettingsGroup title="图像默认参数">
        <SettingsRow label="默认画幅" description="可输入或选择画幅；留空由模型决定。">
          <MediaPresetInput            ariaLabel="图像默认画幅"
            value={form.imageAspectRatio}
            placeholder="例如 16:9 / 1:1 / 21:9"
            disabled={saving}
            presets={mediaAspectPresets(['auto', ...MEDIA_ASPECT_RATIOS])}
            problem={aspectProblem}
            onChange={(imageAspectRatio) => patch({ imageAspectRatio })}
            onSubmit={submitOnEnter}
          />
        </SettingsRow>
        <SettingsRow label="像素尺寸" description="预设随画幅变化。手填宽×高须匹配画幅，也可填 auto 或留空。">
          <MediaPresetInput            ariaLabel="图像像素尺寸"
            value={form.imageSize}
            placeholder="输入宽×高或选择预设"
            disabled={saving}
            presets={[...mediaTextPresets(['auto']), ...mediaPixelPresets(form.imageAspectRatio)]}
            problem={resolutionProblem}
            onChange={(imageSize) => patch({ imageSize })}
            onSubmit={submitOnEnter}
          />
        </SettingsRow>
        <SettingsRow label="默认画质" description="可输入或选择供应商支持的画质；留空不传。">
          <MediaPresetInput            ariaLabel="图像默认画质"
            value={form.imageQuality}
            placeholder="例如 high / medium / standard"
            disabled={saving}
            presets={mediaQualityPresets(['low', 'medium', 'high', 'hd', 'standard'])}
            onChange={(imageQuality) => patch({ imageQuality })}
            onSubmit={submitOnEnter}
          />
        </SettingsRow>
        <SettingsRow label="随机种子（可选）" description="固定 seed 可提高重现性；留空由供应商随机分配。">
          <input
            className="field__input sg__input sg__input--wide"
            aria-label="图像随机种子"
            disabled={saving}
            value={form.imageSeed}
            placeholder="可选，例如 42"
            onChange={(event) => patch({ imageSeed: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>
        <ExtraParamsRow
          value={form.mediaExtraParams}
          disabled={saving}
          placeholder='例如 {"style": "vivid", "guidance_scale": 7.5}'
          onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
        />
      </SettingsGroup>}

      {videoModel && (() => {
        const constraints = VIDEO_OPERATION_CONSTRAINTS[form.videoOperation]
        return (
          <SettingsGroup title="视频默认参数">
            <SettingsRow label="默认时长" description="可输入或选择时长；留空不传，执行时可按节点覆盖。">
              <MediaPresetInput                ariaLabel="视频默认时长"
                value={form.videoDuration}
                placeholder="例如 4s / 5s / 6s / 8s / 10s"
                disabled={saving}
                presets={mediaTextPresets([...constraints.durations, '5s', '10s'])}
                onChange={(videoDuration) => patch({ videoDuration })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="默认画幅" description="可输入或选择画幅；留空由模型决定。">
              <MediaPresetInput                ariaLabel="视频默认画幅"
                value={form.videoAspectRatio}
                placeholder="例如 16:9 / 9:16 / auto / 21:9"
                disabled={saving}
                presets={mediaAspectPresets([...constraints.aspectRatios, ...MEDIA_ASPECT_RATIOS])}
                problem={aspectProblem}
                onChange={(videoAspectRatio) => patch({ videoAspectRatio })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="默认清晰度" description="可用 720p 等标识；若接口支持宽×高，像素尺寸须匹配画幅，预设随画幅变化。">
              <MediaPresetInput                ariaLabel="视频默认清晰度"
                value={form.videoResolution}
                placeholder="例如 720p，或选择匹配画幅的尺寸"
                disabled={saving}
                presets={[
                  ...mediaTextPresets(['480p', ...constraints.resolutions]),
                  ...mediaPixelPresets(form.videoAspectRatio)
                ]}
                problem={resolutionProblem}
                onChange={(videoResolution) => patch({ videoResolution })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="视频原声" description="选「不指定」时不向接口传 generate_audio，兼容不支持该参数的模型。">
              <Segmented<'default' | 'off' | 'on'>
                ariaLabel="视频原声"
                disabled={saving}
                value={form.videoGenerateAudio === null ? 'default' : form.videoGenerateAudio ? 'on' : 'off'}
                options={[
                  { value: 'default', label: '不指定' },
                  { value: 'off', label: '关闭' },
                  { value: 'on', label: '开启' }
                ]}
                onChange={(v) => patch({ videoGenerateAudio: v === 'default' ? null : v === 'on' })}
              />
            </SettingsRow>
            <SettingsRow label="随机种子（可选）" description="固定 seed 可提高重现性；留空由供应商随机分配。">
              <input
                className="field__input sg__input sg__input--wide"
                aria-label="视频随机种子"
                disabled={saving}
                value={form.videoSeed}
                placeholder="可选，例如 42"
                onChange={(event) => patch({ videoSeed: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </SettingsRow>
            <ExtraParamsRow
              value={form.mediaExtraParams}
              disabled={saving}
              placeholder='例如 {"cfg_scale": 0.7, "negative_prompt": "blurry"}'
              onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
            />
          </SettingsGroup>
        )
      })()}

      {audioModel && <SettingsGroup title="音频默认参数">
        {form.audioProtocol === 'fal-queue' ? (
          <>
            <SettingsRow label="默认时长" description="可手填时长（如 10s、30s、60s）或点预设；留空由模型决定，对话调用时可按需覆盖。">
              <MediaPresetInput                ariaLabel="音乐默认时长"
                value={form.audioDuration}
                placeholder="留空不指定，例如 10s / 30s / 60s"
                disabled={saving}
                presets={mediaTextPresets(['10s', '30s', '60s'])}
                onChange={(audioDuration) => patch({ audioDuration })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="输出格式" description="可手填任意上游支持的音频格式（如 mp3、wav、flac）或点预设；留空由接口默认。">
              <MediaPresetInput                ariaLabel="音乐输出格式"
                value={form.audioOutputFormat}
                placeholder="留空不指定，例如 mp3 / wav / flac"
                disabled={saving}
                presets={[
                  { value: 'mp3', label: 'mp3' },
                  { value: 'wav', label: 'wav' },
                  { value: 'flac', label: 'flac' }
                ]}
                onChange={(audioOutputFormat) => patch({ audioOutputFormat })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="随机种子（可选）" description="固定 seed 可提高重现性；留空由供应商随机分配。">
              <input
                className="field__input sg__input sg__input--wide"
                aria-label="音乐随机种子"
                disabled={saving}
                value={form.audioSeed}
                placeholder="可选，例如 42"
                onChange={(event) => patch({ audioSeed: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </SettingsRow>
            <ExtraParamsRow
              value={form.mediaExtraParams}
              disabled={saving}
              placeholder='例如 {"audio_setting": {"sample_rate": 44100}}'
              onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
            />
          </>
        ) : form.audioProtocol === 'elevenlabs-tts' ? (
          <>
            <SettingsRow
              label="默认音色 ID"
              description={probedVoices.length ? `已从账号拉取 ${probedVoices.length} 个音色，可直接选用或手动填写 voice_id。` : '点击「测试连接」可免费拉取当前账号可用音色列表，或直接填写 voice_id。'}
            >
              <MediaPresetInput                ariaLabel="默认音色 ID"
                disabled={saving}
                value={form.audioVoiceId}
                placeholder={probedVoices.length ? '输入音色 ID 或选择音色' : '例如 21m00Tcm4TlvDq8ikWAM'}
                presets={probedVoices.map(v => ({ value: v.voiceId, label: v.category ? `${v.name} (${v.category})` : v.name }))}
                onChange={(audioVoiceId) => patch({ audioVoiceId })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="输出格式" description="可手填任意编码格式（如 mp3_44100_128、pcm_44100、opus_48000_64）或点预设；留空由接口默认。">
              <MediaPresetInput                ariaLabel="音频输出格式"
                value={form.audioOutputFormat}
                placeholder="留空不指定，例如 mp3_44100_128 / wav_44100 / pcm_44100"
                disabled={saving}
                presets={[
                  { value: 'mp3_44100_128', label: 'mp3_44100_128' },
                  { value: 'wav_44100', label: 'wav_44100' },
                  { value: 'pcm_44100', label: 'pcm_44100' },
                  { value: 'opus_48000_64', label: 'opus_48000_64' }
                ]}
                onChange={(audioOutputFormat) => patch({ audioOutputFormat })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="默认语言代码" description="可选，如 zh、en、ja 或 BCP-47 代码，留空由模型自动识别。">
              <input
                className="field__input sg__input sg__input--wide"
                aria-label="默认语言代码"
                disabled={saving}
                value={form.audioLanguageCode}
                placeholder="可选，例如 zh"
                onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="默认语速" description="可选，范围 0.1–4.0（不同厂商支持范围各异），留空不传。">
              <input
                className="field__input sg__input sg__input--wide"
                aria-label="默认语速"
                disabled={saving}
                value={form.audioSpeed}
                placeholder="可选，例如 1.0"
                onChange={(event) => patch({ audioSpeed: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </SettingsRow>
            <ExtraParamsRow
              value={form.mediaExtraParams}
              disabled={saving}
              placeholder='例如 {"voice_settings": {"stability": 0.5, "similarity_boost": 0.75}}'
              onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
            />
          </>
        ) : (
          <>
            <SettingsRow label="默认语言代码" description="可选，如 zh、en，用于提示转写语言；留空自动识别。">
              <input
                className="field__input sg__input sg__input--wide"
                aria-label="默认语言代码"
                disabled={saving}
                value={form.audioLanguageCode}
                placeholder="可选，例如 zh"
                onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="返回格式" description="可手填任意上游支持的 response_format（如 verbose_json、json、text、srt、vtt）或点预设；留空不传。">
              <MediaPresetInput                ariaLabel="转写返回格式"
                value={form.audioResponseFormat}
                placeholder="留空不指定，例如 verbose_json / json / text / srt / vtt"
                disabled={saving}
                presets={[
                  { value: 'verbose_json', label: 'verbose_json' },
                  { value: 'json', label: 'json' },
                  { value: 'text', label: 'text' },
                  { value: 'srt', label: 'srt' },
                  { value: 'vtt', label: 'vtt' }
                ]}
                onChange={(audioResponseFormat) => patch({ audioResponseFormat })}
                onSubmit={submitOnEnter}
              />
            </SettingsRow>
            <SettingsRow label="分段时间戳" description="选「不指定」时不传 timestamp_granularities[]，兼容不支持该参数的转写接口。">
              <Segmented<'default' | 'on' | 'off'>
                ariaLabel="分段时间戳"
                disabled={saving}
                value={form.audioTimestamps === null ? 'default' : form.audioTimestamps ? 'on' : 'off'}
                options={[
                  { value: 'default', label: '不指定' },
                  { value: 'on', label: '开启' },
                  { value: 'off', label: '关闭' }
                ]}
                onChange={(v) => patch({ audioTimestamps: v === 'default' ? null : v === 'on' })}
              />
            </SettingsRow>
            <ExtraParamsRow
              value={form.mediaExtraParams}
              disabled={saving}
              placeholder='例如 {"temperature": 0, "prompt": "专业术语提示"}'
              onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
            />
          </>
        )}
      </SettingsGroup>}

      {testResult || caps || error ? (
        <div ref={feedbackRef} className="model-form__feedback">
          {testResult ? (
            <div role={testResult.kind === 'error' ? 'alert' : 'status'} className={testResult.kind === 'info' ? 'notice' : `notice notice--${testResult.kind}`}>{testResult.kind === 'error' ? <ErrorText message={testResult.message} /> : testResult.message}</div>
          ) : null}

          {caps ? (
            <SettingsGroup title="推断能力" footer="仅作参考，引擎会在每次请求时自行解析">
              <SettingsContent>
                <span className="chip-row">
                  {Object.entries(caps)
                    .filter(([, enabled]) => enabled)
                    .map(([key]) => (
                      <span key={key} className="chip chip--static">
                        {key}
                      </span>
                    ))}
                  {Object.values(caps).every((value) => !value) ? (
                    <small className="field__hint">未匹配到已知能力，将按基础模型处理</small>
                  ) : null}
                </span>
                <span className="chip-row">
                  {caps.vision ? (
                    <button
                      type="button"
                      className="chip"
                      disabled={saving}
                      title="把推断出的「图像理解」填入上方开关"
                      onClick={() => patch({ vision: true })}
                    >
                      → 填入图片输入
                    </button>
                  ) : null}
                  {caps.thinking ? (
                    <button
                      type="button"
                      className="chip"
                      disabled={saving}
                      title="把推断出的「推理模式」填入上方开关"
                      onClick={() => patch({ thinking: true })}
                    >
                      → 填入思考模式
                    </button>
                  ) : null}
                </span>
              </SettingsContent>
            </SettingsGroup>
          ) : null}

          {error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}
        </div>
      ) : null}
      </> : null}
    </Dialog>
  )
}

interface ChatCapabilitiesGroupProps {
  form: ModelFormState
  catalogRow?: JSX.Element
  saving: boolean
  reportedVision?: boolean
  reportedThinking?: boolean
  reportedToolCalling?: boolean
  headerNote?: string
  onPatch: (next: Partial<ModelFormState>) => void
  onSubmit: (event: KeyboardEvent<HTMLInputElement>) => void
}

function ChatCapabilitiesGroup({
  form,
  catalogRow,
  saving,
  reportedVision,
  reportedThinking,
  reportedToolCalling,
  headerNote,
  onPatch,
  onSubmit
}: ChatCapabilitiesGroupProps): JSX.Element {
  const capabilitySwitch = (key: 'vision' | 'thinking' | 'toolCalling'): JSX.Element => (
    <Segmented
      disabled={saving}
      options={[
        ...(catalogRow ? [{ value: 'auto', label: '自动' }] : []),
        { value: 'on', label: '开启' },
        { value: 'off', label: '关闭' }
      ]}
      value={catalogRow && form[key] === null ? 'auto' : form[key] === false ? 'off' : 'on'}
      onChange={(value) => onPatch({ [key]: value === 'auto' ? null : value === 'on' })}
    />
  )
  const visionHint =
    reportedVision === false
      ? '当前引擎推断不支持；若上游代理支持图片输入，请选「开启」。'
      : '默认开启；关闭后不再向模型发送图片。'
  const thinkingHint =
    reportedThinking === false
      ? '当前引擎推断不支持；若上游代理支持思考模式，请选「开启」。'
      : '默认开启；按供应商支持的方式请求推理，关闭后不请求推理。'
  const toolCallingHint =
    reportedToolCalling === undefined
      ? '默认开启；关闭后不再向模型下发工具定义。'
      : reportedToolCalling
        ? '当前引擎推断支持；选「关闭」可禁止该模型调用工具。'
        : '当前引擎推断不支持；若上游代理支持工具调用，请选「开启」。'

  return (
    <SettingsGroup
      title="能力与运行参数"
      footer="上下文窗口以 K 为单位（1 K = 1000 token）；单次最大输出、默认温度和附加参数留空时恢复模型或适配层默认，不会扩大上游实际容量。"
    >
      {catalogRow}
      {headerNote ? (
        <SettingsContent>
          <p className="sg__note">{headerNote}</p>
        </SettingsContent>
      ) : null}
      <SettingsRow
        label="支持图片输入"
        description={catalogRow ? '关闭后不再向模型发送图片。' : visionHint}
      >
        <div role="group" aria-label="图片输入能力">
          {capabilitySwitch('vision')}
        </div>
      </SettingsRow>
      <SettingsRow
        label="思考模式"
        description={catalogRow ? '按当前连接支持的协议请求推理。' : thinkingHint}
      >
        <div role="group" aria-label="思考能力">
          {capabilitySwitch('thinking')}
        </div>
      </SettingsRow>
      <SettingsRow label="工具调用" description={catalogRow ? '关闭后不再向模型下发工具定义。' : toolCallingHint}>
        <div role="group" aria-label="工具调用能力">
          {capabilitySwitch('toolCalling')}
        </div>
      </SettingsRow>
      <SettingsRow
        label="上下文窗口"
        description="留空自动识别。1 K = 1000 token，最多三位小数；这是模型能处理的上下文范围，不是单次输出上限。"
      >
        <ContextWindowInput
          value={form.contextWindow}
          disabled={saving}
          onChange={(contextWindow) => onPatch({ contextWindow })}
          onSubmit={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="单次最大输出（tokens）"
        description={catalogRow ? '留空时使用上游声明或协议默认值；填写后也不会超过已声明的上限。'
          : '留空时由模型或适配层自行决定（Responses 等协议省略 max_output_tokens）；填写后按此上限发送。'}
      >
        <PresetTextInput
          ariaLabel="单次最大输出"
          value={form.maxOutputTokens}
          placeholder={catalogRow ? '留空自动，例如 8192 / 32768' : '留空不限，例如 8192 / 32768 / 64000'}
          disabled={saving}
          presets={[
            { value: '4096', label: '4096' },
            { value: '8192', label: '8192' },
            { value: '16384', label: '16384' },
            { value: '32768', label: '32768' },
            { value: '64000', label: '64000' },
            { value: '128000', label: '128000' }
          ]}
          onChange={(maxOutputTokens) => onPatch({ maxOutputTokens })}
          onSubmit={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="默认温度"
        description="0–2 之间的小数；留空跟随模型默认。不支持采样温度的推理模型与原生思考模式会自动忽略。"
      >
        <PresetTextInput
          ariaLabel="默认温度"
          value={form.defaultTemperature}
          placeholder="留空默认，例如 0 / 0.3 / 0.7 / 1"
          disabled={saving}
          presets={[
            { value: '0', label: '0' },
            { value: '0.3', label: '0.3' },
            { value: '0.7', label: '0.7' },
            { value: '1', label: '1' }
          ]}
          onChange={(defaultTemperature) => onPatch({ defaultTemperature })}
          onSubmit={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="默认思考强度"
        description="留空表示自动；可点击预设或手填自定义档位（如 minimal、xhigh）。"
      >
        <PresetTextInput
          ariaLabel="默认思考强度"
          value={form.defaultReasoningEffort}
          placeholder="留空表示自动，支持手填如 xhigh"
          disabled={saving}
          presets={[
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High' },
            { value: 'max', label: 'Max' },
            ...parseReasoningEffortListInput(form.supportedReasoningEfforts).efforts.map((effort) => ({
              value: effort,
              label: formatReasoningEffortLabel(effort),
            }))
          ]}
          onChange={(defaultReasoningEffort) => onPatch({ defaultReasoningEffort })}
          onSubmit={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="可选思考档位"
        description="选填。用逗号或空格分隔该模型支持的档位列表（默认 low, high, max），用于对话思考菜单展示。"
      >
        <input
          className="field__input sg__input sg__input--wide"
          aria-label="可选思考档位"
          disabled={saving}
          value={form.supportedReasoningEfforts}
          placeholder="例如 low, high, max"
          spellCheck={false}
          onChange={(event) => onPatch({ supportedReasoningEfforts: event.target.value })}
          onKeyDown={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="ultra 对应的推理档位"
        description="选填。选择 ultra 时实际发送给模型的档位（Codex 目录的 multi_agent_reasoning_effort）；留空则自动回落到 max 或次高档位。"
      >
        <PresetTextInput
          ariaLabel="ultra 对应的推理档位"
          value={form.ultraReasoningEffort}
          placeholder="留空自动回落，例如 xhigh"
          disabled={saving}
          presets={[
            { value: 'xhigh', label: 'xhigh' },
            { value: 'max', label: 'max' },
            ...parseReasoningEffortListInput(form.supportedReasoningEfforts).efforts
              .filter((effort) => effort !== 'ultra' && effort !== 'xhigh' && effort !== 'max')
              .map((effort) => ({ value: effort, label: effort }))
          ]}
          onChange={(ultraReasoningEffort) => onPatch({ ultraReasoningEffort })}
          onSubmit={onSubmit}
        />
      </SettingsRow>
      <SettingsRow
        label="附加请求参数（JSON）"
        description="选填。透传给模型请求体的非敏感扩展字段（如 top_p、presence_penalty）；禁止覆盖鉴权、model、messages 或 tools。"
      >
        <textarea
          className="field__input sg__input sg__input--wide media-extra-params-input"
          aria-label="附加请求参数 JSON"
          rows={3}
          disabled={saving}
          value={form.chatExtraParams}
          placeholder='例如 {"top_p": 0.9}'
          spellCheck={false}
          onChange={(event) => onPatch({ chatExtraParams: event.target.value })}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

interface PresetTextInputProps {
  ariaLabel: string
  value: string
  placeholder: string
  disabled?: boolean
  presets: readonly { value: string; label: string }[]
  onChange: (value: string) => void
  onSubmit?: (event: KeyboardEvent<HTMLInputElement>) => void
}

function PresetTextInput({
  ariaLabel,
  value,
  placeholder,
  disabled,
  presets,
  onChange,
  onSubmit
}: PresetTextInputProps): JSX.Element {
  const uniquePresets = useMemo(() => {
    const seen = new Set<string>()
    return presets.filter(item => {
      if (seen.has(item.value)) return false
      seen.add(item.value)
      return true
    })
  }, [presets])

  return (
    <div className="media-preset-field">
      <input
        className="field__input sg__input sg__input--wide"
        aria-label={ariaLabel}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onSubmit}
      />
      <div className="chip-row media-preset-field__chips">
        {uniquePresets.map((preset) => {
          const active = value.trim() === preset.value
          return (
            <button
              key={preset.value}
              type="button"
              className={`chip${active ? ' chip--active' : ''}`}
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange(active ? '' : preset.value)}
            >
              {preset.label}
            </button>
          )
        })}
        {value.trim() ? (
          <button
            type="button"
            className="chip"
            disabled={disabled}
            onClick={() => onChange('')}
          >
            清空
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface ExtraParamsRowProps {
  value: string
  disabled?: boolean
  placeholder: string
  onChange: (value: string) => void
}

function ExtraParamsRow({ value, disabled, placeholder, onChange }: ExtraParamsRowProps): JSX.Element {
  return (
    <SettingsRow
      label="自定义额外参数（JSON）"
      description="选填。以 JSON 对象透传厂商专有字段（如 guidance_scale、cfg_scale 等）；留空不传，禁止覆盖鉴权或文件字段。"
    >
      <textarea
        className="field__input sg__input sg__input--wide media-extra-params-input"
        aria-label="自定义额外参数 JSON"
        rows={3}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </SettingsRow>
  )
}
