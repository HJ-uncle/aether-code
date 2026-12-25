import { useEffect, useState, type JSX } from 'react'
import type {
  BrowserConnectionMode,
  BrowserExternalChannel,
  ExternalBrowserLaunchCommand,
  ExternalBrowserStatus
} from '../../../../shared/browser'
import { SettingsGroup, SettingsRow, Toggle } from '../settings/SettingsGroup'
import { Select } from '@renderer/ui/Select'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import {
  browserAction,
  initializeBrowser,
  openBrowser,
  refreshBrowserSettings,
  updateBrowserSettings,
  useBrowserState
} from './browser-store'
import '../settings/settings-pages.css'
import './browser.css'
import {
  PHONE_VIEWPORT,
  DESKTOP_VIEWPORT,
  viewportPreset,
  customViewportLabel
} from './viewport-display'

export function BrowserSettingsView(): JSX.Element {
  const { settings, ready, error } = useBrowserState()
  const [homeUrl, setHomeUrl] = useState(settings.homeUrl)
  const [cdpUrl, setCdpUrl] = useState(settings.cdpUrl)
  const [saving, setSaving] = useState(false)
  const [savingCdp, setSavingCdp] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [externalStatus, setExternalStatus] = useState<ExternalBrowserStatus | null>(null)
  const [launchInfo, setLaunchInfo] = useState<ExternalBrowserLaunchCommand | null>(null)
  const [externalBusy, setExternalBusy] = useState<'' | 'launch' | 'test' | 'disconnect' | 'copy'>('')
  const storeError = useDismissedValue(error, 'browser-settings')
  const visibleError = saveError || (storeError.visible ? storeError.value : '')
  useEffect(() => {
    void initializeBrowser().then(refreshBrowserSettings)
    void window.aether.browser
      .externalStatus()
      .then((status) => setExternalStatus(status))
      .catch(() => undefined)
  }, [])
  useEffect(() => {
    if (settings.connectionMode === 'builtin') return
    void window.aether.browser
      .externalLaunchCommand({ channel: settings.externalChannel, cdpUrl: settings.cdpUrl })
      .then((info) => setLaunchInfo(info))
      .catch(() => undefined)
  }, [settings.connectionMode, settings.externalChannel, settings.cdpUrl])
  const [observedHomeUrl, setObservedHomeUrl] = useState(settings.homeUrl)
  if (observedHomeUrl !== settings.homeUrl) {
    setObservedHomeUrl(settings.homeUrl)
    setHomeUrl(settings.homeUrl)
  }
  const [observedCdpUrl, setObservedCdpUrl] = useState(settings.cdpUrl)
  if (observedCdpUrl !== settings.cdpUrl) {
    setObservedCdpUrl(settings.cdpUrl)
    setCdpUrl(settings.cdpUrl)
  }
  const saveHome = async (): Promise<void> => {
    setSaving(true)
    setSaveError('')
    try {
      await updateBrowserSettings({ homeUrl: homeUrl.trim() || 'about:blank' })
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }
  const saveCdpUrl = async (): Promise<void> => {
    setSavingCdp(true)
    setSaveError('')
    try {
      await updateBrowserSettings({ cdpUrl: cdpUrl.trim() })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
      toast.success('外部 CDP 地址已保存')
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSavingCdp(false)
    }
  }
  const handleModeChange = async (connectionMode: BrowserConnectionMode): Promise<void> => {
    setSaveError('')
    try {
      await updateBrowserSettings({ connectionMode })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const handleChannelChange = async (externalChannel: BrowserExternalChannel): Promise<void> => {
    setSaveError('')
    try {
      await updateBrowserSettings({ externalChannel })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const handleLaunchLoginWindow = async (): Promise<void> => {
    setExternalBusy('launch')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalLaunchLoginWindow({
        channel: settings.externalChannel
      })
      setExternalStatus(status)
      toast.success('已打开外部浏览器独立登录窗口，登录后即可在对话中直接复用登录态')
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleTestConnection = async (): Promise<void> => {
    setExternalBusy('test')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalTestConnection({
        connectionMode: settings.connectionMode,
        externalChannel: settings.externalChannel,
        cdpUrl: cdpUrl.trim() || settings.cdpUrl
      })
      setExternalStatus(status)
      if (status.connected) {
        toast.success(`外部浏览器连接成功：${status.browserProduct || status.cdpEndpoint || '已就绪'}`)
      } else if (status.errorMessage) {
        setSaveError(status.errorMessage)
      }
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleDisconnectExternal = async (): Promise<void> => {
    setExternalBusy('disconnect')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalDisconnect()
      setExternalStatus(status)
      toast.success('已断开调试连接（不会关闭外部浏览器窗口，也不会清理登录态）')
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleCopyLaunchCommand = async (): Promise<void> => {
    setExternalBusy('copy')
    setSaveError('')
    try {
      const info = await window.aether.browser.externalLaunchCommand({
        channel: settings.externalChannel,
        cdpUrl: cdpUrl.trim() || settings.cdpUrl
      })
      setLaunchInfo(info)
      await writeClipboardText(info.command)
      toast.success('已复制 Chrome 136+ 兼容启动命令')
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const detectedLabel =
    externalStatus && externalStatus.installedBrowsers.length > 0
      ? `已检测到：${externalStatus.installedBrowsers.map((item) => item.displayName).join('、')}`
      : '尚未检测到本机 Chrome 或 Edge，可安装后刷新或使用外部 CDP 地址'
  const effectiveLaunchCommand = externalStatus?.launchCommand || launchInfo?.command || ''
  const clear = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '清除浏览器数据？',
      body: '将清除内置浏览器中的登录状态、Cookie、缓存和站点存储。代码、对话和引擎配置不受影响。',
      confirmText: '清除数据',
      danger: true
    })
    if (!confirmed) return
    await window.aether.browser.clearData()
    toast.success('浏览器数据已清除')
  }
  return (
    <div className="settings-view browser-settings">
      <SettingsGroup
        title="打开网页"
        footer="这些偏好用于新建网页标签；已有标签可在浏览器工具栏中单独调整。"
      >
        <SettingsRow
          label="默认地址"
          description="可以是项目开发服务地址；about:blank 表示空白页。"
        >
          <form
            className="browser-settings__address"
            onSubmit={(event) => {
              event.preventDefault()
              void saveHome()
            }}
          >
            <input
              className="field__input"
              aria-label="浏览器默认地址"
              value={homeUrl}
              onChange={(event) => setHomeUrl(event.target.value)}
              placeholder="http://localhost:5173"
            />
            <button
              type="submit"
              className="btn"
              disabled={!ready || saving || homeUrl === settings.homeUrl}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </form>
        </SettingsRow>
        <SettingsRow label="默认网页缩放" description="只调整网页内容，不改变 IDE 的文字和布局。">
          <Select
            value={String(settings.zoomFactor)}
            title="默认网页缩放"
            options={[...new Set([0.5, 0.75, 1, 1.25, 1.5, 2, settings.zoomFactor])]
              .sort((a, b) => a - b)
              .map((value) => ({ value: String(value), label: `${Math.round(value * 100)}%` }))}
            disabled={!ready}
            onChange={(value) =>
              browserAction(() => updateBrowserSettings({ zoomFactor: Number(value) }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="默认视口"
          description="手机视口使用触摸模拟，桌面视口用于固定尺寸检查。"
        >
          <Select
            value={viewportPreset(settings.defaultViewport)}
            title="默认浏览器视口"
            options={[
              { value: 'fit', label: '适应编辑区域' },
              { value: 'desktop', label: '桌面 · 1280 × 800' },
              { value: 'phone', label: '手机 · 390 × 844' },
              ...(viewportPreset(settings.defaultViewport) === 'custom'
                ? [{ value: 'custom', label: customViewportLabel(settings.defaultViewport) }]
                : [])
            ]}
            disabled={!ready}
            onChange={(value) => {
              if (value === 'custom') return
              browserAction(() =>
                updateBrowserSettings({
                  defaultViewport:
                    value === 'fit' ? null : value === 'phone' ? PHONE_VIEWPORT : DESKTOP_VIEWPORT
                })
              )
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="会话与 AI">
        <SettingsRow
          label="保存网页登录状态"
          description="开启后保留站点登录和本地存储；切换后新建标签生效。"
        >
          <Toggle
            checked={settings.persistSession}
            label="保存网页登录状态"
            disabled={!ready}
            onChange={(persistSession) =>
              browserAction(() => updateBrowserSettings({ persistSession }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="允许 AI 使用内置浏览器"
          description="当前对话中的 AI 可以读取和操作分配给它的网页，操作过程在编辑器中可见。"
        >
          <Toggle
            checked={settings.aiEnabled}
            label="允许 AI 使用内置浏览器"
            disabled={!ready}
            onChange={(aiEnabled) => browserAction(() => updateBrowserSettings({ aiEnabled }))}
          />
        </SettingsRow>
        <SettingsRow label="站点数据" description="仅清除内置浏览器的 Cookie、缓存和登录状态，绝不影响外部 Chrome/Edge。">
          <button type="button" className="btn" onClick={() => browserAction(clear)}>
            清除浏览器数据…
          </button>
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        title="连接模式与外部登录态"
        footer="本地 HTML 预览与插件页始终运行在内置浏览器中；Aether 绝不读取系统默认 Chrome 的 Cookie 数据库，也绝不关闭或终止外部浏览器进程。"
      >
        <SettingsRow
          label="连接模式"
          description="推荐使用独立持久化外部目录：一次登录长期复用，原生兼容 Chrome 136+ 安全策略。"
        >
          <Select
            value={settings.connectionMode}
            title="浏览器连接模式"
            options={[
              { value: 'builtin', label: '内置浏览器（默认）' },
              { value: 'persistent-profile', label: '外部 Chrome/Edge（独立登录目录，推荐）' },
              { value: 'external-cdp', label: '外部 CDP 回环地址（高级）' }
            ]}
            disabled={!ready}
            onChange={(value) => {
              void handleModeChange(value as BrowserConnectionMode)
            }}
          />
        </SettingsRow>
        {settings.connectionMode !== 'builtin' ? (
          <>
            <SettingsRow label="浏览器通道" description={detectedLabel}>
              <Select
                value={settings.externalChannel}
                title="外部浏览器通道"
                options={[
                  { value: 'auto', label: '自动探测（优先 Chrome，其次 Edge）' },
                  { value: 'chrome', label: 'Google Chrome' },
                  { value: 'msedge', label: 'Microsoft Edge' }
                ]}
                disabled={!ready}
                onChange={(value) => {
                  void handleChannelChange(value as BrowserExternalChannel)
                }}
              />
            </SettingsRow>
            {settings.connectionMode === 'external-cdp' ? (
              <SettingsRow
                label="CDP 回环地址"
                description="仅允许 127.0.0.1 / localhost / [::1] 且端口在 1024–65535 范围内，禁止凭据与重定向。"
              >
                <form
                  className="browser-settings__address"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void saveCdpUrl()
                  }}
                >
                  <input
                    className="field__input"
                    aria-label="外部 CDP 回环地址"
                    value={cdpUrl}
                    onChange={(event) => setCdpUrl(event.target.value)}
                    placeholder="http://127.0.0.1:9222"
                  />
                  <button
                    type="submit"
                    className="btn"
                    disabled={!ready || savingCdp || cdpUrl.trim() === settings.cdpUrl}
                  >
                    {savingCdp ? '保存中…' : '保存'}
                  </button>
                </form>
              </SettingsRow>
            ) : null}
            <SettingsRow
              label="允许接管已有网页标签"
              description="默认关闭，仅操作 Aether 新建的标签页以保护隐私；开启后可访问已打开的普通 HTTP/HTTPS 网页（自动屏蔽 chrome://、file:// 等敏感页）。"
            >
              <Toggle
                checked={settings.externalAutoAttachExistingTabs}
                label="允许接管已有网页标签"
                disabled={!ready}
                onChange={(externalAutoAttachExistingTabs) =>
                  browserAction(() => updateBrowserSettings({ externalAutoAttachExistingTabs }))
                }
              />
            </SettingsRow>
            <SettingsRow
              label="连接管理"
              description={
                externalStatus?.connected
                  ? `已连接${externalStatus.browserProduct ? ` · ${externalStatus.browserProduct}` : ''}${externalStatus.cdpEndpoint ? ` (${externalStatus.cdpEndpoint})` : ''} · 可见标签 ${externalStatus.visibleTabCount}（Aether 新建 ${externalStatus.ownedTabCount}）`
                  : '未连接外部浏览器调试会话；断开操作仅解除附加，不会关闭浏览器窗口。'
              }
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleLaunchLoginWindow()}
                >
                  {externalBusy === 'launch' ? '正在打开…' : '打开登录窗口'}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleTestConnection()}
                >
                  {externalBusy === 'test' ? '测试中…' : '测试连接'}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== '' || !externalStatus?.connected}
                  onClick={() => void handleDisconnectExternal()}
                >
                  {externalBusy === 'disconnect' ? '断开中…' : '仅断开连接'}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleCopyLaunchCommand()}
                >
                  {externalBusy === 'copy' ? '复制中…' : '复制 Chrome 136+ 兼容启动命令'}
                </button>
              </div>
            </SettingsRow>
            {(settings.connectionMode === 'external-cdp' || externalStatus?.chrome136HintNeeded) &&
            effectiveLaunchCommand ? (
              <SettingsRow
                label="Chrome 136+ 启动命令"
                description="Chrome 136+ 禁止在默认 User Data 目录开启远程调试，请使用带独立 --user-data-dir 的命令启动。"
              >
                <code
                  style={{
                    display: 'block',
                    maxWidth: '420px',
                    padding: '6px 8px',
                    fontSize: '12px',
                    lineHeight: 1.4,
                    wordBreak: 'break-all',
                    borderRadius: '6px',
                    background: 'var(--bg-subtle, rgba(128,128,128,0.1))'
                  }}
                >
                  {effectiveLaunchCommand}
                </code>
              </SettingsRow>
            ) : null}
          </>
        ) : null}
      </SettingsGroup>
      {visibleError ? (
        <InlineNotice
          role="alert"
          className="settings-view__error"
          onDismiss={() => {
            if (saveError) setSaveError('')
            else storeError.dismiss()
          }}
        >
          {visibleError}
        </InlineNotice>
      ) : null}
      <div className="settings-view__actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => browserAction(() => openBrowser())}
        >
          打开浏览器
        </button>
      </div>
    </div>
  )
}
