import { ErrorText } from '@renderer/ui/ErrorText'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from 'react'
import type { BrowserBoundsInput, BrowserTabState, BrowserViewport } from '@shared/browser'
import type { BrowserConnectionState, BrowserPickedElement } from '@shared/browser-api'
import { localBrowserInput } from '@shared/browser-local-file'
import { Icon, type IconName } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { toast } from '@renderer/core/toast'
import { NetworkInspector } from './NetworkInspector'
import { isBrowserSurfaceOccluded } from './browser-occlusion'
import type { ClientSurfaceScope } from '@renderer/core/platform/surface-scope'
import { getBrowserSurfaceOwner, onBrowserPresentationChanged } from '@renderer/core/browser/presentation'
import { openAppSettings } from '../settings/app-settings-navigation'
import {
  browserAction,
  createBrowserTab,
  getBrowserState,
  initializeBrowser,
  openBrowser,
  openLocalBrowserFile,
  openLocalBrowserDirectory,
  refreshBrowserSettings,
  selectBrowserTab,
  useBrowserState
} from './browser-store'
import { closeBrowserTab, getPluginBrowserDocument, openPluginBrowserPage, reloadBrowserTab } from './browser-store'
import { PluginBrowserSurface } from './PluginBrowserSurface'
import { addBrowserTabToChat } from './browser-chat'
import { sendBrowserAnnotationToAi } from './browser-annotation'
import { BrowserTabContextMenu, openBrowserTabContextMenu } from './BrowserTabContextMenu'
import { BrowserLocalPreview } from './BrowserLocalPreview'
import { BrowserDisplayMenu } from './BrowserDisplayMenu'
import { setBrowserMenuTarget } from './browser-menu'
import './browser.css'
type Inspector = 'console' | 'network' | null

function ToolButton({
  label,
  icon,
  disabled,
  onClick,
  className = ''
}: {
  label: string
  icon: IconName
  disabled?: boolean
  onClick: () => void
  className?: string
}): JSX.Element {
  return (
    <button
      type="button"
      className={`browser-tool ${className}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={16} />
    </button>
  )
}

export function BrowserSurface({
  tab,
  revealRequestId,
  surfaceMode = 'work'
}: {
  tab: BrowserTabState
  revealRequestId?: string
  /** The app mode that owns native WebContentsView bounds. */
  surfaceMode?: ClientSurfaceScope
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const revealRequestIdRef = useRef(revealRequestId)
  revealRequestIdRef.current = revealRequestId
  const sendBoundsRef = useRef<(() => void) | null>(null)
  const viewportWidth = tab.viewport?.width ?? 0
  const viewportHeight = tab.viewport?.height ?? 0
  const viewportMobile = tab.viewport?.mobile ?? false
  const viewportScale = tab.viewport?.deviceScaleFactor ?? 1
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    let frame = 0
    let last = ''
    let resizing = false
    let disposed = false
    const send = (): void => {
      frame = 0
      if (disposed) return
      // Hidden mode surfaces stay mounted for instant switching. They must not
      // submit a stale `visible: false` after another mode has taken ownership
      // of the native WebContentsView.
      if (getBrowserSurfaceOwner().mode !== surfaceMode) return
      const rect = element.getBoundingClientRect()
      const clip = element.closest('.browser-view')?.getBoundingClientRect() ?? rect
      const x = Math.max(0, rect.x, clip.x)
      const y = Math.max(0, rect.y, clip.y)
      const width = Math.max(0, Math.min(window.innerWidth, rect.right, clip.right) - x)
      const height = Math.max(0, Math.min(window.innerHeight, rect.bottom, clip.bottom) - y)
      const hostZoom = window.aether.browser.getHostZoomFactor()
      const viewport =
        viewportWidth && viewportHeight
          ? {
              width: viewportWidth,
              height: viewportHeight,
              mobile: viewportMobile,
              deviceScaleFactor: viewportScale
            }
          : null
      const input: BrowserBoundsInput = {
        tabId: tab.tabId,
        surface: getBrowserSurfaceOwner(),
        revealRequestId: revealRequestIdRef.current,
        bounds: { x, y, width, height },
        visible:
          getBrowserSurfaceOwner().mode === surfaceMode &&
          !document.hidden &&
          !resizing &&
          width > 0 &&
          height > 0 &&
          !isBrowserSurfaceOccluded({ x, y, width, height }, viewport, document, hostZoom)
      }
      const key = JSON.stringify({ ...input, hostZoom })
      if (key === last) return
      last = key
      // Main IPC converts these CSS pixels with sender.getZoomFactor(); DPR is
      // deliberately not multiplied here because native bounds already use DIP.
      void window.aether.browser.setBounds(input).catch(() => undefined)
    }
    const schedule = (): void => {
      if (!frame && !disposed) frame = requestAnimationFrame(send)
    }
    const down = (event: PointerEvent): void => {
      if ((event.target as Element).closest?.('[role="separator"], .sash, .resize-handle')) {
        resizing = true
        schedule()
      }
    }
    const up = (): void => {
      resizing = false
      schedule()
    }
    const resize = new ResizeObserver(schedule)
    const disposePresentation = onBrowserPresentationChanged(schedule)
    resize.observe(element)
    const mutation = new MutationObserver(schedule)
    mutation.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open']
    })
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', schedule)
    document.addEventListener('animationend', schedule)
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('pointerup', up, true)
    document.addEventListener('pointercancel', up, true)
    document.addEventListener('lostpointercapture', up, true)
    sendBoundsRef.current = send
    send()
    return () => {
      disposed = true
      sendBoundsRef.current = null
      disposePresentation()
      cancelAnimationFrame(frame)
      resize.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      document.removeEventListener('visibilitychange', schedule)
      document.removeEventListener('animationend', schedule)
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('pointerup', up, true)
      document.removeEventListener('pointercancel', up, true)
      document.removeEventListener('lostpointercapture', up, true)
      // Do not let an unmounted hidden mode hide the native view currently
      // owned by the other mode. Its layout effect will submit fresh bounds.
      if (getBrowserSurfaceOwner().mode === surfaceMode)
        void window.aether.browser
          .setBounds({
            tabId: tab.tabId,
            surface: getBrowserSurfaceOwner(),
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            visible: false
          })
          .catch(() => undefined)
    }
  }, [
    tab.tabId,
    viewportWidth,
    viewportHeight,
    viewportMobile,
    viewportScale,
    surfaceMode
  ])
  // Resubmit bounds for a new reveal request without tearing down and hiding
  // an already-visible native view for one frame.
  useLayoutEffect(() => {
    if (revealRequestId) sendBoundsRef.current?.()
  }, [revealRequestId])
  return (
    <div ref={host} className="browser-surface" aria-label="网页内容区域">
      <div className="browser-surface__placeholder">
        <Icon name="globe" size={28} />
        <span>
          {tab.loading
            ? '正在加载网页…'
            : tab.url === 'about:blank'
              ? '在地址栏输入网址，或打开项目的开发服务。'
              : '网页将在这里显示'}
        </span>
      </div>
    </div>
  )
}

function InspectorDrawer({
  tab,
  kind,
  onClose
}: {
  tab: BrowserTabState
  kind: Exclude<Inspector, null>
  onClose: () => void
}): JSX.Element {
  const [output, setOutput] = useState<unknown>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    // A document navigation starts a new console stream. Clear the previous
    // snapshot immediately so the drawer never presents old-page messages while
    // the first log from the new document is still arriving.
    setOutput(null)
    setError('')
  }, [tab.tabId, tab.navigationId, kind])
  useEffect(() => {
    let alive = true
    const read = (): void => {
      void window.aether.browser
        .read(tab.tabId, kind)
        .then((result) => {
          if (!alive) return
          if (!result.success) {
            setError(result.error ?? '无法读取页面记录')
            return
          }
          setOutput(result.output)
          setError('')
        })
        .catch((reason: unknown) => {
          if (alive) setError(String(reason))
        })
    }
    read()
    const timer = window.setInterval(read, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [tab.tabId, tab.navigationId, kind, revision])
  const rows = Array.isArray(output)
    ? output
    : output && typeof output === 'object' && 'entries' in output && Array.isArray(output.entries)
      ? output.entries
      : null
  return (
    <section
      className="browser-inspector"
      aria-label={kind === 'console' ? '浏览器控制台' : '浏览器网络请求'}
    >
      <header>
        <strong>{kind === 'console' ? '控制台' : '网络请求'}</strong>
        <span>{rows ? `${rows.length} 条记录` : '当前网页'}</span>
        <div className="browser-spacer" />
        <ToolButton
          label="刷新记录"
          icon="refresh"
          onClick={() => setRevision((value) => value + 1)}
        />
        <ToolButton label="关闭调试面板" icon="close" onClick={onClose} />
      </header>
      <div className="browser-inspector__body">
        {error ? (
          <p role="alert"><ErrorText message={error} /></p>
        ) : rows?.length === 0 ? (
          <p className="browser-empty-copy">暂无{kind === 'console' ? '控制台消息' : '网络请求'}</p>
        ) : rows ? (
          rows.map((entry, index) => <LogRow key={index} entry={entry} kind={kind} />)
        ) : (
          <pre>{output === null ? '正在读取…' : JSON.stringify(output, null, 2)}</pre>
        )}
      </div>
    </section>
  )
}

function LogRow({ entry, kind }: { entry: unknown; kind: Exclude<Inspector, null> }): JSX.Element {
  const record = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
  const failure =
    Boolean(record.error) ||
    record.level === 'error' ||
    (typeof record.status === 'number' && record.status >= 400)
  return (
    <div className={`browser-log${failure ? ' is-error' : ''}`}>
      <span className="browser-log__kind">
        {String(
          kind === 'console' ? (record.level ?? '日志') : (record.status ?? record.method ?? '请求')
        )}
      </span>
      <span className="browser-log__message" title={String(record.url ?? record.message ?? '')}>
        {String(
          kind === 'console'
            ? (record.message ?? JSON.stringify(entry))
            : (record.url ?? JSON.stringify(entry))
        )}
      </span>
      {record.error ? <span><ErrorText message={String(record.error)} /></span> : null}
      {typeof record.durationMs === 'number' ? (
        <small>{Math.round(record.durationMs)} ms</small>
      ) : null}
    </div>
  )
}

export function BrowserView({ surfaceMode = 'work', hideTabStrip = false, tabId }: { surfaceMode?: ClientSurfaceScope; hideTabStrip?: boolean; tabId?: string } = {}): JSX.Element {
  const state = useBrowserState(surfaceMode)
  const tab = tabId !== undefined ? state.tabs.find(item => item.tabId === tabId) : state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0]
  const localPreview = !!tab?.localFile && tab.localFile.kind !== 'html'
  const pluginPreview = Boolean(tab?.pluginPage)
  const bannerError = useDismissedValue(tab?.error || state.error, tab?.tabId ?? null)
  const [address, setAddress] = useState('')
  const addressRef = useRef<HTMLInputElement>(null)
  const [inspector, setInspector] = useState<Inspector>(null)
  const [connection, setConnection] = useState<BrowserConnectionState>({ status: 'disconnected' })
  const [menu, setMenu] = useState<{
    invocation: number
    tabId: string
    x: number
    y: number
    anchor: HTMLElement
  } | null>(null)
  const menuInvocation = useRef(0)
  const [addingToChat, setAddingToChat] = useState(false)
  const addingToChatRef = useRef(false)
  const menuTab = state.tabs.find((item) => item.tabId === menu?.tabId)
  useEffect(() => {
    void initializeBrowser().then(refreshBrowserSettings)
  }, [])
  const locationKey = `${tab?.tabId ?? ''}:${tab?.localFile?.path ?? ''}:${tab?.url ?? ''}`
  const [visible, setVisible] = useState(false)
  const observed = visible
  useEffect(() => {
    const sync = (): void => setVisible(getBrowserSurfaceOwner().mode === surfaceMode)
    sync()
    return onBrowserPresentationChanged(sync)
  }, [surfaceMode])
  const [observedLocation, setObservedLocation] = useState('')
  if (observedLocation !== locationKey) {
    setObservedLocation(locationKey)
    setAddress(tab?.localFile?.path ?? (tab?.url === 'about:blank' ? '' : (tab?.url ?? '')))
  }
  useEffect(() => {
    if (localPreview || pluginPreview) setInspector(null)
  }, [localPreview, pluginPreview])
  useEffect(() => {
    const host = addressRef.current?.closest('.browser-view')
    if (!observed || !host?.getClientRects().length || host.closest('[hidden], [inert], [aria-hidden="true"]')) return
    const dispose = setBrowserMenuTarget({ active: true, tab: tab ?? null }, {
      focusAddress: () => {
        addressRef.current?.focus()
        addressRef.current?.select()
      }
    })
    return dispose
  }, [observed, tab])
  useEffect(() => {
    if (!state.addressFocusRequest) return
    const frame = requestAnimationFrame(() => {
      addressRef.current?.focus()
      addressRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [state.addressFocusRequest])
  useEffect(() => {
    let alive = true
    void window.aether.browser
      .getConnection()
      .then((value) => {
        if (alive) setConnection(value)
      })
      .catch(() => undefined)
    const off = window.aether.browser.onConnection(setConnection)
    return () => {
      alive = false
      off()
    }
  }, [])
  const run = (action: 'back' | 'forward' | 'reload' | 'stop' | 'devtools'): void => {
    if (!tab) return
    if (action === 'reload') browserAction(() => reloadBrowserTab(tab.tabId))
    else if (!tab.pluginPage) browserAction(() => window.aether.browser.action({ tabId: tab.tabId, action }))
  }
  const openTabMenu = (
    item: BrowserTabState,
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>
  ): void => {
    openBrowserTabContextMenu(event, (x, y, anchor) => {
      if (item.tabId !== tab?.tabId) selectBrowserTab(item.tabId)
      setMenu({ invocation: ++menuInvocation.current, tabId: item.tabId, x, y, anchor })
    })
  }
  const addToChat = (item: BrowserTabState): void => {
    if (addingToChatRef.current) return
    addingToChatRef.current = true
    setAddingToChat(true)
    browserAction(async () => {
      try {
        await addBrowserTabToChat(item, connection, surfaceMode)
      } finally {
        addingToChatRef.current = false
        setAddingToChat(false)
      }
    })
  }
  const closeTabs = (ids: readonly string[], keepTabId?: string): void => {
    // A close group is fixed at selection time. Tabs opened by another action
    // while IPC is in flight must not become accidental close targets.
    if (keepTabId) selectBrowserTab(keepTabId)
    browserAction(async () => {
      const failures: string[] = []
      for (const id of ids) {
        if (!getBrowserState().tabs.some((item) => item.tabId === id)) continue
        try {
          await closeBrowserTab(id)
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (failures.length) throw new Error(`有 ${failures.length} 个标签页未能关闭：${failures[0]}`)
    })
  }
  const duplicateTab = (item: BrowserTabState): void => {
    const document = getPluginBrowserDocument(item.tabId)
    browserAction(() => document ? openPluginBrowserPage(document.page, document.context, document.development) : window.aether.browser.duplicate(item.tabId))
  }
  const viewport = (value: BrowserViewport | null): void => {
    if (tab)
      browserAction(() =>
        window.aether.browser.action({ tabId: tab.tabId, action: 'viewport', viewport: value })
      )
  }
  const navigate = (): void => {
    if (!address.trim()) return
    const localPath = localBrowserInput(address)
    if (localPath !== null) {
      browserAction(() => openLocalBrowserFile(localPath))
    } else if (tab && !tab.localFile && !tab.pluginPage)
      browserAction(() =>
        window.aether.browser.action({ tabId: tab.tabId, action: 'navigate', url: address.trim() })
      )
    else browserAction(() => openBrowser(address.trim(), { reveal: Boolean(tab?.pluginPage) }))
  }
  const [pickingElement, setPickingElement] = useState(false)
  const [annotationDraft, setAnnotationDraft] = useState<{
    tabId: string
    pageUrl: string
    pageTitle?: string
    element: BrowserPickedElement | null
    comment: string
  } | null>(null)
  const activeTabId = tab?.tabId
  useEffect(() => {
    setAnnotationDraft(null)
    setPickingElement(false)
    return () => {
      if (activeTabId) void window.aether.browser.cancelPickElement(activeTabId).catch(() => undefined)
    }
  }, [activeTabId])
  const startPickElement = (): void => {
    if (!tab || tab.localFile || tab.pluginPage) return
    if (pickingElement) {
      setPickingElement(false)
      void window.aether.browser.cancelPickElement(tab.tabId).catch(() => undefined)
      return
    }
    const targetTabId = tab.tabId
    const fallbackUrl = tab.url
    const fallbackTitle = tab.title
    setAnnotationDraft(null)
    setPickingElement(true)
    void window.aether.browser
      .pickElement(targetTabId)
      .then((picked) => {
        setPickingElement(false)
        if (!picked) return
        setAnnotationDraft({
          tabId: targetTabId,
          pageUrl: picked.pageUrl || fallbackUrl,
          pageTitle: picked.pageTitle || fallbackTitle,
          element: picked,
          comment: ''
        })
      })
      .catch((error) => {
        setPickingElement(false)
        const message = error instanceof Error ? error.message : '无法拾取页面元素'
        toast.info(`${message}，已切换为整页批注`)
        setAnnotationDraft({
          tabId: targetTabId,
          pageUrl: fallbackUrl,
          pageTitle: fallbackTitle,
          element: null,
          comment: ''
        })
      })
  }
  const submitBrowserAnnotation = (): void => {
    if (!annotationDraft?.comment.trim()) return
    const sent = sendBrowserAnnotationToAi({
      pageUrl: annotationDraft.pageUrl,
      pageTitle: annotationDraft.pageTitle,
      element: annotationDraft.element,
      comment: annotationDraft.comment
    })
    if (sent) {
      setAnnotationDraft(null)
      toast.success('网页批注已发送到当前对话输入框')
    }
  }
  const aiReady =
    !tab?.localFile && !tab?.pluginPage &&
    state.settings.aiEnabled &&
    connection.status === 'connected' &&
    tab?.context?.sessionId === connection.sessionId &&
    tab?.context?.engineId === connection.engineId

  return (
    <section
      className="browser-view"
      data-browser-surface-mode={surfaceMode}
      aria-label="内置浏览器"
      onKeyDown={(event) => {
        if (!(event.ctrlKey || event.metaKey)) return
        if (event.key.toLowerCase() === 'l') {
          event.preventDefault()
          addressRef.current?.focus()
          addressRef.current?.select()
        }
        if (event.key.toLowerCase() === 'r') {
          event.preventDefault()
          run('reload')
        }
        if (event.key.toLowerCase() === 't') {
          event.preventDefault()
          browserAction(() => createBrowserTab())
        }
        if (event.key.toLowerCase() === 'w' && tab) {
          event.preventDefault()
          event.stopPropagation()
          browserAction(() => closeBrowserTab(tab.tabId))
        }
      }}
    >
      {!hideTabStrip && <div className="browser-tabs" data-scroll-axis="x" role="tablist" aria-label="网页标签">
        {state.tabs.map((item, index) => (
          <div
            key={item.tabId}
            data-browser-tab-id={item.tabId}
            className={`browser-tab${item.tabId === tab?.tabId ? ' is-active' : ''}`}
            onContextMenu={(event) => openTabMenu(item, event)}
            onMouseDown={(event) => {
              if (event.button !== 1) return
              event.preventDefault()
              event.stopPropagation()
              closeTabs([item.tabId])
            }}
          >
            <button
              type="button"
              role="tab"
              aria-haspopup="menu"
              aria-expanded={menu?.tabId === item.tabId}
              aria-selected={item.tabId === tab?.tabId}
              tabIndex={item.tabId === tab?.tabId ? 0 : -1}
              title={`${item.localFile?.path ?? item.url} · 右键查看更多操作`}
              onClick={() => selectBrowserTab(item.tabId)}
              onKeyDown={(event) => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  openTabMenu(item, event)
                  return
                }
                const next =
                  event.key === 'ArrowRight'
                    ? (index + 1) % state.tabs.length
                    : event.key === 'ArrowLeft'
                      ? (index - 1 + state.tabs.length) % state.tabs.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? state.tabs.length - 1
                          : -1
                if (next < 0) return
                event.preventDefault()
                selectBrowserTab(state.tabs[next].tabId)
                const target = event.currentTarget
                  .closest('[role="tablist"]')
                  ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
                target?.focus()
              }}
            >
              {item.loading ? <Spinner size={12} /> : item.pluginPage ? <Icon name="puzzle" size={14} /> : item.localFile
                ? item.localFile.kind === 'directory' ? <Icon name="explorer" size={14} /> : <FileGlyph name={item.localFile.path} size={14} />
                : <Icon name="globe" size={14} />}
              <span>{item.title || (item.url === 'about:blank' ? '新标签页' : item.url)}</span>
            </button>
            <button
              type="button"
              className="browser-tab__close"
              aria-label={`关闭网页 ${item.title || item.url}`}
              onClick={() => browserAction(() => closeBrowserTab(item.tabId))}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        <ToolButton
          label="新建网页标签（Ctrl+T）"
          icon="plus"
          onClick={() => browserAction(() => createBrowserTab())}
        />
        <div className="browser-spacer" />
      </div>}
      {menu && menuTab ? (
        <BrowserTabContextMenu
          // A same-position right-click during exit is a new invocation. Its
          // predecessor's delayed dismissal must not close this fresh menu.
          key={menu.invocation}
          tab={menuTab}
          tabs={state.tabs}
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          onClose={() => setMenu(current => current?.invocation === menu.invocation ? null : current)}
          onNew={() => browserAction(() => createBrowserTab())}
          onDuplicate={() => duplicateTab(menuTab)}
          onReload={() =>
            browserAction(() =>
              reloadBrowserTab(menuTab.tabId)
            )
          }
          onStop={() =>
            browserAction(() =>
              window.aether.browser.action({ tabId: menuTab.tabId, action: 'stop' })
            )
          }
          onDevtools={() =>
            browserAction(() =>
              window.aether.browser.action({ tabId: menuTab.tabId, action: 'devtools' })
            )
          }
          onCopyAddress={() =>
            browserAction(async () => {
              await navigator.clipboard.writeText(menuTab.localFile?.path ?? menuTab.url)
              toast.success(menuTab.localFile ? '文件路径已复制' : '网页地址已复制')
            })
          }
          onAddToChat={() => addToChat(menuTab)}
          addToChatDisabled={
            !!menuTab.localFile || !!menuTab.pluginPage || addingToChat || !state.settings.aiEnabled || connection.status !== 'connected'
          }
          addToChatHint={
            menuTab.localFile
              ? '本地文件仅供本机预览'
              : addingToChat
                ? '正在添加…'
                : !state.settings.aiEnabled
                  ? '请先启用 AI 浏览器'
                  : connection.status !== 'connected'
                    ? '请先连接引擎并选择会话'
                    : '引用此标签页，允许 AI 读取和操作'
          }
          onCloseTab={() => closeTabs([menuTab.tabId])}
          onCloseOthers={() =>
            closeTabs(
              state.tabs.filter((item) => item.tabId !== menuTab.tabId).map((item) => item.tabId),
              menuTab.tabId
            )
          }
          onCloseRight={() =>
            closeTabs(
              state.tabs
                .slice(state.tabs.findIndex((item) => item.tabId === menuTab.tabId) + 1)
                .map((item) => item.tabId),
              menuTab.tabId
            )
          }
          onCloseAll={() => closeTabs(state.tabs.map((item) => item.tabId))}
        />
      ) : null}
      <form
        className="browser-navigation"
        onSubmit={(event) => {
          event.preventDefault()
          navigate()
        }}
      >
        <ToolButton
          label="后退"
          icon="chevron-right"
          className="browser-tool--back"
          disabled={!tab?.canGoBack}
          onClick={() => run('back')}
        />
        <ToolButton
          label="前进"
          icon="chevron-right"
          disabled={!tab?.canGoForward}
          onClick={() => run('forward')}
        />
        <ToolButton
          label={tab?.loading ? '停止加载' : '刷新网页（Ctrl+R）'}
          icon={tab?.loading ? 'stop' : 'refresh'}
          disabled={!tab}
          onClick={() => run(tab?.loading ? 'stop' : 'reload')}
        />
        <input
          ref={addressRef}
          className="browser-address field__input ui-input--compact"
          aria-label="网页地址"
          placeholder="输入网址、localhost:端口或本地路径"
          value={address}
          spellCheck={false}
          onChange={(event) => setAddress(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
        />
        <button type="submit" className="browser-tool" aria-label="打开地址" title="打开地址">
          <Icon name="play" size={15} />
        </button>
        <ToolButton label="打开本地文件" icon="explorer" onClick={() => browserAction(() => openLocalBrowserFile())} />
        {tab && !localPreview && !pluginPreview ? (
          <ToolButton
            label={pickingElement ? '正在拾取页面元素（点击取消或按 Esc）' : '点选页面元素并写批注发给 AI'}
            icon="chat"
            className={pickingElement || annotationDraft ? 'is-active' : ''}
            onClick={startPickElement}
          />
        ) : null}
        {tab && !localPreview && !pluginPreview ? <BrowserDisplayMenu key={tab.tabId} tab={tab} inspector={inspector}
          onViewport={viewport} onInspector={setInspector}
          onZoom={zoomFactor => browserAction(() => window.aether.browser.action({ tabId: tab.tabId, action: 'zoom', zoomFactor }))} /> : null}
        <ActionMenu
          label="浏览器更多操作"
          items={[
            {
              id: 'open-directory',
              label: '打开本地目录',
              icon: 'explorer',
              onSelect: () => browserAction(() => openLocalBrowserDirectory())
            },
            {
              id: 'devtools',
              label: '开发者工具',
              icon: 'terminal',
              separatorBefore: true,
              disabled: !tab || localPreview || pluginPreview,
              onSelect: () => run('devtools')
            },
            {
              id: 'settings',
              label: '浏览器设置',
              icon: 'settings',
              separatorBefore: true,
              onSelect: () => openAppSettings('browser')
            }
          ]}
        />
      </form>
      {pickingElement ? (
        <div className="browser-annotation-status" role="status">
          <span>请在下方网页中点击要修改的元素（按 Esc 取消）</span>
          <button
            type="button"
            onClick={() => {
              setPickingElement(false)
              if (tab) void window.aether.browser.cancelPickElement(tab.tabId).catch(() => undefined)
            }}
          >
            取消
          </button>
        </div>
      ) : null}
      {annotationDraft ? (
        <div className="browser-annotation-bar" aria-label="网页元素批注">
          <div className="browser-annotation-bar__head">
            <span title={annotationDraft.element?.selector ?? annotationDraft.pageUrl}>
              {annotationDraft.element
                ? `元素批注：${annotationDraft.element.selector}`
                : `整页批注：${annotationDraft.pageTitle || annotationDraft.pageUrl}`}
            </span>
            <button type="button" onClick={() => setAnnotationDraft(null)}>取消</button>
          </div>
          {annotationDraft.element?.text ? (
            <blockquote className="browser-annotation-bar__excerpt" title={annotationDraft.element.text}>
              {annotationDraft.element.text.slice(0, 140)}
              {annotationDraft.element.text.length > 140 ? '…' : ''}
            </blockquote>
          ) : null}
          <div className="browser-annotation-bar__row">
            <textarea
              rows={2}
              autoFocus
              placeholder="写下针对该元素/页面的修改意见（Ctrl+Enter 立即发给 AI）…"
              value={annotationDraft.comment}
              onChange={(event) =>
                setAnnotationDraft((prev) => (prev ? { ...prev, comment: event.target.value } : null))
              }
              onKeyDown={(event) => {
                if (event.key === 'Escape') setAnnotationDraft(null)
                else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  submitBrowserAnnotation()
                }
              }}
            />
            <button
              type="button"
              className="browser-annotation-bar__send"
              disabled={!annotationDraft.comment.trim()}
              onClick={submitBrowserAnnotation}
            >
              发给 AI
            </button>
          </div>
        </div>
      ) : null}
      {bannerError.visible ? (
        <div className="browser-error" role="alert">
          <Icon name="alert-circle" size={16} />
          <div className="browser-error__body">
            <span>页面未能打开</span>
            <ErrorText message={bannerError.value ?? ''} fallback="请查看诊断详情。" />
          </div>
          <button type="button" className="btn" onClick={() => run('reload')}>
            重试
          </button>
          <DismissButton onDismiss={bannerError.dismiss} />
        </div>
      ) : null}
      {/* 同级网页和调试面板必须使用不同 key，避免更新时残留旧网页容器。 */}
      {tab?.error ? (
        <div className="browser-empty" role="status">
          <Icon name="alert-circle" size={28} />
          <p>当前页面加载失败。</p>
        </div>
      ) : tab && pluginPreview ? (
        <PluginBrowserSurface key={`plugin:${tab.tabId}:${tab.navigationId}`} tabId={tab.tabId} />
      ) : tab && localPreview ? (
        <BrowserLocalPreview key={`local:${tab.tabId}`} tab={tab} />
      ) : tab ? (
        <BrowserSurface
          key={`surface:${tab.tabId}`}
          tab={tab}
          surfaceMode={surfaceMode}
          revealRequestId={
            state.revealRequest?.tabId === tab.tabId ? state.revealRequest.requestId : undefined
          }
        />
      ) : (
        <div className="browser-empty">
          <Icon name="globe" size={36} />
          <h2>打开网页、文件或目录</h2>
          <p>输入开发服务地址、文件或目录路径，即可在这里查看。</p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() =>
              browserAction(() => openBrowser(undefined, { reveal: false }))
            }
          >
            {state.ready ? '打开新标签页' : '正在准备…'}
          </button>
          <button type="button" className="btn" onClick={() => browserAction(() => openLocalBrowserFile())}>选择本地文件</button>
          <button type="button" className="btn" onClick={() => browserAction(() => openLocalBrowserDirectory())}>选择本地目录</button>
        </div>
      )}
      {tab && !localPreview && !pluginPreview && inspector === 'network' ? (
        <NetworkInspector
          key={`network:${tab.tabId}`}
          tab={tab}
          onClose={() => setInspector(null)}
        />
      ) : tab && !localPreview && !pluginPreview && inspector === 'console' ? (
        <InspectorDrawer
          key={`${tab.tabId}:${inspector}`}
          tab={tab}
          kind={inspector}
          onClose={() => setInspector(null)}
        />
      ) : null}
      <footer className="browser-status">
        <span className={`browser-status__dot${aiReady ? ' is-ready' : ''}`} />
        <span title={tab?.localFile ? '文件仅在本机预览' : connection.message}>
          {tab?.pluginPage ? '插件页面 · 使用已授权的平台能力' : tab?.localFile
            ? '本地文件预览'
            : !state.settings.aiEnabled
              ? 'AI 浏览器已关闭'
              : aiReady
                ? 'AI 可操作当前网页'
                : connection.status === 'connecting'
                  ? '正在连接 AI…'
                  : connection.status === 'error'
                    ? `AI 连接失败${connection.message ? `：${connection.message}` : ''}`
                    : connection.status === 'connected'
                      ? '网页尚未交给当前对话'
                      : '打开对话并连接引擎后，AI 可操作网页'}
        </span>
        {tab && !tab.localFile && !tab.pluginPage && state.settings.aiEnabled && connection.status === 'connected' ? (
          <button
            type="button"
            className="browser-text-tool"
            title="引用当前网页到会话，允许 AI 读取和操作"
            disabled={addingToChat}
            onClick={() => addToChat(tab)}
          >
            {addingToChat ? '正在添加…' : '添加到当前会话'}
          </button>
        ) : null}
        <div className="browser-spacer" />
        {localPreview ? <span>本机</span> : tab?.viewport ? (
          <span>
            {tab.viewport.width} × {tab.viewport.height}
          </span>
        ) : (
          <span>自适应</span>
        )}
      </footer>
    </section>
  )
}
