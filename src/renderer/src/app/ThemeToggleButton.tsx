import { useEffect, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { currentAppearance, watchTheme } from '@renderer/core/theme/palette'
import { Icon } from '@renderer/ui/icons'

/** 标题栏浅色/深色快速切换按钮，直接作用于当前实际生效的外观。 */
export function ThemeToggleButton(): JSX.Element {
  const { updateSettings } = useApp()
  const [appearance, setAppearance] = useState<'dark' | 'light'>(() => currentAppearance())

  useEffect(() => {
    setAppearance(currentAppearance())
    return watchTheme(() => setAppearance(currentAppearance()))
  }, [])

  const isLight = appearance === 'light'
  const next = isLight ? 'dark' : 'light'
  const label = isLight ? '切换到深色主题' : '切换到浅色主题'

  return (
    <button
      type="button"
      className="menu-bar__action theme-toggle-button"
      title={label}
      aria-label={label}
      aria-pressed={isLight}
      onClick={() => void updateSettings({ appearance: next })}
    >
      <Icon name={isLight ? 'moon' : 'sun'} size={16} />
    </button>
  )
}
