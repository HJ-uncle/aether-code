import { app, dialog, shell, BrowserWindow, screen, systemPreferences } from 'electron'
import { join } from 'node:path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { appIcon, nativeWindowIcon } from './window-icon'
import { engineHost } from './engine/host'
import { initializeRemoteInstanceTokens } from './engine/remote-token'
import { cancelPendingEngineConnection } from './engine/connection'
import { closeSessionNextTurnQueue } from './session-next-turn-ipc'
import * as fileService from './fs/file-service'
import { abortAllStreams, disposeLsp, registerIpcHandlers } from './ipc'
import { disposeAllTerminals } from './terminal/pty-service'
import { remoteTerminalService } from './terminal/remote-terminal'
import { flushSettingsStore, getSettings } from './settings-store'
import { registerBrowserIpc } from './browser-ipc'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { initializeNativeDiagnostics } from './native-diagnostics'
import { configureGraphics, confirmGraphicsStartup, initializeGraphicsRecovery } from './graphics'
import {
  describeRendererGoneReason,
  forceCrashUnresponsiveRenderer,
  reloadRendererAfterCrash,
  RendererRecoveryTracker,
  showUnresponsiveRecoveryDialog
} from './renderer-recovery'
import { workbenchEntryUrl, workbenchPreloadArguments } from './ipc-security'
import { isTrustedWorkbenchUrl } from '../shared/workbench-url'
import { configureLaunchInstance } from './instance-profile'
import { bindConversationLinkWindow, queueConversationLink, queueConversationLinkArguments, registerConversationLinkIpc } from './conversation-link'
import { CONVERSATION_LINK_SCHEME } from '../shared/conversation-link'
import { registerOpenWithIpc } from './open-with-ipc'
import { registerPluginUi } from './plugin-ui'
import { registerInlinePreview } from './inline-preview'
import { registerPluginHost } from './plugin-host'
import { attachPluginBackground } from './plugin-background'
import { registerMediaStreamProtocol } from './engine/media-stream'
import { documentationServer } from './docs-server'
import { canvasBoardStore } from './canvas-board-store-instance'
import { nextStepCacheStore } from './next-step-cache-instance'
import { registerNativeApplicationMenu } from './native-application-menu'
import { createShutdownHandler } from './shutdown'
import { finishUpdateExit, prepareUpdateExit, startUpdates } from './updates/bootstrap'
import { BUNDLED_BACKGROUND_UTILITY } from 'virtual:aether-background-utility'
import { attachUtilityClient, configureBackgroundUtilityBundle, disposeBackgroundUtility } from './utility/supervisor'
import {
  bindSystemPowerMonitor,
  clampWindowBoundsToWorkArea,
  clearRunningTasksForOwner,
  confirmCloseWithRunningTasks,
  disposeDesktopUx,
  ensureWindowWithinDisplays,
  hasVisibleDisplayOverlap,
  pickNearestDisplayWorkArea
} from './desktop-ux'

// An explicit instance profile is opt-in. It is applied before single-instance
// locking, settings, graphics recovery, or engine state are read so each desktop
// process gets an independent Chromium profile and SQLite database.
const launchInstance = configureLaunchInstance()
// The default profile remains single-instance. Pass --new-instance for a fresh
// isolated profile (or --aether-instance=<id> for a repeatable one); the
// engine then reserves the first available port starting at the preferred port.
// Acquiring the lock before configureGraphics avoids unnecessary disk I/O and
// graphics-recovery contention when a second instance exits immediately.
const gotTheLock = app.requestSingleInstanceLock()
if (gotTheLock) {
  configureGraphics()
}

// ==================== 窗口尺寸/位置记忆 ====================

interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

function windowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState(): WindowState {
  const fallback: WindowState = { width: 1440, height: 900 }
  try {
    const raw = readFileSync(windowStatePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<WindowState>
    if (typeof parsed.width !== 'number' || typeof parsed.height !== 'number') return fallback
    const state: WindowState = { width: parsed.width, height: parsed.height }
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const candidate = { x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height }
      const displays = screen.getAllDisplays()
      const areas = displays.map((d) => d.workArea)
      if (hasVisibleDisplayOverlap(candidate, areas)) {
        state.x = parsed.x
        state.y = parsed.y
      } else {
        const nearest = pickNearestDisplayWorkArea(candidate, displays)
        if (nearest) {
          const clamped = clampWindowBoundsToWorkArea(candidate, nearest)
          state.x = clamped.x
          state.y = clamped.y
          state.width = clamped.width
          state.height = clamped.height
        }
      }
    }
    if (parsed.maximized) state.maximized = true
    return state
  } catch {
    return fallback
  }
}

function trackWindowState(win: BrowserWindow): void {
  let timer: NodeJS.Timeout | null = null
  const save = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      if (win.isDestroyed()) return
      try {
        const maximized = win.isMaximized()
        // 最大化时不记 bounds（那是最大化前的还原尺寸，单独留着）
        const state: WindowState = maximized
          ? { ...loadWindowState(), maximized: true }
          : { ...win.getNormalBounds(), maximized: false }
        mkdirSync(app.getPath('userData'), { recursive: true })
        writeFileSync(windowStatePath(), JSON.stringify(state), 'utf8')
      } catch {
        // 写失败不打断
      }
    }, 400)
  }
  win.on('resize', save)
  win.on('move', save)
  win.on('maximize', save)
  win.on('unmaximize', save)
}

let appQuitting = false
const rendererRecovery = new RendererRecoveryTracker()

function loadMainWindowEntry(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function isDevInstance(): boolean {
  return !app.isPackaged || launchInstance.id === 'dev'
}

function createWindow(): void {
  const winState = loadWindowState()
  const devInstance = isDevInstance()
  const mainWindow = new BrowserWindow({
    title: devInstance ? 'Aether [DEV]' : 'Aether',
    width: winState.width,
    height: winState.height,
    ...(winState.x !== undefined && winState.y !== undefined ? { x: winState.x, y: winState.y } : {}),
    minWidth: 940,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    // macOS 由系统绘制内缩红绿灯；窗口内不再重复标题和窗口控制按钮。
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : { frame: false }),
    backgroundColor: '#1e1e1e',
    icon: nativeWindowIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: workbenchPreloadArguments(),
      // The Windows Chromium spell-checker can raise STATUS_BREAKPOINT when
      // its per-user dictionary is missing or blocked by enterprise policy.
      // Monaco and the IDE's own inputs provide their own editing feedback.
      spellcheck: false
    }
  })
  if (winState.maximized) mainWindow.maximize()
  if (devInstance) {
    // Keep [DEV] visible in Alt+Tab and taskbar previews even after HTML <title> loads.
    mainWindow.on('page-title-updated', event => {
      event.preventDefault()
      mainWindow.setTitle('Aether [DEV]')
    })
  }
  registerNativeApplicationMenu(mainWindow)
  trackWindowState(mainWindow)
  attachPluginBackground(mainWindow, appIcon)
  const browser = registerBrowserIpc(mainWindow)
  bindConversationLinkWindow(mainWindow)
  attachUtilityClient(mainWindow.webContents)

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
    confirmGraphicsStartup()
  })

  // Allow audio-only microphone requests and sanitized clipboard writes exclusively
  // from the trusted workbench window (async copy actions such as verifying a
  // file before copying its path may run after transient user activation expires).
  mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const url = webContents.getURL()
    if (permission === 'clipboard-sanitized-write') {
      callback(isTrustedWorkbenchUrl(url, workbenchEntryUrl()))
      return
    }
    if (permission !== 'media') {
      callback(false)
      return
    }
    const mediaTypes = Array.isArray((details as { mediaTypes?: unknown }).mediaTypes)
      ? ((details as { mediaTypes?: string[] }).mediaTypes ?? [])
      : []
    const audioOnly = mediaTypes.length > 0 && mediaTypes.every((item) => item === 'audio')
    if (!audioOnly || !isTrustedWorkbenchUrl(url, workbenchEntryUrl())) {
      callback(false)
      return
    }
    if (process.platform === 'darwin') {
      void systemPreferences.askForMediaAccess('microphone').then(
        (granted) => callback(granted),
        () => callback(false)
      )
      return
    }
    callback(true)
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (/^https?:/i.test(details.url)) {
      void browser.openWeb(details.url).catch(error => console.error('[aether-browser] failed to open workbench link', error))
    } else if (/^mailto:/i.test(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // A navigation must never carry the privileged preload into arbitrary web
  // content. External pages belong in the separate browser surface.
  const guardNavigation = (event: Electron.Event, url: string): void => {
    if (!isTrustedWorkbenchUrl(url, workbenchEntryUrl())) event.preventDefault()
  }
  mainWindow.webContents.on('will-navigate', event => guardNavigation(event, event.url))
  mainWindow.webContents.on('will-redirect', event => {
    if (event.isMainFrame) guardNavigation(event, event.url)
  })

  let recoveryDialogOpen = false
  let unresponsiveTimer: NodeJS.Timeout | null = null
  let intentionalRendererRecoveryPending = false
  const clearUnresponsiveTimer = (): void => {
    if (!unresponsiveTimer) return
    clearTimeout(unresponsiveTimer)
    unresponsiveTimer = null
  }

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    clearUnresponsiveTimer()
    console.error(
      `[aether-ide] renderer process exited: reason=${details.reason} exitCode=${details.exitCode}`
    )
    if (intentionalRendererRecoveryPending) {
      intentionalRendererRecoveryPending = false
      console.warn('[aether-ide] renderer exit was caused by manual unresponsive recovery')
      // Wait until Chromium has detached the crashed renderer before reloading;
      // a reload in the forcefullyCrashRenderer call stack can be ignored.
      setTimeout(() => {
        if (mainWindow.isDestroyed()) return
        const reloaded = reloadRendererAfterCrash(mainWindow, error => {
          console.error('[aether-ide] renderer reload after manual recovery failed:', error)
        })
        if (!reloaded && !mainWindow.isDestroyed()) loadMainWindowEntry(mainWindow)
      }, 100)
      return
    }
    const action = rendererRecovery.onRendererGone(details.reason, Date.now(), appQuitting)
    if (action === 'ignore' || mainWindow.isDestroyed()) return
    if (action === 'reload') {
      console.warn(`[aether-ide] auto-reloading renderer after ${details.reason}`)
      setTimeout(() => loadMainWindowEntry(mainWindow), 200)
      return
    }
    if (recoveryDialogOpen) return
    recoveryDialogOpen = true
    const detail = describeRendererGoneReason(details.reason)
    void dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Aether 界面异常中断',
      message: '界面连续发生异常中断，已暂停自动恢复。',
      detail: `${detail}（退出码 ${details.exitCode}）。你可以重新加载界面，或退出应用后重新启动。`,
      buttons: ['重新加载界面', '退出应用'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }).then(({ response }) => {
      if (mainWindow.isDestroyed()) return
      if (response === 0) {
        rendererRecovery.reset()
        loadMainWindowEntry(mainWindow)
      } else {
        quitApplication()
      }
    }).catch(error => {
      console.error('[aether-ide] failed to present renderer recovery dialog:', error)
    }).finally(() => {
      recoveryDialogOpen = false
    })
  })

  mainWindow.on('unresponsive', () => {
    console.warn('[aether-ide] main window became unresponsive')
    if (appQuitting || recoveryDialogOpen || unresponsiveTimer) return
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null
      if (appQuitting || recoveryDialogOpen || mainWindow.isDestroyed()) return
      recoveryDialogOpen = true
      void showUnresponsiveRecoveryDialog(
        options => dialog.showMessageBox(options),
        () => {
          if (mainWindow.isDestroyed()) return
          rendererRecovery.reset()
          intentionalRendererRecoveryPending = true
          const crashed = forceCrashUnresponsiveRenderer(mainWindow, error => {
            intentionalRendererRecoveryPending = false
            console.error('[aether-ide] forceful renderer recovery failed:', error)
            if (!mainWindow.isDestroyed()) loadMainWindowEntry(mainWindow)
          })
          if (!crashed) intentionalRendererRecoveryPending = false
        }
      ).catch(error => {
        console.error('[aether-ide] failed to present unresponsive dialog:', error)
      }).finally(() => {
        recoveryDialogOpen = false
      })
    }, 8_000)
  })

  mainWindow.on('responsive', () => {
    clearUnresponsiveTimer()
  })

  const ownerWebContentsId = mainWindow.webContents.id
  const keepWindowOnScreen = (): void => {
    ensureWindowWithinDisplays(mainWindow)
  }
  screen.on('display-removed', keepWindowOnScreen)
  screen.on('display-metrics-changed', keepWindowOnScreen)

  mainWindow.on('close', (event) => {
    if (!confirmCloseWithRunningTasks(mainWindow, appQuitting)) {
      event.preventDefault()
    }
  })

  mainWindow.on('closed', () => {
    clearUnresponsiveTimer()
    screen.removeListener('display-removed', keepWindowOnScreen)
    screen.removeListener('display-metrics-changed', keepWindowOnScreen)
    clearRunningTasksForOwner(ownerWebContentsId)
  })

  loadMainWindowEntry(mainWindow)
}

// app.quit drives the existing before-quit cleanup and normal window close.
// IPC and native menus must not terminate the process or skip draft flushing.
export function quitApplication(): void {
  app.quit()
}

if (!gotTheLock) {
  app.quit()
} else {
  queueConversationLinkArguments(process.argv)
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (!queueConversationLink(url)) return
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show(); win.focus()
    }
  })
  initializeNativeDiagnostics()
  initializeGraphicsRecovery()
  app.on('second-instance', (_event, argv) => {
    queueConversationLinkArguments(argv)
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  app.whenReady().then(() => {
    // Use a separate AppUserModelId so Windows taskbar keeps dev and packaged windows ungrouped.
    electronApp.setAppUserModelId(isDevInstance() ? 'com.aether.ide.dev' : 'com.aether.ide')
    // Development and isolated profiles must not replace the installed app's OS handler.
    if (app.isPackaged && launchInstance.mode === 'default') app.setAsDefaultProtocolClient(CONVERSATION_LINK_SCHEME)

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // Keep native child-process failures diagnosable. In particular this lets
    // us distinguish a GPU crash from a renderer or utility-process failure.
    app.on('child-process-gone', (_event, details) => {
      console.error(
        `[aether-ide] child process exited: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`
      )
      if (!rendererRecovery.shouldRecoverGpu(details.type, details.reason, Date.now(), appQuitting)) return
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue
        // Trigger a fresh compositor frame after Chromium restarts the GPU process.
        win.webContents.invalidate()
      }
    })

    const bootSettings = getSettings()
    // No window or settings IPC may change the authority used to bind legacy credentials.
    try { initializeRemoteInstanceTokens(bootSettings.remoteBaseUrl) }
    catch { console.warn('[engine] 旧实例令牌未能迁移，原文件已保留。') }
    registerIpcHandlers(quitApplication)
    registerConversationLinkIpc()
    registerOpenWithIpc()
    registerPluginUi()
    registerInlinePreview()
    registerPluginHost()
    registerMediaStreamProtocol()
    bindSystemPowerMonitor()
    configureBackgroundUtilityBundle(BUNDLED_BACKGROUND_UTILITY, __dirname)

    // 用英文输出，避免在非 UTF-8 控制台（Windows 默认 GBK）下显示成乱码
    console.log(
      '[aether-ide] Engine logs are shown in the IDE "Output" panel. ' +
        'Set AETHER_IDE_ECHO_ENGINE=1 to also echo them to this terminal.'
    )
    if (launchInstance.mode !== 'default') {
      console.log(`[aether-ide] 独立实例配置已启用：${launchInstance.id}（端口从首选端口自动递增）`)
    }

    // 恢复上次打开的工作区并重新授权：
    // 授权集合保存在内存中，重启后必须显式恢复，否则文件树会因越界校验而报错
    if (bootSettings.lastFolder && existsSync(bootSettings.lastFolder)) {
      fileService.allowRoot(bootSettings.lastFolder)
    }

    createWindow()
    try { startUpdates() }
    catch (error) { console.error('[updates] startup failed:', error) }

    // 按设置自动拉起引擎；失败不影响窗口打开（UI 会显示错误状态）
    if (bootSettings.autoStartEngine) {
      void engineHost.start(bootSettings.engineMode, bootSettings.remoteBaseUrl, bootSettings.remoteWorkspaceRoot).catch((err) => {
        console.error('[engine] 自动启动失败:', err)
      })
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else { const win = BrowserWindow.getAllWindows()[0]; win.show(); win.focus() }
    })
  }).catch((err) => {
    console.error('[aether-ide] Fatal startup error:', err)
    app.exit(1)
  })

  const beforeQuit = createShutdownHandler({
    prepareUpdateExit,
    cancelPendingEngineConnection,
    abortAllStreams,
    getWindows: () => BrowserWindow.getAllWindows(),
    owned: {
      terminals: disposeAllTerminals,
      remoteTerminals: () => remoteTerminalService.disposeAll(),
      nextTurnQueue: closeSessionNextTurnQueue,
      documentation: () => documentationServer.stop(),
      canvas: () => canvasBoardStore.flush(),
      settings: () => flushSettingsStore(),
      nextStepCache: () => nextStepCacheStore.close(),
      desktopUx: disposeDesktopUx
    },
    disposeBackgroundUtility,
    disposeLsp,
    stopEngine: () => engineHost.stop(),
    finishUpdateExit,
    quit: () => app.quit()
  })
  app.on('before-quit', (event) => {
    appQuitting = true
    void beforeQuit(event)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}
