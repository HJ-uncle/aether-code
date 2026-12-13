import { useRef, useState, type JSX } from 'react'
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu'
import { AccountMenu } from '@renderer/features/account/AccountMenu'
import { Icon } from '@renderer/ui/icons'
import brandIcon from '@renderer/assets/icon.png'
import { useApplicationMenu } from './application-menu-state'
import '../ui/menu-bar.css'
import './mac-titlebar.css'

export function MacTitleBar(): JSX.Element {
  const application = useApplicationMenu()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const items: ContextMenuItem[] = (application?.projects ?? []).map(project => ({
    id: `workspace:${project.path}`,
    label: project.name,
    title: project.directory,
    onSelect: () => { setOpen(false); application?.onOpenProject(project.path) }
  }))
  if (!items.length) items.push({ id: 'workspace:empty', label: '暂无已登记的工作区', disabled: true, onSelect: () => {} })
  const anchor = trigger.current?.getBoundingClientRect()
  return <header className="menu-bar mac-titlebar">
    <div className="mac-titlebar__traffic-inset" aria-hidden="true" />
    <span className="menu-bar__brand"><img className="menu-bar__logo" src={brandIcon} alt="" draggable={false} /><span className="menu-bar__brand-name">Aether</span></span>
    <span className="mac-titlebar__divider" aria-hidden="true" />
    <button ref={trigger} type="button" className="mac-titlebar__workspace" aria-label="选择工作区" aria-haspopup="menu" aria-expanded={open}
      disabled={!application} title={application?.project?.path ?? '选择工作区'} onClick={() => setOpen(value => !value)}>
      <Icon name="folder-outline" size={15} />
      <span className="mac-titlebar__workspace-label">{application?.project?.name ?? '选择工作区'}</span>
      <Icon name="chevron-down" size={12} />
    </button>
    {open && anchor ? <ContextMenu ariaLabel="工作区" x={anchor.left} y={anchor.bottom + 2} anchor={trigger.current} items={items} onClose={() => setOpen(false)} /> : null}
    <span className="mac-titlebar__divider" aria-hidden="true" />
    <button type="button" className="mac-titlebar__search" aria-label="搜索项目或任务" disabled={!application} onClick={() => application?.onProjectSearch()}>
      <Icon name="search" size={15} /><span>搜索</span>
    </button>
    <div className="menu-bar__spacer" /><div className="menu-bar__actions"><AccountMenu /></div>
  </header>
}
