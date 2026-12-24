import { useEffect, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import {
  EngineConfigFileError,
  collectEngineConfigFields,
  engineConfigContractWarning,
  engineConfigSourceFiles,
  engineConfigValueLabel,
  getEngineConfig,
  getEngineConfigFile,
  saveEngineConfigFile,
  type AetherConfigValidationIssue,
  type EditableAetherConfigScope,
  type EngineConfigDiagnostic,
  type EngineConfigFileResponse,
  type EngineConfigSummary
} from '@renderer/core/engine/config'
import { sameRemoteService } from '@shared/remote-service-url'
import { accountConnectionIssue, connectionDescription, connectionLabel, installProgressSummary, runtimeSourceLabel } from '@renderer/core/engine/connection-status'
import { JsonCodeEditor } from '@renderer/ui/JsonCodeEditor'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Spinner } from '@renderer/ui/ui-primitives'
import { accountErrorMessage } from '../account/account-errors'
import { publishAccountState, refreshAccount, requestAccountOnboarding, useAccount } from '../account/account-store'
import { openAppSettings } from './app-settings-navigation'
import { EngineCredentialFields, type SecretDraft } from './EngineCredentialFields'
import { EngineLocalRuntimeSettings } from './EngineLocalRuntimeSettings'
import { connectionEditor, useConnectionEditor } from './engine-connection-editor'
import { Segmented, SettingsContent, SettingsDisclosure, SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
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
  const configErrorNotice = useDismissedValue(configError, configRequestKey)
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
  const installProgress = installProgressSummary(snapshot)
  const chooseVersionFirst = mode === 'embedded' && versionPending && !onlyStartupChanged && action === 'apply'
  const buttonText = savingPreference ? '正在保存…' : closing ? (isExternal ? '正在断开…' : '正在停止…') : action === 'cancel' ? (snapshot.phase === 'installing' ? '取消初始化' : '取消连接')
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
      <SettingsRow label="Work 任务模式" description="开启后，Work 会话将按目标卡片收拢工具调用、子代理调度、协作消息与文件变更；关闭后恢复为传统的线性过程流展示。" ariaLabel="Work 任务模式">
        <Toggle
          checked={settings.taskModeWork}
          label="Work 任务模式"
          onChange={(checked) => void updateSettings({ taskModeWork: checked })}
        />
      </SettingsRow>
      <SettingsRow label="Code 任务模式" description="开启后，Code 会话也将过程记录按目标卡片收拢展示；关闭后保留目标计划清单，同时下方继续以传统线性方式展开过程记录。" ariaLabel="Code 任务模式">
        <Toggle
          checked={settings.taskModeCode}
          label="Code 任务模式"
          onChange={(checked) => void updateSettings({ taskModeCode: checked })}
        />
      </SettingsRow>
      <SettingsRow
        label="发送快捷键"
        description="选择输入框发送消息的按键方式。任务运行中按 Ctrl+Shift+Enter（macOS 为 ⌘+Shift+Enter）可单次反转排队与立即补充。"
        ariaLabel="发送快捷键"
      >
        <div className="segmented" role="radiogroup" aria-label="发送快捷键">
          <button
            type="button"
            role="radio"
            aria-checked={settings.sendKeyMode !== 'mod-enter'}
            className={`segmented__item${settings.sendKeyMode !== 'mod-enter' ? ' is-active' : ''}`}
            onClick={() => void updateSettings({ sendKeyMode: 'enter' })}
          >
            Enter 发送
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={settings.sendKeyMode === 'mod-enter'}
            className={`segmented__item${settings.sendKeyMode === 'mod-enter' ? ' is-active' : ''}`}
            onClick={() => void updateSettings({ sendKeyMode: 'mod-enter' })}
          >
            Ctrl+Enter 发送
          </button>
        </div>
      </SettingsRow>
      <SettingsRow
        label="自动归档不活跃会话"
        description="启动或切换引擎时自动归档超过指定天数未活跃的会话。已置顶、运行中、有未读提醒、有草稿或正在查看的会话不会被自动归档，归档后可一键撤销。"
        ariaLabel="自动归档不活跃会话"
      >
        <div className="segmented" role="radiogroup" aria-label="自动归档不活跃会话">
          {([
            [0, '关闭'],
            [7, '7 天'],
            [14, '14 天'],
            [30, '30 天'],
            [90, '90 天']
          ] as const).map(([days, label]) => (
            <button
              key={days}
              type="button"
              role="radio"
              aria-checked={(settings.autoArchiveInactiveDays ?? 0) === days}
              className={`segmented__item${(settings.autoArchiveInactiveDays ?? 0) === days ? ' is-active' : ''}`}
              onClick={() => void updateSettings({ autoArchiveInactiveDays: days })}
            >
              {label}
            </button>
          ))}
        </div>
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
        {installProgress && <div className="engine-status__install" role="status" aria-live="polite" data-testid="engine-install-progress">
          <div className="engine-status__install-head">
            <span className="engine-status__install-message"><Spinner size={12} />{installProgress.message}</span>
            {installProgress.percent !== null ? <span className="engine-status__install-percent">{installProgress.percent}%</span> : null}
          </div>
          <div
            className="engine-status__install-track"
            role="progressbar"
            aria-label="引擎初始化进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={installProgress.percent ?? undefined}
          >
            <div
              className={`engine-status__install-fill${installProgress.percent === null ? ' is-indeterminate' : ''}`}
              style={installProgress.percent !== null ? { width: `${installProgress.percent}%` } : undefined}
            />
          </div>
          <p className="engine-status__install-hint">首次启动正在本地解压内置引擎，仅需执行一次，完成后将自动启动。</p>
        </div>}
        {snapshot.phase === 'error' && (snapshot.mode === 'embedded'
          ? snapshot.error && <p className="engine-connection__error" role="alert"><ErrorText message={snapshot.error} fallback="本地引擎连接失败，请重试。" /></p>
          : accountConnectionIssue(snapshot)
            ? <p className="engine-connection__note">{snapshot.connectionIssue === 'http-trust-required' ? '此服务使用 HTTP。请在「个人账号」确认是否信任这个地址。' : '已找到这个服务，需要登录后才能开始工作。'}</p>
            : snapshot.error && <p className="engine-connection__error" role="alert"><ErrorText message={snapshot.error} fallback="无法连接远程服务，请检查服务地址。" /></p>)}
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
        {onboardingError && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => setOnboardingError('')}>{onboardingError}</InlineNotice>}
        {adminError && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => setAdminErrorState({ target: engineTargetKey, message: '' })}>{adminError}</InlineNotice>}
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
        {configErrorNotice.visible && <InlineNotice className="engine-connection__error" tone="error" onDismiss={configErrorNotice.dismiss}>{configErrorNotice.value}</InlineNotice>}
        {configLoading && !configSummary ? <p className="sg__note">正在读取当前 workspace 的配置摘要…</p> : null}
        {configSummary ? <SettingsDisclosure title="查看配置与来源" description="workspace、字段值与 rules / agents / instructions 来源">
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
    <AetherConfigFileEditor
      ready={configReady}
      engineTargetKey={engineTargetKey}
      sessionId={workspaceSettings.lastSessionId.trim() || undefined}
      isExternal={isExternal}
      restartDisabled={busy || dirty || switching}
      onSaved={() => setConfigRefresh(value => value + 1)}
      onRestart={() => void lifecycle('restart')}
    />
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
        {error && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => connectionEditor.clearError()}>{error}</InlineNotice>}
        {checking && <span role="status" className="engine-connection__progress"><Spinner size={12} />正在检查连接…</span>}
        {chooseVersionFirst && advanced && <span className="engine-connection__hint" id="engine-version-choice">请先选用上方的本机版本。</span>}
        {disconnect && isExternal && !connecting && !closing && <span className="engine-connection__hint">断开只影响当前应用，服务仍会运行。</span>}
        {disconnect && !connecting && !closing && <button data-testid="engine-connection-restart" type="button" className="btn"
          disabled={busy} onClick={() => void lifecycle('restart')}>{isExternal ? '重新连接' : '重启引擎'}</button>}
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

interface AetherConfigFileEditorProps {
  ready: boolean
  engineTargetKey: string
  sessionId?: string
  isExternal: boolean
  restartDisabled: boolean
  onSaved: () => void
  onRestart: () => void
}

function formatConfigJson(config: Record<string, unknown>): string {
  return JSON.stringify(config, null, 2)
}

function AetherConfigFileEditor({
  ready,
  engineTargetKey,
  sessionId,
  isExternal,
  restartDisabled,
  onSaved,
  onRestart
}: AetherConfigFileEditorProps): JSX.Element {
  const [scope, setScope] = useState<EditableAetherConfigScope>('user')
  const [reloadVersion, setReloadVersion] = useState(0)
  const [loadState, setLoadState] = useState<{
    key: string
    file?: EngineConfigFileResponse
    error?: string
  }>()
  const [draft, setDraft] = useState('{}')
  const [baseline, setBaseline] = useState('{}')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveIssues, setSaveIssues] = useState<AetherConfigValidationIssue[]>([])
  const [saveSuccess, setSaveSuccess] = useState<{
    message: string
    requiresRestart: boolean
    restartKeys: string[]
  } | null>(null)

  const requestKey = `${engineTargetKey}:${sessionId ?? ''}:${scope}:${reloadVersion}`
  const loading = ready && loadState?.key !== requestKey
  const fileInfo = ready && loadState?.key === requestKey ? loadState.file : undefined
  const loadError = ready && loadState?.key === requestKey ? loadState.error ?? '' : ''
  const loadErrorNotice = useDismissedValue(loadError, requestKey)

  useEffect(() => {
    if (!ready) return
    let active = true
    setSaveError(null)
    setSaveIssues([])
    setSaveSuccess(null)
    void getEngineConfigFile(scope, { sessionId })
      .then((file) => {
        if (!active) return
        const formatted = formatConfigJson(file.config)
        setLoadState({ key: requestKey, file })
        setDraft(formatted)
        setBaseline(formatted)
      })
      .catch((cause) => {
        if (!active) return
        setLoadState({
          key: requestKey,
          error: cause instanceof Error ? cause.message : '无法读取 aether.json 配置文件。'
        })
      })
    return () => {
      active = false
    }
  }, [ready, scope, sessionId, requestKey])

  const dirty = draft !== baseline
  const readOnly = !ready || loading || !fileInfo || !fileInfo.canEdit

  const formatDraft = (): void => {
    setSaveError(null)
    setSaveIssues([])
    try {
      const trimmed = draft.trim()
      const parsed = trimmed ? JSON.parse(trimmed) : {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSaveError('aether.json 顶层必须是 JSON 对象（以 { } 包裹）。')
        return
      }
      setDraft(JSON.stringify(parsed, null, 2))
    } catch {
      setSaveError('JSON 语法无效，请检查括号、引号和逗号后再格式化。')
    }
  }

  const handleSave = async (): Promise<void> => {
    if (saving || readOnly) return
    setSaveError(null)
    setSaveIssues([])
    setSaveSuccess(null)
    try {
      const trimmed = draft.trim()
      const parsed = trimmed ? JSON.parse(trimmed) : {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSaveError('aether.json 顶层必须是 JSON 对象（以 { } 包裹）。')
        return
      }
    } catch {
      setSaveError('JSON 语法无效，请修正后再保存。')
      return
    }
    setSaving(true)
    try {
      const result = await saveEngineConfigFile({ scope, sessionId, rawText: draft })
      const formatted = formatConfigJson(result.config)
      setDraft(formatted)
      setBaseline(formatted)
      setLoadState((previous) =>
        previous?.key === requestKey && previous.file
          ? {
              ...previous,
              file: {
                ...previous.file,
                exists: result.exists,
                effective: result.effective,
                projectConfigMode: result.projectConfigMode,
                config: result.config,
                parseError: result.parseError,
                redactedEnvKeys: result.redactedEnvKeys,
                diagnostics: result.diagnostics
              }
            }
          : previous
      )
      setSaveSuccess({
        message: result.changed ? 'aether.json 已保存。' : '配置内容无变化，已保持原文件。',
        requiresRestart: result.requiresRestart,
        restartKeys: result.restartKeys
      })
      onSaved()
    } catch (cause) {
      if (cause instanceof EngineConfigFileError) {
        setSaveError(cause.message)
        setSaveIssues(cause.issues)
      } else {
        setSaveError(cause instanceof Error ? cause.message : '保存 aether.json 失败。')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup
      title={null}
      ariaLabel="配置文件（aether.json）"
      footer="管理员托管策略（settings.json）保持只读。模型的上下文、输出上限、默认温度与能力参数请在「模型」设置中逐个配置。"
    >
      <SettingsDisclosure title="配置文件（aether.json）">
      <SettingsContent className="engine-config__content">
        <div className="engine-config-editor__header">
          <div role="group" aria-label="配置文件作用域">
            <Segmented<EditableAetherConfigScope>
              disabled={!ready || saving}
              value={scope}
              options={[
                { value: 'user', label: '用户级（全局）' },
                { value: 'project', label: '项目级（工作区）' }
              ]}
              onChange={(nextScope) => setScope(nextScope)}
            />
          </div>
          <div className="engine-config-editor__header-actions">
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => openAppSettings('models')}
            >
              前往模型配置
            </button>
            <button
              type="button"
              className="btn btn--sm"
              disabled={!ready || loading || saving}
              onClick={() => setReloadVersion((value) => value + 1)}
            >
              {loading ? '读取中…' : '重新读取'}
            </button>
          </div>
        </div>

        {!ready ? (
          <p className="sg__note">引擎尚未就绪，暂无法编辑 aether.json。</p>
        ) : loadError ? (
          loadErrorNotice.visible ? (
            <InlineNotice
              className="engine-connection__error"
              tone="error"
              onDismiss={loadErrorNotice.dismiss}
            >
              {loadErrorNotice.value}
            </InlineNotice>
          ) : null
        ) : fileInfo ? (
          <div className="engine-config-editor__body">
            <div className="engine-config-editor__meta">
              <code className="engine-config-editor__path" title={fileInfo.file}>{fileInfo.file}</code>
              <span className="engine-config-editor__badge">
                {fileInfo.exists ? '已存在' : '尚未创建，保存后自动生成'}
              </span>
            </div>

            {scope === 'project' && !fileInfo.effective ? (
              <div className="notice" role="status">
                当前项目配置模式为「{fileInfo.projectConfigMode}」，项目级 aether.json 保存后不会自动生效。
              </div>
            ) : null}

            {!fileInfo.canEdit ? (
              <div className="notice" role="status">
                当前账户权限为只读，无法保存 aether.json 修改。
              </div>
            ) : null}

            {fileInfo.parseError ? (
              <div className="notice notice--error" role="alert">
                <ErrorText message={fileInfo.parseError} fallback="原文件解析失败，请检查配置格式。" />
              </div>
            ) : null}

            {fileInfo.redactedEnvKeys.length > 0 ? (
              <div className="notice" role="status">
                已隐藏不允许写入配置文件的环境变量键：{fileInfo.redactedEnvKeys.join('、')}。保存后这些键不会被保留。
              </div>
            ) : null}

            <JsonCodeEditor
              className="engine-config-editor__editor"
              ariaLabel="aether.json 编辑器"
              testId="aether-config-editor"
              disabled={readOnly || saving}
              value={draft}
              onChange={(nextValue) => {
                setDraft(nextValue)
                if (saveError) setSaveError(null)
                if (saveIssues.length) setSaveIssues([])
                if (saveSuccess) setSaveSuccess(null)
              }}
            />

            <div className="engine-config-editor__actions">
              <button
                type="button"
                className="btn btn--sm"
                disabled={readOnly || saving}
                onClick={formatDraft}
              >
                格式化 JSON
              </button>
              <button
                type="button"
                className="btn btn--sm"
                disabled={readOnly || saving || !dirty}
                onClick={() => {
                  setDraft(baseline)
                  setSaveError(null)
                  setSaveIssues([])
                }}
              >
                还原修改
              </button>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                data-testid="aether-config-save"
                disabled={readOnly || saving || (!dirty && fileInfo.exists && !fileInfo.parseError)}
                onClick={() => void handleSave()}
              >
                {saving ? '保存中…' : '保存配置'}
              </button>
            </div>

            {saveError ? (
              <InlineNotice
                className="notice notice--error"
                tone="error"
                onDismiss={() => {
                  setSaveError(null)
                  setSaveIssues([])
                }}
              >
                <div><ErrorText message={saveError} fallback="无法保存引擎配置。" /></div>
                {saveIssues.length > 0 ? (
                  <ul className="engine-config-editor__issues">
                    {saveIssues.map((issue, index) => (
                      <li key={`${issue.path}:${issue.code}:${index}`}>
                        {issue.path ? <code>{issue.path}</code> : null}
                        {issue.path ? '：' : ''}
                        <ErrorText message={issue.message} fallback="此配置项未通过校验。" />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </InlineNotice>
            ) : null}

            {saveSuccess ? (
              <InlineNotice
                className="notice notice--ok engine-config-editor__saved"
                tone="success"
                onDismiss={() => setSaveSuccess(null)}
                actions={
                  saveSuccess.requiresRestart ? (
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={restartDisabled}
                      onClick={onRestart}
                    >
                      {isExternal ? '重新连接' : '重启引擎'}
                    </button>
                  ) : undefined
                }
              >
                <span>
                  {saveSuccess.message}
                  {saveSuccess.requiresRestart
                    ? saveSuccess.restartKeys.length > 0
                      ? ` 涉及启动期字段（${saveSuccess.restartKeys.join('、')}），需重启引擎生效。`
                      : ' 重启引擎后可确保全部配置生效。'
                    : ''}
                </span>
              </InlineNotice>
            ) : null}

            <SettingsDisclosure
              title="允许配置的字段说明"
              description={scope === 'project' ? '项目级允许的顶层与 agent 字段（不含 env 与 agents）' : '用户级允许的顶层、agent、agents 与安全 env 字段'}
            >
              <dl className="kv engine-connection__kv engine-config-editor__schema">
                <dt>顶层字段</dt>
                <dd>{fileInfo.allowedKeys.join(', ') || '—'}</dd>
                <dt>agent 字段</dt>
                <dd>{fileInfo.allowedAgentKeys.join(', ') || '—'}</dd>
                {scope === 'user' ? (
                  <>
                    <dt>agents 字段</dt>
                    <dd>{fileInfo.allowedAgentsKeys.join(', ') || '—'}</dd>
                    <dt>允许的 env 键</dt>
                    <dd>{fileInfo.allowedEnvKeys.join(', ') || '—'}</dd>
                  </>
                ) : null}
              </dl>
            </SettingsDisclosure>
          </div>
        ) : (
          <p className="sg__note">正在读取配置文件…</p>
        )}
      </SettingsContent>
      </SettingsDisclosure>
    </SettingsGroup>
  )
}
