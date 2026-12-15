import type { JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import {
  COMPOSER_MEDIA_DELEGATE_SLOTS, canDelegateMediaSlot, composerMediaSelectionOf,
  resolveExplicitMediaDelegate, resolveMediaDelegate, type ComposerMediaDelegateSlot
} from '@renderer/core/engine/image-delegate'
import { restoreMediaTurnDelegates } from '@renderer/core/engine/media-turn-draft'
import { useModels } from '@renderer/core/engine/model-store'
import type { VideoMediaConfig } from '@shared/model-kind'
import { Select, type SelectOption } from '@renderer/ui/Select'
import { SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { SessionController } from '../sessions/session-presentation'
import { useSessionDraft } from '../sessions/state'
import { compactProviderName, displayName, ModelDetails, videoOperationSummary } from './ModelOptionDetails'

const labels: Record<ComposerMediaDelegateSlot, string> = {
  image: '图像模型', video: '视频模型', 'audio-tts': '音频模型 · 配音', 'audio-music': '音频模型 · 音乐'
}

export function SessionMediaDelegateSettings({ controller }: { controller: SessionController }): JSX.Element | null {
  const { settings } = useApp()
  const { models, loaded, loading, error } = useModels()
  const { mediaTurnDraft } = useSessionDraft(controller.draftSource, controller.activeTask?.id ?? null)
  const selections = restoreMediaTurnDelegates(controller.mediaDelegates, mediaTurnDraft)
  const rows = COMPOSER_MEDIA_DELEGATE_SLOTS.flatMap(slot => {
    const label = labels[slot]
    const candidates = models.filter(model => canDelegateMediaSlot(model, slot))
    const selection = composerMediaSelectionOf(selections, slot)
    if (!candidates.length && selection.kind === 'default') return []
    const fallback = resolveMediaDelegate(slot, settings, controller.draftSource, models)
    const options: SelectOption[] = [{ value: 'default', label: '跟随设置默认', description: displayName(fallback, '未配置可用默认') }]
    if (selection.kind === 'explicit') {
      const lookup = resolveExplicitMediaDelegate(slot, selection.connectionId, { models, loaded })
      if (!lookup.model) {
        const reason = lookup.reason === 'disabled' ? '已停用' : lookup.reason === 'credential' ? '密钥需更新'
          : lookup.reason === 'wrong-slot' ? '用途已变更' : '已不可用'
        const name = displayName(lookup.matched, '原已选连接')
        options.push({ value: `connection:${selection.connectionId}`, label: `${name}（${reason}）`, disabled: true, tone: 'danger' })
      }
    }
    for (const model of candidates) {
      const name = displayName(model, model.modelId)
      const description = slot === 'video'
        ? videoOperationSummary((model.mediaConfig as VideoMediaConfig | undefined)?.operation).short
        : compactProviderName(model)
      options.push({ value: `connection:${model.id}`, label: name, description, detail: <ModelDetails model={model} />, detailLabel: `${name}详情` })
    }
    options.push({ value: 'off', label: '本轮不使用' })
    return [<SettingsRow key={slot} label={label}>
      <Select className="sg__select-field" ariaLabel={`${label} · 对话委派`} width={280}
        disabled={!controller.ready || loading || Boolean(error)}
        value={selection.kind === 'explicit' ? `connection:${selection.connectionId}` : selection.kind}
        options={options} onChange={value => {
          if (value === 'default' || value === 'off') controller.setMediaDelegate(slot, { kind: value })
          else {
            const model = candidates.find(candidate => `connection:${candidate.id}` === value)
            if (model) controller.setMediaDelegate(slot, { kind: 'explicit', connectionId: model.id })
          }
        }} />
    </SettingsRow>]
  })
  if (!rows.length) return null
  return <SettingsGroup title="当前会话 · 对话委派" ariaLabel="当前会话 · 对话委派"
    footer="仅影响当前会话通过对话调用的媒体生成，不改变主模型、直接生成或全局默认。">
    {rows}
  </SettingsGroup>
}
