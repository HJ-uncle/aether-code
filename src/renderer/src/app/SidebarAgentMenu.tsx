import { useLayoutEffect, useRef, type JSX } from 'react'
import { BUILTIN_MAIN_AGENTS } from '@renderer/core/engine/agent-catalogue'
import type { AgentCatalogueReference } from '@renderer/core/engine/reference-catalogues'
import { useAgentCatalogue } from '@renderer/core/engine/use-agent-catalogue'
import { navigateMenu } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'

/** Built-ins remain usable while the optional custom catalogue loads or retries. */
export function SidebarAgentMenu({ agentId, onSelect }: { agentId: string; onSelect: (id: string) => void }): JSX.Element {
  const catalogue = useAgentCatalogue()
  const custom = catalogue.value
  const menuRef = useRef<HTMLDivElement>(null)
  // Choose a focus target once. Late catalogue results must not steal keyboard focus.
  useLayoutEffect(() => {
    const menu = menuRef.current
    const selected = menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
    ;(selected ?? menu?.querySelector('button'))?.focus()
  }, [])
  const option = ({ id, name, description }: AgentCatalogueReference): JSX.Element => {
    const active = agentId === id
    return (
      <button key={id} type="button" role="menuitemradio" tabIndex={-1} aria-checked={active}
        className={`work-sidebar__agent-option${active ? ' is-active' : ''}`} onClick={() => onSelect(id)}>
        <span className="work-sidebar__agent-option-copy">
          <strong>{name}</strong>
          {description ? <small>{description}</small> : null}
        </span>
        <span className="work-sidebar__agent-check" aria-hidden="true">{active ? <Icon name="check" size={15} /> : null}</span>
      </button>
    )
  }
  return (
    <div ref={menuRef} className="work-sidebar__agent-menu" role="menu" aria-label="选择 Agent"
      onKeyDown={event => navigateMenu(event, event.currentTarget)}>
      {BUILTIN_MAIN_AGENTS.map(option)}
      {custom?.length || catalogue.error || catalogue.loading ? <div className="work-sidebar__agent-divider" role="separator" /> : null}
      {custom?.map(option)}
      {catalogue.loading ? <span className="work-sidebar__agent-status" role="status">正在读取自定义 Agent…</span> : null}
      {catalogue.error ? <button type="button" role="menuitem" tabIndex={-1} className="work-sidebar__agent-option"
        onClick={() => { menuRef.current?.querySelector('button')?.focus(); catalogue.retry() }}>
        读取失败，重试加载 Agent
      </button> : null}
    </div>
  )
}
