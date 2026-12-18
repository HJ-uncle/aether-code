import { useState, type JSX } from 'react'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { ExecutionField } from './useAgentExecutionSettings'

const SETTING = 'SUBAGENT_CONCURRENCY_LIMIT'

export function SubagentConcurrencySetting({ field, remote }: { field: ExecutionField; remote: boolean }): JSX.Element {
  const { settings, ready, loading, error, canManage, refresh } = field
  const [draft, setDraft] = useState<string>()
  const capability = settings?.subagentConcurrency
  const supported = capability?.hotReload && capability.scope === 'parent-session'
    && Number.isSafeInteger(capability.min) && Number.isSafeInteger(capability.max) && capability.min >= 1
    && capability.max <= Number.MAX_SAFE_INTEGER && capability.min <= capability.max
    && Number.isSafeInteger(capability.effectiveLimit)
    && capability.effectiveLimit >= capability.min && capability.effectiveLimit <= capability.max
  const managed = settings?.managedKeys?.includes(SETTING)
  const description = !ready ? '引擎就绪后可调整。'
    : loading && !settings ? '正在读取当前引擎设置…'
      : error && !settings ? '无法确认当前设置。'
        : settings && !supported ? '当前引擎尚不支持调整，请先更新引擎。'
          : managed || (settings && !canManage) ? '此数量由服务管理员管理，当前可查看实际生效值。'
            : '每个主会话同时执行的数量，超出后依次排队。默认 5 个。'
  const disabled = !ready || loading || !supported || managed || !canManage
  const presetMax = supported ? Math.min(capability.max, 16) : 0
  const presets = supported ? Array.from({ length: Math.max(0, presetMax - capability.min + 1) }, (_, index) => {
    const count = capability.min + index
    return { value: String(count), label: `${count} 个${count === capability.defaultLimit ? '（默认）' : ''}` }
  }) : []
  if (supported && capability.effectiveLimit > presetMax)
    presets.push({ value: String(capability.effectiveLimit), label: `${capability.effectiveLimit} 个（当前）` })
  const effective = supported ? String(capability.effectiveLimit) : ''
  const change = async (value: string): Promise<void> => {
    const limit = Number(value)
    if (disabled || !capability || !Number.isSafeInteger(limit) || limit < capability.min || limit > capability.max) return
    if (value === effective && !error) { setDraft(undefined); return }
    setDraft(value)
    if (await refresh({ [SETTING]: limit })) setDraft(undefined)
  }
  const submitDraft = (): void => { if (draft !== undefined) void change(draft) }
  return (
    <SettingsGroup title="子代理执行" footer={supported ? `${remote ? '适用于当前远程引擎' : '适用于当前引擎'}的所有会话。${canManage && !managed ? '调整立即生效；降低数量不会中断正在执行的任务。' : ''}` : undefined}>
      <SettingsRow label="子代理并发数量" description={description}>
        <Select title="子代理并发数量" className="sg__select-field" width={160}
          disabled={disabled} value={effective} onChange={value => void change(value)}
          options={supported ? presets : [{ value: '', label: loading ? '读取中…' : '暂不可用' }]} />
        <input
          className="field__input sg__input--number"
          type="number"
          min={1}
          max={Number.MAX_SAFE_INTEGER}
          step={1}
          inputMode="numeric"
          aria-label="自定义子代理并发数量"
          value={draft ?? effective}
          disabled={disabled}
          onChange={event => setDraft(event.target.value)}
          onBlur={submitDraft}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submitDraft() } }}
        />
      </SettingsRow>
      {error && <SettingsContent>
        <InlineNotice tone="error" onDismiss={settings ? field.dismiss : undefined} actions={
          <button type="button" className="btn btn--sm" disabled={!ready || loading} onClick={() => void refresh()}>重新读取并发设置</button>
        }>{error}</InlineNotice>
      </SettingsContent>}
    </SettingsGroup>
  )
}
