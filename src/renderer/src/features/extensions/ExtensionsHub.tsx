import { Suspense, type JSX } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import type { Page } from '@renderer/app/navigation'
import './extensions-hub.css'

export type ExtensionsHubTab = 'plugins' | 'connectors' | 'skills' | 'agents' | 'automations'

export function pageToExtensionsHubTab(page: Page): ExtensionsHubTab {
  if (page === 'mcp') return 'connectors'
  if (page === 'skills') return 'skills'
  if (page === 'agents') return 'agents'
  if (page === 'automations') return 'automations'
  return 'plugins'
}

export function extensionsHubTabToPage(tab: ExtensionsHubTab): Page {
  if (tab === 'connectors') return 'mcp'
  if (tab === 'skills') return 'skills'
  if (tab === 'agents') return 'agents'
  if (tab === 'automations') return 'automations'
  return 'plugins'
}

const HUB_TABS: Array<{ id: ExtensionsHubTab; label: string; icon: IconName; hint: string }> = [
  { id: 'plugins', label: '插件', icon: 'puzzle', hint: '微应用、原生/网页界面与工具包（支持发现市场与本地开发）' },
  { id: 'connectors', label: '连接器 (MCP)', icon: 'plug', hint: '外部服务数据源与托管远端 MCP 工具（默认按需加载）' },
  { id: 'skills', label: '技能 (Skill)', icon: 'book-open', hint: '按领域沉淀的 AI 流程指引与规范文档' },
  { id: 'agents', label: 'Agent', icon: 'account-outline', hint: '定制 Agent 角色配置与模板' },
  { id: 'automations', label: '自动化', icon: 'clock-outline', hint: '按计划执行周期性任务并回看运行记录' },
]

export function ExtensionsHub({
  activeTab,
  onSelectTab,
  badges,
  children,
}: {
  activeTab: ExtensionsHubTab
  onSelectTab: (tab: ExtensionsHubTab) => void
  badges?: Partial<Record<ExtensionsHubTab, number>>
  children: JSX.Element
}): JSX.Element {
  return (
    <div className="extensions-hub" data-extensions-tab={activeTab}>
      <nav className="extensions-hub__nav" aria-label="扩展中心分域">
        <div className="extensions-hub__nav-inner">
          <div className="extensions-hub__tabs" role="tablist">
            {HUB_TABS.map(tab => {
              const badge = badges?.[tab.id] ?? 0
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className={`extensions-hub__tab${activeTab === tab.id ? ' is-active' : ''}`}
                  onClick={() => onSelectTab(tab.id)}
                >
                  <Icon name={tab.icon} size={15} />
                  <span>{tab.label}</span>
                  {badge > 0 ? <span className="extensions-hub__badge">{badge > 99 ? '99+' : badge}</span> : null}
                </button>
              )
            })}
          </div>
        </div>
      </nav>
      <div className="extensions-hub__content">
        <Suspense fallback={<div className="extensions-hub__loading" role="status">加载中…</div>}>
          {children}
        </Suspense>
      </div>
    </div>
  )
}
