import { useState, type JSX } from 'react'
import { McpSettingsView } from './McpSettingsView'
import { SkillsSettingsView } from './SkillsSettingsView'
import './settings-pages.css'

export type ExtensionsServiceTab = 'mcp' | 'skills'

const TABS: readonly { id: ExtensionsServiceTab; label: string }[] = [
  { id: 'mcp', label: '外部服务（MCP）' },
  { id: 'skills', label: '技能' }
]

/**
 * 扩展服务合并分区
 *
 * 将设置页内重复的「MCP」「技能」收敛为单一分区，
 * 并完整兼容 openAppSettings('mcp' | 'skills') 的直达聚焦。
 */
export function ExtensionsServicesSettingsView({
  initialTab = 'mcp',
  tabNonce = 0
}: {
  initialTab?: ExtensionsServiceTab
  tabNonce?: number
}): JSX.Element {
  const [activeTab, setActiveTab] = useState<ExtensionsServiceTab>(initialTab)
  const [consumedNonce, setConsumedNonce] = useState(tabNonce)

  if (tabNonce !== consumedNonce) {
    setConsumedNonce(tabNonce)
    setActiveTab(initialTab)
  }

  return (
    <div className="settings-subtabs-page">
      <div className="settings-subtabs" role="tablist" aria-label="扩展服务子分区">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`settings-subtabs__item${activeTab === tab.id ? ' is-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div className="settings-subtabs__panel" role="tabpanel">
        {activeTab === 'mcp' ? <McpSettingsView /> : <SkillsSettingsView />}
      </div>
    </div>
  )
}
