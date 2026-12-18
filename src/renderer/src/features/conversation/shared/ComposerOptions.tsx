import { useEffect, useMemo, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { useModels } from '@renderer/core/engine/model-store'
import { changeSecurityMode, useSecurityMode } from '@renderer/core/engine/security-store'
import { MODE_DESCRIPTORS, type SecurityMode } from '@renderer/core/engine/security'
import { changeSessionMemoryEnabled, useMemoryScope } from '@renderer/core/engine/memory-store'
import { Icon, type IconName } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { Select } from '@renderer/ui/Select'
import { Toggle } from '@renderer/features/settings/SettingsGroup'
import {
  DEFAULT_REASONING_EFFORT_TIERS,
  formatReasoningEffortLabel,
  isDisableReasoningEffort,
  normalizeReasoningEffort,
} from '@shared/reasoning-effort'
import { normalizeSessionThinkingMode, type SessionThinkingMode } from './session-thinking-store'
import { useSessionThinkingVisible } from './session-display-store'
import type { ComposerThinkingMode } from './session-request-config'
import { ComposerCodegraphRow } from './ComposerCodegraphRow'
import './composer-options.css'

const EFFORT_SUMMARY: Record<string, string> = {
  minimal: '极简推理强度，响应最快',
  low: '较低推理强度，速度快、消耗少',
  medium: '平衡推理深度与响应速度',
  high: '深度推理，适合复杂任务',
  xhigh: '超高推理强度，适合极复杂问题',
  max: '最高推理强度，耗时与消耗最高',
}

interface ThinkingMenuItem {
  value: string
  label: string
  triggerLabel: string
  summary: string
}

function buildThinkingMenuItems(
  supportedEfforts: readonly string[] | undefined,
  modelDefaultEffort: string | undefined,
  currentMode: ComposerThinkingMode,
): ThinkingMenuItem[] {
  const defaultNormalized = normalizeReasoningEffort(modelDefaultEffort)
  const defaultDisabled = defaultNormalized !== undefined && isDisableReasoningEffort(defaultNormalized)
  const autoTrigger = defaultNormalized
    ? (defaultDisabled ? '自动 · 关闭' : `自动 · ${formatReasoningEffortLabel(defaultNormalized)}`)
    : '自动'
  const autoSummary = defaultNormalized
    ? (defaultDisabled
        ? '默认，遵循模型配置（关闭思考）'
        : `默认，遵循模型配置（${formatReasoningEffortLabel(defaultNormalized)} · ${defaultNormalized}）`)
    : '默认，遵循模型默认思考配置'

  const items: ThinkingMenuItem[] = [
    { value: 'auto', label: '自动', triggerLabel: autoTrigger, summary: autoSummary },
    { value: 'off', label: '关闭', triggerLabel: '关闭', summary: '请求关闭模型推理，下一次发送生效' },
  ]

  const tierList: string[] = []
  const seen = new Set<string>(['auto', 'off'])
  const pushTier = (tier: string | undefined): void => {
    const normalized = normalizeReasoningEffort(tier)
    if (!normalized || isDisableReasoningEffort(normalized) || seen.has(normalized)) return
    seen.add(normalized)
    tierList.push(normalized)
  }

  const baseTiers = supportedEfforts && supportedEfforts.length > 0
    ? supportedEfforts
    : DEFAULT_REASONING_EFFORT_TIERS
  for (const tier of baseTiers) pushTier(tier)
  if (!defaultDisabled) pushTier(defaultNormalized)

  const currentEffort = currentMode !== 'auto' && currentMode !== 'off' && currentMode !== 'on'
    ? normalizeReasoningEffort(currentMode)
    : undefined
  const isExtraCurrent = Boolean(currentEffort && !seen.has(currentEffort))
  if (currentEffort) pushTier(currentEffort)

  for (const tier of tierList) {
    const lower = tier.toLowerCase()
    const friendly = formatReasoningEffortLabel(tier)
    const label = friendly === tier ? tier : `${friendly} (${tier})`
    const summary = EFFORT_SUMMARY[lower]
      ?? (isExtraCurrent && tier === currentEffort ? '当前自定义档位，将原样传给模型接口' : '模型或配置声明的扩展推理档位')
    items.push({ value: tier, label, triggerLabel: friendly, summary })
  }

  return items
}

const SECURITY_MENU: Record<SecurityMode, { icon: IconName; description: string }> = {
  safe: { icon: 'shield', description: '仅工作区内；拦截高危，询问未知命令。' },
  standard: { icon: 'terminal', description: '风险命令需确认；可读写工作区外文件。' },
  'full-access': { icon: 'lock-open', description: '操作免确认，提问仍需回答；可访问工作区外文件。' }
}

/** 菜单里的一个选项行：名称 + 说明 + 选中勾 */
function MenuOption({
  value,
  current,
  label,
  summary,
  icon,
  disabled = false,
  onSelect
}: {
  value: string
  current: string
  label: string
  summary: string
  icon?: IconName
  disabled?: boolean
  onSelect: (value: string) => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={value === current ? 'true' : undefined}
      className={`composer-options__dd-item${value === current ? ' is-active' : ''}`}
      disabled={disabled}
      onClick={() => onSelect(value)}
    >
      {icon ? <Icon name={icon} size={16} className="composer-options__dd-icon" /> : null}
      <span className="composer-options__dd-text">
        <span className="composer-options__dd-label">{label}</span>
        <span className="composer-options__dd-hint">{summary}</span>
      </span>
      <span className="composer-options__dd-check" aria-hidden="true">{value === current ? <Icon name="check" size={16} /> : null}</span>
    </button>
  )
}

/** Keep session preferences together; model selection stays in the composer.
 * Nested choices share the overlay stack so Escape dismisses only the active layer. */
export function ComposerOptions({ sessionId, modelId, thinkingMode, onThinkingChange, workspacePath }: { sessionId: string; modelId: string; thinkingMode: ComposerThinkingMode; onThinkingChange: (mode: SessionThinkingMode) => void; workspacePath?: string }): JSX.Element {
  const { ready } = useApp()
  const { models } = useModels()
  const [thinkingVisible, setThinkingVisible] = useSessionThinkingVisible(sessionId)
  const [openMenu, setOpenMenu] = useState<'memory' | 'thinking' | 'security' | null>(null)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [customEffortDraft, setCustomEffortDraft] = useState('')
  const [customEffortError, setCustomEffortError] = useState('')
  const { mode: storedMode, loaded, loading, error, refresh } = useSecurityMode(sessionId)
  const {
    sessionOverride: memoryOverride,
    sessionEnabled,
    sessionDefaultEnabled,
    enabled: memoryEnabled,
    loaded: memoryLoaded,
    loading: memoryLoading,
    error: memoryError,
    refresh: refreshMemory
  } = useMemoryScope(sessionId)
  const mode = ready ? storedMode : null

  // 引擎重启会把安全模式 store 清空：会话就绪后补拉一次（Popover 内部管理开关状态，
  // 这里拿不到 open，改为就绪即拉，代价很小）
  useEffect(() => {
    if (ready && sessionId && !loaded && !loading && !error) void refresh(sessionId)
  }, [ready, sessionId, loaded, loading, error, refresh])

  // Memory scope is persisted by the engine (tenant + session), so refresh it
  // after a connection/session switch instead of copying it to localStorage.
  useEffect(() => {
    if (ready && sessionId && !memoryLoaded && !memoryLoading && !memoryError) void refreshMemory(sessionId)
  }, [ready, sessionId, memoryLoaded, memoryLoading, memoryError, refreshMemory])

  const currentModel = models.find((m) => m.id === modelId || m.modelId === modelId)
  const supportsThinking = Boolean(currentModel?.capabilities?.thinking ?? currentModel?.resolvedCapabilities?.thinking)
  const modelDefaultEffort = currentModel?.capabilities?.defaultReasoningEffort ?? currentModel?.resolvedCapabilities?.defaultReasoningEffort
  const modelSupportedEfforts = currentModel?.capabilities?.supportedReasoningEfforts ?? currentModel?.resolvedCapabilities?.supportedReasoningEfforts
  const thinkingOptions = useMemo(
    () => buildThinkingMenuItems(modelSupportedEfforts, modelDefaultEffort, thinkingMode),
    [modelSupportedEfforts, modelDefaultEffort, thinkingMode]
  )
  const thinkDescriptor =
    thinkingOptions.find((item) => item.value === thinkingMode) ??
    (thinkingMode === 'on'
      ? { value: 'on', label: '开启', triggerLabel: '开启', summary: '本会话已明确请求开启推理' }
      : thinkingOptions[0])
  const secDescriptor = MODE_DESCRIPTORS.find((item) => item.value === mode)
  const thinkSummary =
    thinkingMode === 'off'
      ? '下一次发送请求关闭推理；当前运行沿用原设置'
      : supportsThinking
        ? thinkDescriptor.summary
        : '当前模型未声明支持推理；手动指定档位可能被模型接口忽略或拒绝'
  const secSummary = loading
    ? '正在读取安全模式…'
    : error ?? (mode ? SECURITY_MENU[mode].description : '尚未确认引擎当前权限')
  const memoryChoice = !memoryLoaded ? '' : memoryOverride === null ? 'default' : memoryOverride ? 'on' : 'off'
  const memoryLabel = !ready ? '引擎未连接' : memoryLoading ? '同步中…' : memoryEnabled === false ? '服务端已关闭'
    : !memoryLoaded ? '尚未确认' : memoryOverride === null ? `跟随默认 · ${sessionEnabled ? '开启' : '关闭'}`
      : `本会话${sessionEnabled ? '开启' : '关闭'}`
  const memoryOptions = [
    { value: 'on', label: '本会话开启', summary: '仅本会话开启，覆盖默认设置。' },
    { value: 'off', label: '本会话关闭', summary: '仅本会话关闭，保留聊天历史。' },
    { value: 'default', label: '恢复默认', summary: `跟随默认${sessionDefaultEnabled ? '开启' : '关闭'}，可在设置中修改。` }
  ]
  const memorySummary = memoryLoading
    ? '正在同步本会话记忆设置…'
    : memoryError
      ? memoryEnabled === false ? '服务端已关闭长期记忆。聊天历史会继续保留。' : '记忆设置未能同步，请重新读取后再试。'
      : memoryEnabled === false
        ? '服务端已关闭长期记忆。聊天历史会继续保留。'
        : !memoryLoaded ? '尚未确认本会话的记忆设置。'
          : memoryOverride === null ? '使用设置中的默认值。聊天历史会继续保留。'
            : '仅本会话生效，可随时恢复默认。聊天历史会继续保留。'

  const pickThinking = (next: string): void => {
    if (!ready) return
    const normalized = normalizeSessionThinkingMode(next)
    if (normalized) onThinkingChange(normalized)
  }

  const applyCustomEffort = (): void => {
    if (!ready) return
    const trimmed = customEffortDraft.trim()
    if (!trimmed) {
      setCustomEffortError('请输入档位名，如 xhigh、minimal')
      return
    }
    const normalized = normalizeSessionThinkingMode(trimmed)
    if (!normalized) {
      setCustomEffortError('须为 1–64 位字母、数字或 . _ : -')
      return
    }
    setCustomEffortDraft('')
    setCustomEffortError('')
    onThinkingChange(normalized)
    setOpenMenu(null)
  }

  const pickSecurity = (next: string): void => {
    if (next === mode || loading || !ready || !sessionId) return
    if (!MODE_DESCRIPTORS.some(item => item.value === next)) return
    void changeSecurityMode(sessionId, next as SecurityMode).catch(() => undefined)
  }

  const pickMemory = (next: string): void => {
    if (next === memoryChoice || memoryLoading || !memoryLoaded || !ready || !sessionId) return
    if (next !== 'on' && next !== 'off' && next !== 'default') return
    if (next === 'on' && memoryEnabled === false) return
    void changeSessionMemoryEnabled(sessionId, next === 'default' ? null : next === 'on').catch(() => undefined)
  }

  return (
    <>
    <Select
      className={`composer-access-picker${mode === 'full-access' ? ' is-full-access' : ''}`}
      panelClassName="composer-access-menu"
      ariaLabel={`切换本会话访问权限：${secDescriptor?.label ?? '尚未确认'}`}
      title={secSummary}
      triggerLabel={loading ? '读取权限…' : secDescriptor?.label ?? '访问权限'}
      value={mode ?? ''}
      options={MODE_DESCRIPTORS.map(item => ({ value: item.value, label: item.label, ...SECURITY_MENU[item.value], ...(item.value === 'full-access' ? { tone: 'warning' as const } : {}) }))}
      onChange={pickSecurity}
      disabled={!ready || loading || !sessionId}
      placement="up"
      width={340}
      hint={error ?? undefined}
      actions={error ? [{ id: 'retry-security', label: '重新读取访问权限', icon: 'restart',
        onSelect: () => { void refresh(sessionId).catch(() => undefined) } }] : []}
    />
    <Popover
      className="composer-options"
      panelClassName="composer-options-panel"
      label="对话偏好"
      placement="up"
      align="start"
      width={360}
      flush
      open={optionsOpen}
      onOpenChange={(open) => { setOptionsOpen(open); if (!open) setOpenMenu(null) }}
      trigger={({ open: isOpen }) => (
        <button
          type="button"
          className={`composer-options__trigger${isOpen ? ' is-open' : ''}`}
          title={`对话偏好：${secDescriptor?.label ?? '访问权限尚未确认'} / 本会话记忆 / 思考档位 / 显示思考`}
          aria-label="对话偏好"
          aria-expanded={isOpen}
          aria-haspopup="dialog"
        >
          <Icon name="settings" size={16} />
        </button>
      )}
    >
      <div className="composer-options__popup">
        <header className="composer-options__header">
          <h3>对话偏好</h3>
          <button type="button" className="composer-options__close" aria-label="关闭对话偏好" title="关闭"
            onClick={() => { setOptionsOpen(false); setOpenMenu(null) }}><Icon name="close" size={16} /></button>
        </header>
        <div className="composer-options__settings">
        <div className="composer-options__row">
          <Icon name="graph" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">本会话记忆</div>
            <div className="composer-options__summary">
              {memorySummary}
              {memoryEnabled === false && !memoryError ? (
                <button type="button" disabled={memoryLoading} onClick={() => void refreshMemory(sessionId)}>重新读取记忆设置</button>
              ) : null}
            </div>
          </div>
          <Popover
            className="composer-options__dd"
            label="本会话记忆"
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'memory'}
            onOpenChange={(open) => setOpenMenu(open ? 'memory' : null)}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready || !sessionId || memoryLoading || !memoryLoaded}
                title={!sessionId ? '建立会话后可设置本会话记忆' : memoryEnabled === false ? '服务端已关闭长期记忆，仍可关闭本会话记忆或恢复默认' : '选择本会话记忆，或恢复默认'}
                aria-label={`本会话记忆：${memoryLabel}`}
                aria-expanded={isOpen}
                aria-haspopup="menu"
              >
                <span>{memoryLabel}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label="本会话记忆">
              {memoryOptions.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={memoryChoice}
                  label={item.label}
                  summary={item.summary}
                  icon="graph"
                  disabled={!ready || !sessionId || memoryLoading || !memoryLoaded || (item.value === 'on' && memoryEnabled === false)}
                  onSelect={(next) => { pickMemory(next); setOpenMenu(null) }}
                />
              ))}
            </div>
          </Popover>
        </div>

        {memoryError ? (
          <div className="composer-options__error">
            记忆设置未能同步。
            <button type="button" onClick={() => void refreshMemory(sessionId)}>重新读取记忆设置</button>
            <details className="composer-options__diagnostics"><summary>查看诊断信息</summary><div>{memoryError}</div></details>
          </div>
        ) : null}

        <div className="composer-options__row">
          <Icon name="brain" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">思考档位</div>
            <div className="composer-options__summary">{thinkSummary}</div>
          </div>
          <Popover
            className="composer-options__dd"
            label="思考档位"
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'thinking'}
            onOpenChange={(open) => {
              setOpenMenu(open ? 'thinking' : null)
              if (!open) {
                setCustomEffortDraft('')
                setCustomEffortError('')
              }
            }}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready}
                title="选择思考档位"
                aria-label={`思考档位：${thinkDescriptor.triggerLabel}`}
                aria-expanded={isOpen}
                aria-haspopup="menu"
              >
                <span>{thinkDescriptor.triggerLabel}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label="思考档位">
              {thinkingOptions.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={thinkingMode}
                  label={item.label}
                  summary={item.summary}
                  icon="brain"
                  disabled={!ready}
                  onSelect={(next) => { pickThinking(next); setOpenMenu(null) }}
                />
              ))}
              <div className="composer-options__custom-effort">
                <div className="composer-options__custom-effort-row">
                  <input
                    type="text"
                    className="composer-options__custom-effort-input"
                    aria-label="自定义思考档位"
                    placeholder="自定义档位（如 xhigh / minimal）"
                    disabled={!ready}
                    value={customEffortDraft}
                    onChange={(event) => {
                      setCustomEffortDraft(event.target.value)
                      if (customEffortError) setCustomEffortError('')
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        applyCustomEffort()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="composer-options__custom-effort-btn"
                    disabled={!ready || !customEffortDraft.trim()}
                    onClick={applyCustomEffort}
                  >
                    应用
                  </button>
                </div>
                {customEffortError ? (
                  <div className="composer-options__custom-effort-error" role="alert">{customEffortError}</div>
                ) : null}
              </div>
            </div>
          </Popover>
        </div>

        <div className="composer-options__row composer-options__display-row">
          <Icon name="eye-outline" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">显示思考</div>
            <div className="composer-options__summary">在过程里显示思考内容</div>
          </div>
          <Toggle label="显示思考" checked={thinkingVisible} onChange={setThinkingVisible} />
        </div>

        <div className="composer-options__row">
          <Icon name="shield" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">安全模式</div>
            <div className="composer-options__summary">
              {secSummary}
              {error ? <button type="button" onClick={() => void refresh(sessionId)}>重新读取安全模式</button> : null}
            </div>
          </div>
          <Popover
            className="composer-options__dd"
            label="安全模式"
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'security'}
            onOpenChange={(open) => setOpenMenu(open ? 'security' : null)}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready || !sessionId || loading}
                aria-label={`安全模式：${secDescriptor?.label ?? '尚未确认'}`}
                aria-expanded={isOpen}
                aria-haspopup="menu"
                title={
                  !sessionId
                    ? '先发一条消息建立会话，之后才能设置安全模式'
                    : '选择安全模式'
                }
              >
                <span>{loading ? '读取中…' : (secDescriptor?.label ?? '状态未知')}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label="安全模式">
              {MODE_DESCRIPTORS.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={mode ?? ''}
                  label={item.label}
                  summary={SECURITY_MENU[item.value].description}
                  icon={SECURITY_MENU[item.value].icon}
                  disabled={!ready || !sessionId || loading}
                  onSelect={(next) => { pickSecurity(next); setOpenMenu(null) }}
                />
              ))}
            </div>
          </Popover>
        </div>
        </div>
        <div className="composer-options__workspace">
          <ComposerCodegraphRow sessionId={sessionId} path={workspacePath} active={optionsOpen} />
        </div>
      </div>
    </Popover>
    </>
  )
}
