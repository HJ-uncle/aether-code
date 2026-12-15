import { type JSX } from 'react'
import { SkillsSettingsView } from './SkillsSettingsView'
import { McpSettingsView } from './McpSettingsView'
import './capability-page.css'

export type CapabilityPageKind = 'skills' | 'mcp'

interface CapabilityPageProps {
  kind: CapabilityPageKind
  returnToTask?: boolean
  onClose?: () => void
}

const PAGE_META: Record<CapabilityPageKind, { title: string; subtitle: string }> = {
  skills: {
    title: 'Skill',
    subtitle: '管理全局与项目级技能，按需扩展 Agent 的专业流程与脚本能力。'
  },
  mcp: {
    title: 'MCP',
    subtitle: '连接并管理 Model Context Protocol 服务，为会话提供外部工具与数据源。'
  }
}

/** 独立能力管理主页面（遵循 macOS HIG：克制留白、清晰层级）。 */
export function CapabilityPage({
  kind,
  returnToTask = false,
  onClose
}: CapabilityPageProps): JSX.Element {
  const meta = PAGE_META[kind]

  return (
    <div className="capability-page" data-capability-page={kind}>
      <header className="capability-page__header">
        <div className="capability-page__heading">
          <h1>{meta.title}</h1>
          <p>{meta.subtitle}</p>
        </div>

        {returnToTask && onClose ? (
          <div className="capability-page__actions">
            <button type="button" className="btn capability-page__return" onClick={onClose}>
              返回任务
            </button>
          </div>
        ) : null}
      </header>

      <section className="capability-page__surface" aria-label={`${meta.title} 管理内容`}>
        {kind === 'skills' ? <SkillsSettingsView /> : <McpSettingsView />}
      </section>
    </div>
  )
}

export function SkillsPage(props: Omit<CapabilityPageProps, 'kind'>): JSX.Element {
  return <CapabilityPage kind="skills" {...props} />
}

export function McpPage(props: Omit<CapabilityPageProps, 'kind'>): JSX.Element {
  return <CapabilityPage kind="mcp" {...props} />
}
