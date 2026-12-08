import { useEffect, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { collectEngineConfigFields, engineConfigContractWarning, engineConfigSourceFiles, engineConfigValueLabel, getEngineConfig, type EngineConfigDiagnostic, type EngineConfigSummary } from '@renderer/core/engine/config'
import { sameRemoteService } from '@shared/remote-service-url'
import { accountConnectionIssue, connectionDescription, connectionLabel, runtimeSourceLabel } from '@renderer/core/engine/connection-status'
import { Spinner } from '@renderer/ui/ui-primitives'
import { accountErrorMessage } from '../account/account-errors'
import { publishAccountState, refreshAccount, requestAccountOnboarding, useAccount } from '../account/account-store'
import { openAppSettings } from './app-settings-navigation'
import { EngineCredentialFields, type SecretDraft } from './EngineCredentialFields'
import { EngineLocalRuntimeSettings } from './EngineLocalRuntimeSettings'
import { connectionEditor, useConnectionEditor } from './engine-connection-editor'
import { SettingsContent, SettingsDisclosure, SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import './engine-settings.css'
import './settings-pages.css'

const sameAddress = (left: string, right: string): boolean => left.trim() === right.trim() || sameRemoteService(left, right)

export function EngineSettingsView(): JSX.Element {
  const { engine, settings: workspaceSettings, userSettings: settings, settingsLoaded, refreshSettings, updateSettings } = useApp()
  const { account } = useAccount()
  const { snapshot } = engine
  const { draft, operation, error } = useConnectionEditor()
  const mode = draft.mode ?? settings.engineMode, port = draft.port ?? String(settings.preferredPort)
  const address = draft.address ?? settings.remoteBaseUrl, autoStart = draft.autoStart ?? settings.autoStartEngine
  const [secretInput, setSecretInput] = useState<SecretDraft | null>(null)
  const secrets: SecretDraft = mode === 'remote' && secretInput?.address === address ? secretInput : { address }
  const [advancedChoice, setAdvanced] = useState<boolean>(), [runtimeBusy, setRuntimeBusy] = useState(false)
  const advanced = advancedChoice ?? (mode === 'embedded' && snapshot.mode === 'embedded' && snapshot.phase === 'error')
  const [versionPending, setVersionPending] = useState(false)
  const [openingAdmin, setOpeningAdmin] = useState(false)
  const [onboardingBusy, setOnboardingBusy] = useState(false)
  const [onboardingError, setOnboardingError] = useState('')
  const engineTargetKey = `${snapshot.instanceId}:${snapshot.baseUrl}:${snapshot.phase}`
  const [adminErrorState, setAdminErrorState] = useState({ target: '', message: '' })
  const adminError = adminErrorState.target === engineTargetKey ? adminErrorState.message : ''
  const openAdmin = async (): Promise<void> => {
    if (openingAdmin) return
    const targetKey = engineTargetKey
    setOpeningAdmin(true); setAdminErrorState({ target: targetKey, message: '' })
    try { const result = await window.aether.engine.openAdmin(); if (!result.ok && mounted.current) setAdminErrorState({ target: targetKey, message: result.message || '无法打开管理后台。' }) }
    catch { if (mounted.current) setAdminErrorState({ target: targetKey, message: '无法打开管理后台。请重新启动桌面以加载新版引擎。' }) }
    finally { if (mounted.current) setOpeningAdmin(false) }
  }
  // A remote probe clears snapshot.baseUrl when the service asks for a user
  // account. Keep the configured candidate address as the account target in
  // that state, otherwise the one-click first-run action disappears exactly
  // when the user needs it.
  const accountTargetAddress = snapshot.phase === 'ready' && snapshot.baseUrl
    ? snapshot.baseUrl
    : mode === 'remote' ? address : ''
  const accountTargetMatches = !!account.serviceUrl && !!accountTargetAddress && (mode === 'remote'
    ? sameRemoteService(account.serviceUrl, accountTargetAddress)
    : account.serviceUrl === accountTargetAddress)
  const firstRunAvailable = accountTargetMatches && account.status !== 'authenticated' && account.bootstrapAvailable === true
  const firstRunNeedsToken = mode === 'remote' && accountTargetMatches && account.status !== 'authenticated' && account.firstRun === true && account.bootstrapRequiresInstanceToken === true
  const bootstrap = async (): Promise<void> => {
    if (onboardingBusy || !firstRunAvailable) return
    setOnboardingBusy(true); setOnboardingError('')
    try {
      const next = await window.aether.account.bootstrap()
      publishAccountState(next)
      requestAccountOnboarding(next)
      openAppSettings('account')
    } catch (cause) {
      if (mounted.current) setOnboardingError(accountErrorMessage(cause, '首次入住未完成，请重试。'))
    } finally { if (mounted.current) setOnboardingBusy(false) }
  }
  const [credentialRevision, setCredentialRevision] = useState(0)
  const [configState, setConfigState] = useState<{ key: string; summary?: EngineConfigSummary; error?: string }>()
  const [configRefresh, setConfigRefresh] = useState(0)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const configReady = settingsLoaded && snapshot.phase === 'ready'
  const configRequestKey = `${snapshot.instanceId}:${snapshot.baseUrl}:${workspaceSettings.lastSessionId.trim()}:${configRefresh}`
  const configLoading = configReady && configState?.key !== configRequestKey
  const configSummary = configReady && configState?.key === configRequestKey ? configState.summary : undefined
  const configError = configReady && configState?.key === configRequestKey ? configState.error || '' : ''
  const configContractWarning = configSummary ? engineConfigContractWarning(configSummary) : undefined
  useEffect(() => {
    if (!configReady) return
    let active = true
    void getEngineConfig({ sessionId: workspaceSettings.lastSessionId.trim() || undefined }).then(value => {
      if (active) setConfigState({ key: configRequestKey, summary: value })
    }).catch(cause => {
      if (active) setConfigState({ key: configRequestKey, error: cause instanceof Error ? cause.message : '无法读取配置摘要。' })
    })
    return () => { active = false }
  }, [configReady, workspaceSettings.lastSessionId, configRequestKey])

  const configChanged = mode !== settings.engineMode || (mode === 'remote'
    ? !sameAddress(address, settings.remoteBaseUrl) || secrets.instanceToken !== undefined
    : Number(port) !== settings.preferredPort)
  const onlyStartupChanged = !configChanged && autoStart !== settings.autoStartEngine
  const dirty = configChanged || onlyStartupChanged
  const matchesLive = snapshot.mode === mode && (mode !== 'remote' || sameAddress(address, snapshot.baseUrl))
  const switching = configChanged || (snapshot.phase === 'ready' && !matchesLive)
  const closing = operation === 'stop' || snapshot.phase === 'stopping'
  const savingPreference = operation === 'apply' && onlyStartupChanged && !snapshot.checkingConnection
  const checking = (operation === 'apply' && !savingPreference) || snapshot.checkingConnection === true
  const connecting = checking || operation === 'restart' || snapshot.phase === 'starting' || snapshot.phase === 'installing'
  const busy = connecting || closing || savingPreference || runtimeBusy || !settingsLoaded
  const accountNeeded = !switching && mode === 'remote' && snapshot.mode === 'remote' && accountConnectionIssue(snapshot)
  const disconnect = !dirty && !switching && snapshot.phase === 'ready'
  const isExternal = snapshot.mode === 'remote' || snapshot.adopted
  const currentTarget = snapshot.baseUrl || (snapshot.phase !== 'idle' && snapshot.mode === 'remote' && settings.engineMode === 'remote' ? settings.remoteBaseUrl : '')
  const action = connecting ? 'cancel' : accountNeeded && !dirty ? 'account' : disconnect ? 'stop' : 'apply'
  const chooseVersionFirst = mode === 'embedded' && versionPending && !onlyStartupChanged && action === 'apply'
  const buttonText = savingPreference ? '正在保存…' : closing ? (isExternal ? '正在断开…' : '正在停止…') : action === 'cancel' ? '取消连接'
    : action === 'account' ? snapshot.connectionIssue === 'http-trust-required' ? '确认内网连接' : '前往登录'
    : action === 'stop' ? isExternal ? '断开连接' : '停止引擎'
    : chooseVersionFirst && !advanced ? '选用本机版本…' : onlyStartupChanged ? '应用设置' : switching ? (mode === 'embedded' ? '应用并启动' : '应用并连接')
    : mode === 'remote' ? '连接引擎' : '启动引擎'
  const changeSecrets = (patch: Partial<Omit<SecretDraft, 'address'>>): void => {
    setSecretInput(old => ({ ...(old?.address === address ? old : { address }), ...patch }))
    if (error) connectionEditor.edit({})
  }
  const goToAccount = (): void => {
    // A target change also invalidates any stale account read already in flight.
    void refreshAccount()
    openAppSettings('account')
  }
  const apply = async (): Promise<void> => {
    if (busy) return
    if (chooseVersionFirst) { setAdvanced(true); return }
    const id = connectionEditor.begin('apply')
    if (id === null) return
    try {
      if (onlyStartupChanged) {
        await updateSettings({ autoStartEngine: autoStart })
        if (!connectionEditor.current(id)) return
        connectionEditor.clearDraft()
        connectionEditor.finish(id)
        return
      }
      const parsed = mode === 'embedded' ? Number(port) : settings.preferredPort
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error('端口必须是 1 至 65535 的整数。')
      if (mode === 'remote' && !address.trim()) throw new Error('请输入服务地址，例如 https://aether.example.com。')
      const result = await window.aether.engine.applyConnection({ engineMode: mode, preferredPort: parsed,
        remoteBaseUrl: mode === 'remote' ? address.trim() : settings.remoteBaseUrl,
        autoStartEngine: autoStart,
        ...(secrets.instanceToken !== undefined ? { instanceToken: secrets.instanceToken.trim() } : {}) })
      if (!connectionEditor.current(id)) return
      await refreshSettings()
      if (!connectionEditor.current(id)) return
      if (result.phase === 'error' && !accountConnectionIssue(result)) throw new Error(result.error || '引擎未就绪，请检查连接设置。')
      connectionEditor.clearDraft()
      if (mounted.current) {
        setSecretInput(null); setCredentialRevision(value => value + 1)
      }
      connectionEditor.finish(id)
    } catch (cause) {
      if (!connectionEditor.current(id)) return
      if (mounted.current && mode === 'embedded' && !onlyStartupChanged) setAdvanced(true)
      connectionEditor.finish(id, accountErrorMessage(cause, onlyStartupChanged ? '无法保存启动偏好，请重试。' : '无法应用连接设置，请重试。'))
    }
  }
  const lifecycle = async (kind: 'stop' | 'restart'): Promise<void> => {
    const id = connectionEditor.begin(kind)
    if (id === null) return
    try {
      const next = kind === 'stop' ? await window.aether.engine.stop() : await window.aether.engine.restart()
      if (next.phase === 'error' && !accountConnectionIssue(next)) throw new Error(next.error || '操作未完成，请重试。')
      await refreshSettings()
      connectionEditor.finish(id)
    } catch (cause) { connectionEditor.finish(id, accountErrorMessage(cause)) }
  }
  return <div className="settings-view settings-view--engine">
    <SettingsGroup title="会话显示" ariaLabel="会话显示">
      <SettingsRow label="显示会话用量" description="显示 Token、模型用量与详情；关闭后仅保留超过 30 分钟的运行时间。" ariaLabel="显示会话用量">
        <Toggle
          checked={settings.showConversationUsage}
          label="显示会话用量"
          onChange={(checked) => void updateSettings({ showConversationUsage: checked })}
        />
      </SettingsRow>
      <SettingsRow label="下一步建议" description="回答结束后生成下一步建议。生成建议会额外调用轻任务模型。" ariaLabel="下一步建议">
        <Toggle
          checked={settings.showNextStepRecommendations}
          label="下一步建议"
          onChange={(checked) => void updateSettings({ showNextStepRecommendations: checked })}
        />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup title="当前连接" ariaLabel="当前引擎连接">
      <SettingsContent className="engine-status__content">
        <div className="engine-status__hero" aria-live="polite">
          <span className={`engine-status__dot is-${snapshot.phase}`} aria-hidden="true" />
          <div className="engine-status__hero-copy"><strong>{snapshot.phase === 'ready' ? '已连接' : connectionLabel(snapshot)}</strong>
            <span title={currentTarget || undefined}>{snapshot.phase === 'idle' ? '当前没有活动连接' : `${snapshot.mode === 'embedded' ? '本机引擎' : '其他引擎'}${currentTarget ? ` · ${currentTarget}` : ''}`}</span>
          </div>
        </div>
        {snapshot.phase === 'error' && (snapshot.mode === 'embedded'
          ? snapshot.error && <p className="engine-connection__error" role="alert">{snapshot.error}</p>
          : accountConnectionIssue(snapshot)
            ? <p className="engine-connection__note">{snapshot.connectionIssue === 'http-trust-required' ? '此服务使用 HTTP。请在「个人账号」确认是否信任这个地址。' : '已找到这个服务，需要登录后才能开始工作。'}</p>
            : snapshot.error && <p className="engine-connection__error" role="alert">{snapshot.error}</p>)}
        {connectionDescription(snapshot) && <p className="sg__note" role="status">{connectionDescription(snapshot)}</p>}
        {snapshot.phase === 'ready' && <SettingsRow label="管理后台" description={isExternal ? '使用当前服务的身份打开，权限由服务管理员分配。' : '直接打开这台电脑的管理后台。'}>
          <button className="btn" type="button" data-testid="engine-open-admin" disabled={openingAdmin || busy || dirty || switching} onClick={() => void openAdmin()}>{openingAdmin ? '正在打开…' : '打开管理后台'}</button>
        </SettingsRow>}
        {firstRunAvailable && <SettingsRow label="首次入住" description="服务器刚部署完成，使用当前实例令牌创建并登录首个主账号。">
          <button className="btn btn--primary" type="button" data-testid="engine-first-run" disabled={onboardingBusy || busy || dirty || switching} onClick={() => void bootstrap()}>{onboardingBusy ? '正在入住…' : '一键完成首次入住'}</button>
        </SettingsRow>}
        {firstRunNeedsToken && <SettingsRow label="首次入住" description="服务还没有可用的部署令牌，请先填写实例令牌后再入住。">
          <button className="btn" type="button" disabled={busy || dirty || switching} onClick={() => { setAdvanced(true); setOnboardingError('') }}>去配置实例令牌</button>
        </SettingsRow>}
        {onboardingError && <p className="engine-connection__error" role="alert">{onboardingError}</p>}
        {adminError && <p className="engine-connection__error" role="alert">{adminError}</p>}
        {snapshot.phase === 'ready' && <SettingsDisclosure title="连接详情"><dl className="kv engine-connection__kv">
          <dt>服务地址</dt><dd>{snapshot.baseUrl}</dd><dt>版本</dt><dd>{snapshot.version || '—'}</dd>
          <dt>构建</dt><dd>{snapshot.buildId || '—'}</dd>
          <dt>运行时来源</dt><dd>{runtimeSourceLabel(snapshot)}</dd>
          {snapshot.mode === 'embedded' && <><dt>进程 PID</dt><dd>{snapshot.pid ?? '未提供'}</dd>
            {snapshot.entryPath && <><dt>引擎入口</dt><dd>{snapshot.entryPath}</dd></>}
            {snapshot.dataDir && <><dt>数据库文件</dt><dd>{snapshot.dataDir}</dd></>}
          </>}
        </dl><button type="button" className="btn" disabled={busy || dirty || switching} onClick={() => void lifecycle('restart')}>{isExternal ? '重新连接' : '重启引擎'}</button></SettingsDisclosure>}
        {snapshot.phase === 'error' && snapshot.mode === 'embedded' && (snapshot.buildId || snapshot.attemptedPort) && <SettingsDisclosure title="启动诊断"><dl className="kv engine-connection__kv">
          <dt>首选端口</dt><dd>{snapshot.preferredPort ?? '—'}</dd>
          <dt>尝试端口</dt><dd>{snapshot.attemptedPort ?? '—'}</dd>
          <dt>构建</dt><dd>{snapshot.buildId || '—'}</dd>
          <dt>运行时来源</dt><dd>{runtimeSourceLabel(snapshot)}</dd>
        </dl></SettingsDisclosure>}
      </SettingsContent>
    </SettingsGroup>
    <SettingsGroup title="配置摘要" ariaLabel="引擎配置摘要">
      <SettingsContent className="engine-config__content">
        <div className="engine-config__toolbar">
          <p className="sg__note">由当前引擎返回，不在 Desktop 侧重新推导配置优先级。</p>
          <button type="button" className="btn btn--sm" disabled={configLoading || snapshot.phase !== 'ready'} onClick={() => setConfigRefresh(value => value + 1)}>
            {configLoading ? '正在读取…' : '刷新'}
          </button>
        </div>
        {configError && <p className="engine-connection__error" role="alert">{configError}</p>}
        {configLoading && !configSummary ? <p className="sg__note">正在读取当前 workspace 的配置摘要…</p> : null}
        {configSummary ? <SettingsDisclosure title="查看配置与来源" description="workspace、字段值与 rules / agents / instructions 来源" defaultOpen>
          <div className="engine-config__body">
            {configContractWarning && <p className="sg__note" role="status">配置合同警告：{configContractWarning}</p>}
            <dl className="kv engine-connection__kv">
              <dt>workspace scope</dt><dd>{configSummary.workspace?.scope || '—'}</dd>
              <dt>sessionId</dt><dd>{configSummary.workspace?.sessionId || (configSummary.workspace?.scope === 'session' ? workspaceSettings.lastSessionId : '—')}</dd>
              <dt>workspace root</dt><dd>{configSummary.workspace?.workspaceRoot || configSummary.launchContract?.workspaceRoot || '—'}</dd>
              <dt>binding epoch</dt><dd>{configSummary.workspace?.bindingEpoch || '—'}</dd>
              <dt>绑定状态</dt><dd>{configSummary.workspace?.bound === undefined ? '—' : configSummary.workspace.bound ? '已绑定' : '未绑定'}</dd>
            </dl>
            <ConfigFieldsTable summary={configSummary} />
            <ConfigProvenance summary={configSummary} />
            <ConfigDiagnostics summary={configSummary} />
          </div>
        </SettingsDisclosure> : (!configLoading && !configError ? <p className="sg__note">引擎尚未就绪，暂无配置摘要。</p> : null)}
      </SettingsContent>
    </SettingsGroup>
    <form data-testid="engine-connection-draft" aria-label="连接设置" noValidate onSubmit={event => { event.preventDefault(); if (action === 'apply' && !closing) void apply() }}>
      <SettingsGroup title="连接设置">
        <div role="radiogroup" aria-label="引擎来源" className="engine-connection__choices">
          {([{ value: 'embedded', label: '本机引擎（推荐）', hint: '由 Aether 在这台电脑上启动。' },
            { value: 'remote', label: '连接其他引擎', hint: '使用已有的服务地址，也可以是 localhost。' }] as const).map(option =>
            <label className="engine-connection__option" key={option.value}>
              <input type="radio" name="engine-source" aria-label={option.label} checked={mode === option.value} disabled={busy}
                onChange={() => { setSecretInput(null); connectionEditor.edit({ mode: option.value }) }} />
              <span><strong>{option.label}</strong><small>{option.hint}</small></span>
            </label>)}
        </div>
        {mode === 'remote' && <>
          <SettingsRow label="服务地址"><input className="field__input sg__input sg__input--wide" aria-label="服务地址" placeholder="https://aether.example.com"
            inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false} value={address} disabled={busy}
            onChange={event => { setSecretInput(null); connectionEditor.edit({ address: event.target.value }) }} /></SettingsRow>
        </>}
        <details className="sg__disclosure engine-connection__advanced" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
          <summary className="sg__disclosure-summary"><span className="sg__disclosure-title">高级设置</span><span className="sg__disclosure-chevron" aria-hidden="true" /></summary>
          {(advanced || runtimeBusy || versionPending) && <div className="engine-connection__advanced-body">
            <SettingsRow label="启动应用时自动连接"><Toggle checked={autoStart} disabled={busy} onChange={value => connectionEditor.edit({ autoStart: value })} label="启动应用时自动连接引擎" /></SettingsRow>
            {mode === 'embedded' ? <>
              <SettingsRow label="首选端口" description="端口已被占用时，自动选择可用端口。"><input className="field__input sg__input sg__input--port" type="number" aria-label="首选端口" value={port} min={1} max={65535} disabled={busy} onChange={event => connectionEditor.edit({ port: event.target.value })} /></SettingsRow>
              <EngineLocalRuntimeSettings snapshot={snapshot} embeddedApplied={settings.engineMode === 'embedded'} locked={connecting || closing || savingPreference || !settingsLoaded} configChanged={configChanged} busy={runtimeBusy} setBusy={setRuntimeBusy} onPendingChange={setVersionPending} />
            </> : <EngineCredentialFields address={address} secrets={secrets} onChange={changeSecrets} disabled={busy} revision={credentialRevision} />}
          </div>}
        </details>
      </SettingsGroup>
      <div className="engine-connection__actions engine-status__actions">
        {error && <p className="engine-connection__error" role="alert">{error}</p>}
        {checking && <span role="status" className="engine-connection__progress"><Spinner size={12} />正在检查连接…</span>}
        {chooseVersionFirst && advanced && <span className="engine-connection__hint" id="engine-version-choice">请先选用上方的本机版本。</span>}
        {disconnect && isExternal && !connecting && !closing && <span className="engine-connection__hint">断开只影响当前应用，服务仍会运行。</span>}
        <button data-testid="engine-connection-primary" type={action === 'apply' ? 'submit' : 'button'}
          className={`btn${action === 'account' || action === 'apply' ? ' btn--primary' : ''}`}
          aria-describedby={chooseVersionFirst && advanced ? 'engine-version-choice' : undefined}
          disabled={closing || savingPreference || runtimeBusy || !settingsLoaded || (chooseVersionFirst && advanced)}
          onClick={action === 'apply' ? undefined : () => { if (action === 'account') goToAccount(); else void lifecycle('stop') }}>{buttonText}</button>
      </div>
    </form>
  </div>
}

function ConfigFieldsTable({ summary }: { summary: EngineConfigSummary }): JSX.Element {
  const fields = collectEngineConfigFields(summary)
  if (fields.length === 0) return <p className="sg__note">引擎未返回可展示的配置字段。</p>
  return <div className="engine-config__table-wrap"><table className="engine-config__table"><thead><tr><th>字段</th><th>value</th><th>source</th><th>locked</th><th>lockedBy</th><th>phase</th><th>mergePolicy</th><th>requirement</th></tr></thead><tbody>
    {fields.map(([name, field]) => <tr key={name}><th scope="row">{name}</th><td>{engineConfigValueLabel(field.value)}</td><td>{field.source || '—'}</td><td>{field.locked === undefined ? '—' : field.locked ? '是' : '否'}</td><td>{field.lockedBy || '—'}</td><td>{field.phase || '—'}</td><td>{field.mergePolicy || '—'}</td><td>{field.requirementKind || '—'}</td></tr>)}
  </tbody></table></div>
}

function formatConfigSourceLabel(source: { file?: string; directory?: string; warning?: string; truncated?: boolean; [key: string]: unknown }): string {
  const base = source.file || source.directory || '未命名来源'
  const notes: string[] = []
  if (typeof source.ruleCount === 'number') notes.push(`${source.ruleCount} 条规则`)
  if (source.ignored === true) notes.push('已忽略')
  if (source.truncated === true) notes.push('已截断')
  if (source.warning) notes.push(`告警：${source.warning}`)
  return notes.length ? `${base}（${notes.join('，')}）` : base
}

function ConfigProvenance({ summary }: { summary: EngineConfigSummary }): JSX.Element {
  const groups = [
    ['rules', summary.policy?.sources],
    ['agents', summary.agents?.sources],
    ['instructions', summary.instructions?.sources]
  ] as const
  return <div className="engine-config__provenance">{groups.map(([label, sources]) => <div key={label}><strong>{label}</strong><span>{engineConfigSourceFiles(sources).map(formatConfigSourceLabel).join('、') || '无来源摘要'}</span></div>)}</div>
}

function ConfigDiagnostics({ summary }: { summary: EngineConfigSummary }): JSX.Element | null {
  const envDiagnostics = Array.isArray(summary.effective?.environment?.diagnostics)
    ? summary.effective.environment.diagnostics
    : []
  const sourceWarnings: EngineConfigDiagnostic[] = (
    [
      ['rules', summary.policy?.sources],
      ['agents', summary.agents?.sources],
      ['instructions', summary.instructions?.sources]
    ] as const
  ).flatMap(([scope, sources]) =>
    engineConfigSourceFiles(sources)
      .filter((source) => Boolean(source.warning || source.truncated))
      .map((source) => ({
        file: source.file || source.directory,
        scope,
        kind: source.warning ? 'source-warning' : 'source-truncated',
        message: source.warning
          ? `${scope}: ${source.file || source.directory || '未命名来源'} — ${source.warning}`
          : `${scope}: ${source.file || source.directory || '未命名来源'} 已按上限截断`
      }))
  )
  const diagnostics = [...envDiagnostics, ...sourceWarnings]
  if (diagnostics.length === 0) return null
  return <div className="engine-config__diagnostics" role="status">
    <strong>配置诊断</strong>
    <ul>{diagnostics.map((diagnostic: EngineConfigDiagnostic, index) => <li key={`${diagnostic.file || 'config'}:${diagnostic.key || index}`}>
      {diagnostic.message || `${diagnostic.kind || 'diagnostic'}: ${diagnostic.key || 'unknown'}`}
    </li>)}</ul>
  </div>
}
