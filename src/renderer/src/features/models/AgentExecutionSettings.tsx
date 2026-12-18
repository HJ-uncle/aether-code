import { useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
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
  return <>
    <LoopGovernanceSetting field={governance} remote={remote} />
    <SubagentConcurrencySetting field={concurrency} remote={remote} />
  </>
}
