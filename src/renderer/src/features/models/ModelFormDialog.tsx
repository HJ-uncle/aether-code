import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import {
  PROVIDERS,
  detectCapabilities,
  testModel,
  type EngineModel,
  type ModelCapabilities
} from '@renderer/core/engine/models'
import {
  initialModelForm,
  findModelConflict,
  buildModelUpdate,
  draftModelCredentials,
  newModelCredentials,
  newModelOverrides,
  parseContextWindow,
  type ModelFormState
} from '@renderer/core/engine/model-form'
import { addModel, getModelState, refreshModels, saveModel, useModels } from '@renderer/core/engine/model-store'
import { MODEL_CONFLICT_MESSAGE, ModelAlreadyExistsError } from '@renderer/core/engine/model-save-error'
import { isImageModel, type ModelKind } from '@shared/model-kind'
import { imageHostProblem, imageProtocolOptions } from '@renderer/core/engine/image-model-routing'
import { imageHeaderLimit } from '@renderer/core/engine/model-request-headers'
import { assertEngineSource, getEngineSource } from '@renderer/core/engine/source'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Segmented, SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import { ContextWindowInput } from './ContextWindowInput'
import { modelConnectionError, modelConnectionFeedback, type ModelConnectionFeedback } from './model-connection-feedback'
import './model-form.css'

interface ModelFormDialogProps {
  /** 传入则为编辑模式，不传为新增 */
  model?: EngineModel
  onClose: () => void
  onSaved?: (model: EngineModel) => void
}

export function ModelFormDialog({ model, onClose: dismiss, onSaved }: ModelFormDialogProps): JSX.Element {
  const { show, close: onClose } = useMotionDismiss(dismiss)
  const [existingToEdit, setExistingToEdit] = useState<EngineModel | undefined>()
  const editingModel = model ?? existingToEdit
  const isEdit = Boolean(editingModel)
  const reportedToolCalling = editingModel?.resolvedCapabilities?.toolCalling ?? editingModel?.capabilities?.toolCalling
  const repairingCredential = editingModel?.credentialStatus === 'unavailable'
  const apiKeyInput = useRef<HTMLInputElement>(null)
  const { models, loading } = useModels()
  const conflictId = useId()
  const hostHintId = useId()
  const providerSelectId = useId()
  const modelIdInput = useRef<HTMLInputElement>(null)
  const displayNameInput = useRef<HTMLInputElement>(null)
  const feedbackRef = useRef<HTMLDivElement>(null)
  // State alone cannot stop two Enter/click handlers before React commits.
  const saveInFlight = useRef(false)
  const testRevision = useRef(0)
  const detectionRevision = useRef(0)

  const [form, setForm] = useState<ModelFormState>(() => initialModelForm(model))
  const [draftSource] = useState(getEngineSource)
  const nextHeaderId = useRef(form.requestHeaders.length)
  const imageModel = isImageModel(form)
  const responses = imageModel && form.imageHostModel !== null
  const images = imageModel && !responses
  const usesHeaders = form.headersOnly || form.requestHeaders.length > 0 || Boolean(editingModel?.extraHeaderNames?.length)
  const hostProblem = responses ? imageHostProblem(form.modelId.trim(), form.imageHostModel,
    models.filter(row => row.provider === form.provider && row.baseUrl.replace(/\/+$/, '') === form.baseUrl.trim().replace(/\/+$/, ''))) : null

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ModelConnectionFeedback | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [serverConflict, setServerConflict] = useState<ModelAlreadyExistsError | null>(null)
  const [caps, setCaps] = useState<ModelCapabilities | null>(null)
  const duplicate = !isEdit ? findModelConflict(models, form) : undefined
  const hasConflict = !isEdit && Boolean(duplicate || serverConflict)
  useLayoutEffect(() => {
    // The first text box is optional; keyboard users should start with the required choice.
    if (show && repairingCredential) apiKeyInput.current?.focus()
    else if (show && !isEdit) document.getElementById(providerSelectId)?.focus({ preventScroll: true })
  }, [show, isEdit, repairingCredential, providerSelectId])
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

  const patch = (next: Partial<ModelFormState>): void => {
    if (saveInFlight.current) return
    setForm(prev => {
      const draft = { ...prev, ...next }
      if (!isImageModel(draft) || draft.imageHostModel !== null) draft.headersOnly = false
      if (!isEdit && draft.provider && isImageModel(draft) && draft.provider !== 'openai' && draft.provider !== 'custom') {
        // Chat-only provider suggestions cannot become a drawing endpoint just by switching the category.
        const suggestedUrl = PROVIDERS.find(item => item.value === draft.provider)?.baseUrl
        return { ...draft, provider: '', baseUrl: draft.baseUrl === suggestedUrl ? '' : draft.baseUrl }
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
    const previousDefault = providerMeta?.baseUrl ?? ''
    const nextDefault = PROVIDERS.find((item) => item.value === value)?.baseUrl ?? ''
    setForm((prev) => ({
      ...prev,
      provider: value,
      baseUrl: !prev.baseUrl || prev.baseUrl === previousDefault ? nextDefault : prev.baseUrl
    }))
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
    if (!form.baseUrl.trim()) return '请填写接口地址'
    try {
      const url = new URL(form.baseUrl.trim())
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        return '接口地址必须是 http(s) 链接'
    } catch {
      return '接口地址格式不正确'
    }
    try {
      draftModelCredentials(form, editingModel)
      if (!imageModel) parseContextWindow(form.contextWindow)
    } catch (error) {
      return error instanceof Error ? error.message : '连接配置无效'
    }
    return null
  }, [form, editingModel, identityHint, imageModel, hostProblem])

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
      const result = await testModel(editingModel && (usesHeaders || !form.apiKey.trim()) ? editingModel : 'new', {
        provider: form.provider,
        modelId: form.modelId.trim(),
        modelKind: imageModel ? 'image' : 'chat',
        ...(imageModel && (responses || editingModel?.imageHostModel) ? { imageHostModel: form.imageHostModel } : {}),
        ...draftModelCredentials(form, editingModel),
        baseUrl: form.baseUrl.trim(),
        apiFormat: form.apiFormat
      })
      if (revision === testRevision.current) setTestResult(modelConnectionFeedback(result, imageModel))
    } catch (cause) {
      if (revision === testRevision.current) setTestResult(modelConnectionError(cause))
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
      if (isEdit) {
        const updated = await saveModel(editingModel!, buildModelUpdate(editingModel!, form))
        onSaved?.(updated)
      } else {
        const created = await addModel({
          provider: form.provider,
          modelId: form.modelId.trim(),
          ...newModelCredentials(form),
          baseUrl: form.baseUrl.trim(),
          ...(responses ? { imageHostModel: form.imageHostModel } : {}),
          ...(form.modelKind || imageModel ? { modelKind: form.modelKind ?? 'image' } : {}),
          apiFormat: form.apiFormat,
          displayName: form.displayName.trim() || undefined,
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
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      saveInFlight.current = false
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={show}
      className="modal--model-form"
      title={isEdit ? '编辑模型' : '添加模型'}
      footer={
        <>
          <div className="model-form__secondary-actions">
            <button type="button" className="btn" disabled={testing || saving || Boolean(validation)} title={validation ?? (imageModel ? '只查询模型信息，不生成图片' : '会向供应商发送一条测试消息，可能产生费用')} onClick={() => void runTest()}>
              {testing ? '测试中…' : '测试连接'}
            </button>
            {!imageModel && <button type="button" className="btn" disabled={saving || Boolean(identityHint)} title={identityHint ?? '根据模型资料推断，不调用供应商'} onClick={() => void runDetect()}>
              检测能力
            </button>}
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
      <SettingsGroup title="基本信息">
        <SettingsRow label="模型类型" description={imageModel ? '在 Work 中选用这个模型，输入描述即可生成图片。' : undefined}>
          <Segmented<ModelKind>
            ariaLabel="模型类型" disabled={saving} value={imageModel ? 'image' : 'chat'}
            options={[{ value: 'chat', label: '对话' }, { value: 'image', label: '图像生成' }]}
            onChange={modelKind => patch({ modelKind })}
          />
        </SettingsRow>
        <SettingsRow label="供应商" description={imageModel ? '选择提供图像生成接口的供应商；自建网关可选「自定义」。' : providerMeta?.hint ?? (needsProvider ? '自建网关可选「自定义」。' : undefined)}>
          <Select
            className="sg__select-field"
            panelClassName="model-form__popover"
            id={providerSelectId}
            ariaLabel="供应商"
            triggerLabel={form.provider ? undefined : isEdit ? '未设置' : '选择供应商'}
            value={form.provider}
            disabled={isEdit || saving}
            options={PROVIDERS.filter(item => !imageModel || item.value === 'openai' || item.value === 'custom' || (isEdit && item.value === form.provider)).map((item) => ({ value: item.value, label: item.label }))}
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
        <SettingsRow label="模型 ID" description={imageModel ? '填写负责生成图片的模型 ID。' : undefined}>
          <input
            ref={modelIdInput}
            className="field__input sg__input sg__input--wide"
            value={form.modelId}
            placeholder="供应商提供的模型 ID"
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
        <SettingsRow
          label="接口地址"
          description={imageModel ? `填写支持 ${responses ? '/responses 出图工具' : '/images/generations'} 的 API 前缀，例如 https://api.openai.com/v1。` : '支持公网、内网和本机的 http(s) 模型接口'}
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
        </SettingsRow> : <SettingsRow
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
              { value: 'anthropic', label: 'Anthropic', description: 'Messages 格式' }
            ]}
            onChange={(value) => {
              if (value === 'auto' || value === 'openai' || value === 'anthropic') patch({ apiFormat: value })
            }}
          />
        </SettingsRow>}
        {!form.headersOnly && <SettingsRow
          label="API Key"
          description={repairingCredential ? '原密钥无法使用。填写新的 API Key 后保存，即可继续使用这个模型。' : isEdit ? '仅在更换密钥时填写，留空表示不修改' : undefined}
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
              repairingCredential ? '输入新的 API Key' : isEdit ? `留空表示不修改（当前 ${editingModel?.apiKey || '未设置'}）` : '输入 API Key'
            }
            onChange={(event) => patch({ apiKey: event.target.value })}
            onKeyDown={submitOnEnter}
          />
        </SettingsRow>}
        {(images || form.requestHeaders.length > 0) && <SettingsContent>
          <div className="model-form__headers" role="group" aria-label="自定义请求头">
            <div className="field__hint">自定义请求头仅用于 Images API。已保存的值不会显示，留空将保留原值。</div>
            {form.requestHeaders.map((row, index) => (
              <div key={row.id} className="model-form__header">
                <input className="field__input" aria-label={`请求头名称 ${index + 1}`} placeholder="例如 X-Project"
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
            {images && <button type="button" className="btn btn--sm" disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
              onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}>添加请求头</button>}
          </div>
        </SettingsContent>}
      </SettingsGroup>

      {!imageModel && <SettingsGroup title="能力">
        <SettingsRow
          label="支持图片输入"
          description="默认跟随模型能力；开启或关闭会保存为人工设置"
        >
          <div role="group" aria-label="图片输入能力">
            <Segmented
              disabled={saving}
              options={[
                { value: 'default', label: '默认' },
                { value: 'on', label: '开启' },
                { value: 'off', label: '关闭' }
              ]}
              value={form.vision === null ? 'default' : form.vision ? 'on' : 'off'}
              onChange={(value) => patch({ vision: value === 'default' ? null : value === 'on' })}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          label="思考模式"
          description="默认跟随模型；开启时按供应商支持的方式请求推理。"
        >
          <div role="group" aria-label="思考能力">
            <Segmented
              disabled={saving}
              options={[
                { value: 'default', label: '默认' },
                { value: 'on', label: '开启' },
                { value: 'off', label: '关闭' }
              ]}
              value={form.thinking === null ? 'default' : form.thinking ? 'on' : 'off'}
              onChange={(value) =>
                patch({ thinking: value === 'default' ? null : value === 'on' ? true : false })
              }
            />
          </div>
        </SettingsRow>
        {editingModel && (
          <SettingsRow label="工具调用" description="这是引擎报告的模型能力，不是开关，也不代表已验证供应商。">
            <span>{reportedToolCalling === undefined ? '引擎未报告' : reportedToolCalling ? '引擎报告支持' : '引擎报告不支持'}</span>
          </SettingsRow>
        )}
        <SettingsRow
          label="上下文窗口"
          description="留空自动识别。1 K = 1000 token，最多三位小数；这是模型能处理的上下文范围，不是单次输出上限。"
        >
          <ContextWindowInput
            value={form.contextWindow}
            disabled={saving}
            onChange={(contextWindow) => patch({ contextWindow })}
            onSubmit={submitOnEnter}
          />
        </SettingsRow>
      </SettingsGroup>}

      {testResult || caps || error ? (
        <div ref={feedbackRef} className="model-form__feedback">
          {testResult ? (
            <div role={testResult.kind === 'error' ? 'alert' : 'status'} className={testResult.kind === 'info' ? 'notice' : `notice notice--${testResult.kind}`}>{testResult.message}</div>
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

          {error ? <div role="alert" className="notice notice--error">{error}</div> : null}
        </div>
      ) : null}
    </Dialog>
  )
}
