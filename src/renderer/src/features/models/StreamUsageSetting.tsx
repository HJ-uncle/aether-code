import { useState, type JSX } from 'react'
import { refreshModels, useModels } from '@renderer/core/engine/model-store'
import { updateModel, type EngineModel } from '@renderer/core/engine/models'
import { isChatModel } from '@shared/model-kind'
import { Segmented, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'

type StreamUsageChoice = 'default' | 'on' | 'off'

function choiceOf(model: EngineModel): StreamUsageChoice {
  const value = model.capabilityOverrides?.streamUsage
  return value === true ? 'on' : value === false ? 'off' : 'default'
}

export function StreamUsageSetting(): JSX.Element | null {
  const { models, loading, error } = useModels()
  const [saving, setSaving] = useState(false)
  const chatModels = models.filter(model => isChatModel(model) && model.credentialStatus !== 'unavailable')
  if (!chatModels.length) return null

  const choices = new Set(chatModels.map(choiceOf))
  const current: StreamUsageChoice = choices.size === 1 ? [...choices][0] : 'default'

  async function applyAll(next: StreamUsageChoice): Promise<void> {
    if (saving) return
    setSaving(true)
    try {
      const targets = chatModels.filter(model => choiceOf(model) !== next)
      for (const model of targets) {
        const overrides = { ...(model.capabilityOverrides ?? {}) }
        if (next === 'default') delete overrides.streamUsage
        else overrides.streamUsage = next === 'on'
        try {
          await updateModel(model, { capabilityOverrides: Object.keys(overrides).length ? overrides : null })
        } catch {
          // 跳过不可更新的旧连接，不阻断其余模型统一生效。
        }
      }
      await refreshModels()
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup title="通用" ariaLabel="模型通用设置">
      <SettingsRow
        label="流式用量统计"
        description="OpenAI 兼容接口默认请求流式 usage；已知不兼容或拒绝 stream_options 的代理会回退，也可手动关闭。"
      >
        <div role="group" aria-label="流式用量统计">
          <Segmented
            disabled={saving || loading || Boolean(error)}
            options={[
              { value: 'default', label: '默认开启' },
              { value: 'on', label: '开启' },
              { value: 'off', label: '关闭' }
            ]}
            value={current}
            onChange={(value) => void applyAll(value as StreamUsageChoice)}
          />
        </div>
      </SettingsRow>
    </SettingsGroup>
  )
}
