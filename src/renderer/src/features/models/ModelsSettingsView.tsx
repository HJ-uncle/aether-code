import { useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type JSX, type ReactNode } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getModelState, refreshModels, removeModel, useModels } from '@renderer/core/engine/model-store'
import { isLegacyCatalogCredentialError, isSelectableModel } from '@renderer/core/engine/model-selection'
import { testModel, type EngineModel } from '@renderer/core/engine/models'
import { canDelegateImages, resolveDefaultImageModel } from '@renderer/core/engine/image-delegate'
import { requireImageFeature } from '@renderer/core/engine/model-settings-request'
import { assertEngineSource, getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { groupModelsByKind, isChatModel, isImageModel, modelKindOf, type AudioMediaConfig, type ImageMediaConfig, type ModelVerificationLevel, type VideoMediaConfig } from '@shared/model-kind'
import { Icon } from '@renderer/ui/icons'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import { ModelFormDialog } from './ModelFormDialog'
import { modelConnectionError, modelConnectionFeedback, type ModelConnectionFeedback } from './model-connection-feedback'
import { ModelGatewayImportDialog } from './ModelGatewayImportDialog'
import { readGatewayImportFile, readPickedModelCatalog, type ModelGatewayImportFile } from './model-gateway-import-file'
import { SubagentConcurrencySetting } from './SubagentConcurrencySetting'
import '../settings/settings-pages.css'

function imageRouteLabel(model: EngineModel): string {
  const base = model.imageHostModel ? `Responses · 调用 ${model.imageHostModel}` : 'Images API'
  const cfg = model.mediaConfig as ImageMediaConfig | null | undefined
  return [base, cfg?.size || cfg?.aspectRatio, cfg?.quality ? `画质 ${cfg.quality}` : ''].filter(Boolean).join(' · ')
}

function verificationBadgeText(level: ModelVerificationLevel | undefined, kind: ReturnType<typeof modelKindOf>): { text: string; title: string } {
  if (level === 'live_tested') {
    const noun = kind === 'image' ? '出图' : kind === 'video' ? '视频' : kind === 'audio' ? '音频' : '调用'
    return { text: `已实测${noun}`, title: '该连接已成功完成真实生成或任务调用' }
  }
  if (level === 'connection_verified') {
    return { text: '连接已核验', title: '已通过只读连接探测，尚未实测付费生成' }
  }
  return { text: '推断', title: '当前能力来自目录与协议规则推断，尚未核验连接' }
}

function ModelRowLabel({ model }: { model: EngineModel }): JSX.Element {
  const badge = verificationBadgeText(model.verificationLevel, modelKindOf(model))
  return (
    <>
      {model.displayName?.trim() || model.modelId}
      <span className="model-row__provider">{model.provider}</span>
      <span
        className="model-row__provider"
        title={badge.title}
        data-verification-level={model.verificationLevel ?? 'inferred'}
      >
        {badge.text}
      </span>
    </>
  )
}

function imageUnavailableReason(model: EngineModel): string | undefined {
  if (model.isEnabled === false) return '已停用'
  if (model.credentialStatus === 'unavailable') return '密钥需更新'
  if (!canDelegateImages(model)) return '请更新配套引擎'
  return undefined
}

function ImageDelegateButton({ model, current, disabled, waiting, onChoose }: { model: EngineModel; current: boolean; disabled: boolean; waiting: boolean; onChoose: () => void }): JSX.Element {
  const name = model.displayName?.trim() || model.modelId
  const reason = imageUnavailableReason(model)
  const title = reason || (current ? '对话出图时默认使用此连接' : '将此连接设为默认出图模型')
  return <button type="button" className="btn btn--sm model-row__image-choice" aria-pressed={current}
    aria-label={`${current ? '默认出图模型' : '设为默认出图模型'}：${name}（${model.provider.replace(/^gateway:/, '')}）${reason ? `，${reason}` : ''}`}
    title={title} disabled={disabled || current || waiting || !!reason} onClick={onChoose}>
    {current && <Icon name="check" size={13} />}{current ? '默认' : waiting ? '保存中…' : '设为默认'}
  </button>
}

function mediaRouteLabel(model: EngineModel): string {
  const kind = modelKindOf(model)
  if (kind === 'image') return imageRouteLabel(model)
  if (kind === 'video') {
    const cfg = model.mediaConfig as VideoMediaConfig | null | undefined
    const op = cfg?.operation === 'first-last-frame-to-video' ? '首尾帧生视频' : cfg?.operation === 'text-to-video' ? '文生视频' : '图生视频'
    return ['fal 队列', op, cfg?.aspectRatio, cfg?.resolution, cfg?.duration].filter(Boolean).join(' · ')
  }
  if (kind === 'audio') {
    const cfg = model.mediaConfig as AudioMediaConfig | null | undefined
    if (cfg?.protocol === 'openai-audio-transcription') {
      return ['OpenAI 音频转写', cfg.responseFormat, cfg.timestamps ? '含时间戳' : ''].filter(Boolean).join(' · ')
    }
    return ['ElevenLabs 配音', cfg?.outputFormat, cfg?.voiceId ? `音色 ${cfg.voiceId.slice(0, 8)}` : ''].filter(Boolean).join(' · ')
  }
  return ''
}

function GatewayModelRow({ model, children }: { model: EngineModel; children?: ReactNode }): JSX.Element {
  const name = model.displayName?.trim() || model.modelId
  const kind = modelKindOf(model)
  const resultId = useId()
  const testing = useRef(false)
  const [state, setState] = useState<{ kind: 'idle' | 'testing' } | ModelConnectionFeedback>({ kind: 'idle' })
  const test = async (): Promise<void> => {
    if (testing.current) return
    testing.current = true
    setState({ kind: 'testing' })
    try {
      const result = await testModel(model)
      setState(modelConnectionFeedback(result, kind))
    } catch (cause) {
      setState(modelConnectionError(cause))
    } finally {
      testing.current = false
    }
  }
  const result = 'message' in state ? state : null
  return (
    <SettingsRow
      ariaLabel={`网关模型 ${name}（${model.provider.slice('gateway:'.length)}）`}
      label={<>
        <ModelRowLabel model={model} />
        <span className="model-row__details">
          <span className="sg__row-desc">{kind !== 'chat' ? mediaRouteLabel(model) : '网关'} · {model.baseUrl}{isImageModel(model) && imageUnavailableReason(model) ? ' · ' + imageUnavailableReason(model) : ''}</span>
          {result ? <span id={resultId} role={result.kind === 'error' ? 'alert' : 'status'} className={`model-row__test-result model-row__test-result--${result.kind}`}>
            <Icon name={result.kind === 'info' ? 'info' : result.kind === 'ok' ? 'check' : 'alert-circle'} size={13} />
            <span>{result.message}</span>
          </span> : null}
        </span>
      </>}
    >
      {children}
      <button type="button" className="btn btn--sm" aria-label={`测试网关模型 ${name}`} aria-describedby={result ? resultId : undefined}
        disabled={state.kind === 'testing'} title={kind !== 'chat' ? '仅做只读连接探测，不发起付费生成' : '连接地址和凭据由所属网关统一管理'} onClick={() => void test()}>
        {state.kind === 'testing' ? '测试中…' : '测试连接'}
      </button>
    </SettingsRow>
  )
}

/**
 * 模型管理页
 *
 * 与输入框旁的快捷选择器共用同一份 store，因此这里的改动会立刻反映到选择器。
 * 出图委托按连接记录区分同名模型；设置它不会改变输入框中的主模型。
 */
export function ModelsSettingsView(): JSX.Element {
  const { ready, settings, updateSettings } = useApp()
  const engineSource = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { models, loading, error, loaded, refresh } = useModels()
  const [editing, setEditing] = useState<string | null>(null)
  const [copying, setCopying] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importFile, setImportFile] = useState<ModelGatewayImportFile | null>(null)
  const importFileInput = useRef<HTMLInputElement>(null)
  const catalogFileInput = useRef<HTMLInputElement>(null)
  const readVersion = useRef(0)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const delegateLock = useRef(false)
  const [pendingChoice, setPendingChoice] = useState<string | null>(null)
  const delegateBusy = pendingChoice !== null
  const [verified, setVerified] = useState<{ source: number; id: string; error?: string } | null>(null)
  const [verificationAttempt, setVerificationAttempt] = useState(0)
  const [lastFailure, setDelegateError] = useState<{ source: number; message: string } | null>(null)
  const delegateError = lastFailure?.source === engineSource ? lastFailure.message : null
  const storage = getEngineStorageKey()
  const defaultImage = resolveDefaultImageModel(settings, storage, models)
  const delegateId = defaultImage?.id
  const canVerify = Boolean(ready && loaded && !error && defaultImage && canDelegateImages(defaultImage))
  const validation = verified?.source === engineSource && verified.id === delegateId ? verified : null

  useEffect(() => {
    if (!delegateId || !canVerify) return
    let live = true
    void requireImageFeature('delegatedImageGeneration', engineSource).then(() => {
      if (live) setVerified({ source: engineSource, id: delegateId })
    }, (cause: unknown) => {
      if (live) setVerified({ source: engineSource, id: delegateId, error: cause instanceof Error ? cause.message : '无法确认对话出图能力。' })
    })
    return () => { live = false }
  }, [delegateId, canVerify, engineSource, verificationAttempt])

  const chooseDelegate = async (id: string): Promise<void> => {
    if (delegateLock.current || id === delegateId) return
    delegateLock.current = true; setPendingChoice(id); setDelegateError(null)
    try {
      assertEngineSource(engineSource)
      const live = getModelState(), model = live.models.find(item => item.id === id)
      if (!live.loaded || live.error || !model || !canDelegateImages(model)) throw new Error('此出图连接已不可用，请刷新后重新选择。')
      await updateSettings({ imageDelegates: { [storage]: id } })
    } catch (cause) {
      if (getEngineSource() === engineSource) setDelegateError({ source: engineSource, message: cause instanceof Error ? cause.message : '未能保存默认出图模型，请重试。' })
    } finally { delegateLock.current = false; setPendingChoice(null) }
  }
  const imageChoice = (model: EngineModel): JSX.Element | null => !isImageModel(model) ? null : <ImageDelegateButton model={model}
    waiting={pendingChoice === model.id} current={model.id === delegateId} disabled={!ready || loading || !!error || delegateBusy || !!busyId}
    onChoose={() => void chooseDelegate(model.id)} />
  const delegationNotice = canVerify && !loading ? validation?.error : undefined
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    if (ready && !loaded && !loading) void refresh()
  }, [ready, loaded, loading, refresh])

  const editingModel = models.find((model) => model.id === editing)
  const copyingModel = models.find((model) => model.id === copying)
  const assignableModels = models.filter(model => isChatModel(model) && isSelectableModel(model) && !model.provider.startsWith('gateway:'))

  const chooseImportFile = (): void => {
    if (busyId) return
    importFileInput.current?.click()
  }

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    // 允许连续两次选择同一个文件，避免修正配置后点击“重新选择”没有 change 事件。
    event.target.value = ''
    if (!file) return

    const version = ++readVersion.current
    setImportFile({ fileName: file.name, reading: true })
    setImporting(true)
    const selected = await readGatewayImportFile(file)
    if (version === readVersion.current) setImportFile(selected)
  }

  const handleCatalogFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !importFile?.catalog) return
    const version = ++readVersion.current
    const config = importFile
    setImportFile({ ...config, reading: true })
    const catalog = await readPickedModelCatalog(file)
    if (version === readVersion.current) setImportFile({ ...config, reading: false, catalog })
  }

  const closeImport = (): void => {
    ++readVersion.current
    setImporting(false)
    setImportFile(null)
  }

  const loadNotice = !error ? null
    : isLegacyCatalogCredentialError(error) ? '引擎读取旧模型密钥时中断。请使用配套新版引擎；已保存的模型无需再次导入。'
    : importNotice ? '模型列表暂时无法刷新。请点击「刷新」重新读取，无需再次导入。'
    : models.length ? '模型列表刷新失败，当前仍显示上次读取的配置。'
    : '暂时无法读取模型配置。请检查引擎连接后重试。'

  const guard = async (id: string, action: () => Promise<void>): Promise<void> => {
    setBusyId(id)
    setActionError(null)
    try {
      await action()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="settings-view settings-view--models">
      {!ready ? <div className="notice">引擎未就绪，无法读取模型配置。</div> : null}

      <div className="settings-view__actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!ready}
          onClick={() => { setImportNotice(null); setAdding(true) }}
        >
          <Icon name="plus" size={16} />
          添加模型
        </button>
        <button type="button" className="btn" disabled={!ready} onClick={() => { setImportNotice(null); chooseImportFile() }}>
          导入网关
        </button>
        <input
          ref={importFileInput}
          className="model-gateway-import__input"
          type="file"
          hidden
          accept=".toml,.json,application/toml,application/json"
          aria-label="选择网关配置文件"
          onChange={event => { void handleImportFile(event) }}
        />
        <input ref={catalogFileInput} className="model-gateway-import__input" type="file" hidden
          accept=".json,application/json" aria-label="选择 Codex 模型清单文件" onChange={event => { void handleCatalogFile(event) }} />
        <button type="button" className="btn" disabled={!ready || loading} onClick={() => { setVerificationAttempt(attempt => attempt + 1); void refresh() }}>
          刷新
        </button>
      </div>

      {importNotice ? <div className="notice notice--ok" role="status">{importNotice}</div> : null}
      {delegateError ? <div className="notice notice--error" role="alert">{delegateError}</div> : null}
      {delegationNotice ? <div className="notice" role="status">{delegationNotice}</div> : null}
      {loadNotice ? <div className="notice">{loadNotice}</div> : null}
      {actionError ? <div className="notice notice--error" role="alert">{actionError}</div> : null}

      {loading && (!loaded || !models.length) ? (
        <div className="settings-view__saved">加载中…</div>
      ) : models.length === 0 && ready && !error ? (
        <div className="notice">尚未配置模型，请先添加模型。</div>
      ) : models.length > 0 ? (
        groupModelsByKind(models).map(group => <SettingsGroup key={group.kind} title={group.label} ariaLabel={group.label}
          footer={group.kind === 'image' ? defaultImage && canDelegateImages(defaultImage)
            ? '对话出图时使用默认模型。默认连接不可用时会自动选用其他可用连接。'
            : '暂无可用的出图连接。默认设置已保留，请先处理连接状态。'
            : group.kind === 'video' ? '视频生成模型用于画布视频节点，不混入普通对话默认模型。'
            : group.kind === 'audio' ? '音频模型用于画布旁白配音或音频转写节点，不混入普通对话默认模型。'
            : undefined}>
          {group.models.map((model) => model.provider.startsWith('gateway:') ? (
            <GatewayModelRow key={`${engineSource}:${model.id}`} model={model}>{imageChoice(model)}</GatewayModelRow>
          ) : (
            <SettingsRow key={model.id} ariaLabel={`模型 ${model.displayName?.trim() || model.modelId}`} label={<ModelRowLabel model={model} />} description={model.credentialStatus === 'unavailable' ? `${model.baseUrl} · 密钥需更新` : isImageModel(model) ? [imageRouteLabel(model), model.baseUrl, imageUnavailableReason(model)].filter(Boolean).join(' · ') : !isChatModel(model) ? [mediaRouteLabel(model), model.baseUrl, `key ${model.apiKey || '未设置'}`].filter(Boolean).join(' · ') : `${model.baseUrl} · key ${model.apiKey || '未设置'}`}>
              <button
                type="button"
                className="btn btn--sm"
                disabled={busyId === model.id || model.credentialStatus === 'unavailable'}
                title={model.credentialStatus === 'unavailable'
                  ? '密钥已无法读取，请先更新密钥再复制'
                  : '复制为新模型：沿用已保存的密钥与请求头，可修改后再保存'}
                aria-label={`复制模型 ${model.displayName?.trim() || model.modelId}`}
                onClick={() => setCopying(model.id)}
              >
                复制
              </button>
              {imageChoice(model)}
              <button
                type="button"
                className="btn btn--sm"
                disabled={busyId === model.id}
                onClick={() => setEditing(model.id)}
              >
                {model.credentialStatus === 'unavailable' ? '更新密钥' : '编辑'}
              </button>
              <button
                type="button"
                className="exclude-row__remove"
                aria-label={`删除模型 ${model.modelId}`}
                title="删除该模型"
                disabled={busyId === model.id}
                onClick={() => {
                  void confirmDialog({
                    title: '删除模型',
                    body: `确定删除模型「${model.modelId}」吗？此操作不可撤销。`,
                    confirmText: '删除',
                    danger: true
                  }).then((confirmed) => {
                    if (!confirmed) return
                    void guard(model.id, () => removeModel(model.id))
                  })
                }}
              >
                ×
              </button>
            </SettingsRow>
          ))}
        </SettingsGroup>)
      ) : null}

      <SettingsGroup title="按用途指派">
        <SettingsContent>
          <p className="sg__note">
            默认所有场景都用输入框旁选的主对话模型。这里可以把子代理、轻任务单独指派给
            更便宜的模型省 token——子代理跑的是范围明确的子任务；轻任务是图片理解、
            提交信息生成、输入润色这类「拿结果即走」的旁路调用，都不需要最强推理。
          </p>
        </SettingsContent>
        <SettingsRow
          label="子代理"
          description="派发的子 Agent（调研/并行任务）使用的模型"
        >
          <Select
            className="sg__select-field"
            title="子代理使用的模型"
            width={240}
            disabled={!ready || (!assignableModels.length && !settings.subagentModelId)}
            value={settings.subagentModelId}
            onChange={(value) => void updateSettings({ subagentModelId: value })}
            options={[
              { value: '', label: '跟随主对话模型' },
              ...assignableModels.map((model) => ({
                value: model.modelId,
                label: model.displayName?.trim() || model.modelId
              }))
            ]}
          />
        </SettingsRow>
        <SettingsRow
          label="轻任务"
          description="图片理解、提交信息生成、输入润色等旁路调用使用的模型"
        >
          <Select
            className="sg__select-field"
            title="轻任务使用的模型"
            width={240}
            disabled={!ready || (!assignableModels.length && !settings.utilityModelId)}
            value={settings.utilityModelId}
            onChange={(value) => void updateSettings({ utilityModelId: value })}
            options={[
              { value: '', label: '跟随主对话模型' },
              ...assignableModels.map((model) => ({
                value: model.modelId,
                label: model.displayName?.trim() || model.modelId
              }))
            ]}
          />
        </SettingsRow>
      </SettingsGroup>

      <SubagentConcurrencySetting />

      <SettingsGroup title="说明">
        <SettingsContent>
          <p className="sg__note">
            已保存的密钥只显示尾号。标有「密钥需更新」的模型可以在原记录上重新填写密钥，其他模型可继续使用。
          </p>
        </SettingsContent>
      </SettingsGroup>

      {importing && importFile ? <ModelGatewayImportDialog
        file={importFile}
        savedModels={models}
        onChooseFile={chooseImportFile}
        onChooseCatalog={() => catalogFileInput.current?.click()}
        onClose={closeImport}
        onImported={message => {
          closeImport()
          setImportNotice(message)
          void refreshModels(true)
        }}
      /> : null}
      {adding ? (
        <ModelFormDialog onClose={() => setAdding(false)} />
      ) : editingModel ? (
        <ModelFormDialog model={editingModel} onClose={() => setEditing(null)} />
      ) : null}
      {copyingModel ? (
        <ModelFormDialog copyFrom={copyingModel} onClose={() => setCopying(null)} />
      ) : null}
    </div>
  )
}
