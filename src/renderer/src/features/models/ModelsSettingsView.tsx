import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type JSX, type ReactNode } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getModelState, refreshModels, removeGatewayModel, removeModel, reorderModels, useModels } from '@renderer/core/engine/model-store'
import { isLegacyCatalogCredentialError, isSelectableModel, resolveCatalogModel, selectionValue } from '@renderer/core/engine/model-selection'
import { testModel, type EngineModel } from '@renderer/core/engine/models'
import {
  MEDIA_DELEGATE_SETTINGS_KEY,
  canDelegateImages,
  canDelegateMediaSlot,
  mediaDelegateSlotOf,
  resolveDefaultAudioMusicModel,
  resolveDefaultAudioTranscriptionModel,
  resolveDefaultAudioTtsModel,
  resolveDefaultImageModel,
  resolveDefaultVideoModel,
  type MediaDelegateSlot
} from '@renderer/core/engine/image-delegate'
import { requireImageFeature } from '@renderer/core/engine/model-settings-request'
import { assertEngineSource, getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { audioModelRole, groupModelsByKind, isChatModel, isImageModel, modelKindOf, type AudioMediaConfig, type ImageEngineFeature, type ImageMediaConfig, type ModelKind, type ModelVerificationLevel, type VideoMediaConfig } from '@shared/model-kind'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { SessionController } from '../sessions/session-presentation'
import { SessionMediaDelegateSettings } from './SessionMediaDelegateSettings'
import { ModelFormDialog } from './ModelFormDialog'
import { GATEWAY_BATCH_TEST_CONCURRENCY, modelConnectionError, modelConnectionFeedback, runWithConcurrency, type ModelConnectionFeedback } from './model-connection-feedback'
import { ModelGatewayImportDialog } from './ModelGatewayImportDialog'
import { readGatewayImportFile, readPickedModelCatalog, type ModelGatewayImportFile } from './model-gateway-import-file'
import { AgentExecutionSettings } from './AgentExecutionSettings'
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

function mediaUnavailableReason(model: EngineModel, slot: MediaDelegateSlot): string | undefined {
  if (model.isEnabled === false) return '已停用'
  if (model.credentialStatus === 'unavailable') return '密钥需更新'
  if (!canDelegateMediaSlot(model, slot)) return '请更新配套引擎'
  return undefined
}

const MEDIA_DELEGATE_COPY: Record<
  MediaDelegateSlot,
  {
    currentTitle: string
    chooseTitle: string
    currentAria: string
    chooseAria: string
    unavailableError: string
    saveError: string
  }
> = {
  image: {
    currentTitle: '对话出图时默认使用此连接',
    chooseTitle: '将此连接设为默认出图模型',
    currentAria: '默认出图模型',
    chooseAria: '设为默认出图模型',
    unavailableError: '此出图连接已不可用，请刷新后重新选择。',
    saveError: '未能保存默认出图模型，请重试。'
  },
  video: {
    currentTitle: '画布新建视频节点时默认使用此连接',
    chooseTitle: '将此连接设为默认视频模型',
    currentAria: '默认视频模型',
    chooseAria: '设为默认视频模型',
    unavailableError: '此视频连接已不可用，请刷新后重新选择。',
    saveError: '未能保存默认视频模型，请重试。'
  },
  'audio-tts': {
    currentTitle: '画布新建旁白配音节点时默认使用此连接',
    chooseTitle: '将此连接设为默认配音模型',
    currentAria: '默认配音模型',
    chooseAria: '设为默认配音模型',
    unavailableError: '此配音连接已不可用，请刷新后重新选择。',
    saveError: '未能保存默认配音模型，请重试。'
  },
  'audio-transcription': {
    currentTitle: '画布新建音频转写节点时默认使用此连接',
    chooseTitle: '将此连接设为默认转写模型',
    currentAria: '默认转写模型',
    chooseAria: '设为默认转写模型',
    unavailableError: '此转写连接已不可用，请刷新后重新选择。',
    saveError: '未能保存默认转写模型，请重试。'
  },
  'audio-music': {
    currentTitle: '对话生成音乐时默认使用此连接',
    chooseTitle: '将此连接设为默认音乐模型',
    currentAria: '默认音乐模型',
    chooseAria: '设为默认音乐模型',
    unavailableError: '此音乐连接已不可用，请刷新后重新选择。',
    saveError: '未能保存默认音乐模型，请重试。'
  }
}

/**
 * 多媒体默认连接的单选框。
 *
 * 每个槽位只能有一个默认，所以用单选组（同 slot 同名）表达互斥：
 * 选中某行即抢占默认位置，其余行自动取消，不需要再维护“关闭”分支。
 */
function MediaDelegateSwitch({
  model,
  slot,
  current,
  disabled,
  waiting,
  onChoose
}: {
  model: EngineModel
  slot: MediaDelegateSlot
  current: boolean
  disabled: boolean
  waiting: boolean
  onChoose: () => void
}): JSX.Element {
  const name = model.displayName?.trim() || model.modelId
  const reason = mediaUnavailableReason(model, slot)
  const copy = MEDIA_DELEGATE_COPY[slot]
  const title = reason || (current ? copy.currentTitle : copy.chooseTitle)
  return (
    <span className="model-row__switch" title={title}>
      <input
        type="radio"
        className="model-row__radio"
        name={`media-default-${slot}`}
        checked={current}
        disabled={disabled || !!reason}
        aria-busy={waiting || undefined}
        aria-label={`${current ? copy.currentAria : copy.chooseAria}：${name}（${model.provider.replace(/^gateway:/, '')}）${reason ? `，${reason}` : ''}`}
        onChange={onChoose}
      />
      <span className="model-row__switch-label" aria-hidden="true">默认</span>
    </span>
  )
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
    const role = audioModelRole(model)
    if (role === 'music') {
      return ['fal 队列 · 音乐生成', cfg?.duration, cfg?.outputFormat].filter(Boolean).join(' · ')
    }
    if (role === 'transcription') {
      return ['OpenAI 音频转写', cfg?.responseFormat, cfg?.timestamps ? '含时间戳' : ''].filter(Boolean).join(' · ')
    }
    return ['ElevenLabs 配音', cfg?.outputFormat, cfg?.voiceId ? `音色 ${cfg.voiceId.slice(0, 8)}` : ''].filter(Boolean).join(' · ')
  }
  return ''
}

function GatewayModelRow({ model, children, onEdit, onDelete, batchTesting, state, onTest }: {
  model: EngineModel; children?: ReactNode; onEdit?: () => void; onDelete: () => void
  batchTesting: boolean
  state: { kind: 'idle' | 'testing' } | ModelConnectionFeedback
  onTest: () => void
}): JSX.Element {
  const name = model.displayName?.trim() || model.modelId
  const kind = modelKindOf(model)
  const resultId = useId()
  const result = 'message' in state ? state : null
  const slot = mediaDelegateSlotOf(model)
  const unavailable = slot ? mediaUnavailableReason(model, slot) : undefined
  return (
    <SettingsRow
      testing={state.kind === 'testing'}
      ariaLabel={`网关模型 ${name}（${model.provider.slice('gateway:'.length)}）`}
      label={<>
        <ModelRowLabel model={model} />
        <span className="model-row__details">
          <span className="sg__row-desc">{kind !== 'chat' ? mediaRouteLabel(model) : '网关'} · {model.baseUrl}{unavailable ? ' · ' + unavailable : ''}</span>
          {result ? <span id={resultId} role={result.kind === 'error' ? 'alert' : 'status'} className={`model-row__test-result model-row__test-result--${result.kind}`}>
            <Icon name={result.kind === 'info' ? 'info' : result.kind === 'ok' ? 'check' : 'alert-circle'} size={13} />
            <span>{result.kind === 'error' ? <ErrorText message={result.message} /> : result.message}</span>
          </span> : null}
        </span>
      </>}
    >
      {children}
      {onEdit ? <button type="button" className="btn btn--sm model-row__action" aria-label={`编辑网关模型 ${name}`}
        disabled={batchTesting} title={kind === 'chat' ? '编辑此模型的显示名称、能力与运行参数，不改变所属网关的地址和凭据' : '编辑此模型的显示名称与默认参数，不改变所属网关的地址和凭据'} onClick={onEdit}><Icon name="pencil" size={14} /></button> : null}
      <button type="button" className="btn btn--sm model-row__action" aria-label={`测试网关模型 ${name}`} aria-describedby={result ? resultId : undefined}
        aria-busy={state.kind === 'testing'} disabled={state.kind === 'testing' || batchTesting} title={kind !== 'chat' ? '仅做只读连接探测，不发起付费生成' : '会向供应商发送一条测试消息，可能产生费用'} onClick={onTest}>
        {state.kind === 'testing' ? <Spinner size={14} /> : <Icon name="plug" size={14} />}
      </button>
      <button type="button" className="btn btn--sm model-row__action" aria-label={`删除网关模型 ${name}`} title="从此客户端移除该模型"
        disabled={batchTesting} onClick={onDelete}><Icon name="trash" size={14} /></button>
    </SettingsRow>
  )
}

/**
 * 模型管理页
 *
 * 与输入框旁的快捷选择器共用同一份 store，因此这里的改动会立刻反映到选择器。
 * 出图委托按连接记录区分同名模型；设置它不会改变输入框中的主模型。
 */
export function ModelsSettingsView({ controller }: { controller?: SessionController } = {}): JSX.Element {
  const { ready, settings, updateSettings } = useApp()
  const engineSource = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { models, removedGatewayModels, loading, error, loaded, refresh } = useModels()
  const [editing, setEditing] = useState<string | null>(null)
  const [copying, setCopying] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importFile, setImportFile] = useState<ModelGatewayImportFile | null>(null)
  const importFileInput = useRef<HTMLInputElement>(null)
  const catalogFileInput = useRef<HTMLInputElement>(null)
  const readVersion = useRef(0)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  const [selectedKind, setSelectedKind] = useState<ModelKind>('chat')
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<{ id: string; position: 'before' | 'after' } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const delegateLock = useRef(false)
  const [pendingChoice, setPendingChoice] = useState<{ slot: MediaDelegateSlot; id: string } | null>(null)
  const [verified, setVerified] = useState<{ source: number; key: string; error?: string } | null>(null)
  const [verificationAttempt, setVerificationAttempt] = useState(0)
  const [lastFailure, setDelegateError] = useState<{ source: number; message: string } | null>(null)
  const delegateError = lastFailure?.source === engineSource ? lastFailure.message : null
  const storage = getEngineStorageKey()
  const defaultImage = resolveDefaultImageModel(settings, storage, models)
  const defaultVideo = resolveDefaultVideoModel(settings, storage, models)
  const defaultAudioTts = resolveDefaultAudioTtsModel(settings, storage, models)
  const defaultAudioTranscription = resolveDefaultAudioTranscriptionModel(settings, storage, models)
  const defaultAudioMusic = resolveDefaultAudioMusicModel(settings, storage, models)
  const defaultIdBySlot: Record<MediaDelegateSlot, string | undefined> = {
    image: defaultImage?.id,
    video: defaultVideo?.id,
    'audio-tts': defaultAudioTts?.id,
    'audio-transcription': defaultAudioTranscription?.id,
    'audio-music': defaultAudioMusic?.id
  }
  const activeDelegationChecks: Array<{ feature: ImageEngineFeature; id: string; label: string }> = [
    ...(defaultImage && canDelegateImages(defaultImage) ? [{ feature: 'delegatedImageGeneration' as const, id: defaultImage.id, label: '出图' }] : []),
    ...(defaultVideo && canDelegateMediaSlot(defaultVideo, 'video') ? [{ feature: 'delegatedVideoGeneration' as const, id: defaultVideo.id, label: '视频生成' }] : []),
    ...(defaultAudioTts && canDelegateMediaSlot(defaultAudioTts, 'audio-tts') ? [{ feature: 'delegatedAudioGeneration' as const, id: defaultAudioTts.id, label: '配音生成' }] : []),
    ...(defaultAudioTranscription && canDelegateMediaSlot(defaultAudioTranscription, 'audio-transcription') ? [{ feature: 'delegatedAudioTranscription' as const, id: defaultAudioTranscription.id, label: '音频转写' }] : []),
    ...(defaultAudioMusic && canDelegateMediaSlot(defaultAudioMusic, 'audio-music') ? [{ feature: 'delegatedAudioMusicGeneration' as const, id: defaultAudioMusic.id, label: '音乐生成' }] : [])
  ]
  const verificationKey = activeDelegationChecks.map(item => `${item.feature}:${item.id}`).join('|')
  const canVerify = Boolean(ready && loaded && !error && activeDelegationChecks.length > 0)
  const validation = verified?.source === engineSource && verified.key === verificationKey ? verified : null

  useEffect(() => {
    if (!verificationKey || !canVerify) return
    let live = true
    const checks = activeDelegationChecks
    void Promise.all(
      checks.map(item =>
        requireImageFeature(item.feature, engineSource).then(
          () => ({ ok: true as const, item }),
          (cause: unknown) => ({
            ok: false as const,
            item,
            message: cause instanceof Error ? cause.message : `无法确认对话${item.label}能力。`
          })
        )
      )
    ).then((results) => {
      if (!live) return
      const failures = results.filter((entry): entry is { ok: false; item: { feature: ImageEngineFeature; id: string; label: string }; message: string } => !entry.ok)
      if (!failures.length) {
        setVerified({ source: engineSource, key: verificationKey })
        return
      }
      const uniqueMessages = [...new Set(failures.map(entry => entry.message))]
      const errorMessage = uniqueMessages.length === 1
        ? uniqueMessages[0]
        : failures.every(entry => entry.message.startsWith('当前引擎不支持在对话中调用'))
          ? `当前引擎不支持在对话中调用${failures.map(entry => entry.item.label).join('、')}工具。普通对话仍可使用；如需此功能，请更新配套引擎。`
          : uniqueMessages.join(' ')
      setVerified({ source: engineSource, key: verificationKey, error: errorMessage })
    })
    return () => { live = false }
    // verificationKey encodes the exact active feature + model id tuples
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verificationKey, canVerify, engineSource, verificationAttempt])

  const chooseDelegate = async (slot: MediaDelegateSlot, id: string): Promise<void> => {
    if (delegateLock.current || id === defaultIdBySlot[slot]) return
    const copy = MEDIA_DELEGATE_COPY[slot]
    delegateLock.current = true; setPendingChoice({ slot, id }); setDelegateError(null)
    try {
      assertEngineSource(engineSource)
      const live = getModelState(), model = live.models.find(item => item.id === id)
      if (!live.loaded || live.error || !model || !canDelegateMediaSlot(model, slot)) throw new Error(copy.unavailableError)
      const key = MEDIA_DELEGATE_SETTINGS_KEY[slot]
      await updateSettings({ [key]: { [storage]: id } })
      // 不在这里清 pendingChoice：设置回写到 defaultIdBySlot 要下一帧才生效，
      // 提前清空会让选中点在两帧之间先消失再回来，就是点下去看见的那下闪。
      // 正常情况下由下面的 effect 等默认值真的指向该 id 后释放；
      // 这里只留一个兵底，防止解析因模型被移除等情形而永远匹配不上。
      setTimeout(() => {
        setPendingChoice(previous => previous?.slot === slot && previous.id === id ? null : previous)
      }, 800)
    } catch (cause) {
      if (getEngineSource() === engineSource) setDelegateError({ source: engineSource, message: cause instanceof Error ? cause.message : copy.saveError })
      setPendingChoice(null)
    } finally { delegateLock.current = false }
  }
  // pending 已落到真实默认值（或源变了、槽位里已无此项）时释放，不做定时器：
  // 用状态反推而非计时，慢引擎下也不会提前释放而出现回跳。
  const pendingSettled = pendingChoice !== null &&
    (defaultIdBySlot[pendingChoice.slot] === pendingChoice.id || !models.some(item => item.id === pendingChoice.id))
  useEffect(() => {
    if (pendingSettled) setPendingChoice(null)
  }, [pendingSettled])
  const mediaChoice = (model: EngineModel): JSX.Element | null => {
    const slot = mediaDelegateSlotOf(model)
    if (!slot) return null
    // 保存中就用待保存的 id 当选中值：否则受控值要等设置回写才变，点击后圆点会先亮再灭再亮。
    // 这里也不拿 pendingChoice 禁用整组：Chromium 的禁用单选会整体变灰，那一瞬更像闪烁。
    const pending = pendingChoice?.slot === slot ? pendingChoice.id : null
    const activeId = pending ?? defaultIdBySlot[slot]
    return <MediaDelegateSwitch model={model} slot={slot}
      waiting={pendingChoice?.id === model.id && pendingChoice?.slot === slot} current={model.id === activeId} disabled={!ready || loading || !!error || !!busyId}
      onChoose={() => void chooseDelegate(slot, model.id)} />
  }
  const hasUsableAudio = Boolean(
    (defaultAudioTts && canDelegateMediaSlot(defaultAudioTts, 'audio-tts')) ||
    (defaultAudioTranscription && canDelegateMediaSlot(defaultAudioTranscription, 'audio-transcription')) ||
    (defaultAudioMusic && canDelegateMediaSlot(defaultAudioMusic, 'audio-music'))
  )
  const delegationNotice = canVerify && !loading ? validation?.error : undefined
  const delegationNoticeState = useDismissedValue(delegationNotice, `${engineSource}:${verificationKey}`)
  const [actionError, setActionError] = useState<string | null>(null)
  const [gatewayTests, setGatewayTests] = useState<Record<string, { kind: 'idle' | 'testing' } | ModelConnectionFeedback>>({})
  const gatewayTestInFlight = useRef(new Set<string>())
  const batchLock = useRef(false)
  const batchSource = useRef(engineSource)
  const [batchTesting, setBatchTesting] = useState(false)
  const [batchSummary, setBatchSummary] = useState<string | null>(null)
  const chatModelsToTest = models.filter(isChatModel)

  useEffect(() => {
    gatewayTestInFlight.current.clear()
    batchLock.current = false
    batchSource.current = engineSource
    setBatchTesting(false)
    setGatewayTests({})
    setBatchSummary(null)
  }, [engineSource])

  const testGateway = async (id: string): Promise<ModelConnectionFeedback | null> => {
    if (gatewayTestInFlight.current.has(id)) return null
    const source = engineSource
    gatewayTestInFlight.current.add(id)
    setGatewayTests(previous => ({ ...previous, [id]: { kind: 'testing' } }))
    try {
      assertEngineSource(source)
      const model = getModelState().models.find(row => row.id === id)
      if (!model) throw new Error('此模型已移除，请刷新后重试。')
      const result = modelConnectionFeedback(await testModel(model), modelKindOf(model))
      if (source === getEngineSource()) setGatewayTests(previous => ({ ...previous, [id]: result }))
      return result
    } catch (cause) {
      const result = modelConnectionError(cause)
      if (source === getEngineSource()) setGatewayTests(previous => ({ ...previous, [id]: result }))
      return result
    } finally {
      gatewayTestInFlight.current.delete(id)
    }
  }

  const testAllGateways = async (): Promise<void> => {
    if (batchLock.current || !chatModelsToTest.length) return
    batchLock.current = true
    setBatchTesting(true)
    setBatchSummary(null)
    setActionError(null)
    const source = engineSource
    batchSource.current = source
    const targets = chatModelsToTest.map(model => model.id)
    try {
      // Keep up to 10 tests in flight at once; as soon as one completes, immediately start the next.
      const completed = await runWithConcurrency(
        targets,
        GATEWAY_BATCH_TEST_CONCURRENCY,
        testGateway,
        () => source === getEngineSource()
      )
      const results = completed.filter((result): result is ModelConnectionFeedback => result !== null)
      if (source !== getEngineSource()) return
      const succeeded = results.filter(result => result.kind === 'ok').length
      const failed = results.filter(result => result.kind === 'error').length
      const unverified = results.length - succeeded - failed
      setBatchSummary(`已测试 ${results.length} 个对话模型：${succeeded} 个连接正常，${failed} 个失败${unverified ? `，${unverified} 个未完成核验` : ''}。详细结果见对应模型。`)
    } finally {
      if (batchSource.current === source) {
        batchLock.current = false
        setBatchTesting(false)
      }
    }
  }

  useEffect(() => {
    if (ready && !loaded && !loading) void refresh()
  }, [ready, loaded, loading, refresh])

  const editingModel = models.find((model) => model.id === editing)
  const copyingModel = models.find((model) => model.id === copying)
  const assignableModels = models.filter(model => isChatModel(model) && isSelectableModel(model) && model.isEnabled !== false)
  const assignableOptions = assignableModels.map((model) => ({
    value: selectionValue(model, models),
    label: model.displayName?.trim() || model.modelId,
    ...(model.provider.startsWith('gateway:') ? { description: model.provider.slice('gateway:'.length) } : {})
  }))
  const assignedSubagentModel = resolveCatalogModel({ models, loaded }, settings.subagentModelId).value
  const assignedUtilityModel = resolveCatalogModel({ models, loaded }, settings.utilityModelId).value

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
  const loadNoticeState = useDismissedValue(loadNotice, engineSource)

  const guard = async (id: string, action: () => Promise<void> | void): Promise<void> => {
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

  const deleteGatewayModel = async (model: EngineModel): Promise<void> => {
    const name = model.displayName?.trim() || model.modelId
    const key = model.provider.slice('gateway:'.length)
    const confirmed = await confirmDialog({
      title: '删除网关模型',
      body: `从此客户端移除「${name}」（${key}）？引擎记录和密钥不会删除。再次导入并勾选这个模型即可恢复。`,
      confirmText: '删除',
      danger: true
    })
    if (!confirmed) return
    await guard(model.id, () => {
      removeGatewayModel(model.id, engineSource)
      setImportNotice(null)
    })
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
        <button type="button" className="btn" aria-label="一键测试连接" disabled={!ready || loading || batchTesting || !chatModelsToTest.length}
          title={`最多同时测试 ${GATEWAY_BATCH_TEST_CONCURRENCY} 个对话模型，完成一个立即补测下一个；会向供应商发送测试消息，可能产生费用`} onClick={() => void testAllGateways()}>
          {batchTesting ? '正在测试…' : '一键测试连接'}
        </button>
        <button type="button" className="btn" disabled={!ready || loading || batchTesting} onClick={() => { setVerificationAttempt(attempt => attempt + 1); loadNoticeState.reset(); delegationNoticeState.reset(); void refresh() }}>
          刷新
        </button>
      </div>

      {importNotice ? <InlineNotice tone="success" onDismiss={() => setImportNotice(null)}>{importNotice}</InlineNotice> : null}
      {batchSummary ? <InlineNotice onDismiss={() => setBatchSummary(null)}>{batchSummary}</InlineNotice> : null}
      {delegateError ? <InlineNotice tone="error" onDismiss={() => setDelegateError(null)}>{delegateError}</InlineNotice> : null}
      {delegationNoticeState.visible ? <InlineNotice onDismiss={delegationNoticeState.dismiss}>{delegationNoticeState.value}</InlineNotice> : null}
      {loadNoticeState.visible ? <InlineNotice role="note" onDismiss={loadNoticeState.dismiss}>{loadNoticeState.value}</InlineNotice> : null}
      {actionError ? <InlineNotice tone="error" onDismiss={() => setActionError(null)}>{actionError}</InlineNotice> : null}

      {controller ? <SessionMediaDelegateSettings key={controller.mediaScopeKey} controller={controller} /> : null}

      {loading && (!loaded || !models.length) ? (
        <div className="settings-view__saved">加载中…</div>
      ) : models.length === 0 && ready && !error ? (
        <div className="notice">尚未配置模型，请先添加模型。</div>
      ) : models.length > 0 ? (() => {
        const modelGroups = groupModelsByKind(models)
        const activeGroup = modelGroups.find(group => group.kind === selectedKind) ?? modelGroups[0]
        if (!activeGroup) return null
        const canReorder = activeGroup.models.length > 1
        const clearDrag = (): void => {
          setDraggingId(null)
          setDragOver(null)
        }
        const dropModel = (targetId: string, position: 'before' | 'after'): void => {
          if (!draggingId || draggingId === targetId) {
            clearDrag()
            return
          }
          const ids = activeGroup.models.map(item => item.id)
          const fromIndex = ids.indexOf(draggingId)
          const targetIndex = ids.indexOf(targetId)
          if (fromIndex === -1 || targetIndex === -1) {
            clearDrag()
            return
          }
          const nextIds = ids.filter(id => id !== draggingId)
          const nextTargetIndex = nextIds.indexOf(targetId)
          const insertAt = position === 'after' ? nextTargetIndex + 1 : nextTargetIndex
          nextIds.splice(insertAt, 0, draggingId)
          if (nextIds.some((id, index) => id !== ids[index])) {
            reorderModels(nextIds)
          }
          clearDrag()
        }
        const footer = activeGroup.kind === 'image' ? defaultImage && canDelegateImages(defaultImage)
          ? '对话出图时使用默认模型。默认连接不可用时会自动选用其他可用连接。'
          : '暂无可用的出图连接。默认设置已保留，请先处理连接状态。'
          : activeGroup.kind === 'video' ? defaultVideo && canDelegateMediaSlot(defaultVideo, 'video')
            ? '对话生成视频与画布新建视频节点时使用默认模型，不混入普通对话默认模型。默认连接不可用时会自动选用其他可用连接。'
            : '暂无可用的视频连接。默认设置已保留，请先处理连接状态。'
          : activeGroup.kind === 'audio' ? hasUsableAudio
            ? '对话配音、音乐生成、转写与画布新建音频节点时分别使用对应默认模型，不混入普通对话默认模型。默认连接不可用时会自动选用其他可用连接。'
            : '暂无可用的音频连接。默认设置已保留，请先处理连接状态。'
          : undefined
        return (
          <div className="model-kind-tabs-wrap">
            <div className="model-kind-tabs" role="tablist" aria-label="模型分类">
              {modelGroups.map((group, index) => {
                const isActive = group.kind === activeGroup.kind
                return (
                  <button
                    key={group.kind}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`model-kind-tab${isActive ? ' is-active' : ''}`}
                    onClick={() => { clearDrag(); setSelectedKind(group.kind) }}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                      event.preventDefault()
                      const step = event.key === 'ArrowRight' ? 1 : -1
                      const next = modelGroups[(index + step + modelGroups.length) % modelGroups.length]
                      if (next) {
                        clearDrag()
                        setSelectedKind(next.kind)
                      }
                    }}
                  >
                    <span>{group.label}</span>
                    <span className="model-kind-tab__count">{group.models.length}</span>
                  </button>
                )
              })}
            </div>
            <div role="tabpanel" aria-label={activeGroup.label}>
              <SettingsGroup key={activeGroup.kind} className="model-kind-panel" title={activeGroup.label} ariaLabel={activeGroup.label} footer={footer}>
                {activeGroup.models.map((model) => {
                  const isDragging = draggingId === model.id
                  const overPosition = dragOver?.id === model.id && draggingId !== model.id ? dragOver.position : null
                  const rowClassName = [
                    'model-row-sortable',
                    canReorder ? 'is-sortable' : '',
                    isDragging ? 'is-dragging' : '',
                    overPosition === 'before' ? 'is-drag-over-before' : '',
                    overPosition === 'after' ? 'is-drag-over-after' : ''
                  ].filter(Boolean).join(' ')
                  const rowContent = model.provider.startsWith('gateway:') ? (
                    <GatewayModelRow model={model}
                      state={gatewayTests[model.id] ?? { kind: 'idle' }} batchTesting={batchTesting}
                      onTest={() => void testGateway(model.id)}
                      onEdit={() => { setBatchSummary(null); setEditing(model.id) }}
                      onDelete={() => void deleteGatewayModel(model)}>
                      {mediaChoice(model)}
                    </GatewayModelRow>
                  ) : (
                    <SettingsRow ariaLabel={`模型 ${model.displayName?.trim() || model.modelId}`} testing={gatewayTests[model.id]?.kind === 'testing'} label={<>
                      <ModelRowLabel model={model} />
                      {(() => {
                        const result = gatewayTests[model.id]
                        return result && 'message' in result ? <span role={result.kind === 'error' ? 'alert' : 'status'} className={`model-row__test-result model-row__test-result--${result.kind}`}>{result.kind === 'error' ? <ErrorText message={result.message} /> : result.message}</span> : null
                      })()}
                    </>} description={(() => {
                      if (model.credentialStatus === 'unavailable') return `${model.baseUrl} · 密钥需更新`
                      const slot = mediaDelegateSlotOf(model)
                      const reason = slot ? mediaUnavailableReason(model, slot) : undefined
                      if (isImageModel(model)) return [imageRouteLabel(model), model.baseUrl, reason].filter(Boolean).join(' · ')
                      if (!isChatModel(model)) return [mediaRouteLabel(model), model.baseUrl, `key ${model.apiKey || '未设置'}`, reason].filter(Boolean).join(' · ')
                      return `${model.baseUrl} · key ${model.apiKey || '未设置'}`
                    })()}>
                      {mediaChoice(model)}
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
                        disabled={busyId === model.id || model.credentialStatus === 'unavailable'}
                        title={model.credentialStatus === 'unavailable'
                          ? '密钥已无法读取，请先更新密钥再复制'
                          : '复制为新模型：沿用已保存的密钥与请求头，可修改后再保存'}
                        aria-label={`复制模型 ${model.displayName?.trim() || model.modelId}`}
                        onClick={() => setCopying(model.id)}
                      >
                        <Icon name="content-copy" size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
                        disabled={busyId === model.id}
                        title={model.credentialStatus === 'unavailable' ? '更新密钥' : '编辑模型'}
                        aria-label={model.credentialStatus === 'unavailable' ? '更新密钥' : '编辑'}
                        onClick={() => setEditing(model.id)}
                      >
                        <Icon name={model.credentialStatus === 'unavailable' ? 'lock-open' : 'pencil'} size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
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
                        <Icon name="trash" size={14} />
                      </button>
                    </SettingsRow>
                  )
                  return (
                    <div
                      key={model.provider.startsWith('gateway:') ? `${engineSource}:${model.id}` : model.id}
                      className={rowClassName}
                      draggable={canReorder}
                      onDragStart={(event) => {
                        if (!canReorder) return
                        const target = event.target as HTMLElement | null
                        if (target?.closest('button, input, select, textarea, a')) {
                          event.preventDefault()
                          return
                        }
                        setDraggingId(model.id)
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('text/plain', model.id)
                      }}
                      onDragOver={(event) => {
                        if (!draggingId || draggingId === model.id) return
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                        const rect = event.currentTarget.getBoundingClientRect()
                        const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        if (dragOver?.id !== model.id || dragOver.position !== position) {
                          setDragOver({ id: model.id, position })
                        }
                      }}
                      onDrop={(event) => {
                        if (!draggingId) return
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        dropModel(model.id, position)
                      }}
                      onDragEnd={clearDrag}
                    >
                      {canReorder ? (
                        <span className="model-row__drag-handle" aria-hidden="true" title="拖拽调整顺序">
                          <Icon name="grip-vertical" size={14} />
                        </span>
                      ) : null}
                      <div className="model-row-sortable__content">{rowContent}</div>
                    </div>
                  )
                })}
              </SettingsGroup>
            </div>
          </div>
        )
      })() : null}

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
            value={assignedSubagentModel}
            onChange={(value) => void updateSettings({ subagentModelId: value })}
            options={[
              { value: '', label: '跟随主对话模型' },
              ...assignableOptions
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
            value={assignedUtilityModel}
            onChange={(value) => void updateSettings({ utilityModelId: value })}
            options={[
              { value: '', label: '跟随主对话模型' },
              ...assignableOptions
            ]}
          />
        </SettingsRow>
      </SettingsGroup>

      <AgentExecutionSettings />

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
        removedGatewayModels={removedGatewayModels}
        onChooseFile={chooseImportFile}
        onChooseCatalog={() => catalogFileInput.current?.click()}
        onClose={closeImport}
        onImported={message => {
          closeImport()
          setImportNotice(message)
          setActionError(null)
          void refreshModels(true)
        }}
      /> : null}
      {adding ? (
        <ModelFormDialog onClose={() => setAdding(false)} />
      ) : editingModel ? (
        <ModelFormDialog key={editingModel.id} model={editingModel} onClose={() => setEditing(current => current === editingModel.id ? null : current)} />
      ) : null}
      {copyingModel ? (
        <ModelFormDialog key={copyingModel.id} copyFrom={copyingModel} onClose={() => setCopying(current => current === copyingModel.id ? null : current)} />
      ) : null}
    </div>
  )
}
