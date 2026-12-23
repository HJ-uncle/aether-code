import { lazy, Suspense, useEffect, useState, type JSX } from 'react'
import { ApplicationView } from '@renderer/app/ApplicationView'
import { subscribeSectionRequest } from '@renderer/features/settings/app-settings-navigation'
import { Dialog } from '../ui/Dialog'
import { Spinner } from '../ui/ui-primitives'
import { IconProvider } from '../ui/icons'
import { useApp } from '@renderer/core/app-context'
import { useTheme } from '@renderer/core/useTheme'
import { useVisualEffects } from '@renderer/core/useVisualEffects'
import { CommandPalette } from '../ui/CommandPalette'
import { MenuBar } from './MenuBar'
import { MacTitleBar } from './MacTitleBar'
import { isMacPlatform } from '@renderer/core/platform/platform'
import { StatusBar } from './StatusBar'
import { GitDiffHost } from '@renderer/features/git/GitDiffHost'
import { HelpDialogs } from '@renderer/features/help/help-menu'
import './shell.css'

const AppSettingsView = lazy(() =>
  import('@renderer/features/settings/AppSettingsView').then(m => ({ default: m.AppSettingsView }))
)

/** The application owns one workspace surface and shared global overlays. */
export function ApplicationShell(): JSX.Element {
  const { settings } = useApp()
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false)
  useEffect(
    () =>
      subscribeSectionRequest(() => {
        setSessionSettingsOpen(true)
      }),
    []
  )

  // 把外观设置同步到 <html>，具体配色由 tokens.css 决定
  useTheme(settings.appearance, settings.accent, settings.customAccentColor)
  useVisualEffects(settings.visualEffects)

  return (
    <div className="workbench">
      {isMacPlatform() ? <><MacTitleBar /><MenuBar /></> : <MenuBar />}
      <div className="mode-deck">
        <IconProvider variant="outline">
          <ApplicationView renderSettings={controller => (
            <Dialog
              open={sessionSettingsOpen}
              title="设置"
              width={1000}
              className="work-settings-dialog"
              onClose={() => setSessionSettingsOpen(false)}
            >
              {sessionSettingsOpen && (
                <Suspense fallback={<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', minHeight: 320 }}><Spinner size={18} /></div>}>
                  <AppSettingsView controller={controller} />
                </Suspense>
              )}
            </Dialog>
          )} />
        </IconProvider>
      </div>
      <StatusBar />
      <CommandPalette />
      <GitDiffHost />
      <HelpDialogs />
    </div>
  )
}
