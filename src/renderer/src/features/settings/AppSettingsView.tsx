import { createContext, memo, useContext, useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import {
  DEFAULT_SETTINGS_SECTION,
  getSectionRequest,
  resolveSettingsSection,
  subscribeSectionRequest
} from './app-settings-navigation'
import { EngineSettingsView } from './EngineSettingsView'
import { connectionEditor } from './engine-connection-editor'
import { AccountSettingsView } from '../account/AccountSettingsView'
import { ConversationSettingsView } from './ConversationSettingsView'
import { UpdateSettingsView } from './UpdateSettingsView'
import { AppearanceSettingsView } from './AppearanceSettingsView'
import { FilesAndSearchSettingsView, type FilesSearchFocusTab } from './FilesAndSearchSettingsView'
import { KnowledgeMemorySettingsView, type KnowledgeMemoryTab } from './KnowledgeMemorySettingsView'
import { ExtensionsServicesSettingsView, type ExtensionsServiceTab } from './ExtensionsServicesSettingsView'
import { ModelsSettingsView } from '../models/ModelsSettingsView'
import type { SessionController } from '../sessions/session-presentation'
import { SecurityView } from '../security/SecurityView'
import { KeybindingsSettingsView } from './KeybindingsSettingsView'
import { RuntimeEnvironmentSettingsView } from './RuntimeEnvironmentSettingsView'
import { EditorSettingsView } from './EditorSettingsView'
import { TerminalSettingsView } from './TerminalSettingsView'
import { GitSettingsView } from './GitSettingsView'
import { BrowserSettingsView } from '../browser/BrowserSettingsView'
import { useBrowserState } from '../browser/browser-store'
import { DEFAULT_BROWSER_SETTINGS } from '@shared/browser'
import { getEditorDisplayOptions, onEditorDisplayOptionsChanged } from '@renderer/core/editor/editor-display-options'
import { DEFAULT_EDITOR_DISPLAY_OPTIONS } from '@renderer/core/editor/editor-display-options'
import { DEFAULT_TERMINAL_PREFERENCES, getTerminalPreferences, onTerminalPreferencesChanged } from '@renderer/features/terminal/terminal-preferences'
import { DEFAULT_GIT_AUTO_FETCH, DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS, getGitPreferences, onGitPreferencesChanged } from '@renderer/core/git/git-pref'
import { getUserKeybindingRules, onUserKeybindingsChanged } from '@renderer/core/platform/user-keybindings'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/ipc'
import { defaultGraphicsMode } from '@shared/graphics'
import { useApp } from '@renderer/core/app-context'
import { getSettingsDefinitions, onSettingsRegistryChanged, searchSettings, type SettingDefinition } from './settings-registry'
import type { IconName } from '@renderer/ui/icons'
import { Icon } from '@renderer/ui/icons'
import { ExtensionPage, extensionRegistry, extensionVisible, extensionId, useExtensionContext } from '../extensions'
import { PluginSettingsForm } from '../plugins/PluginSettingsForm'
import './settings-pages.css'

/**
 * 统一设置（主区固定标签，可关闭）
 *
 * 聚合各配置域的入口，避免功能散落在多个视图里：
 *   - 引擎管理：引擎运行方式 / 端口 / 启停（复用侧栏的引擎设置组件）
 *   - 外观：明暗模式与强调色
 *   - 文件：文件排除规则（files.exclude）
 *   - 搜索：搜索排除规则（search.exclude）
 *   - 模型：API Key 与模型管理
 *   - 安全：安全策略模式
 *   - 代码图：索引状态与重建
 * 各域组件保持独立注册的视图不变，这里只做壳 —— 后续新增配置域时
 * 在 SECTIONS 里加一行即可。
 */

interface Section {
  id: string
  label: string
  icon: IconName
  group: '基础' | '文本编辑器' | '工作区' | '功能' | '高级'
  description: string
  component: () => JSX.Element
}

// 会话流式更新会重建 controller。只有依赖会话的分区订阅它，避免连带刷新导航和其他页面。
const ControllerContext = createContext<SessionController | null>(null)
const SubTabContext = createContext<{ tab?: string; nonce: number }>({ nonce: 0 })

function withController(View: (props: { controller: SessionController }) => JSX.Element): Section['component'] {
  return function SessionSection() {
    const controller = useContext(ControllerContext)
    if (!controller) throw new Error('Missing settings session controller')
    return <View controller={controller} />
  }
}

function FilesAndSearchSection(): JSX.Element {
  const { tab, nonce } = useContext(SubTabContext)
  const focusTab: FilesSearchFocusTab | undefined = tab === 'files' || tab === 'search' ? tab : undefined
  return <FilesAndSearchSettingsView focusTab={focusTab} focusNonce={nonce} />
}

function KnowledgeMemorySection(): JSX.Element {
  const controller = useContext(ControllerContext)
  const { tab, nonce } = useContext(SubTabContext)
  if (!controller) throw new Error('Missing settings session controller')
  const initialTab: KnowledgeMemoryTab = tab === 'memory' || tab === 'codegraph' ? tab : 'knowledge'
  return <KnowledgeMemorySettingsView controller={controller} initialTab={initialTab} tabNonce={nonce} />
}

function ExtensionsServicesSection(): JSX.Element {
  const { tab, nonce } = useContext(SubTabContext)
  const initialTab: ExtensionsServiceTab = tab === 'skills' ? 'skills' : 'mcp'
  return <ExtensionsServicesSettingsView initialTab={initialTab} tabNonce={nonce} />
}

const SECTIONS: Section[] = [
  {
    id: 'account',
    label: '个人账号',
    icon: 'account-outline',
    group: '基础',
    description: '管理个人资料、登录方式和账号安全。',
    component: AccountSettingsView
  },
  {
    id: 'general',
    label: '引擎管理',
    icon: 'engine',
    group: '基础',
    description: '选择在哪里运行任务，查看当前连接与引擎配置。',
    component: EngineSettingsView
  },
  {
    id: 'conversation',
    label: '对话与执行',
    icon: 'settings',
    group: '基础',
    description: '调整会话显示、发送方式、自动归档与执行保护策略。',
    component: ConversationSettingsView
  },
  {
    id: 'appearance',
    label: '外观',
    icon: 'palette',
    group: '基础',
    description: '调整主题、强调色和界面的整体表现。',
    component: AppearanceSettingsView
  },
  {
    id: 'updates',
    label: '应用更新',
    icon: 'cloud-download-outline',
    group: '基础',
    description: '查看桌面端版本，管理更新方式。',
    component: UpdateSettingsView
  },
  {
    id: 'editor',
    label: '文本编辑器',
    icon: 'file-edit-outline',
    group: '文本编辑器',
    description: '调整字体、缩进、换行、小地图和编辑器显示。',
    component: EditorSettingsView
  },
  {
    id: 'terminal',
    label: '终端',
    icon: 'terminal',
    group: '文本编辑器',
    description: '调整集成终端的字体、光标和滚动体验。',
    component: TerminalSettingsView
  },
  {
    id: 'models',
    label: '模型',
    icon: 'model',
    group: '工作区',
    description: '配置模型、服务地址、密钥以及按用途指派。',
    component: withController(ModelsSettingsView)
  },
  {
    id: 'files-search',
    label: '文件与搜索',
    icon: 'search',
    group: '工作区',
    description: '设置资源管理器与全局搜索的排除规则。',
    component: FilesAndSearchSection
  },
  {
    id: 'keybindings',
    label: '键盘',
    icon: 'keyboard',
    group: '工作区',
    description: '查看和调整常用操作的键盘快捷键。',
    component: KeybindingsSettingsView
  },
  {
    id: 'git',
    label: '源代码管理',
    icon: 'git',
    group: '功能',
    description: '配置 Git 自动同步和远端更新检查。',
    component: GitSettingsView
  },
  {
    id: 'browser', label: '浏览器', icon: 'eye-outline', group: '功能',
    description: '在编辑区运行网页，调整浏览器会话、视口与 AI 操作偏好。',
    component: BrowserSettingsView
  },
  {
    id: 'security',
    label: '安全',
    icon: 'shield',
    group: '高级',
    description: '控制当前会话的工具权限与全局安全防护策略。',
    component: SecurityView
  },
  {
    id: 'knowledge-memory',
    label: '知识与记忆',
    icon: 'brain',
    group: '高级',
    description: '管理知识库文档、长期记忆与项目代码索引。',
    component: KnowledgeMemorySection
  },
  {
    id: 'extensions',
    label: '扩展服务',
    icon: 'package-variant-closed',
    group: '高级',
    description: '管理外部服务（MCP）与可复用技能。',
    component: ExtensionsServicesSection
  },
  {
    id: 'environment',
    label: '运行环境',
    icon: 'code',
    group: '高级',
    description: '查看本机 Node、Python、Git、ripgrep 与 FFmpeg 状态，管理托管 FFmpeg。',
    component: RuntimeEnvironmentSettingsView
  }
]

const SECTION_GROUPS: { label: Section['group']; items: Section[] }[] = [
  { label: '基础', items: SECTIONS.filter((item) => item.group === '基础') },
  { label: '文本编辑器', items: SECTIONS.filter((item) => item.group === '文本编辑器') },
  { label: '工作区', items: SECTIONS.filter((item) => item.group === '工作区') },
  { label: '功能', items: SECTIONS.filter((item) => item.group === '功能') },
  { label: '高级', items: SECTIONS.filter((item) => item.group === '高级') }
]

export function AppSettingsView({ controller }: { controller: SessionController }): JSX.Element {
  return <ControllerContext.Provider value={controller}><SettingsPanel /></ControllerContext.Provider>
}

const SettingsPanel = memo(function SettingsPanel(): JSX.Element {
  // Keep the address when switching tabs; closing Preferences discards the draft.
  useEffect(() => () => connectionEditor.clearDraft(), [])
  const extensionContext = useExtensionContext()
  const extensions = useSyncExternalStore(extensionRegistry.subscribe, extensionRegistry.getSnapshot)
  const sections: Section[] = useMemo(() => {
    const customSettings = extensions.settings.filter(item => extensionVisible(item.scope ?? 'global', item.when, extensionContext) &&
      extensions.pages.some(page => page.id === extensionId(item.identity.pluginId, item.page) && extensionVisible(page.scope, page.when, extensionContext)))
    const customPluginIds = new Set(customSettings.map(item => item.identity.pluginId))
    const autoSchemaSections: Section[] = extensionRegistry.getRegistrations()
      .filter(reg => Boolean(reg.application?.manifest.settingsSchema) && !customPluginIds.has(reg.identity.pluginId))
      .map(reg => ({
        id: extensionId(reg.identity.pluginId, 'settings-schema'),
        label: reg.application?.name ?? reg.identity.pluginId,
        icon: 'puzzle' as const,
        group: '高级' as const,
        description: `来自 ${reg.identity.pluginId} 的插件配置。`,
        component: () => <PluginSettingsForm pluginId={reg.identity.pluginId} pluginName={reg.application?.name} />,
      }))
    return [
      ...SECTIONS,
      ...customSettings.map(item => ({
        id: item.id,
        label: item.title,
        icon: 'puzzle' as const,
        group: '高级' as const,
        description: `来自 ${item.identity.pluginId} 的插件设置。`,
        component: () => <ExtensionPage contributionId={extensionId(item.identity.pluginId, item.page)} context={extensionContext} />,
      })),
      ...autoSchemaSections,
    ]
  }, [extensions, extensionContext])
  const { settings } = useApp()
  const request = useSyncExternalStore(subscribeSectionRequest, getSectionRequest)
  const editorOptions = useSyncExternalStore(onEditorDisplayOptionsChanged, getEditorDisplayOptions)
  const terminalPreferences = useSyncExternalStore(onTerminalPreferencesChanged, getTerminalPreferences)
  const gitPreferences = useSyncExternalStore(onGitPreferencesChanged, getGitPreferences)
  const userKeybindings = useSyncExternalStore(onUserKeybindingsChanged, getUserKeybindingRules)
  const settingDefinitions = useSyncExternalStore(onSettingsRegistryChanged, getSettingsDefinitions)
  const { settings: browserSettings } = useBrowserState()
  const initialTarget = resolveSettingsSection(request?.section ?? DEFAULT_SETTINGS_SECTION, request?.tab)
  const [active, setActive] = useState(initialTarget.section)
  const [subTabState, setSubTabState] = useState<{ tab?: string; nonce: number }>({
    tab: initialTarget.tab,
    nonce: request?.nonce ?? 0
  })
  const [consumedNonce, setConsumedNonce] = useState(request?.nonce ?? 0)
  const [query, setQuery] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  // 渲染期消费新请求（React 官方「渲染时调整 state」模式）：覆盖「已挂载时再次跳转」的场景
  if (request && request.nonce !== consumedNonce) {
    const resolved = resolveSettingsSection(request.section, request.tab)
    setConsumedNonce(request.nonce)
    setActive(resolved.section)
    setSubTabState({ tab: resolved.tab, nonce: request.nonce })
  }
  const selectSection = (sectionId: string, tab?: string): void => {
    const resolved = resolveSettingsSection(sectionId, tab)
    setActive(resolved.section)
    if (resolved.tab !== undefined) {
      setSubTabState((previous) => ({ tab: resolved.tab, nonce: previous.nonce + 1 }))
    }
  }
  const modifiedKeys = useMemo(() => {
    const keys = getModifiedKeys(settings, editorOptions, terminalPreferences, gitPreferences, userKeybindings)
    for (const key of ['homeUrl', 'zoomFactor', 'defaultViewport', 'persistSession', 'aiEnabled'] as const) {
      if (JSON.stringify(browserSettings[key]) !== JSON.stringify(DEFAULT_BROWSER_SETTINGS[key])) keys.add(`browser.${key}`)
    }
    return keys
  }, [browserSettings, editorOptions, gitPreferences, settings, terminalPreferences, userKeybindings])
  const results = useMemo(() => {
    const candidates = query.trim()
      ? searchSettings(query, undefined, modifiedKeys)
      : settingDefinitions
    return modifiedOnly ? candidates.filter((item) => modifiedKeys.has(item.key)) : candidates
  }, [modifiedKeys, modifiedOnly, query, settingDefinitions])
  const visibleSections = useMemo(() => {
    if (!query.trim() && !modifiedOnly) return sections
    const ids = new Set(results.map((result) => resolveSettingsSection(result.section, result.subTab).section))
    return sections.filter((item) => ids.has(item.id) || (!modifiedOnly && item.id.startsWith('plugin:') && item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  }, [modifiedOnly, query, results, sections])
  const visibleGroups = useMemo(
    () => SECTION_GROUPS
      .map((group) => ({ ...group, items: visibleSections.filter((item) => item.group === group.label) }))
      .filter((group) => group.items.length > 0),
    [visibleSections]
  )
  const section = sections.find((item) => item.id === active) ?? SECTIONS[0]
  const visibleSection = visibleSections.find((item) => item.id === section.id) ?? visibleSections[0] ?? section
  const SectionBody = visibleSection.component
  const selectedSectionId = visibleSection.id
  const resultLabel = (result: SettingDefinition): string => {
    const resolved = resolveSettingsSection(result.section, result.subTab).section
    return sections.find((item) => item.id === resolved)?.label ?? result.section
  }

  return (
    <div className="app-settings">
      <div className="app-settings__toolbar" role="search">
        <div className="app-settings__search-wrap ui-input-shell ui-input-shell--compact">
          <Icon name="magnify" size={16} />
          <input
            className="app-settings__search ui-input-field"
            aria-label="搜索设置"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索设置（例如：字体、换行、MCP）"
          />
          {query ? (
            <button type="button" className="app-settings__search-clear" aria-label="清除设置搜索" onClick={() => setQuery('')}>
              <Icon name="close" size={14} />
            </button>
          ) : null}
          <button
            type="button"
            className={`app-settings__filter${modifiedOnly ? ' is-active' : ''}`}
            aria-pressed={modifiedOnly}
            title="仅显示已修改设置"
            onClick={() => setModifiedOnly((value) => !value)}
          >
            <Icon name="filter-remove" size={15} />
          </button>
        </div>
        {query.trim() ? (
          <div className="app-settings__search-results" role="listbox" aria-label="设置搜索结果">
            {results.length > 0 ? results.map((result) => (
              <button
                type="button"
                role="option"
                aria-selected={result.section === selectedSectionId}
                className="app-settings__search-result"
                key={result.key}
                onClick={() => {
                  selectSection(result.section, result.subTab)
                  setQuery('')
                }}
              >
                <span className="app-settings__search-result-copy">
                  <strong>{result.label}</strong>
                  <small>{result.description}</small>
                </span>
                <span className="app-settings__search-result-meta">{resultLabel(result)}</span>
              </button>
            )) : <div className="app-settings__search-empty">未找到匹配的设置</div>}
          </div>
        ) : null}
      </div>
      <aside className="app-settings__nav" aria-label="设置分区">
        <div className="app-settings__nav-header">
          <span className="app-settings__nav-header-icon" aria-hidden="true">
            <Icon name="settings" size={17} />
          </span>
          <div>
            <strong>设置</strong>
            <span>Aether</span>
          </div>
        </div>
        <div className="app-settings__nav-list" role="tablist" aria-label="设置分区">
          {visibleGroups.map((group) => (
            <div className="app-settings__nav-group" key={group.label} role="presentation">
              <div className="app-settings__nav-group-title">{group.label}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={item.id === active}
                  aria-label={item.label}
                  title={item.label}
                  className={`app-settings__nav-item${item.id === active ? ' is-active' : ''}`}
                  onClick={() => setActive(item.id)}
                >
                  <Icon name={item.icon} size={16} />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
        {query.trim() && visibleSections.length === 0 ? <p className="app-settings__nav-empty">没有匹配的分区</p> : null}
      </aside>
      <main className="app-settings__body">
        <header className="app-settings__header" aria-label={`${visibleSection.label}设置`}>
          <div className="app-settings__header-eyebrow">设置 / {visibleSection.group}</div>
          <h1 className="app-settings__title">{visibleSection.label}</h1>
          <p className="app-settings__subtitle">{visibleSection.description}</p>
        </header>
        <SubTabContext.Provider value={subTabState}>
          <SectionBody />
        </SubTabContext.Provider>
      </main>
    </div>
  )
})

function getModifiedKeys(
  settings: AppSettings,
  editorOptions: ReturnType<typeof getEditorDisplayOptions>,
  terminalPreferences: ReturnType<typeof getTerminalPreferences>,
  gitPreferences: ReturnType<typeof getGitPreferences>,
  userKeybindings: ReturnType<typeof getUserKeybindingRules>
): Set<string> {
  const modified = new Set<string>()
  if (editorOptions.fontFamily !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontFamily) modified.add('editor.fontFamily')
  if (editorOptions.fontSize !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontSize) modified.add('editor.fontSize')
  if (editorOptions.lineHeight !== DEFAULT_EDITOR_DISPLAY_OPTIONS.lineHeight) modified.add('editor.lineHeight')
  if (editorOptions.fontLigatures !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontLigatures) modified.add('editor.fontLigatures')
  if (editorOptions.tabSize !== DEFAULT_EDITOR_DISPLAY_OPTIONS.tabSize) modified.add('editor.tabSize')
  if (editorOptions.wordWrap !== DEFAULT_EDITOR_DISPLAY_OPTIONS.wordWrap) modified.add('editor.wordWrap')
  if (editorOptions.minimapEnabled !== DEFAULT_EDITOR_DISPLAY_OPTIONS.minimapEnabled) modified.add('editor.minimap.enabled')
  if (terminalPreferences.fontFamily !== DEFAULT_TERMINAL_PREFERENCES.fontFamily) modified.add('terminal.integrated.fontFamily')
  if (terminalPreferences.fontSize !== DEFAULT_TERMINAL_PREFERENCES.fontSize) modified.add('terminal.integrated.fontSize')
  if (terminalPreferences.lineHeight !== DEFAULT_TERMINAL_PREFERENCES.lineHeight) modified.add('terminal.integrated.lineHeight')
  if (terminalPreferences.cursorBlink !== DEFAULT_TERMINAL_PREFERENCES.cursorBlink) modified.add('terminal.integrated.cursorBlinking')
  if (terminalPreferences.scrollback !== DEFAULT_TERMINAL_PREFERENCES.scrollback) modified.add('terminal.integrated.scrollback')
  if (gitPreferences.autoFetch !== DEFAULT_GIT_AUTO_FETCH) modified.add('git.autofetch')
  if (gitPreferences.autoFetchIntervalMs !== DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS) modified.add('git.autofetchInterval')
  if (userKeybindings.length > 0) modified.add('aether.keybindings')
  if (JSON.stringify(settings.filesExclude) !== JSON.stringify(DEFAULT_SETTINGS.filesExclude)) modified.add('files.exclude')
  if (JSON.stringify(settings.searchExclude) !== JSON.stringify(DEFAULT_SETTINGS.searchExclude)) modified.add('search.exclude')
  if (settings.engineMode !== DEFAULT_SETTINGS.engineMode) modified.add('aether.engine.mode')
  if (settings.autoStartEngine !== DEFAULT_SETTINGS.autoStartEngine) modified.add('aether.engine.autoStart')
  const graphicsDefault = defaultGraphicsMode(typeof navigator !== 'undefined' && /Win/i.test(navigator.platform) ? 'win32' : 'other')
  if (settings.graphicsMode !== graphicsDefault) modified.add('aether.graphicsMode')
  if (settings.visualEffects !== DEFAULT_SETTINGS.visualEffects) modified.add('aether.visualEffects')
  if (settings.appearance !== DEFAULT_SETTINGS.appearance) modified.add('aether.appearance.theme')
  if (settings.accent !== DEFAULT_SETTINGS.accent || settings.customAccentColor !== DEFAULT_SETTINGS.customAccentColor) modified.add('aether.appearance.accent')
  if (settings.showConversationUsage !== DEFAULT_SETTINGS.showConversationUsage) modified.add('aether.conversationUsage')
  if (settings.showNextStepRecommendations !== DEFAULT_SETTINGS.showNextStepRecommendations) modified.add('aether.nextStepRecommendations')
  if (settings.sendKeyMode !== DEFAULT_SETTINGS.sendKeyMode) modified.add('aether.sendKeyMode')
  if (settings.autoArchiveInactiveDays !== DEFAULT_SETTINGS.autoArchiveInactiveDays) modified.add('aether.autoArchiveInactiveDays')
  if (settings.lastModelId !== DEFAULT_SETTINGS.lastModelId) modified.add('aether.models.default')
  return modified
}
