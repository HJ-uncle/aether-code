import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { useSessionState } from '@renderer/features/sessions/state'
import { ACTION_LABELS, DEFAULT_GUARDIAN_CONFIG, DEFAULT_NETWORK_POLICY_CONFIG, GUARDIAN_TIMEOUT_MAX_MS, GUARDIAN_TIMEOUT_MIN_MS, MODE_DESCRIPTORS, SANDBOX_DOMAIN_PRESETS, SECURITY_AUDIT_EVENT_LABELS,
  clampGuardianTimeoutMs, deletePolicy, getGuardianConfig, getNetworkPolicy, getSourceChangeProtection, listPolicies, normalizeGuardianModelKey, parseDomainListInput, resetPolicies,
  setSourceChangeProtection, updateGuardianConfig, updateNetworkPolicy, updatePolicy,
  type GuardianConfig, type NetworkPolicyConfig, type PolicyAction, type PolicyRule, type SecurityMode } from '@renderer/core/engine/security'
import { changeSecurityMode, useSecurityMode } from '@renderer/core/engine/security-store'
import { Icon } from '@renderer/ui/icons'
import { Dialog } from '@renderer/ui/Dialog'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Select } from '@renderer/ui/Select'
import { SettingsDisclosure, Toggle } from '../settings/SettingsGroup'
import { ResourceSettingsEmpty, ResourceSettingsHeader, ResourceSettingsMenu } from '../settings/ResourceSettings'
import '../settings/settings-pages.css'
import './security-settings.css'

const MODE_SUMMARIES: Record<SecurityMode, string> = {
  safe: '检查命令与工作区路径；高危命令拒绝，未知命令询问。',
  standard: '普通命令默认在沙箱内执行，脱离沙箱或命中风险规则时询问。',
  'full-access': '本会话操作确认自动通过；提问仍需回答，保留审计日志。'
}
const ACTION_OPTIONS = (Object.keys(ACTION_LABELS) as PolicyAction[]).map(value => ({ value, label: ACTION_LABELS[value] }))
const GUARDIAN_TIMEOUT_MIN_SECONDS = GUARDIAN_TIMEOUT_MIN_MS / 1000
const GUARDIAN_TIMEOUT_MAX_SECONDS = GUARDIAN_TIMEOUT_MAX_MS / 1000

function formatTimeoutSeconds(ms: number): string {
  const seconds = Math.round(ms) / 1000
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, '')
}

function parseTimeoutSecondsToMs(raw: string): number {
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed)) return DEFAULT_GUARDIAN_CONFIG.timeoutMs
  return clampGuardianTimeoutMs(Math.round(parsed * 1000))
}

export { SECURITY_AUDIT_EVENT_LABELS }

export function SecurityView(): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  // A new engine must not inherit the previous engine's rules or pending dialogs.
  return <SecuritySettingsContent key={source} source={source} />
}

function SecuritySettingsContent({ source }: { source: number }): JSX.Element {
  const { ready } = useApp()
  const sessionState = useSessionState(getEngineStorageKey())
  const sessionTask = sessionState.tasks.find(task => task.id === sessionState.activeTaskId)
  const sessionId = sessionTask?.id ?? sessionState.homeSessionId ?? ''
  const { mode: storedMode, loading: modeLoading, error: modeError, refresh: refreshMode } = useSecurityMode(sessionId)
  const modeErrorNotice = useDismissedValue(modeError, sessionId)
  const mode = ready ? storedMode : null
  const [rules, setRules] = useState<PolicyRule[]>([])
  const [rulesLoading, setRulesLoading] = useState(false)
  const [rulesError, setRulesError] = useState('')
  const [sourceProtection, setSourceProtection] = useState(false)
  const [sourceProtectionLoading, setSourceProtectionLoading] = useState(false)
  const [sourceProtectionSaving, setSourceProtectionSaving] = useState(false)
  const [sourceProtectionError, setSourceProtectionError] = useState('')
  const [guardian, setGuardian] = useState<GuardianConfig>(DEFAULT_GUARDIAN_CONFIG)
  const [guardianModelInput, setGuardianModelInput] = useState('')
  const [guardianTimeoutInput, setGuardianTimeoutInput] = useState(() => formatTimeoutSeconds(DEFAULT_GUARDIAN_CONFIG.timeoutMs))
  const [guardianLoading, setGuardianLoading] = useState(false)
  const [guardianSaving, setGuardianSaving] = useState(false)
  const [guardianError, setGuardianError] = useState('')
  const [networkPolicy, setNetworkPolicy] = useState<NetworkPolicyConfig>(DEFAULT_NETWORK_POLICY_CONFIG)
  const [allowDomainsInput, setAllowDomainsInput] = useState('')
  const [networkPolicyLoading, setNetworkPolicyLoading] = useState(false)
  const [networkPolicySaving, setNetworkPolicySaving] = useState(false)
  const [networkPolicyError, setNetworkPolicyError] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [actionFilter, setActionFilter] = useState('all')
  const [detail, setDetail] = useState<PolicyRule | null>(null)
  const alive = useRef(true), sequence = useRef(0), writing = useRef(false)
  const searchInput = useRef<HTMLInputElement>(null), focusAfterRemoval = useRef(false)
  const rulesSection = useRef<HTMLElement>(null)
  const current = useCallback(() => alive.current && source === getEngineSource(), [source])

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const loadRules = useCallback(async (clearError = true): Promise<void> => {
    if (!current()) return
    const request = ++sequence.current
    setRulesLoading(true)
    if (clearError) setRulesError('')
    try {
      const next = await listPolicies()
      if (current() && request === sequence.current) setRules(next)
    } catch (error) {
      if (current() && request === sequence.current) setRulesError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current() && request === sequence.current) setRulesLoading(false)
    }
  }, [current])
  const loadSourceProtection = useCallback(async (): Promise<void> => {
    if (!current()) return
    setSourceProtectionLoading(true)
    setSourceProtectionError('')
    try {
      const enabled = await getSourceChangeProtection()
      if (current()) setSourceProtection(enabled)
    } catch (error) {
      if (current()) setSourceProtectionError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setSourceProtectionLoading(false)
    }
  }, [current])
  const loadGuardian = useCallback(async (): Promise<void> => {
    if (!current()) return
    setGuardianLoading(true)
    setGuardianError('')
    try {
      const config = await getGuardianConfig()
      if (current()) {
        setGuardian(config)
        setGuardianModelInput(config.modelKey ?? '')
        setGuardianTimeoutInput(formatTimeoutSeconds(config.timeoutMs))
      }
    } catch (error) {
      if (current()) setGuardianError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setGuardianLoading(false)
    }
  }, [current])
  const loadNetworkPolicy = useCallback(async (): Promise<void> => {
    if (!current()) return
    setNetworkPolicyLoading(true)
    setNetworkPolicyError('')
    try {
      const cfg = await getNetworkPolicy()
      if (current()) {
        setNetworkPolicy(cfg)
        setAllowDomainsInput(cfg.allowDomains.join('\n'))
      }
    } catch (error) {
      if (current()) setNetworkPolicyError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setNetworkPolicyLoading(false)
    }
  }, [current])
  useEffect(() => { if (ready) { void loadRules(); void loadSourceProtection(); void loadGuardian(); void loadNetworkPolicy() } }, [ready, loadRules, loadSourceProtection, loadGuardian, loadNetworkPolicy])
  useEffect(() => { if (ready) void refreshMode(sessionId) }, [ready, sessionId, refreshMode])
  useLayoutEffect(() => {
    if (!focusAfterRemoval.current) return
    focusAfterRemoval.current = false
    // A changed action can remove the focused row from the active filter.
    ;(searchInput.current ?? rulesSection.current)?.focus({ preventScroll: true })
  }, [rules])

  const toggleSourceProtection = async (next: boolean): Promise<void> => {
    if (!ready || !current() || sourceProtectionSaving) return
    const previous = sourceProtection
    setSourceProtection(next)
    setSourceProtectionSaving(true)
    setSourceProtectionError('')
    try {
      const saved = await setSourceChangeProtection(next)
      if (current()) setSourceProtection(saved)
    } catch (error) {
      if (current()) {
        setSourceProtection(previous)
        setSourceProtectionError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (current()) setSourceProtectionSaving(false)
    }
  }
  const changeMode = async (next: SecurityMode): Promise<void> => {
    if (!ready || !sessionId || modeLoading || next === mode) return
    try { await changeSecurityMode(sessionId, next) } catch { /* The shared mode store owns the error. */ }
  }
  const mutateRules = async (action: () => Promise<void>): Promise<void> => {
    if (!ready || !current() || writing.current) return
    writing.current = true
    setBusy(true)
    setRulesError('')
    try { await action() } catch (error) {
      if (current()) {
        setRulesError(error instanceof Error ? error.message : String(error))
        // Keep the failure visible while restoring authoritative values.
        await loadRules(false)
      }
    } finally {
      writing.current = false
      if (current()) setBusy(false)
    }
  }
  const patchRule = (rule: PolicyRule, patch: Partial<PolicyRule>): void => {
    const id = rule.id
    if (id === undefined) return
    void mutateRules(async () => {
      focusAfterRemoval.current = actionFilter !== 'all' && patch.action !== undefined && patch.action !== actionFilter
      setRules(previous => previous.map(item => item.id === id ? { ...item, ...patch } : item))
      await updatePolicy(id, patch)
    })
  }
  const removeRule = async (rule: PolicyRule): Promise<void> => {
    const id = rule.id
    if (id === undefined) return
    const confirmed = await confirmDialog({ title: '删除规则', body: '确定删除规则「' + rule.name + '」吗？', confirmText: '删除', danger: true })
    if (confirmed) void mutateRules(async () => {
      await deletePolicy(id)
      if (current()) {
        focusAfterRemoval.current = true
        setRules(previous => previous.filter(item => item.id !== id))
      }
    })
  }
  const restoreRules = async (): Promise<void> => {
    const confirmed = await confirmDialog({ title: '恢复默认策略规则', body: '确定恢复默认策略规则吗？现有规则的改动会全部丢失。', confirmText: '恢复默认', danger: true })
    if (confirmed) void mutateRules(async () => { await resetPolicies(); await loadRules() })
  }
  const saveGuardian = async (nextPatch?: Partial<GuardianConfig>): Promise<void> => {
    if (!ready || guardianSaving) return
    setGuardianSaving(true)
    setGuardianError('')
    const payload: GuardianConfig = {
      enabled: nextPatch?.enabled ?? guardian.enabled,
      maxAutoApproveRisk: 'low',
      modelKey: normalizeGuardianModelKey(nextPatch?.modelKey !== undefined ? nextPatch.modelKey : guardianModelInput),
      timeoutMs: clampGuardianTimeoutMs(nextPatch?.timeoutMs !== undefined ? nextPatch.timeoutMs : parseTimeoutSecondsToMs(guardianTimeoutInput))
    }
    try {
      const saved = await updateGuardianConfig(payload)
      if (current()) {
        setGuardian(saved)
        setGuardianModelInput(saved.modelKey ?? '')
        setGuardianTimeoutInput(formatTimeoutSeconds(saved.timeoutMs))
      }
    } catch (error) {
      if (current()) setGuardianError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setGuardianSaving(false)
    }
  }
  const parsedAllowDomains = parseDomainListInput(allowDomainsInput)
  const allowDomainsDirty = parsedAllowDomains.join('\n') !== networkPolicy.allowDomains.join('\n')
  const saveSandboxProxyPolicy = async (patch?: Partial<NetworkPolicyConfig>): Promise<void> => {
    if (!ready || !current() || networkPolicySaving) return
    const nextAllowDomains = patch?.allowDomains ?? parsedAllowDomains
    const nextEnabled = patch?.sandboxProxyEnabled ?? networkPolicy.sandboxProxyEnabled
    const previous = networkPolicy
    const nextPolicy: NetworkPolicyConfig = {
      ...networkPolicy,
      ...patch,
      sandboxProxyEnabled: nextEnabled,
      allowDomains: nextAllowDomains,
      allowListEnabled: nextAllowDomains.length > 0 ? true : networkPolicy.allowListEnabled,
      blockPrivateIP: true
    }
    setNetworkPolicy(nextPolicy)
    setAllowDomainsInput(nextAllowDomains.join('\n'))
    setNetworkPolicySaving(true)
    setNetworkPolicyError('')
    try {
      const saved = await updateNetworkPolicy(nextPolicy)
      if (current()) {
        setNetworkPolicy(saved)
        setAllowDomainsInput(saved.allowDomains.join('\n'))
      }
    } catch (error) {
      if (current()) {
        setNetworkPolicy(previous)
        setAllowDomainsInput(previous.allowDomains.join('\n'))
        setNetworkPolicyError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (current()) setNetworkPolicySaving(false)
    }
  }
  const appendDomainPreset = (domains: readonly string[]): void => {
    const merged = parseDomainListInput([...parsedAllowDomains, ...domains].join('\n'))
    setAllowDomainsInput(merged.join('\n'))
  }
  const guardianDirty =
    normalizeGuardianModelKey(guardianModelInput) !== guardian.modelKey ||
    parseTimeoutSecondsToMs(guardianTimeoutInput) !== guardian.timeoutMs
  const activeAdvancedCount =
    Number(sourceProtection) +
    Number(guardian.enabled) +
    Number(networkPolicy.sandboxProxyEnabled)
  const hasCustomGuardian =
    guardian.modelKey !== null ||
    guardian.timeoutMs !== DEFAULT_GUARDIAN_CONFIG.timeoutMs
  const hasAdvancedConfig =
    activeAdvancedCount > 0 ||
    hasCustomGuardian ||
    networkPolicy.allowDomains.length > 0
  const advancedDefaultOpen =
    hasAdvancedConfig ||
    Boolean(sourceProtectionError || guardianError || networkPolicyError)
  const advancedBadge =
    activeAdvancedCount > 0
      ? `已启用 ${activeAdvancedCount} 项`
      : hasAdvancedConfig
        ? '已配置'
        : undefined
  const needle = query.trim().toLocaleLowerCase()
  const visibleRules = rules.filter(rule => (actionFilter === 'all' || rule.action === actionFilter) &&
    (!needle || [rule.name, rule.command, rule.argPattern, rule.description].filter(Boolean).join(' ').toLocaleLowerCase().includes(needle)))
    .sort((a, b) => a.priority - b.priority)
  const modeDisabled = !ready || !sessionId || modeLoading
  const rulesDisabled = !ready || rulesLoading || busy
  const selectedDetail = detail && (rules.find(rule => rule.id !== undefined && rule.id === detail.id) ?? detail)

  return <div className="settings-view resource-settings settings-view--security">
    {!ready ? <p className="resource-feedback" role="status">引擎未就绪，连接后可管理安全策略。</p> : null}

    <div className="security-scope-heading">
      <span>当前会话</span>
      <small>仅作用于当前会话，切换或新建会话互不影响</small>
    </div>

    <section className="security-section" aria-label="会话安全模式">
      <ResourceSettingsHeader title="会话安全模式" description={sessionTask?.title ? '当前会话 · ' + sessionTask.title : sessionId ? '仅应用于当前会话' : '建立会话后可选择模式'} />
      <div className="resource-list security-mode-list" role="radiogroup" aria-label="本会话安全模式" aria-busy={modeLoading}>
        {MODE_DESCRIPTORS.map((descriptor, index) => <button key={descriptor.value} type="button" role="radio"
          aria-label={descriptor.label} aria-checked={mode === descriptor.value} disabled={!ready || !sessionId} aria-disabled={modeDisabled}
          tabIndex={mode === descriptor.value || (mode === null && index === 0) ? 0 : -1}
          className="security-mode" onClick={() => void changeMode(descriptor.value)} onKeyDown={event => {
            if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            if (modeDisabled) return
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 :
              (index + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1) + 3) % 3
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
            void changeMode(MODE_DESCRIPTORS[next].value)
          }}>
          <span className="security-mode__copy"><strong>{descriptor.label}</strong><span>{MODE_SUMMARIES[descriptor.value]}</span></span>
          <span className="security-mode__radio" aria-hidden="true">{mode === descriptor.value ? <Icon name="check" size={12} /> : null}</span>
        </button>)}
      </div>
      <div className="security-mode-status" role="status">
        {modeLoading ? <><Spinner size={14} /><span>正在同步安全模式…</span></> : mode ? <><Icon name={mode === 'safe' ? 'shield' : 'info'} size={14} /><span>{mode === 'safe' ? '文件访问限于工作区。' : '允许 Agent 读写工作区以外的文件。'} 模式按会话保存。</span></> : <span>{sessionId ? '尚未读取到当前模式。' : '尚未建立会话。'}</span>}
        {ready && sessionId && !modeLoading && mode === null ? <button type="button" className="btn" onClick={() => void refreshMode(sessionId)}>重新读取安全模式</button> : null}
      </div>
      {modeErrorNotice.visible ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={modeErrorNotice.dismiss}>{modeErrorNotice.value}</InlineNotice> : null}
    </section>

    <div className="security-scope-heading security-scope-heading--global">
      <span>全局策略</span>
      <small>对当前引擎的所有会话生效</small>
    </div>

    <div className="security-disclosure-card">
      <SettingsDisclosure
        title="高级安全与网络防护"
        description="多会话防覆盖保护、低风险命令自动审查与安全模式联网白名单"
        badge={advancedBadge}
        defaultOpen={advancedDefaultOpen}
        layout="row"
      >
        <div className="security-advanced-stack">
          <section className="security-section" aria-label="多会话防覆盖保护">
            <ResourceSettingsHeader
              title="多会话防覆盖保护"
              description="默认关闭，允许多个会话并行修改同一工作区；同一文件冲突时仍会自动提示重新读取。"
            />
            <div className="resource-list" role="list" aria-label="多会话防覆盖保护设置">
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>启用多会话防覆盖保护</strong>
                    <span className="security-rule__description">开启后，写入文件与执行构建命令前会检查目录变更，发现其他会话正在改动同一目录时自动等待或弹出冲突确认。</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={sourceProtection}
                    disabled={!ready || sourceProtectionLoading || sourceProtectionSaving}
                    label="启用多会话防覆盖保护"
                    onChange={next => void toggleSourceProtection(next)}
                  />
                </div>
              </article>
            </div>
            {sourceProtectionError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setSourceProtectionError('')}>{sourceProtectionError}</InlineNotice> : null}
          </section>

          <section className="security-section" aria-label="低风险命令自动审查">
            <ResourceSettingsHeader
              title="低风险命令自动审查"
              description="仅自动放行低风险未知命令，绝不绕过删除保护与显式拒绝规则；超时或异常自动回退人工确认。"
            />
            <div className="resource-list security-guardian-card" role="list" aria-label="低风险命令自动审查设置">
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>启用低风险命令自动审查</strong>
                    <span className="security-rule__description">默认关闭；开启后由模型辅助评估未知命令风险，仅低风险命令自动放行，高风险命令仍由你确认。</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={guardian.enabled}
                    disabled={!ready || guardianLoading || guardianSaving}
                    label="启用低风险命令自动审查"
                    onChange={next => void saveGuardian({ enabled: next })}
                  />
                </div>
              </article>
              {guardian.enabled || hasCustomGuardian ? (
                <SettingsDisclosure
                  title="独立审查模型与等待上限"
                  description={guardian.modelKey
                    ? `模型：${guardian.modelKey} · 等待上限 ${formatTimeoutSeconds(guardian.timeoutMs)} 秒`
                    : `跟随会话主模型 · 等待上限 ${formatTimeoutSeconds(guardian.timeoutMs)} 秒`}
                  badge={hasCustomGuardian ? '已自定义' : undefined}
                  defaultOpen={hasCustomGuardian}
                  className="security-guardian-disclosure"
                >
                  <div className="security-guardian-fields">
                    <label className="security-guardian-field">
                      <span>独立审查模型（可选）</span>
                      <input
                        type="text"
                        className="field__input"
                        aria-label="独立审查模型"
                        placeholder="留空跟随会话主模型"
                        value={guardianModelInput}
                        disabled={!ready || guardianLoading || guardianSaving}
                        onChange={event => setGuardianModelInput(event.target.value)}
                      />
                    </label>
                    <label className="security-guardian-field security-guardian-field--timeout">
                      <span>审查等待上限（秒）</span>
                      <input
                        type="number"
                        className="field__input"
                        aria-label="审查等待上限（秒）"
                        min={GUARDIAN_TIMEOUT_MIN_SECONDS}
                        max={GUARDIAN_TIMEOUT_MAX_SECONDS}
                        step={0.5}
                        value={guardianTimeoutInput}
                        disabled={!ready || guardianLoading || guardianSaving}
                        onChange={event => setGuardianTimeoutInput(event.target.value)}
                      />
                    </label>
                    <div className="security-guardian-actions">
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={!ready || guardianLoading || guardianSaving || !guardianDirty}
                        onClick={() => void saveGuardian()}
                      >
                        {guardianSaving ? '保存中…' : '保存配置'}
                      </button>
                    </div>
                  </div>
                </SettingsDisclosure>
              ) : null}
            </div>
            {guardianError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setGuardianError('')}>{guardianError}</InlineNotice> : null}
          </section>

          <section className="security-section" aria-label="安全模式联网白名单">
            <ResourceSettingsHeader
              title="安全模式联网白名单"
              description="默认关闭，安全模式下命令与扩展保持完全断网。开启并填写允许访问的域名后，仅放行白名单内的网络请求，并自动拦截本机与内网地址。"
            />
            <div className="resource-list security-proxy-card" role="list" aria-label="安全模式联网白名单设置">
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>允许安全模式访问白名单域名</strong>
                    <span className="security-rule__description">白名单为空时自动保持完全断网；HTTPS 请求直连已校验地址，不做内容解密，所有拦截均写入安全审计日志。</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={networkPolicy.sandboxProxyEnabled}
                    disabled={!ready || networkPolicyLoading || networkPolicySaving}
                    label="允许安全模式访问白名单域名"
                    onChange={next => void saveSandboxProxyPolicy({ sandboxProxyEnabled: next })}
                  />
                </div>
              </article>
              <div className="security-proxy-fields">
                <label className="security-guardian-field">
                  <span>允许访问的域名白名单（每行一个，支持 *.domain.com；当前 {parsedAllowDomains.length} 项）</span>
                  <textarea
                    className="field__input security-proxy-textarea"
                    aria-label="允许访问的域名白名单"
                    rows={3}
                    placeholder={'registry.npmjs.org\npypi.org\ngithub.com'}
                    value={allowDomainsInput}
                    disabled={!ready || networkPolicyLoading || networkPolicySaving}
                    onChange={event => setAllowDomainsInput(event.target.value)}
                  />
                </label>
                <div className="security-proxy-toolbar">
                  <div className="security-proxy-presets" aria-label="常用只读包源预设">
                    <span className="security-proxy-presets__label">快捷追加：</span>
                    {SANDBOX_DOMAIN_PRESETS.map(preset => (
                      <button
                        key={preset.label}
                        type="button"
                        className="btn btn--ghost security-proxy-preset"
                        disabled={!ready || networkPolicyLoading || networkPolicySaving}
                        onClick={() => appendDomainPreset(preset.domains)}
                      >
                        + {preset.label}
                      </button>
                    ))}
                  </div>
                  <div className="security-guardian-actions">
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={!ready || networkPolicyLoading || networkPolicySaving || !allowDomainsDirty}
                      onClick={() => void saveSandboxProxyPolicy()}
                    >
                      {networkPolicySaving ? '保存中…' : '保存白名单'}
                    </button>
                  </div>
                </div>
                <p className="security-proxy-note">
                  平台提示：macOS 与 Linux 下仅允许经由本地代理访问公网白名单；Windows 下如需严格隔离本机端口，建议关闭此开关保持完全断网。
                </p>
              </div>
            </div>
            {networkPolicyError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setNetworkPolicyError('')}>{networkPolicyError}</InlineNotice> : null}
          </section>
        </div>
      </SettingsDisclosure>
    </div>

    <div className="security-disclosure-card">
      <SettingsDisclosure
        title="命令策略规则"
        description="按命令与参数配置放行、询问或拒绝规则，按优先级依次匹配。"
        badge={rules.length > 0 ? `${rules.length} 条规则` : undefined}
        defaultOpen={Boolean(rulesError)}
        layout="row"
      >
        <section ref={rulesSection} tabIndex={-1} className="security-section security-rules-inner" aria-label="策略规则">
          <div className="security-rules-toolbar">
            <span className="security-rules-toolbar__meta">共 {rules.length} 条规则 · 仅对命中命令生效</span>
            <div className="security-rules-toolbar__actions">
              <button type="button" className="resource-icon-button" aria-label="刷新安全策略" title="刷新" disabled={rulesDisabled}
                onClick={() => { void loadRules(); void refreshMode(sessionId) }}>{rulesLoading ? <Spinner size={16} /> : <Icon name="refresh" size={17} />}</button>
              <ResourceSettingsMenu label="策略规则" disabled={rulesDisabled} actions={[{ label: '恢复默认规则', icon: 'restart', danger: true, onSelect: () => void restoreRules() }]} />
            </div>
          </div>
          {rules.length > 0 ? <div className="security-filters">
            <div className="security-search"><Icon name="search" size={15} /><input ref={searchInput} className="field__input" type="search" aria-label="搜索策略规则" placeholder="搜索名称、命令或说明" value={query} onChange={event => setQuery(event.target.value)} /></div>
            <Select className="settings-menu-field" ariaLabel="筛选规则动作" value={actionFilter} onChange={setActionFilter} options={[{ value: 'all', label: '全部动作' }, ...ACTION_OPTIONS]} />
          </div> : null}
          {rulesError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setRulesError('')}>{rulesError}</InlineNotice> : null}
          <div className="resource-list" role="list" aria-label="安全策略规则">
            {visibleRules.length ? visibleRules.map(rule => <article key={rule.id ?? rule.name + '-' + rule.command} role="listitem" aria-label={rule.name}
              className={'resource-row security-rule' + (rule.enabled ? '' : ' is-disabled')}>
              <button type="button" className="resource-row__main" aria-label={'查看规则：' + rule.name} onClick={() => setDetail(rule)}>
                <span className="resource-row__copy"><strong>{rule.name}</strong><code className="security-rule__command" title={[rule.command, rule.argPattern].filter(Boolean).join(' ')}>{rule.command}{rule.argPattern ? ' /' + rule.argPattern + '/' : ''}</code>
                  <span className="resource-row__meta"><span>优先级 {rule.priority}</span><span>{rule.enabled ? '已启用' : '已停用'}</span></span>
                  {rule.description ? <span className="security-rule__description" title={rule.description}>{rule.description}</span> : null}</span>
              </button>
              <div className="resource-row__actions security-rule__actions">
                <Select className="settings-menu-field" ariaLabel={rule.name + ' 的动作'} value={rule.action} disabled={rule.id === undefined || rulesDisabled}
                  width={152} options={ACTION_OPTIONS} onChange={next => patchRule(rule, { action: next as PolicyAction })} />
                <Toggle checked={rule.enabled} disabled={rule.id === undefined || rulesDisabled} label={rule.name + ' 启用'} onChange={enabled => patchRule(rule, { enabled })} />
                <ResourceSettingsMenu label={'规则 ' + rule.name} actions={[
                  { label: '查看详情', icon: 'info', onSelect: () => setDetail(rule) },
                  { label: '删除规则', icon: 'trash', danger: true, disabled: rule.id === undefined || rulesDisabled, onSelect: () => void removeRule(rule) }
                ]} />
              </div>
            </article>) : <ResourceSettingsEmpty icon="shield" loading={rulesLoading} title={rulesLoading ? '正在读取规则…' : rules.length ? '没有匹配的规则' : ready ? '暂无策略规则' : '等待引擎连接'} description={rules.length ? '试试其他关键词或动作。' : undefined} />}
          </div>
          <details className="resource-disclosure security-explanation"><summary>规则如何生效</summary><div>
            <p>系统会聚合全部命中规则并按严格程度优先合并（拒绝 &gt; 询问 &gt; 放行），同动作内优先级数值越小越优先。「*」匹配所有命令，参数支持正则表达式。</p>
            <p>安全模式按规则执行；标准模式将「询问」转为放行、「拒绝」转为询问；完全访问让本会话的操作确认自动通过，提问仍需你回答。</p>
            <p>对话中的「完全访问并放行」会先切换本会话模式，再放行当前操作，不影响其他会话。单次批准的命令会加入会话白名单，相同参数不再重复询问。</p>
          </div></details>
        </section>
      </SettingsDisclosure>
    </div>
    {selectedDetail ? <Dialog title="规则详情" width={600} className="resource-editor security-rule-detail" onClose={() => setDetail(null)}
      footer={<button type="button" className="btn" onClick={() => setDetail(null)}>完成</button>}>
      <h3>{selectedDetail.name}</h3>
      {selectedDetail.description ? <p className="resource-description">{selectedDetail.description}</p> : null}
      <dl><div><dt>匹配命令</dt><dd><code>{selectedDetail.command}</code></dd></div>
        <div><dt>参数表达式</dt><dd><code>{selectedDetail.argPattern || '不限参数'}</code></dd></div>
        <div><dt>命中动作</dt><dd>{ACTION_LABELS[selectedDetail.action]}</dd></div>
        <div><dt>优先级</dt><dd>{selectedDetail.priority}</dd></div>
        <div><dt>状态</dt><dd>{selectedDetail.enabled ? '已启用' : '已停用'}</dd></div>
        <div><dt>作用范围</dt><dd>所有会话</dd></div></dl>
    </Dialog> : null}
  </div>
}
