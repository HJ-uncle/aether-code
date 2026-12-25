import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ApplicationView } from '@renderer/app/ApplicationView'
import { subscribeSectionRequest } from '@renderer/features/settings/app-settings-navigation'
import { Dialog } from '../ui/Dialog'
import { Spinner } from '../ui/ui-primitives'
import { IconProvider } from '../ui/icons'
import { useApp } from '@renderer/core/app-context'
import { useTheme } from '@renderer/core/useTheme'
import { useVisualEffects } from '@renderer/core/useVisualEffects'
import { executeCommand, registerCommand } from '@renderer/core/platform/commands'
import { registerKeybinding } from '@renderer/core/platform/keybindings'
import { MenuBar } from './MenuBar'
import { MacTitleBar } from './MacTitleBar'
import { isMacPlatform } from '@renderer/core/platform/platform'
import { hydrateOffThreadStorage, isOffThreadStorageReady } from '@renderer/core/platform/off-thread-storage'
import { StatusBar } from './StatusBar'
import { GitDiffHost } from '@renderer/features/git/GitDiffHost'
import { getHelpDialogState, subscribeHelpDialogs } from '@renderer/features/help/help-store'
import './shell.css'

const AppSettingsView = lazy(() =>
  import('@renderer/features/settings/AppSettingsView').then(m => ({ default: m.AppSettingsView }))
)
const LazyCommandPalette = lazy(() =>
  import('../ui/CommandPalette').then(m => ({ default: m.CommandPalette }))
)
const LazyHelpDialogs = lazy(() =>
  import('@renderer/features/help/HelpDialogs').then(m => ({ default: m.HelpDialogs }))
)

const COMMAND_PALETTE_TOGGLE_ID = 'aether.commandPalette.toggle'

function ShellReplayOnMount({ action }: { action: () => void }): null {
  const ranRef = useRef(false)
  useEffect(() => {
    if (ranRef.current) return
    ranRef.current = true
    action()
  }, [action])
  return null
}

function CommandPaletteHost(): JSX.Element | null {
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    if (mounted) return
    const disposeCommand = registerCommand({
      id: COMMAND_PALETTE_TOGGLE_ID,
      title: '命令面板',
      category: '视图',
      run: () => { setMounted(true) }
    })
    const disposeKeybinding = registerKeybinding({
      key: 'ctrl+shift+p',
      command: COMMAND_PALETTE_TOGGLE_ID
    })
    return () => {
      disposeCommand()
      disposeKeybinding()
    }
  }, [mounted])
  const openAfterMount = useCallback(() => {
    void executeCommand(COMMAND_PALETTE_TOGGLE_ID)
  }, [])
  if (!mounted) return null
  return (
    <Suspense fallback={null}>
      <LazyCommandPalette />
      <ShellReplayOnMount action={openAfterMount} />
    </Suspense>
  )
}

function HelpDialogsHost(): JSX.Element | null {
  const state = useSyncExternalStore(subscribeHelpDialogs, getHelpDialogState)
  const [mounted, setMounted] = useState(() => Boolean(state))
  useEffect(() => {
    if (state) setMounted(true)
  }, [state])
  if (!mounted) return null
  return (
    <Suspense fallback={null}>
      <LazyHelpDialogs />
    </Suspense>
  )
}

/** The application owns one workspace surface and shared global overlays. */
export function ApplicationShell(): JSX.Element {
  const { settings } = useApp()
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false)
  // Keep the shell and engine live while the persisted task list is in flight.
  // Mounting the session controller earlier would autosave its empty Home state.
  const [restore, setRestore] = useState<'pending' | 'ready' | 'failed'>(() =>
    isOffThreadStorageReady() ? 'ready' : 'pending')
  useEffect(() => {
    if (restore !== 'pending') return
    let active = true
    void hydrateOffThreadStorage().then(ready => {
      if (active) setRestore(ready ? 'ready' : 'failed')
    })
    return () => { active = false }
  }, [restore])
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
      <div className="workbench-content">
        <IconProvider variant="outline">
          {restore === 'ready' ? <ApplicationView renderSettings={controller => (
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
          )} /> : (
            <div className="application-loading" role="status">
              {restore === 'pending' ? '正在读取会话列表…' : (
                <div>暂时无法读取本机会话列表。<button type="button" className="btn btn--sm" onClick={() => setRestore('pending')}>重试</button></div>
              )}
            </div>
          )}
        </IconProvider>
      </div>
      <StatusBar />
      <CommandPaletteHost />
      <GitDiffHost />
      <HelpDialogsHost />
    </div>
  )
}
