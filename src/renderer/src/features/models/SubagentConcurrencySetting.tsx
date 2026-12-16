import { useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'

interface ConcurrencySettings {
  SUBAGENT_CONCURRENCY_LIMIT?: number
  managedKeys?: string[]
  permissions?: { canManage: boolean }
  subagentConcurrency?: { defaultLimit: number; min: number; max: number; effectiveLimit: number; scope: string; hotReload: boolean }
}
const SETTING = 'SUBAGENT_CONCURRENCY_LIMIT'

export function SubagentConcurrencySetting(): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  return <ConcurrencySetting key={source} source={source} />
}

function ConcurrencySetting({ source }: { source: number }): JSX.Element {
  const { ready, engine } = useApp()
  const [settings, setSettings] = useState<ConcurrencySettings | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [revision, setRevision] = useState(0)
  const mounted = useRef(true)
  const busy = useRef(false)
  const current = (): boolean => mounted.current && source === getEngineSource()
  const capability = settings?.subagentConcurrency
  const supported = Boolean(capability?.hotReload && capability.scope === 'parent-session'
    && Number.isSafeInteger(capability.min) && Number.isSafeInteger(capability.max) && capability.min >= 1
    && capability.max <= Number.MAX_SAFE_INTEGER && capability.min <= capability.max
    && Number.isSafeInteger(capability.effectiveLimit)
    && capability.effectiveLimit >= capability.min && capability.effectiveLimit <= capability.max)
  const managed = settings?.managedKeys?.includes(SETTING)
  const canManage = settings?.permissions?.canManage === true

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    const expectedEngine = getExpectedEngine()
    setLoading(true); setError('')
    void requestOrThrow<ConcurrencySettings>({ method: 'GET', path: '/settings', expectedEngine }).then(value => {
      if (!cancelled && current()) {
        setSettings(value)
        if (value.subagentConcurrency) setDraft(String(value.subagentConcurrency.effectiveLimit))
      }
    }).catch(reason => {
      if (!cancelled && current()) setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { if (!cancelled && current()) setLoading(false) })
    return () => { cancelled = true }
  }, [source, ready, revision])

  const change = async (value: string): Promise<void> => {
    const limit = Number(value)
    if (!current() || !ready || busy.current || loading || !supported || !capability || managed || !canManage
      || !Number.isInteger(limit) || limit < capability.min || limit > capability.max) return
    const expectedEngine = getExpectedEngine()
    busy.current = true; setLoading(true); setError('')
    try {
      await requestOrThrow({ method: 'PUT', path: '/settings', expectedEngine, body: { [SETTING]: limit } })
      if (!current()) return
      // Confirm the runtime's effective value rather than showing a successful
      // save when a server policy ignored or overrode the requested limit.
      const value = await requestOrThrow<ConcurrencySettings>({ method: 'GET', path: '/settings', expectedEngine })
      if (!current()) return
      setSettings(value)
      if (value.subagentConcurrency) setDraft(String(value.subagentConcurrency.effectiveLimit))
      if (value.subagentConcurrency?.effectiveLimit !== limit) throw new Error('引擎尚未应用此数量，请刷新后重试。')
      toast.success(`已生效 · 每个主会话最多同时运行 ${limit} 个子代理`)
    } catch (reason) {
      if (current()) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      busy.current = false
      if (current()) setLoading(false)
    }
  }

  const description = !ready ? '引擎就绪后可调整。'
    : loading && !settings ? '正在读取当前引擎设置…'
      : settings && !supported ? '当前引擎尚不支持调整，请先更新引擎。'
        : managed || (settings && !canManage) ? '此数量由服务管理员管理，当前可查看实际生效值。'
          : '每个主会话同时执行的数量，超出后依次排队。默认 5 个。'
  const disabled = !ready || loading || !supported || managed || !canManage
  const presetMax = supported ? Math.min(capability!.max, 16) : 0
  const presets = supported ? Array.from({ length: Math.max(0, presetMax - capability!.min + 1) }, (_, index) => {
    const count = capability!.min + index
    return { value: String(count), label: `${count} 个${count === capability!.defaultLimit ? '（默认）' : ''}` }
  }) : []
  if (supported && capability!.effectiveLimit > presetMax)
    presets.push({ value: String(capability!.effectiveLimit), label: `${capability!.effectiveLimit} 个（当前）` })
  const submitDraft = (): void => { if (!disabled) void change(draft) }
  return <SettingsGroup title="子代理执行" footer={supported ? `${engine.snapshot.mode === 'remote' ? '适用于当前远程引擎' : '适用于当前引擎'}的所有会话。${canManage && !managed ? '调整立即生效；降低数量不会中断正在执行的任务。' : ''}` : undefined}>
    <SettingsRow label="子代理并发数量" description={description}>
      <Select title="子代理并发数量" className="sg__select-field" width={160}
        disabled={disabled} value={supported ? String(capability!.effectiveLimit) : ''}
        onChange={value => { setDraft(value); void change(value) }}
        options={supported ? presets : [{ value: '', label: loading ? '读取中…' : '暂不可用' }]} />
      <input
        className="field__input sg__input--number"
        type="number"
        min={1}
        max={Number.MAX_SAFE_INTEGER}
        step={1}
        inputMode="numeric"
        aria-label="自定义子代理并发数量"
        value={draft}
        disabled={disabled}
        onChange={event => setDraft(event.target.value)}
        onBlur={submitDraft}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submitDraft() } }}
      />
    </SettingsRow>
    {error ? (
      <SettingsContent>
        <InlineNotice
          tone="error"
          onDismiss={() => setError('')}
          actions={
            <button type="button" className="btn btn--sm" disabled={!ready || loading} onClick={() => setRevision(value => value + 1)}>
              重新读取并发设置
            </button>
          }
        >
          {error}
        </InlineNotice>
      </SettingsContent>
    ) : null}
  </SettingsGroup>
}
