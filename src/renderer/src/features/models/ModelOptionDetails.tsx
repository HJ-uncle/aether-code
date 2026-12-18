import type { JSX } from 'react'
import { audioModelRole, isAudioModel, isImageModel, isVideoModel, type AudioMediaConfig, type VideoMediaConfig, type VideoOperation } from '@shared/model-kind'
import { formatReasoningEffortLabel, isDisableReasoningEffort } from '@shared/reasoning-effort'
import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import './model-picker.css'

export function displayName(model: EngineModel | undefined, fallback: string): string {
  return model?.displayName?.trim() || model?.modelId || fallback
}

export function providerName(model: EngineModel): string {
  return PROVIDERS.find(provider => provider.value === model.provider)?.label || model.provider.trim() || '未提供供应商'
}

export function compactProviderName(model: EngineModel): string {
  const provider = providerName(model)
  return provider.startsWith('gateway:') ? provider.slice('gateway:'.length) : provider
}

export function videoOperationSummary(operation: VideoOperation | undefined): { short: string; detail: string } {
  if (operation === 'text-to-video') return { short: '文生视频', detail: '文生视频（无需首帧）' }
  if (operation === 'first-last-frame-to-video') return { short: '首尾帧生视频', detail: '首尾帧生视频（需要首尾帧）' }
  return { short: '图生视频 · 需首帧', detail: '图生视频（需要首帧参考图）' }
}

const CAPABILITY_LABELS = [
  ['thinking', '思考'], ['vision', '图片理解'], ['video', '视频'], ['audio', '音频']
] as const

function positiveNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function ModelDetails({ model, direct = false }: { model: EngineModel; direct?: boolean }): JSX.Element {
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
    facts.push([
      '默认思考强度',
      isDisableReasoningEffort(capabilities.defaultReasoningEffort)
        ? '关闭'
        : formatReasoningEffortLabel(capabilities.defaultReasoningEffort)
    ])
  }
  if (capabilities.supportedReasoningEfforts?.length) {
    facts.push(['可选思考档位', capabilities.supportedReasoningEfforts.join(' / ')])
  }
  if (model.apiFormat) facts.push(['接口格式', { auto: '自动识别', openai: 'OpenAI 兼容', anthropic: 'Anthropic', 'openai-responses': 'OpenAI Responses', google: 'Google / Gemini' }[model.apiFormat]])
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

