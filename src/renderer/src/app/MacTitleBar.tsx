import { type JSX } from 'react'
import { AccountMenu } from '@renderer/features/account/AccountMenu'
import { ThemeToggleButton } from './ThemeToggleButton'
import brandIcon from '@renderer/assets/icon.png'
import '../ui/menu-bar.css'
import './mac-titlebar.css'

export function MacTitleBar(): JSX.Element {
  return <header className="menu-bar mac-titlebar">
    <div className="mac-titlebar__traffic-inset" aria-hidden="true" />
    <span className="menu-bar__brand"><img className="menu-bar__logo" src={brandIcon} alt="" draggable={false} /></span>
    <div className="menu-bar__spacer" /><div className="menu-bar__actions"><ThemeToggleButton /><AccountMenu /></div>
  </header>
}
