import type { JSX } from 'react'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { ExecutionField } from './useAgentExecutionSettings'

const modes = [
  { value: 'observe', label: '不干预', description: '仅检测重复操作，不额外提醒或干预。' },
  { value: 'advisory', label: '自动提醒换思路（默认）', description: '反复尝试没有进展时，提醒 AI 换一种方法。' },
  { value: 'enforce', label: '自动限制重复操作', description: '提醒后仍无进展时，限制重复操作，必要时停止探索。' }
]
const defaultMode = 'advisory'

export function LoopGovernanceSetting({ field, remote, embedded = false }: { field: ExecutionField; remote: boolean; embedded?: boolean }): JSX.Element {
  const { settings, ready, loading, error, canManage, refresh } = field
  const mode = modes.find(option => option.value === settings?.GOVERNANCE_MODE)
  const managed = remote || settings?.managedKeys?.includes('GOVERNANCE_MODE') || !canManage
  const disabled = !ready || loading || !mode || managed || !!error
  const save = (value: string): void => {
    if (disabled || mode?.value === value || !modes.some(option => option.value === value)) return
    void refresh({ GOVERNANCE_MODE: value })
  }
  const description = !ready ? '引擎就绪后可调整。' : !settings ? (error ? '无法确认当前设置。' : '正在读取当前引擎设置…')
    : !mode ? '当前引擎尚不支持调整，请先更新引擎。'
      : mode.description + (remote ? ' 远端设置仅支持读取。' : managed ? ' 此设置由服务管理员管理。' : '')
  const rows = (
    <>
      <SettingsRow label="防死循环保护" description={description}>
        <Select title="防死循环保护" className="sg__select-field" width={210}
          disabled={disabled} value={mode?.value ?? ''} onChange={save}
          options={mode ? modes : [{ value: '', label: loading ? '读取中…' : '暂不可用' }]} />
        <button type="button" className="btn btn--sm" disabled={disabled || mode?.value === defaultMode}
          onClick={() => save(defaultMode)}>恢复默认</button>
      </SettingsRow>
      {error && <SettingsContent>
        <InlineNotice tone="error" onDismiss={settings ? field.dismiss : undefined} actions={
          <button type="button" className="btn btn--sm" disabled={!ready || loading} onClick={() => void refresh()}>重新读取执行设置</button>
        }>{error}</InlineNotice>
      </SettingsContent>}
    </>
  )
  if (embedded) return rows
  return (
    <SettingsGroup title="Agent 执行" footer={mode ? '适用于当前引擎的所有会话。从下一次任务生效，不影响正在运行的任务或基础保护。' : undefined}>
      {rows}
    </SettingsGroup>
  )
}
