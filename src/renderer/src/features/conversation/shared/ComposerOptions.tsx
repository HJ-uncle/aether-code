import { useEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react'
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
  low: '较低推理强度，速度快、消耗少',
  high: '平衡推理深度与响应速度',
  max: '深度推理，适合复杂任务',
}

const EFFORT_HINT: Record<string, string> = {
  off: '不启用推理',
  low: '快速轻量',
  medium: '均衡推理',
  high: '均衡推荐',
  max: '深度推理',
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

  const items: ThinkingMenuItem[] = [
    { value: 'off', label: '关闭', triggerLabel: '关闭', summary: '请求关闭模型推理，下一次发送生效' },
  ]

  const tierList: string[] = []
  const seen = new Set<string>(['off'])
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
    const label = friendly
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

function useThinkingOptions(modelId: string, thinkingMode: ComposerThinkingMode) {
  const { models } = useModels()
  const currentModel = models.find((m) => m.id === modelId || m.modelId === modelId)
  const supportsThinking = Boolean(currentModel?.capabilities?.thinking ?? currentModel?.resolvedCapabilities?.thinking)
  const modelDefaultEffort = currentModel?.capabilities?.defaultReasoningEffort ?? currentModel?.resolvedCapabilities?.defaultReasoningEffort
  const modelSupportedEfforts = currentModel?.capabilities?.supportedReasoningEfforts ?? currentModel?.resolvedCapabilities?.supportedReasoningEfforts
  const thinkingOptions = useMemo(
    () => buildThinkingMenuItems(modelSupportedEfforts, modelDefaultEffort, thinkingMode),
    [modelSupportedEfforts, modelDefaultEffort, thinkingMode]
  )
  const sliderIndex = thinkingOptions.findIndex(item => item.value === thinkingMode)
  const thinkDescriptor =
    thinkingOptions[sliderIndex] ??
    (thinkingMode === 'on'
      ? { value: 'on', label: '开启', triggerLabel: '开启', summary: '本会话已明确请求开启推理' }
      : thinkingOptions[0])
  return { supportsThinking, thinkingOptions, thinkDescriptor, sliderIndex }
}

export function ComposerThinkingSlider({ modelId, thinkingMode, onThinkingChange, ready }: {
  modelId: string
  thinkingMode: ComposerThinkingMode
  onThinkingChange: (mode: SessionThinkingMode) => void
  ready: boolean
}): JSX.Element {
  const { thinkingOptions, thinkDescriptor, sliderIndex } = useThinkingOptions(modelId, thinkingMode)
  // Keep the continuous position local. Only the final detent updates the session.
  const [position, setPosition] = useState<number | null>(null)
  const pointer = useRef<number | null>(null)
  const last = thinkingOptions.length - 1
  const value = Math.min(last, position ?? Math.max(0, sliderIndex))
  const index = Math.round(value)
  const current = position === null ? thinkDescriptor : thinkingOptions[index]
  const commit = (step: number): void => {
    const mode = normalizeSessionThinkingMode(thinkingOptions[Math.round(step)]?.value)
    if (ready && mode && mode !== thinkingMode) onThinkingChange(mode)
  }
  const cancelDrag = (): void => {
    pointer.current = null
    setPosition(null)
  }
  const dense = thinkingOptions.length > 6 || thinkingOptions.some(item => item.triggerLabel.length > 6)
  const ratio = last > 0 ? value / last : 0
  const isOff = current.value === 'off'
  const fillWidth = ratio <= 0 ? '0px' : `calc(${ratio * 100}% + ${8 - ratio * 16}px)`
  const activeHint = EFFORT_HINT[current.value.toLowerCase()] ?? '自定义档位'
  return (
    <div
      className={`composer-thinking${dense ? ' composer-thinking--dense' : ''}${isOff ? ' is-off' : ''}`}
      onKeyDown={event => { if (event.key === 'Escape') cancelDrag() }}
    >
      <div className="composer-thinking__heading">
        <span>思考档位</span>
        {dense ? (
          <div className="composer-thinking__reel" aria-hidden="true">
            <div className="composer-thinking__strip" style={{ transform: `translateX(${-value * 100}%)` }}>
              {thinkingOptions.map((item, i) => (
                <span key={item.value} className={i === index ? 'is-current' : undefined}
                  title={i === index ? current.label : item.label}>
                  {i === index ? current.triggerLabel : item.triggerLabel}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <span className="composer-thinking__hint">{activeHint}</span>
        )}
      </div>
      <div className="composer-thinking__scale" style={{ '--fill': fillWidth } as CSSProperties}>
        <div className="composer-thinking__control">
          <div className="composer-thinking__track" aria-hidden="true">
            <div className="composer-thinking__fill" />
            <div className="composer-thinking__dots">
              {thinkingOptions.map((item, i) => (
                <span
                  key={item.value}
                  className={`composer-thinking__dot${i === index ? ' is-current' : i < value ? ' is-passed' : ''}`}
                />
              ))}
            </div>
          </div>
          <input
            type="range"
            aria-label="滑动选择思考档位"
            aria-valuetext={current.label}
            min={0}
            max={last}
            step={position === null ? 1 : 'any'}
            value={value}
            disabled={!ready}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return
              pointer.current = event.pointerId
              event.currentTarget.setPointerCapture(event.pointerId)
              setPosition(value)
            }}
            onChange={event => {
              const next = event.currentTarget.valueAsNumber
              if (pointer.current !== null) setPosition(next)
              else commit(next)
            }}
            onPointerUp={event => {
              if (event.pointerId !== pointer.current) return
              commit(event.currentTarget.valueAsNumber)
              cancelDrag()
            }}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={cancelDrag}
          />
        </div>
        <div className="composer-thinking__ticks" aria-hidden="true">
          {thinkingOptions.map((item, i) => (
            <span key={item.value} className={index === i ? 'is-current' : undefined}>
              {!dense && (
                <span
                  className={ready ? 'is-interactive' : undefined}
                  onClick={() => { if (ready) commit(i) }}
                >
                  {item.triggerLabel}
                </span>
              )}
            </span>
          ))}
        </div>
        {dense && (
          <div className="composer-thinking__legend" aria-hidden="true">
            <span>{thinkingOptions[0]?.triggerLabel ?? '关闭'}</span>
            <small>{index + 1} / {last + 1}</small>
            <span>{thinkingOptions[last].triggerLabel.length <= 6 ? thinkingOptions[last].triggerLabel : '末档'}</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Keep session preferences together; model selection stays in the composer.
 * Nested choices share the overlay stack so Escape dismisses only the active layer. */
export function ComposerOptions({ sessionId, modelId, thinkingMode, onThinkingChange, workspacePath, agentId, agentAllowedTools, agentLoading }: { sessionId: string; modelId: string; thinkingMode: ComposerThinkingMode; onThinkingChange: (mode: SessionThinkingMode) => void; workspacePath?: string; agentId?: string; agentAllowedTools?: readonly string[]; agentLoading?: boolean }): JSX.Element {
  const { ready } = useApp()
  const { supportsThinking, thinkingOptions, thinkDescriptor } = useThinkingOptions(modelId, thinkingMode)
  const [thinkingVisible, setThinkingVisible] = useSessionThinkingVisible(sessionId)
  const [openMenu, setOpenMenu] = useState<'memory' | 'thinking' | 'security' | null>(null)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [customEffortDraft, setCustomEffortDraft] = useState('')
  const [customEffortError, setCustomEffortError] = useState('')
  const [customEffortExpanded, setCustomEffortExpanded] = useState(false)
  const isCustomEffortActive = !['auto', 'off', 'on'].includes(thinkingMode) && !thinkingOptions.some(option => option.value === thinkingMode && !option.summary.startsWith('当前自定义档位'))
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
                setCustomEffortExpanded(false)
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
                {customEffortExpanded || isCustomEffortActive ? (
                  <>
                    <div className="composer-options__custom-effort-row">
                      <input
                        type="text"
                        className="composer-options__custom-effort-input"
                        aria-label="自定义思考档位"
                        placeholder="自定义档位（如 xhigh / minimal）"
                        autoFocus={customEffortExpanded}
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
                  </>
                ) : (
                  <button
                    type="button"
                    className="composer-options__dd-item"
                    disabled={!ready}
                    onClick={() => setCustomEffortExpanded(true)}
                  >
                    <Icon name="settings" size={14} />
                    <span className="composer-options__dd-text">
                      <span className="composer-options__dd-label">自定义…</span>
                      <span className="composer-options__dd-hint">手动输入模型支持的思考档位名</span>
                    </span>
                  </button>
                )}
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
        {workspacePath?.trim() ? (
          <div className="composer-options__workspace">
            <ComposerCodegraphRow
              sessionId={sessionId}
              path={workspacePath}
              active={optionsOpen}
              agentId={agentId}
              agentAllowedTools={agentAllowedTools}
              agentLoading={agentLoading}
            />
          </div>
        ) : null}
      </div>
    </Popover>
    </>
  )
}
