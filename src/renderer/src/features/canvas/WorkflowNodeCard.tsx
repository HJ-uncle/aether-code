import { ErrorText } from '@renderer/ui/ErrorText'
import { memo, useEffect, useId, useRef, useState, type JSX } from 'react'
import { Select } from '@renderer/ui/Select'
import {
  VIDEO_OPERATION_CONSTRAINTS,
  type AudioMediaConfig,
  type VideoMediaConfig,
  type VideoOperation
} from '@shared/model-kind'
import { formatMediaExtraParams, parseMediaExtraParams } from '@renderer/core/engine/model-form'
import type { EngineModel } from '@renderer/core/engine/models'
import type { MediaAssetRecord, MediaGraphNode, MediaNodeKind } from '@renderer/core/engine/media'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { MediaAssetPlayer } from '../artifacts/MediaAssetPlayer'
import type { CanvasImage } from './canvas-board'

export const WORKFLOW_NODE_KIND_LABELS: Record<MediaNodeKind, string> = {
  storyboard: '分镜',
  image: '静帧',
  video: '视频镜头',
  narration: '旁白配音',
  transcription: '音频转写',
  film: '成片合成',
}

const NODE_STATUS_LABELS: Record<NonNullable<MediaGraphNode['status']>, string> = {
  idle: '待执行',
  running: '执行中',
  succeeded: '已生成',
  failed: '失败',
  needs_reconcile: '待核对',
  cancelled: '已取消',
}

function hasAdvancedParams(node: MediaGraphNode): boolean {
  const p = node.params
  if (!p) return false
  return Object.entries(p).some(([k, v]) => {
    if (k === 'sceneCount') return false
    if (v === undefined || v === null || v === '') return false
    if (typeof v === 'object' && !Object.keys(v as Record<string, unknown>).length) return false
    return true
  })
}

function WorkflowPresetField({
  label, ariaLabel, value, placeholder, presets, disabled, onChange,
}: {
  label: string
  ariaLabel: string
  value: string
  placeholder: string
  presets: readonly string[]
  disabled: boolean
  onChange: (value: string) => void
}): JSX.Element {
  const id = useId()
  return (
    <div className="canvas-workflow__field">
      <label htmlFor={id}>{label}</label>
      <div className="canvas-workflow__preset-controls">
        <input id={id} aria-label={ariaLabel} value={value} placeholder={placeholder}
          onChange={event => onChange(event.currentTarget.value)} />
        <Select className="canvas-workflow__preset-select" ariaLabel={`${ariaLabel}预设`} triggerLabel="预设"
          disabled={disabled} value={value} onChange={onChange}
          options={[{ value: '', label: '跟随模型' }, ...[...new Set(presets)].map(preset => ({ value: preset, label: preset }))]} />
      </div>
    </div>
  )
}

export interface WorkflowNodeCardProps {
  node: MediaGraphNode
  sessionId: string
  boundAsset?: MediaAssetRecord
  running: boolean
  mutationBusy: boolean
  chatModels: readonly EngineModel[]
  imageModels: readonly EngineModel[]
  videoModels: readonly EngineModel[]
  ttsModels: readonly EngineModel[]
  transcriptionModels: readonly EngineModel[]
  imageAssets: readonly MediaAssetRecord[]
  audioAssets: readonly MediaAssetRecord[]
  canvasImages: readonly CanvasImage[]
  extraDraft?: string
  extraError?: string
  onUpdateNode: (nodeId: string, patch: Partial<MediaGraphNode>) => void
  onUpdateNodeParam: (nodeId: string, key: string, value: unknown) => void
  onExtraDraftChange: (nodeId: string, raw: string) => void
  onExtraDraftCommit: (nodeId: string, raw: string) => void
  onRemoveNode: (nodeId: string) => void
  onRunNode: (nodeId: string, force: boolean) => void
  onTriggerUploadImage: (nodeId: string) => void
  onImportCanvasImage: (nodeId: string, image: CanvasImage) => void
}

export const WorkflowNodeCard = memo(function WorkflowNodeCard({
  node,
  sessionId,
  boundAsset,
  running,
  mutationBusy,
  chatModels,
  imageModels,
  videoModels,
  ttsModels,
  transcriptionModels,
  imageAssets,
  audioAssets,
  canvasImages,
  extraDraft,
  extraError,
  onUpdateNode,
  onUpdateNodeParam,
  onExtraDraftChange,
  onExtraDraftCommit,
  onRemoveNode,
  onRunNode,
  onTriggerUploadImage,
  onImportCanvasImage,
}: WorkflowNodeCardProps): JSX.Element {
  const nodeVideoOp = (node.operation as VideoOperation | undefined) ?? 'image-to-video'
  const videoConstraints = VIDEO_OPERATION_CONSTRAINTS[nodeVideoOp] ?? VIDEO_OPERATION_CONSTRAINTS['image-to-video']
  const canRunNode =
    node.kind === 'video' ||
    node.kind === 'narration' ||
    node.kind === 'transcription' ||
    node.kind === 'film' ||
    (node.kind === 'storyboard' && Boolean(node.modelRecordId)) ||
    (node.kind === 'image' && Boolean(node.modelRecordId))

  const [advancedOpen, setAdvancedOpen] = useState(() => hasAdvancedParams(node) || Boolean(extraError))
  const extraValue = extraDraft !== undefined
    ? extraDraft
    : formatMediaExtraParams(node.params?.extraParams as Record<string, unknown> | undefined)

  const debounceRef = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    if (debounceRef.current !== undefined) window.clearTimeout(debounceRef.current)
  }, [])

  useEffect(() => {
    if (extraError) setAdvancedOpen(true)
  }, [extraError])

  const handleExtraInput = (raw: string): void => {
    onExtraDraftChange(node.id, raw)
    if (debounceRef.current !== undefined) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = undefined
      onExtraDraftCommit(node.id, raw)
    }, 240)
  }

  const handleExtraBlur = (raw: string): void => {
    if (debounceRef.current !== undefined) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = undefined
    }
    onExtraDraftCommit(node.id, raw)
  }

  const advancedCount = node.params
    ? Object.entries(node.params).filter(([k, v]) => k !== 'sceneCount' && v !== undefined && v !== null && v !== '' && (typeof v !== 'object' || Object.keys(v as Record<string, unknown>).length > 0)).length
    : 0

  return (
    <article
      className={`canvas-workflow__node${node.stale ? ' is-stale' : ''}${running ? ' is-running' : ''}`}
      data-workflow-node-id={node.id}
      data-workflow-node-kind={node.kind}
      data-workflow-node-stale={node.stale ? 'true' : 'false'}
    >
      <fieldset className="canvas-workflow__fields canvas-workflow__node-fields" disabled={mutationBusy} aria-label={`${node.label} 设置`}>
      <div className="canvas-workflow__node-head">
        <span className={`canvas-workflow__kind-pill canvas-workflow__kind-pill--${node.kind}`}>
          {WORKFLOW_NODE_KIND_LABELS[node.kind]}
        </span>
        <input
          aria-label="节点名称"
          value={node.label}
          onChange={e => onUpdateNode(node.id, { label: e.currentTarget.value })}
        />
        {node.stale && <span className="canvas-workflow__badge canvas-workflow__badge--warn">已过期</span>}
        {node.status && (
          <span className={`canvas-workflow__badge${node.status === 'succeeded' ? ' canvas-workflow__badge--ok' : node.status === 'failed' || node.status === 'needs_reconcile' ? ' canvas-workflow__badge--danger' : ''}`}>
            {NODE_STATUS_LABELS[node.status]}
          </span>
        )}
        <button
          type="button"
          className="canvas-workflow__icon-btn"
          aria-label={`删除 ${node.label}`}
          title={`删除 ${node.label}`}
          disabled={mutationBusy}
          onClick={() => onRemoveNode(node.id)}
        >
          <Icon name="close" size={13} />
        </button>
      </div>

      {node.kind === 'storyboard' && (
        <>
          <div className="canvas-workflow__param-grid">
            <label className="canvas-workflow__field">
              <span>分镜对话模型（可选）</span>
              <select
                aria-label={`${node.label} 对话模型`}
                value={node.modelRecordId ?? ''}
                onChange={e => onUpdateNode(node.id, { modelRecordId: e.currentTarget.value || undefined })}
              >
                <option value="">手动编写分镜文本</option>
                {chatModels.map(m => (
                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                ))}
              </select>
            </label>
            {node.modelRecordId && (
              <label className="canvas-workflow__field">
                <span>生成镜头数</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  placeholder="2"
                  value={node.params?.sceneCount !== undefined ? String(node.params.sceneCount) : ''}
                  onChange={e => {
                    const raw = e.currentTarget.value.trim()
                    if (!raw) { onUpdateNodeParam(node.id, 'sceneCount', undefined); return }
                    const n = Number(raw)
                    if (Number.isFinite(n)) onUpdateNodeParam(node.id, 'sceneCount', Math.min(8, Math.max(1, Math.round(n))))
                  }}
                />
              </label>
            )}
          </div>
          <label className="canvas-workflow__field">
            <span>{node.modelRecordId ? '创意主题 / 要求（运行后生成结构化 JSON 分镜）' : '分镜文本'}</span>
            <textarea
              value={node.text ?? ''}
              placeholder="描述短片主题、镜头画面、动作与旁白…"
              onChange={e => onUpdateNode(node.id, { text: e.currentTarget.value })}
            />
          </label>
          {node.structuredOutput?.scenes?.length ? (
            <div className="canvas-workflow__structured-preview" data-testid={`storyboard-scenes-${node.id}`}>
              <strong>已解析 {node.structuredOutput.scenes.length} 个结构化镜头：</strong>
              {node.structuredOutput.scenes.map(sc => (
                <div key={sc.index}>
                  #{sc.index} {sc.title}：{sc.prompt}{sc.narration ? `（旁白：${sc.narration}）` : ''}
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}

      {node.kind === 'image' && (
        <div className="canvas-workflow__field-group">
          <label className="canvas-workflow__field">
            <span>静帧来源（绑定已有静帧或用图像模型生成）</span>
            <select
              aria-label={`${node.label} 静帧选择`}
              value={node.assetId ?? ''}
              onChange={e => onUpdateNode(node.id, { assetId: e.currentTarget.value || undefined })}
            >
              <option value="">-- 选择已归档静帧 --</option>
              {imageAssets.map(a => (
                <option key={a.assetId} value={a.assetId}>{a.name}</option>
              ))}
            </select>
          </label>
          <div className="canvas-workflow__row">
            <button
              type="button"
              className="btn btn--sm"
              disabled={mutationBusy}
              onClick={() => onTriggerUploadImage(node.id)}
            >
              上传本地图片
            </button>
            {canvasImages.length > 0 && (
              <select
                className="canvas-workflow__inline-select"
                aria-label="从当前画布导入原图"
                defaultValue=""
                disabled={mutationBusy}
                onChange={e => {
                  const picked = canvasImages.find(ci => ci.id === e.currentTarget.value)
                  e.currentTarget.value = ''
                  if (picked) onImportCanvasImage(node.id, picked)
                }}
              >
                <option value="">从画布原图导入…</option>
                {canvasImages.map(ci => (
                  <option key={ci.id} value={ci.id}>{ci.result.items[0].name}</option>
                ))}
              </select>
            )}
          </div>
          <div className="canvas-workflow__param-grid">
            <label className="canvas-workflow__field">
              <span>图像模型（可选生成）</span>
              <select
                aria-label={`${node.label} 图像模型`}
                value={node.modelRecordId ?? ''}
                onChange={e => onUpdateNode(node.id, { modelRecordId: e.currentTarget.value || undefined })}
              >
                <option value="">不自动出图（使用绑定静帧）</option>
                {imageModels.map(m => (
                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                ))}
              </select>
            </label>
            {node.modelRecordId && (
              <label className="canvas-workflow__field">
                <span>对应分镜镜号</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  placeholder="可选"
                  value={node.params?.sceneIndex !== undefined ? String(node.params.sceneIndex) : ''}
                  onChange={e => {
                    const raw = e.currentTarget.value.trim()
                    if (!raw) { onUpdateNodeParam(node.id, 'sceneIndex', undefined); return }
                    const n = Number(raw)
                    if (Number.isFinite(n)) onUpdateNodeParam(node.id, 'sceneIndex', Math.min(8, Math.max(1, Math.round(n))))
                  }}
                />
              </label>
            )}
          </div>
          {node.modelRecordId && (
            <>
              <label className="canvas-workflow__field">
                <span>图像提示词</span>
                <textarea
                  aria-label={`${node.label} 图像提示词`}
                  value={node.text ?? ''}
                  placeholder="留空则继承上游分镜提示词；连接 base_image / reference_images 可参考编辑"
                  onChange={e => onUpdateNode(node.id, { text: e.currentTarget.value })}
                />
              </label>
              <details className="canvas-workflow__advanced" open={advancedOpen} onToggle={e => setAdvancedOpen(e.currentTarget.open)}>
                <summary>
                  <span>高级参数与自定义 JSON</span>
                  {advancedCount > 0 && <span className="canvas-workflow__badge">{advancedCount} 项已覆盖</span>}
                </summary>
                <div className="canvas-workflow__advanced-body">
                  <div className="canvas-workflow__param-grid">
                    <WorkflowPresetField label="画幅覆写" ariaLabel={`${node.label} 画幅`} placeholder="跟随模型（如 16:9）"
                      presets={['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']} disabled={mutationBusy}
                      value={(node.params?.aspectRatio as string | undefined) ?? ''}
                      onChange={value => onUpdateNodeParam(node.id, 'aspectRatio', value.trim() || undefined)} />
                    <WorkflowPresetField label="尺寸覆写" ariaLabel={`${node.label} 尺寸`} placeholder="跟随模型（如 1024x1024）"
                      presets={['auto', '1024x1024', '1536x1024', '1024x1536']} disabled={mutationBusy}
                      value={(node.params?.size as string | undefined) ?? ''}
                      onChange={value => onUpdateNodeParam(node.id, 'size', value.trim() || undefined)} />
                    <WorkflowPresetField label="画质覆写" ariaLabel={`${node.label} 画质`} placeholder="跟随模型（如 high）"
                      presets={['low', 'medium', 'high', 'hd', 'standard']} disabled={mutationBusy}
                      value={(node.params?.quality as string | undefined) ?? ''}
                      onChange={value => onUpdateNodeParam(node.id, 'quality', value.trim() || undefined)} />
                    <label className="canvas-workflow__field">
                      <span>随机种子</span>
                      <input
                        type="number"
                        min={0}
                        max={2147483647}
                        aria-label={`${node.label} 随机种子`}
                        placeholder="跟随模型"
                        value={node.params?.seed !== undefined ? String(node.params.seed) : ''}
                        onChange={e => onUpdateNodeParam(node.id, 'seed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                      />
                    </label>
                  </div>
                  <label className="canvas-workflow__field">
                    <span>自定义额外参数（JSON，选填）</span>
                    <textarea
                      aria-label={`${node.label} 自定义额外参数`}
                      rows={2}
                      spellCheck={false}
                      placeholder='例如 {"style": "vivid"}'
                      value={extraValue}
                      onChange={e => handleExtraInput(e.currentTarget.value)}
                      onBlur={e => handleExtraBlur(e.currentTarget.value)}
                    />
                    {extraError && <span className="canvas-workflow__error"><ErrorText message={extraError} /></span>}
                  </label>
                </div>
              </details>
            </>
          )}
        </div>
      )}

      {node.kind === 'video' && (
        <div className="canvas-workflow__field-group">
          <div className="canvas-workflow__param-grid">
            <label className="canvas-workflow__field">
              <span>视频模型</span>
              <select
                aria-label={`${node.label} 视频模型`}
                value={node.modelRecordId ?? ''}
                onChange={e => {
                  const model = videoModels.find(m => m.id === e.currentTarget.value)
                  onUpdateNode(node.id, {
                    modelRecordId: e.currentTarget.value || undefined,
                    operation: ((model?.mediaConfig as VideoMediaConfig | null)?.operation) ?? 'image-to-video',
                  })
                }}
              >
                <option value="">-- 选择视频模型 --</option>
                {videoModels.map(m => (
                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                ))}
              </select>
            </label>
            <label className="canvas-workflow__field">
              <span>任务模式</span>
              <select
                aria-label={`${node.label} 视频任务`}
                value={nodeVideoOp}
                onChange={e => onUpdateNode(node.id, { operation: e.currentTarget.value as VideoOperation })}
              >
                <option value="image-to-video">图生视频</option>
                <option value="text-to-video">文生视频</option>
                <option value="first-last-frame-to-video">首尾帧生视频</option>
              </select>
            </label>
          </div>
          <label className="canvas-workflow__field">
            <span>镜头提示词（留空则继承上游分镜）</span>
            <textarea
              value={node.text ?? ''}
              placeholder="可留空以使用连线上游的分镜文本"
              onChange={e => onUpdateNode(node.id, { text: e.currentTarget.value })}
            />
          </label>
          <details className="canvas-workflow__advanced" open={advancedOpen} onToggle={e => setAdvancedOpen(e.currentTarget.open)}>
            <summary>
              <span>高级参数与自定义 JSON</span>
              {advancedCount > 0 && <span className="canvas-workflow__badge">{advancedCount} 项已覆盖</span>}
            </summary>
            <div className="canvas-workflow__advanced-body">
              <div className="canvas-workflow__param-grid">
                <WorkflowPresetField label="时长覆写" ariaLabel={`${node.label} 时长`} placeholder="跟随模型（如 5s）"
                  presets={[...videoConstraints.durations, '5s', '10s']} disabled={mutationBusy}
                  value={(node.params?.duration as string | undefined) ?? ''}
                  onChange={value => onUpdateNodeParam(node.id, 'duration', value.trim() || undefined)} />
                <WorkflowPresetField label="画幅覆写" ariaLabel={`${node.label} 画幅`} placeholder="跟随模型（如 16:9）"
                  presets={[...videoConstraints.aspectRatios, '1:1', '21:9']} disabled={mutationBusy}
                  value={(node.params?.aspectRatio as string | undefined) ?? ''}
                  onChange={value => onUpdateNodeParam(node.id, 'aspectRatio', value.trim() || undefined)} />
                <WorkflowPresetField label="清晰度覆写" ariaLabel={`${node.label} 清晰度`} placeholder="跟随模型（如 720p）"
                  presets={['480p', ...videoConstraints.resolutions]} disabled={mutationBusy}
                  value={(node.params?.resolution as string | undefined) ?? ''}
                  onChange={value => onUpdateNodeParam(node.id, 'resolution', value.trim() || undefined)} />
                <label className="canvas-workflow__field">
                  <span>视频原声</span>
                  <select
                    aria-label={`${node.label} 视频原声`}
                    value={typeof node.params?.generateAudio === 'boolean' ? (node.params.generateAudio ? 'on' : 'off') : ''}
                    onChange={e => onUpdateNodeParam(node.id, 'generateAudio', e.currentTarget.value === '' ? undefined : e.currentTarget.value === 'on')}
                  >
                    <option value="">跟随模型</option>
                    <option value="off">关闭</option>
                    <option value="on">开启</option>
                  </select>
                </label>
                <label className="canvas-workflow__field">
                  <span>随机种子</span>
                  <input
                    type="number"
                    min={0}
                    max={2147483647}
                    aria-label={`${node.label} 随机种子`}
                    placeholder="跟随模型"
                    value={node.params?.seed !== undefined ? String(node.params.seed) : ''}
                    onChange={e => onUpdateNodeParam(node.id, 'seed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                  />
                </label>
                <label className="canvas-workflow__field">
                  <span>分镜镜号</span>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    aria-label={`${node.label} 分镜镜号`}
                    placeholder="可选（1 起）"
                    title="若上游是结构化分镜，可指定第几镜（1 起）"
                    value={node.params?.sceneIndex !== undefined ? String(node.params.sceneIndex) : ''}
                    onChange={e => {
                      const raw = e.currentTarget.value.trim()
                      if (!raw) { onUpdateNodeParam(node.id, 'sceneIndex', undefined); return }
                      const n = Number(raw)
                      if (Number.isFinite(n)) onUpdateNodeParam(node.id, 'sceneIndex', Math.min(8, Math.max(1, Math.round(n))))
                    }}
                  />
                </label>
              </div>
              <label className="canvas-workflow__field">
                <span>自定义额外参数（JSON，选填）</span>
                <textarea
                  aria-label={`${node.label} 自定义额外参数`}
                  rows={2}
                  spellCheck={false}
                  placeholder='例如 {"cfg_scale": 0.7}'
                  value={extraValue}
                  onChange={e => handleExtraInput(e.currentTarget.value)}
                  onBlur={e => handleExtraBlur(e.currentTarget.value)}
                />
                {extraError && <span className="canvas-workflow__error"><ErrorText message={extraError} /></span>}
              </label>
            </div>
          </details>
        </div>
      )}

      {node.kind === 'narration' && (
        <div className="canvas-workflow__field-group">
          <label className="canvas-workflow__field">
            <span>音频配音模型</span>
            <select
              aria-label={`${node.label} 音频模型`}
              value={node.modelRecordId ?? ''}
              onChange={e => {
                const model = ttsModels.find(m => m.id === e.currentTarget.value)
                onUpdateNode(node.id, {
                  modelRecordId: e.currentTarget.value || undefined,
                  operation: ((model?.mediaConfig as AudioMediaConfig | null)?.operation) ?? 'text-to-speech',
                })
              }}
            >
              <option value="">-- 选择配音模型 --</option>
              {ttsModels.map(m => (
                <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
              ))}
            </select>
          </label>
          <label className="canvas-workflow__field">
            <span>旁白文案（留空则继承上游分镜）</span>
            <textarea
              value={node.text ?? ''}
              placeholder="可留空以使用连线上游的分镜旁白"
              onChange={e => onUpdateNode(node.id, { text: e.currentTarget.value })}
            />
          </label>
          <details className="canvas-workflow__advanced" open={advancedOpen} onToggle={e => setAdvancedOpen(e.currentTarget.open)}>
            <summary>
              <span>高级参数与自定义 JSON</span>
              {advancedCount > 0 && <span className="canvas-workflow__badge">{advancedCount} 项已覆盖</span>}
            </summary>
            <div className="canvas-workflow__advanced-body">
              <div className="canvas-workflow__param-grid">
                <label className="canvas-workflow__field">
                  <span>音色 ID 覆写</span>
                  <input
                    aria-label={`${node.label} 音色 ID`}
                    placeholder="跟随模型"
                    value={(node.params?.voiceId as string | undefined) ?? ''}
                    onChange={e => onUpdateNodeParam(node.id, 'voiceId', e.currentTarget.value.trim() || undefined)}
                  />
                </label>
                <WorkflowPresetField label="输出格式覆写" ariaLabel={`${node.label} 输出格式`} placeholder="跟随模型"
                  presets={['mp3_44100_128', 'wav_44100', 'pcm_44100', 'opus_48000_64']} disabled={mutationBusy}
                  value={(node.params?.outputFormat as string | undefined) ?? ''}
                  onChange={value => onUpdateNodeParam(node.id, 'outputFormat', value.trim() || undefined)} />
                <label className="canvas-workflow__field">
                  <span>语言代码</span>
                  <input
                    aria-label={`${node.label} 语言代码`}
                    placeholder="跟随模型（如 zh）"
                    value={(node.params?.languageCode as string | undefined) ?? ''}
                    onChange={e => onUpdateNodeParam(node.id, 'languageCode', e.currentTarget.value.trim() || undefined)}
                  />
                </label>
                <label className="canvas-workflow__field">
                  <span>语速覆写</span>
                  <input
                    type="number"
                    step="0.05"
                    min={0.1}
                    max={4}
                    aria-label={`${node.label} 语速`}
                    placeholder="0.1 - 4.0"
                    value={node.params?.speed !== undefined ? String(node.params.speed) : ''}
                    onChange={e => onUpdateNodeParam(node.id, 'speed', e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value))}
                  />
                </label>
              </div>
              <label className="canvas-workflow__field">
                <span>自定义额外参数（JSON，选填）</span>
                <textarea
                  aria-label={`${node.label} 自定义额外参数`}
                  rows={2}
                  spellCheck={false}
                  placeholder='例如 {"voice_settings": {"stability": 0.5}}'
                  value={extraValue}
                  onChange={e => handleExtraInput(e.currentTarget.value)}
                  onBlur={e => handleExtraBlur(e.currentTarget.value)}
                />
                {extraError && <span className="canvas-workflow__error"><ErrorText message={extraError} /></span>}
              </label>
            </div>
          </details>
        </div>
      )}

      {node.kind === 'transcription' && (
        <div className="canvas-workflow__field-group">
          <div className="canvas-workflow__param-grid">
            <label className="canvas-workflow__field">
              <span>音频转写模型</span>
              <select
                aria-label={`${node.label} 转写模型`}
                value={node.modelRecordId ?? ''}
                onChange={e => onUpdateNode(node.id, {
                  modelRecordId: e.currentTarget.value || undefined,
                  operation: 'audio-transcription',
                })}
              >
                <option value="">-- 选择转写模型 --</option>
                {transcriptionModels.map(m => (
                  <option key={m.id} value={m.id}>{m.displayName || m.modelId}</option>
                ))}
              </select>
            </label>
            <label className="canvas-workflow__field">
              <span>直接绑定音频（可选）</span>
              <select
                aria-label={`${node.label} 音频来源`}
                value={node.assetId ?? ''}
                onChange={e => onUpdateNode(node.id, { assetId: e.currentTarget.value || undefined })}
              >
                <option value="">使用上游连线音轨</option>
                {audioAssets.map(a => (
                  <option key={a.assetId} value={a.assetId}>{a.name}</option>
                ))}
              </select>
            </label>
          </div>
          <details className="canvas-workflow__advanced" open={advancedOpen} onToggle={e => setAdvancedOpen(e.currentTarget.open)}>
            <summary>
              <span>高级参数与自定义 JSON</span>
              {advancedCount > 0 && <span className="canvas-workflow__badge">{advancedCount} 项已覆盖</span>}
            </summary>
            <div className="canvas-workflow__advanced-body">
              <div className="canvas-workflow__param-grid">
                <label className="canvas-workflow__field">
                  <span>语言代码</span>
                  <input
                    aria-label={`${node.label} 语言代码`}
                    placeholder="跟随模型（如 zh）"
                    value={(node.params?.languageCode as string | undefined) ?? ''}
                    onChange={e => onUpdateNodeParam(node.id, 'languageCode', e.currentTarget.value.trim() || undefined)}
                  />
                </label>
                <WorkflowPresetField label="返回格式覆写" ariaLabel={`${node.label} 返回格式`} placeholder="跟随模型"
                  presets={['verbose_json', 'json', 'text', 'srt', 'vtt']} disabled={mutationBusy}
                  value={(node.params?.responseFormat as string | undefined) ?? ''}
                  onChange={value => onUpdateNodeParam(node.id, 'responseFormat', value.trim() || undefined)} />
                <label className="canvas-workflow__field">
                  <span>分段时间戳</span>
                  <select
                    aria-label={`${node.label} 分段时间戳`}
                    value={typeof node.params?.timestamps === 'boolean' ? (node.params.timestamps ? 'on' : 'off') : ''}
                    onChange={e => onUpdateNodeParam(node.id, 'timestamps', e.currentTarget.value === '' ? undefined : e.currentTarget.value === 'on')}
                  >
                    <option value="">跟随模型</option>
                    <option value="on">开启</option>
                    <option value="off">关闭</option>
                  </select>
                </label>
              </div>
              <label className="canvas-workflow__field">
                <span>自定义额外参数（JSON，选填）</span>
                <textarea
                  aria-label={`${node.label} 自定义额外参数`}
                  rows={2}
                  spellCheck={false}
                  placeholder='例如 {"temperature": 0}'
                  value={extraValue}
                  onChange={e => handleExtraInput(e.currentTarget.value)}
                  onBlur={e => handleExtraBlur(e.currentTarget.value)}
                />
                {extraError && <span className="canvas-workflow__error"><ErrorText message={extraError} /></span>}
              </label>
            </div>
          </details>
          {(node.outputText || node.outputSubtitles) && (
            <div className="canvas-workflow__structured-preview" data-testid={`transcription-output-${node.id}`}>
              {node.outputText && <div><strong>转写文本：</strong>{node.outputText}</div>}
              {node.outputSubtitles && <pre>{node.outputSubtitles}</pre>}
            </div>
          )}
        </div>
      )}

      </fieldset>

      {node.errorMessage && <div className="canvas-workflow__error">{node.errorMessage}</div>}

      {boundAsset && node.kind !== 'transcription' && (
        <MediaAssetPlayer sessionId={sessionId} asset={boundAsset} compact />
      )}

      {canRunNode && (
        <div className="canvas-workflow__node-footer">
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={mutationBusy}
            onClick={() => onRunNode(node.id, false)}
            data-testid={`run-node-${node.id}`}
          >
            {running ? <Spinner size={12} /> : <Icon name="play" size={12} />}
            {node.kind === 'film'
              ? '执行依赖并导出成片'
              : node.kind === 'storyboard'
                ? '生成结构化分镜'
                : node.kind === 'transcription'
                  ? '执行转写'
                  : node.stale
                    ? '重新生成（已过期）'
                    : '运行节点'}
          </button>
          {(node.assetId || node.outputText || node.structuredOutput) && node.kind !== 'film' && (
            <button
              type="button"
              className="btn btn--sm"
              disabled={mutationBusy}
              onClick={() => onRunNode(node.id, true)}
            >
              强制重生成
            </button>
          )}
        </div>
      )}
    </article>
  )
})

export function parseAndValidateNodeExtra(raw: string): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  try {
    return { ok: true, value: parseMediaExtraParams(raw) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '自定义额外参数 JSON 格式无效' }
  }
}
