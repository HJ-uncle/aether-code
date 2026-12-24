import { useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { SettingsDisclosure, SettingsGroup } from '../settings/SettingsGroup'
import { LoopGovernanceSetting } from './LoopGovernanceSetting'
import { SubagentConcurrencySetting } from './SubagentConcurrencySetting'
import { useAgentExecutionSettings } from './useAgentExecutionSettings'

export function AgentExecutionSettings(): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { ready, engine } = useApp()
  return <ExecutionSettingControls key={`${source}:${ready}`} source={source} ready={ready} remote={engine.snapshot.mode === 'remote'} />
}

function ExecutionSettingControls({ source, ready, remote }: { source: number; ready: boolean; remote: boolean }): JSX.Element {
  const { governance, concurrency } = useAgentExecutionSettings(source, ready)
  const governanceNonDefault = Boolean(governance.settings?.GOVERNANCE_MODE && governance.settings.GOVERNANCE_MODE !== 'advisory')
  const concurrencyCap = concurrency.settings?.subagentConcurrency
  const concurrencyNonDefault = Boolean(concurrencyCap && concurrencyCap.effectiveLimit !== concurrencyCap.defaultLimit)
  const hasNonDefault = governanceNonDefault || concurrencyNonDefault
  const defaultOpen = hasNonDefault || Boolean(governance.error || concurrency.error)
  const footer = [
    governance.settings?.GOVERNANCE_MODE ? '防死循环保护适用于当前引擎的所有会话，从下一次任务生效。' : '',
    concurrencyCap ? `子代理并发${remote ? '适用于当前远程引擎' : '适用于当前引擎'}的所有会话，调整立即生效。` : ''
  ].filter(Boolean).join(' ')

  return (
    <SettingsGroup title={null} ariaLabel="高级执行策略" footer={footer || undefined}>
      <SettingsDisclosure
        title="高级执行策略"
        description="防死循环保护与子代理并发数量"
        badge={hasNonDefault ? '已调整' : undefined}
        defaultOpen={defaultOpen}
        layout="row"
        className="sg__disclosure--flush"
      >
        <LoopGovernanceSetting field={governance} remote={remote} embedded />
        <SubagentConcurrencySetting field={concurrency} remote={remote} embedded />
      </SettingsDisclosure>
    </SettingsGroup>
  )
}
