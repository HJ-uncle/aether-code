import { Component, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '@renderer/core/app-context'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { Select, type SelectOption } from '@renderer/ui/Select'
import type {
  CatalogDiffEntry,
  CatalogDiffSummary,
  DeviceClass,
  DiscoveredPeerRecord,
  MeshDispatchRunRecord,
  MeshScheduleResult,
  MeshSyncDirection,
  MeshWorkspaceSyncMode,
  OfflineQueueTask,
  PairingTicket,
  PeerMeshStatus,
  PeerProbeResult,
  PeerTrustLevel,
  RelayStatusSnapshot,
  TrustedPeerRecord
} from '@shared/peer-mesh'
import { formatBundleBytes } from '../sessions/session-portability'
import {
  cancelMeshDispatchRun,
  cancelMeshOfflineTask,
  closePeerPairing,
  configureMeshRelay,
  configurePeerMesh,
  diffPeerSessions,
  dispatchRemoteMeshTask,
  drainMeshOfflineQueue,
  getMeshRelayStatus,
  getPeerMeshStatus,
  handoffSessionToPeer,
  listMeshDispatchRuns,
  listMeshOfflineQueue,
  listMeshPeers,
  openPeerPairing,
  pairWithPeer,
  probeMeshPeer,
  removeMeshPeer,
  respondMeshApproval,
  scheduleMeshPeer,
  subscribePeerMeshDrawer,
  syncSessionsWithPeer,
  updateMeshPeerWakeup,
  updatePeerTrust,
  wakeMeshPeer
} from './peer-mesh-client'
import './peer-mesh-drawer.css'

const DEVICE_CLASS_LABEL: Record<DeviceClass, string> = {
  desktop: '个人电脑',
  server: '服务器',
  'iot-edge': '边缘设备'
}

const DEVICE_CLASS_OPTIONS: SelectOption[] = [
  {
    value: 'desktop',
    label: '个人电脑',
    icon: 'layout-panel-left',
    description: '日常办公电脑，适合发起同步或交办任务。'
  },
  {
    value: 'server',
    label: '服务器',
    icon: 'engine',
    description: '长期开机的云主机或高配机，适合接手耗时任务。'
  },
  {
    value: 'iot-edge',
    label: '边缘 / 物联网设备',
    icon: 'globe',
    description: '树莓派等低功耗设备，弱网可通过中继连接。'
  }
]

const TRUST_LEVEL_OPTIONS: SelectOption[] = [
  {
    value: 'view',
    label: '仅查看',
    description: '对方只能看到会话目录，不能同步或执行任务。'
  },
  {
    value: 'sync',
    label: '可同步会话',
    description: '允许双方拉取或推送对话与项目文件。'
  },
  {
    value: 'dispatch',
    label: '可同步并调度',
    description: '除同步外，还允许把任务交给这台设备远程执行。'
  }
]

const DIFF_STATUS_LABEL: Record<CatalogDiffEntry['status'], string> = {
  'remote-only': '仅对端',
  'local-only': '仅本机',
  'in-sync': '已同步',
  'remote-ahead': '对端较新',
  'local-ahead': '本机较新',
  diverged: '存在分叉'
}

const AFFINITY_LABEL: Record<CatalogDiffEntry['workspaceAffinity'], string> = {
  'local-direct-ref': '本机目录直接命中',
  'same-git-remote': '同 Git 仓库可增量',
  'needs-copy': '需同步工作区',
  'scratch-only': '仅临时区'
}

const DEFAULT_ENGINE_PORT = 12323

function derivePeerEngineUrl(peer: TrustedPeerRecord, preferredPort: number): string {
  const endpoint = (peer.endpoints ?? []).find(Boolean) ?? ''
  const fallbackPort = Number.isInteger(preferredPort) && preferredPort > 0 && preferredPort <= 65535
    ? preferredPort
    : DEFAULT_ENGINE_PORT
  if (!endpoint) return `http://127.0.0.1:${fallbackPort}`
  try {
    const parsed = new URL(endpoint)
    const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:'
    return `${protocol}//${parsed.hostname}:${fallbackPort}`
  } catch {
    return endpoint
  }
}

function peerMatchesEngineTarget(
  peer: TrustedPeerRecord,
  currentTarget: string,
  engineMode: 'embedded' | 'remote'
): boolean {
  if (engineMode !== 'remote' || !currentTarget.trim()) return false
  try {
    const targetUrl = new URL(currentTarget)
    return (peer.endpoints ?? []).some(endpoint => {
      try {
        const peerUrl = new URL(endpoint)
        return peerUrl.hostname.toLowerCase() === targetUrl.hostname.toLowerCase()
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

class PeerMeshErrorBoundary extends Component<
  { onClose: () => void; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[peer-mesh] 设备协同抽屉渲染异常', error, info.componentStack)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="peer-mesh-backdrop" onClick={this.props.onClose}>
          <div className="peer-mesh-drawer" role="dialog" aria-label="局域网设备协同" onClick={e => e.stopPropagation()}>
            <div className="peer-mesh-header">
              <div className="peer-mesh-header__title">
                <Icon name="globe" size={16} />
                <span>设备协同与会话同步</span>
              </div>
              <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" aria-label="关闭" onClick={this.props.onClose}>
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className="peer-mesh-off">
              <div style={{ fontSize: 15, fontWeight: 600 }}>设备协同面板加载遇到异常</div>
              <div style={{ maxWidth: 460, fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                {this.state.error.message || '请确认已重启应用加载最新内嵌引擎后重试。'}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--primary"
                  onClick={() => this.setState({ error: null })}
                >
                  重试
                </button>
                <button type="button" className="peer-mesh-btn" onClick={this.props.onClose}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export function PeerMeshDrawer({
  onOpenSession
}: {
  onOpenSession: (sessionId: string) => void
}): JSX.Element | null {
  const { engine, userSettings, refreshSettings } = useApp()
  const currentEngineMode = engine.snapshot.mode === 'remote' ? 'remote' : userSettings.engineMode
  const currentEngineTarget = engine.snapshot.baseUrl || (userSettings.engineMode === 'remote' ? userSettings.remoteBaseUrl : '')
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<PeerMeshStatus | null>(null)
  const [trusted, setTrusted] = useState<TrustedPeerRecord[]>([])
  const [discovered, setDiscovered] = useState<DiscoveredPeerRecord[]>([])
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, PeerProbeResult>>({})

  // Config draft when mesh is disabled
  const [draftName, setDraftName] = useState('')
  const [draftClass, setDraftClass] = useState<DeviceClass>('desktop')
  const [savingConfig, setSavingConfig] = useState(false)

  // Pairing UI
  const [ticket, setTicket] = useState<PairingTicket | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairEndpoint, setPairEndpoint] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [pairingBusy, setPairingBusy] = useState(false)

  // Switch active engine to a paired peer
  const [switchPeer, setSwitchPeer] = useState<TrustedPeerRecord | null>(null)
  const [switchUrl, setSwitchUrl] = useState('')
  const [switchToken, setSwitchToken] = useState('')
  const [switchBusy, setSwitchBusy] = useState(false)
  const [switchError, setSwitchError] = useState('')

  const openSwitchEngineDialog = useCallback((peer: TrustedPeerRecord): void => {
    setSwitchPeer(peer)
    setSwitchUrl(derivePeerEngineUrl(peer, userSettings.preferredPort))
    setSwitchToken('')
    setSwitchError('')
  }, [userSettings.preferredPort])

  const handleConfirmSwitchEngine = useCallback(async (): Promise<void> => {
    if (!switchPeer || switchBusy) return
    const trimmedUrl = switchUrl.trim().replace(/\/+$/, '')
    if (!trimmedUrl) {
      setSwitchError('请输入对方的引擎服务地址，例如 http://192.168.1.20:12323。')
      return
    }
    try {
      const parsed = new URL(trimmedUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setSwitchError('引擎地址必须以 http:// 或 https:// 开头。')
        return
      }
    } catch {
      setSwitchError('引擎地址格式不正确，例如 http://192.168.1.20:12323。')
      return
    }
    setSwitchBusy(true)
    setSwitchError('')
    try {
      const result = await window.aether.engine.applyConnection({
        engineMode: 'remote',
        preferredPort: userSettings.preferredPort,
        remoteBaseUrl: trimmedUrl,
        autoStartEngine: userSettings.autoStartEngine,
        ...(switchToken.trim() ? { instanceToken: switchToken.trim() } : {})
      })
      await refreshSettings()
      if (result.phase === 'error') {
        throw new Error(result.error || '无法连接到该设备引擎，请检查地址、端口和访问令牌。')
      }
      toast.success(`已切换为「${switchPeer.displayName}」的引擎`)
      setSwitchPeer(null)
      setOpen(false)
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitchBusy(false)
    }
  }, [switchPeer, switchBusy, switchUrl, switchToken, userSettings.preferredPort, userSettings.autoStartEngine, refreshSettings])

  const handleSwitchBackLocal = useCallback(async (): Promise<void> => {
    if (switchBusy) return
    setSwitchBusy(true)
    try {
      const result = await window.aether.engine.applyConnection({
        engineMode: 'embedded',
        preferredPort: userSettings.preferredPort,
        remoteBaseUrl: userSettings.remoteBaseUrl,
        autoStartEngine: userSettings.autoStartEngine
      })
      await refreshSettings()
      if (result.phase === 'error') {
        throw new Error(result.error || '切回本机引擎失败')
      }
      toast.success('已切回本机引擎')
      setOpen(false)
    } catch (err) {
      toast.error(`切回本机引擎失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSwitchBusy(false)
    }
  }, [switchBusy, userSettings.preferredPort, userSettings.remoteBaseUrl, userSettings.autoStartEngine, refreshSettings])

  // Diff & sync selection UI
  const [diff, setDiff] = useState<CatalogDiffSummary | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [direction, setDirection] = useState<MeshSyncDirection>('pull')
  const [workspaceMode, setWorkspaceMode] = useState<MeshWorkspaceSyncMode>('none')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState('')
  const [asCopy, setAsCopy] = useState(false)
  const [syncing, setSyncing] = useState(false)

  // Default view is simple session sync; power-user 3B/3C controls live behind Advanced.
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [handoffingId, setHandoffingId] = useState<string | null>(null)

  // Phase 3B: capability scheduler, handoff & live remote runs / approval passthrough
  const [scheduleTags, setScheduleTags] = useState('')
  const [scheduleResult, setScheduleResult] = useState<MeshScheduleResult | null>(null)
  const [scheduling, setScheduling] = useState(false)
  const [dispatchSessionId, setDispatchSessionId] = useState('')
  const [dispatchPrompt, setDispatchPrompt] = useState('')
  const [dispatchRole, setDispatchRole] = useState('')
  const [dispatchAutoSelect, setDispatchAutoSelect] = useState(true)
  const [dispatchEnqueueOffline, setDispatchEnqueueOffline] = useState(true)
  const [dispatchWakeOffline, setDispatchWakeOffline] = useState(true)
  const [dispatching, setDispatching] = useState(false)
  const [runs, setRuns] = useState<MeshDispatchRunRecord[]>([])

  // Phase 3C: Reverse WSS E2EE relay, offline queue & wakeup hooks
  const [relayStatus, setRelayStatus] = useState<RelayStatusSnapshot | null>(null)
  const [relayUrlDraft, setRelayUrlDraft] = useState('')
  const [relaySaving, setRelaySaving] = useState(false)
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueueTask[]>([])
  const [drainingQueue, setDrainingQueue] = useState(false)
  const [wolMacDraft, setWolMacDraft] = useState('')
  const [webhookUrlDraft, setWebhookUrlDraft] = useState('')
  const [waking, setWaking] = useState(false)

  const refreshState = useCallback(async () => {
    setLoading(true)
    try {
      const [s, peers] = await Promise.all([getPeerMeshStatus(), listMeshPeers()])
      if (!s || typeof s !== 'object') {
        throw new Error('引擎未返回有效的设备协同状态')
      }
      const nextTrusted = Array.isArray(peers?.trusted) ? peers.trusted : []
      const nextDiscovered = Array.isArray(peers?.discovered) ? peers.discovered : []
      setStatus(s)
      setDraftName(prev => prev || s.displayName || '')
      setDraftClass(s.deviceClass ?? 'desktop')
      setTrusted(nextTrusted)
      setDiscovered(nextDiscovered)
      setTicket(s.activePairing ? {
        ...s.activePairing,
        nodeId: s.nodeId,
        displayName: s.displayName,
        publicKeyFingerprint: s.publicKeyFingerprint,
        createdAt: Date.now()
      } : null)
      setSelectedPeerId(prev => {
        if (prev && nextTrusted.some(p => p.nodeId === prev)) return prev
        return nextTrusted[0]?.nodeId ?? null
      })
    } catch (error) {
      toast.error(`读取设备协同状态失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  const loadPeerDiff = useCallback(async (peerId: string) => {
    setDiffLoading(true)
    setSelectedIds(new Set())
    try {
      const [probe, summary] = await Promise.all([
        probeMeshPeer(peerId),
        diffPeerSessions(peerId)
      ])
      setProbes(prev => ({ ...prev, [peerId]: probe }))
      setDiff(summary)
    } catch (error) {
      setDiff(null)
      toast.error(`拉取设备会话目录失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDiffLoading(false)
    }
  }, [])

  useEffect(() => subscribePeerMeshDrawer(() => {
    setOpen(true)
    void refreshState()
  }), [refreshState])

  const drawerRef = useRef<HTMLDivElement>(null)
  const switchModalRef = useRef<HTMLDivElement>(null)
  const drawerMotion = useMotionPresence(open)
  const drawerOverlay = useOverlay({
    open,
    present: drawerMotion.present,
    modal: true,
    panelRef: drawerRef,
    closeOnOutside: true,
    closeOnEscape: true,
    onClose: () => setOpen(false)
  })
  const switchPeerShown = useMotionValue(switchPeer)
  const switchMotion = useMotionPresence(Boolean(switchPeer))
  const switchOverlay = useOverlay({
    open: Boolean(switchPeer),
    present: switchMotion.present,
    modal: true,
    panelRef: switchModalRef,
    ownerId: drawerOverlay.id,
    closeOnOutside: !switchBusy,
    closeOnEscape: !switchBusy,
    onClose: () => { if (!switchBusy) setSwitchPeer(null) }
  })

  const activeRuns = runs.filter(
    r => r.status === 'running' || r.status === 'waiting-approval' || (r.pendingApprovals ?? []).length > 0
  )
  // A fresh list is returned on every poll. Only a change of cadence should restart the timer.
  const livePollMs = showAdvanced || activeRuns.length > 0 ? 1500 : 4000
  // Poll nearby discovery, live remote dispatch runs, and offline queue while drawer is open
  useEffect(() => {
    if (!open || !status?.running) return
    const refreshLive = () => {
      void listMeshPeers().then(res => {
        if (Array.isArray(res?.trusted)) setTrusted(res.trusted)
        if (Array.isArray(res?.discovered)) setDiscovered(res.discovered)
      }).catch(() => undefined)
      void listMeshDispatchRuns().then(r => {
        if (Array.isArray(r)) setRuns(r)
      }).catch(() => undefined)
      void listMeshOfflineQueue().then(q => {
        if (Array.isArray(q)) setOfflineQueue(q)
      }).catch(() => undefined)
      void getMeshRelayStatus().then(r => {
        if (r && typeof r === 'object') {
          setRelayStatus(r)
          setRelayUrlDraft(prev => prev || r.url || '')
        }
      }).catch(() => undefined)
    }
    refreshLive()
    const timer = window.setInterval(refreshLive, livePollMs)
    return () => window.clearInterval(timer)
  }, [open, status?.running, livePollMs])

  // Countdown tick for active 6-digit pairing ticket
  useEffect(() => {
    if (!open || !ticket) return
    const timer = window.setInterval(() => {
      const now = Date.now()
      setNowTick(now)
      if (now >= ticket.expiresAt) setTicket(null)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, ticket])

  // Auto-load catalog diff whenever selected peer changes
  useEffect(() => {
    if (!open || !status?.running || !selectedPeerId) {
      setDiff(null)
      return
    }
    void loadPeerDiff(selectedPeerId)
  }, [open, status?.running, selectedPeerId, loadPeerDiff])

  const selectedPeer = useMemo(
    () => trusted.find(p => p.nodeId === selectedPeerId) ?? null,
    [trusted, selectedPeerId]
  )

  const filteredEntries = useMemo(() => {
    if (!diff) return []
    return diff.entries.filter(entry => {
      if (direction === 'pull') return Boolean(entry.remote)
      return Boolean(entry.local)
    })
  }, [diff, direction])

  const handleToggleEnabled = async (enabled: boolean) => {
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({
        enabled,
        ...(enabled && draftName.trim() ? { displayName: draftName.trim() } : {}),
        ...(enabled ? { deviceClass: draftClass } : {})
      })
      setStatus(next)
      toast.success(enabled ? '已开启局域网设备协同' : '已关闭设备协同（零后台监听）')
      await refreshState()
    } catch (error) {
      toast.error(`切换设备协同失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleOpenPairing = async () => {
    try {
      const next = await openPeerPairing()
      setTicket(next)
      setNowTick(Date.now())
      toast.success(`一次性配对码已生成：${next.code}（120 秒有效）`)
    } catch (error) {
      toast.error(`生成配对码失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const handleClosePairing = async () => {
    await closePeerPairing().catch(() => undefined)
    setTicket(null)
  }

  const handlePairSubmit = async () => {
    const raw = pairEndpoint.trim()
    if (!raw) {
      toast.info('请输入设备地址或粘贴 aether://pair?... 配对链接')
      return
    }
    setPairingBusy(true)
    try {
      const peer = raw.toLowerCase().startsWith('aether://pair')
        ? await pairWithPeer({ pairUrl: raw })
        : await pairWithPeer({ endpoint: raw, code: pairCode.trim() })
      toast.success(`已与 ${peer.displayName} 完成安全配对`)
      setPairEndpoint('')
      setPairCode('')
      await refreshState()
      setSelectedPeerId(peer.nodeId)
    } catch (error) {
      toast.error(`配对失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setPairingBusy(false)
    }
  }

  const handleChangeTrust = async (peer: TrustedPeerRecord, trustLevel: PeerTrustLevel) => {
    try {
      await updatePeerTrust(peer.nodeId, trustLevel)
      toast.success(`已更新 ${peer.displayName} 权限为 ${trustLevel}`)
      await refreshState()
    } catch (error) {
      toast.error(`更新权限失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const handleRemovePeer = async (peer: TrustedPeerRecord) => {
    try {
      await removeMeshPeer(peer.nodeId)
      toast.info(`已解除与 ${peer.displayName} 的信任配对`)
      if (selectedPeerId === peer.nodeId) setSelectedPeerId(null)
      await refreshState()
    } catch (error) {
      toast.error(`解除配对失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const toggleSelectSession = (sid: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(sid)) next.delete(sid)
      else next.add(sid)
      return next
    })
  }

  const handleSelectAll = () => {
    if (selectedIds.size === filteredEntries.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(filteredEntries.map(e => e.sessionId)))
    }
  }

  const handleSync = async () => {
    if (!selectedPeer || selectedIds.size === 0) return
    setSyncing(true)
    try {
      const titlesBySessionId: Record<string, string> = {}
      for (const e of filteredEntries) titlesBySessionId[e.sessionId] = e.title

      const result = await syncSessionsWithPeer(
        {
          peerNodeId: selectedPeer.nodeId,
          sessionIds: [...selectedIds],
          direction,
          workspaceMode,
          ...(targetWorkspaceDir.trim() ? { targetWorkspaceDir: targetWorkspaceDir.trim() } : {}),
          asCopy
        },
        {
          titlesBySessionId,
          onOpenSession: (sid) => {
            setOpen(false)
            onOpenSession(sid)
          }
        }
      )

      if (result.failed === 0) {
        if (!(result.direction === 'pull' && result.succeeded === 1)) {
          toast.success(
            `${direction === 'pull' ? '拉取' : '推送'}完成：${result.succeeded} 个会话（${formatBundleBytes(result.totalTransferredBytes)}）`
          )
        }
      } else {
        const firstErr = result.results.find(r => !r.ok)?.error ?? '部分失败'
        toast.error(`同步完成：成功 ${result.succeeded} / 失败 ${result.failed}（${firstErr}）`)
      }
      await loadPeerDiff(selectedPeer.nodeId)
    } catch (error) {
      toast.error(`同步失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSyncing(false)
    }
  }

  const handleQuickHandoff = async (entry: CatalogDiffEntry) => {
    if (!selectedPeer || handoffingId) return
    setHandoffingId(entry.sessionId)
    try {
      const res = await handoffSessionToPeer({
        peerNodeId: selectedPeer.nodeId,
        sessionId: entry.sessionId,
        workspaceMode
      })
      toast.success(`会话已接力至 ${res.targetDisplayName}，尚未启动任务`)
      setRuns(await listMeshDispatchRuns())
    } catch (err) {
      toast.error(`会话接力失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setHandoffingId(null)
    }
  }

  if (!drawerMotion.present) return null

  const remainingSec = ticket ? Math.max(0, Math.ceil((ticket.expiresAt - nowTick) / 1000)) : 0
  const pendingQueueCount = offlineQueue.filter(t => t.status === 'pending' || t.status === 'retrying').length
  const hasAdvancedActivity = pendingQueueCount > 0 || Boolean(relayStatus?.connected)
  const unsafeReplay = !status?.verifiedDispatch && offlineQueue.some(task =>
    (task.type === 'dispatch' || task.type === 'handoff') && (task.status === 'pending' || task.status === 'retrying'))
  const dispatchBlock = !status?.verifiedDispatch ? '当前引擎无法确认远端执行能力，请先升级引擎。'
    : !dispatchAutoSelect && !selectedPeer ? '请指定一台设备，或开启自动选择。'
    : !dispatchAutoSelect && selectedPeer?.trustLevel !== 'dispatch' ? '指定设备未获远程委派权限。' : ''
  const canQuickHandoff = Boolean(selectedPeer && selectedPeer.trustLevel === 'dispatch' && diff?.peerOnline)

  const drawerContent = (
    <PeerMeshErrorBoundary onClose={() => setOpen(false)}>
    <OverlayScope id={drawerOverlay.id}>
    <div
      className="peer-mesh-backdrop"
      {...drawerMotion.motionProps}
      {...drawerOverlay.layerProps}
      style={{ zIndex: drawerOverlay.zIndex }}
      data-motion-axis="y"
      onClick={() => setOpen(false)}
    >
      <div ref={drawerRef} className="peer-mesh-drawer" role="dialog" aria-modal="true" aria-label="局域网设备协同" tabIndex={-1} onClick={e => e.stopPropagation()}>
        <div className="peer-mesh-header">
          <div className="peer-mesh-header__lead">
            <div className="peer-mesh-header__icon" aria-hidden="true">
              <Icon name="globe" size={16} />
            </div>
            <div className="peer-mesh-header__title-group">
              <div className="peer-mesh-header__title">设备协同</div>
              {status?.running && (
                <div
                  className="peer-mesh-header__meta"
                  title={status.publicKeyFingerprint ? `设备指纹：${status.publicKeyFingerprint}` : undefined}
                >
                  {status.displayName} · {DEVICE_CLASS_LABEL[status.deviceClass] ?? status.deviceClass} · {(status.endpoints ?? [])[0] ?? `端口 ${status.listenPort}`}
                </div>
              )}
            </div>
          </div>
          <div className="peer-mesh-header__actions">
            {status?.enabled && (
              <>
                <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                  <Icon name="shield" size={13} />
                  <span>生成配对码</span>
                </button>
                <button
                  type="button"
                  className={`peer-mesh-btn ${showAdvanced ? 'peer-mesh-btn--active' : ''}`}
                  aria-pressed={showAdvanced}
                  title="跨外网中继、离线队列、远程唤醒与高级节点调度"
                  onClick={() => setShowAdvanced(prev => !prev)}
                >
                  <Icon name="settings" size={13} />
                  <span>{showAdvanced ? '返回同步' : pendingQueueCount > 0 ? `高级 (${pendingQueueCount})` : '高级'}</span>
                  {!showAdvanced && hasAdvancedActivity && pendingQueueCount === 0 && (
                    <span className="peer-mesh-dot peer-mesh-dot--online" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--icon"
                  disabled={loading}
                  title="刷新设备状态"
                  aria-label="刷新设备状态"
                  onClick={() => void refreshState()}
                >
                  <Icon name="refresh" size={13} />
                </button>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--danger"
                  disabled={savingConfig}
                  onClick={() => void handleToggleEnabled(false)}
                >
                  关闭协同
                </button>
              </>
            )}
            <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" aria-label="关闭" onClick={() => setOpen(false)}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {ticket && (
          <div className="peer-mesh-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>一次性配对码（{remainingSec}s 后失效）：</span>
              <span className="peer-mesh-code">{ticket.code}</span>
              <span style={{ color: 'var(--fg-muted)' }}>{ticket.endpoint}</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="peer-mesh-btn"
                onClick={() => {
                  void writeClipboardText(ticket.pairUrl).then(
                    () => toast.success('已复制配对链接，可在另一台设备直接粘贴配对'),
                    () => toast.error('复制失败，请重试')
                  )
                }}
              >
                <Icon name="copy" size={13} />
                <span>复制配对链接</span>
              </button>
              <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" onClick={handleClosePairing}>
                取消
              </button>
            </div>
          </div>
        )}

        {!status?.enabled ? (
          <div className="peer-mesh-off">
            <div className="peer-mesh-off__icon">
              <Icon name="globe" size={28} />
            </div>
            <div className="peer-mesh-off__title">多设备协同（默认关闭，不占后台资源）</div>
            <div className="peer-mesh-off__desc">
              开启后，就能在多台电脑、服务器或树莓派等小设备之间互相传会话。
              只有双方输入一次性 6 位配对码确认后才会连接；同步时可自由选「只传对话」或「连同项目文件一起传」。
            </div>
            <div className="peer-mesh-off__card">
              <label className="peer-mesh-field" htmlFor="peer-mesh-device-name">
                <span>这台设备叫什么</span>
                <input
                  id="peer-mesh-device-name"
                  className="peer-mesh-input"
                  value={draftName}
                  placeholder="例如：办公室台式机 / 客厅树莓派"
                  onChange={e => setDraftName(e.target.value)}
                />
              </label>
              <div className="peer-mesh-field">
                <span>这台设备是什么类型</span>
                <Select
                  ariaLabel="设备类型"
                  value={draftClass}
                  options={DEVICE_CLASS_OPTIONS}
                  onChange={value => setDraftClass(value as DeviceClass)}
                  className="peer-mesh-select-wrap"
                  panelClassName="peer-mesh-select-panel"
                  width={398}
                />
                <div className="peer-mesh-field__hint">
                  {DEVICE_CLASS_OPTIONS.find(opt => opt.value === draftClass)?.description}
                </div>
              </div>
              <button
                type="button"
                className="peer-mesh-btn peer-mesh-btn--primary peer-mesh-btn--lg"
                disabled={savingConfig}
                onClick={() => void handleToggleEnabled(true)}
              >
                <Icon name="plug" size={14} />
                <span>{savingConfig ? '正在开启…' : '开启设备协同'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="peer-mesh-body">
            {/* Left sidebar: trusted peers, LAN discovery, manual pairing */}
            <aside className="peer-mesh-sidebar">
              <div className="peer-mesh-sidebar-section">
                <div className="peer-mesh-section-title">
                  <span>已配对设备</span>
                  <span className="peer-mesh-section-count">{trusted.length}</span>
                </div>
                <div className="peer-mesh-peer-list">
                  {trusted.length === 0 && (
                    <div className="peer-mesh-inset-note">
                      还没有已配对设备。点击「生成配对码」或从下方添加。
                    </div>
                  )}
                  {trusted.map(peer => {
                    const probe = probes[peer.nodeId]
                    const active = peer.nodeId === selectedPeerId
                    const isCurrentEngine = peerMatchesEngineTarget(peer, currentEngineTarget, currentEngineMode)
                    return (
                      <div
                        key={peer.nodeId}
                        role="button"
                        tabIndex={0}
                        className={`peer-mesh-peer-card ${active ? 'peer-mesh-peer-card--active' : ''}`}
                        onClick={() => setSelectedPeerId(peer.nodeId)}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setSelectedPeerId(peer.nodeId) }}
                      >
                        <div className="peer-mesh-peer-row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span className={`peer-mesh-dot ${probe?.online ? 'peer-mesh-dot--online' : ''}`} />
                            <span className="peer-mesh-peer-name">{peer.displayName}</span>
                          </div>
                          <span className="peer-mesh-tag">{DEVICE_CLASS_LABEL[peer.deviceClass]}</span>
                        </div>
                        <div className="peer-mesh-peer-meta">
                          <span>{probe?.online && probe.latencyMs !== undefined ? `在线 · ${probe.latencyMs}ms` : (peer.endpoints ?? [])[0] ?? '未知地址'}</span>
                          <span>{isCurrentEngine ? '当前引擎' : `权限: ${peer.trustLevel}`}</span>
                        </div>
                        <div className="peer-mesh-peer-actions">
                          {isCurrentEngine ? (
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--xs"
                              disabled={switchBusy}
                              onClick={e => {
                                e.stopPropagation()
                                void handleSwitchBackLocal()
                              }}
                            >
                              <Icon name="engine" size={11} />
                              <span>切回本机引擎</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--xs"
                              title="把客户端直接切换到这台设备的引擎（使用它的配置、会话和项目）"
                              disabled={switchBusy}
                              onClick={e => {
                                e.stopPropagation()
                                openSwitchEngineDialog(peer)
                              }}
                            >
                              <Icon name="plug" size={11} />
                              <span>切换为该设备引擎</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="peer-mesh-sidebar-section">
                <div className="peer-mesh-section-title">
                  <span>局域网发现</span>
                  <span className="peer-mesh-section-count">{discovered.filter(d => !d.paired).length}</span>
                </div>
                <div className="peer-mesh-peer-list">
                  {discovered.filter(d => !d.paired).length === 0 && (
                    <div className="peer-mesh-inset-note">
                      正在安静搜索同一局域网内的设备…
                    </div>
                  )}
                  {discovered.filter(d => !d.paired).map(d => (
                    <div key={d.nodeId} className="peer-mesh-peer-card" onClick={() => setPairEndpoint(d.endpoint)}>
                      <div className="peer-mesh-peer-row">
                        <span className="peer-mesh-peer-name">{d.displayName}</span>
                        <span className="peer-mesh-tag">{d.pairingOpen ? '等待配对' : DEVICE_CLASS_LABEL[d.deviceClass]}</span>
                      </div>
                      <div className="peer-mesh-peer-meta">
                        <span>{d.endpoint} · 点击填入地址</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="peer-mesh-sidebar-section peer-mesh-pair-box">
                <div className="peer-mesh-section-title">
                  <span>添加设备</span>
                </div>
                <div className="peer-mesh-input-group">
                  <input
                    className="peer-mesh-input"
                    placeholder="地址或配对链接"
                    title="支持 http://192.168.x.x:41235 或粘贴 aether://pair?... 配对链接"
                    value={pairEndpoint}
                    onChange={e => setPairEndpoint(e.target.value)}
                  />
                  {!pairEndpoint.trim().toLowerCase().startsWith('aether://pair') && (
                    <input
                      className="peer-mesh-input"
                      placeholder="6 位配对码"
                      value={pairCode}
                      maxLength={8}
                      onChange={e => setPairCode(e.target.value)}
                    />
                  )}
                </div>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--primary peer-mesh-btn--block"
                  disabled={pairingBusy || !pairEndpoint.trim()}
                  onClick={() => void handlePairSubmit()}
                >
                  <Icon name="plus" size={13} />
                  <span>{pairingBusy ? '正在配对…' : '立即配对'}</span>
                </button>
              </div>
            </aside>

            {/* Right main: simple session sync by default; live runs banner only when active; 3B/3C controls inside Advanced */}
            <section className="peer-mesh-main">
              {!showAdvanced && activeRuns.length > 0 && (
                <div className="peer-mesh-live-banner" role="region" aria-label="远程执行中">
                  {activeRuns.map(run => (
                    <div key={run.runId} className="peer-mesh-live-banner__item">
                      <div className="peer-mesh-card-head">
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                          {run.targetDisplayName} 正在运行 · {run.sessionId}
                        </span>
                        <button
                          type="button"
                          className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--danger"
                          onClick={async () => {
                            await cancelMeshDispatchRun(run.runId)
                            setRuns(await listMeshDispatchRuns())
                          }}
                        >
                          取消
                        </button>
                      </div>
                      {(run.pendingApprovals ?? []).map(appr => (
                        <div key={appr.approvalId} className="peer-mesh-approval-box">
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            需要确认操作：{appr.toolName}（{appr.summary}）
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--primary"
                              onClick={async () => {
                                await respondMeshApproval({ runId: run.runId, approvalId: appr.approvalId, approved: true })
                                toast.success('已允许远端执行该操作')
                                setRuns(await listMeshDispatchRuns())
                              }}
                            >
                              同意
                            </button>
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--danger"
                              onClick={async () => {
                                await respondMeshApproval({ runId: run.runId, approvalId: appr.approvalId, approved: false, reason: '桌面端拒绝' })
                                toast.info('已拒绝该审批请求')
                                setRuns(await listMeshDispatchRuns())
                              }}
                            >
                              拒绝
                            </button>
                          </div>
                        </div>
                      ))}
                      {run.outputText && <pre className="peer-mesh-run-output">{run.outputText}</pre>}
                    </div>
                  ))}
                </div>
              )}

              {showAdvanced ? (
                <div className="peer-mesh-panel" role="region" aria-label="高级设置">
                  <div className="peer-mesh-advanced-head">
                    <div>
                      <div className="peer-mesh-card-title">高级设置</div>
                      <div style={{ fontSize: 12, color: 'var(--fg-muted)', marginTop: 2 }}>
                        仅在跨外网连接、弱网离线队列、远程唤醒或手动指定节点调度时需要配置。
                      </div>
                    </div>
                    <button type="button" className="peer-mesh-btn" onClick={() => setShowAdvanced(false)}>
                      返回会话同步
                    </button>
                  </div>

                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">跨外网加密中继（NAT / 弱网）</span>
                      <span className="peer-mesh-badge peer-mesh-badge--in-sync">
                        {relayStatus?.connected ? `已连接 · 在线设备 ${(relayStatus.onlinePeersViaRelay ?? []).length}` : relayStatus?.enabled ? '重连中' : '未启用'}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
                      设备不在同一局域网时，通过端到端加密中继转发消息，中继服务器无法读取会话或项目文件。
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        className="peer-mesh-input"
                        style={{ flex: 1, minWidth: 220 }}
                        placeholder="wss://relay.example.com/mesh-relay"
                        value={relayUrlDraft}
                        onChange={e => setRelayUrlDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="peer-mesh-btn peer-mesh-btn--primary"
                        disabled={relaySaving || !relayUrlDraft.trim()}
                        onClick={async () => {
                          setRelaySaving(true)
                          try {
                            const next = await configureMeshRelay({ enabled: true, url: relayUrlDraft.trim() })
                            setRelayStatus(next)
                            toast.success(next.connected ? '已连接加密中继网关' : '已保存中继地址，正在后台重连')
                          } catch (err) {
                            toast.error(`中继配置失败：${err instanceof Error ? err.message : String(err)}`)
                          } finally {
                            setRelaySaving(false)
                          }
                        }}
                      >
                        连接中继
                      </button>
                      {relayStatus?.enabled && (
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          disabled={relaySaving}
                          onClick={async () => {
                            setRelaySaving(true)
                            try {
                              setRelayStatus(await configureMeshRelay({ enabled: false }))
                              toast.info('已断开中继连接')
                            } finally {
                              setRelaySaving(false)
                            }
                          }}
                        >
                          断开
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">离线待发队列 ({offlineQueue.length})</span>
                      <button
                        type="button"
                        className="peer-mesh-btn"
                        disabled={drainingQueue || offlineQueue.length === 0 || unsafeReplay}
                        title={unsafeReplay ? '请先升级引擎，确认目标设备具备执行能力后再重试。' : undefined}
                        onClick={async () => {
                          setDrainingQueue(true)
                          try {
                            const stats = await drainMeshOfflineQueue({ forceImmediate: true })
                            setOfflineQueue(await listMeshOfflineQueue())
                            toast.info(`队列重放：已送达 ${stats.delivered} / 失败 ${stats.failed}，送达不代表任务完成`)
                          } finally {
                            setDrainingQueue(false)
                          }
                        }}
                      >
                        <Icon name="refresh" size={13} />
                        <span>{drainingQueue ? '重放中…' : '立即重试'}</span>
                      </button>
                    </div>
                    {offlineQueue.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>当前没有待发送的离线任务。</div>
                    ) : (
                      offlineQueue.map(task => (
                        <div key={task.taskId} className="peer-mesh-card-head peer-mesh-divider-row" style={{ fontSize: 12 }}>
                          <div>
                            <strong>[{task.status}]</strong> {task.type} → {task.peerDisplayName} · 尝试 {task.attempts}/{task.maxAttempts}
                            {task.lastError ? <span style={{ color: 'var(--fg-muted)' }}> · {task.lastError}</span> : null}
                          </div>
                          {(task.status === 'pending' || task.status === 'retrying') && (
                            <button
                              type="button"
                              className="peer-mesh-btn"
                              onClick={async () => {
                                await cancelMeshOfflineTask(task.taskId)
                                setOfflineQueue(await listMeshOfflineQueue())
                              }}
                            >
                              取消
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>

                  {selectedPeer && (
                    <div className="peer-mesh-card">
                      <div className="peer-mesh-card-head">
                        <span className="peer-mesh-card-title">远程唤醒（{selectedPeer.displayName}）</span>
                      </div>
                      <div className="peer-mesh-form-grid">
                        <input
                          className="peer-mesh-input"
                          placeholder="MAC 地址（如 AA:BB:CC:DD:EE:FF）"
                          value={wolMacDraft || selectedPeer.wakeup?.wolMac || ''}
                          onChange={e => setWolMacDraft(e.target.value)}
                        />
                        <input
                          className="peer-mesh-input"
                          placeholder="唤醒 Webhook（可选 http(s)://...）"
                          value={webhookUrlDraft || selectedPeer.wakeup?.webhookUrl || ''}
                          onChange={e => setWebhookUrlDraft(e.target.value)}
                        />
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          onClick={async () => {
                            try {
                              await updateMeshPeerWakeup(selectedPeer.nodeId, {
                                wolMac: (wolMacDraft || selectedPeer.wakeup?.wolMac || '').trim() || undefined,
                                webhookUrl: (webhookUrlDraft || selectedPeer.wakeup?.webhookUrl || '').trim() || undefined
                              })
                              toast.success('已保存唤醒配置')
                              await refreshState()
                            } catch (err) {
                              toast.error(`保存失败：${err instanceof Error ? err.message : String(err)}`)
                            }
                          }}
                        >
                          保存配置
                        </button>
                        <button
                          type="button"
                          className="peer-mesh-btn peer-mesh-btn--primary"
                          disabled={waking}
                          onClick={async () => {
                            setWaking(true)
                            try {
                              const res = await wakeMeshPeer(selectedPeer.nodeId, 3000)
                              toast.success(res.message)
                            } catch (err) {
                              toast.error(`唤醒失败：${err instanceof Error ? err.message : String(err)}`)
                            } finally {
                              setWaking(false)
                            }
                          }}
                        >
                          <span>{waking ? '正在唤醒…' : '立即唤醒'}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <details className="peer-mesh-advanced-details">
                    <summary className="peer-mesh-card-title" style={{ cursor: 'pointer' }}>
                      高级调度与远程委派记录 ({runs.length})
                    </summary>
                    <div className="peer-mesh-advanced-details__body">
                      <div className="peer-mesh-card-head">
                        <span style={{ fontSize: 12, color: 'var(--fg-muted)' }}>按设备标签自动评分推荐节点</span>
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          disabled={scheduling || !status?.verifiedDispatch}
                          onClick={async () => {
                            setScheduling(true)
                            try {
                              const tags = scheduleTags.split(',').map(s => s.trim()).filter(Boolean)
                              const res = await scheduleMeshPeer(tags.length ? { requiredTags: tags } : {})
                              setScheduleResult(res)
                            } catch (err) {
                              toast.error(`调度评估失败：${err instanceof Error ? err.message : String(err)}`)
                            } finally {
                              setScheduling(false)
                            }
                          }}
                        >
                          <Icon name="refresh" size={13} />
                          <span>{scheduling ? '评估中…' : '评估最优节点'}</span>
                        </button>
                      </div>
                      <input
                        className="peer-mesh-input"
                        placeholder="必需标签（可选，如 gpu,docker）"
                        value={scheduleTags}
                        onChange={e => setScheduleTags(e.target.value)}
                      />
                      {scheduleResult && (
                        <div style={{ fontSize: 12, color: 'var(--fg-muted)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div>
                            推荐：<strong style={{ color: 'var(--fg-strong)' }}>
                              {scheduleResult.recommended
                                ? `${scheduleResult.recommended.displayName}（得分 ${scheduleResult.recommended.score}）`
                                : '暂无可用 dispatch 节点'}
                            </strong>
                          </div>
                          {scheduleResult.candidates.map(c => (
                            <div key={c.nodeId}>
                              · {c.displayName} [{DEVICE_CLASS_LABEL[c.deviceClass]}] — {c.eligible ? `得分 ${c.score}（${c.reasons.join('，')}）` : `不可用：${c.disqualifyReason}`}
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="peer-mesh-field__hint">{dispatchBlock || '仅支持已配置任务执行器的设备。离线排队和会话同步不代表已执行。'}</div>
                      <div className="peer-mesh-form-grid peer-mesh-divider-row">
                        <input
                          className="peer-mesh-input"
                          placeholder="会话 ID"
                          value={dispatchSessionId}
                          onChange={e => setDispatchSessionId(e.target.value)}
                        />
                        <input
                          className="peer-mesh-input"
                          placeholder="子代理角色（可选）"
                          value={dispatchRole}
                          onChange={e => setDispatchRole(e.target.value)}
                        />
                      </div>
                      <input
                        className="peer-mesh-input"
                        placeholder="远端执行指令"
                        value={dispatchPrompt}
                        onChange={e => setDispatchPrompt(e.target.value)}
                      />
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                          <input type="checkbox" checked={dispatchAutoSelect} onChange={e => setDispatchAutoSelect(e.target.checked)} />
                          <span>自动选节点</span>
                        </label>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                          <input type="checkbox" checked={dispatchWakeOffline} onChange={e => setDispatchWakeOffline(e.target.checked)} />
                          <span>离线先唤醒</span>
                        </label>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                          <input type="checkbox" checked={dispatchEnqueueOffline} onChange={e => setDispatchEnqueueOffline(e.target.checked)} />
                          <span>离线入队</span>
                        </label>
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="peer-mesh-btn peer-mesh-btn--primary"
                          disabled={Boolean(dispatchBlock) || dispatching || !dispatchSessionId.trim() || !dispatchPrompt.trim()}
                          onClick={async () => {
                            setDispatching(true)
                            try {
                              const tags = scheduleTags.split(',').map(s => s.trim()).filter(Boolean)
                              const res = await dispatchRemoteMeshTask({
                                peerNodeId: dispatchAutoSelect ? undefined : (selectedPeer?.nodeId ?? undefined),
                                constraints: tags.length ? { requiredTags: tags } : undefined,
                                kind: dispatchRole.trim() ? 'subagent-offload' : 'remote-turn',
                                sessionId: dispatchSessionId.trim(),
                                prompt: dispatchPrompt.trim(),
                                agentRole: dispatchRole.trim() || undefined,
                                workspaceMode,
                                enqueueIfOffline: dispatchEnqueueOffline,
                                wakeIfOffline: dispatchWakeOffline
                              })
                              if (res.queuedTask) {
                                toast.info(`目标节点离线，任务已进入离线队列`)
                              } else if (res.run) {
                                toast.success(`已在 ${res.run.targetDisplayName} 创建运行任务`)
                              }
                              setDispatchPrompt('')
                              setRuns(await listMeshDispatchRuns())
                            } catch (err) {
                              toast.error(`远程委派失败：${err instanceof Error ? err.message : String(err)}`)
                            } finally {
                              setDispatching(false)
                            }
                          }}
                        >
                          <Icon name="sparkles" size={13} />
                          <span>{dispatching ? '正在委派…' : '发起远程委派'}</span>
                        </button>
                      </div>

                      {runs.length > 0 && (
                        <div className="peer-mesh-divider-row" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {runs.map(run => (
                            <div key={run.runId} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <div className="peer-mesh-card-head">
                                <span style={{ fontSize: 12, fontWeight: 500 }}>
                                  {run.targetDisplayName} · {run.sessionId} ({run.status === 'completed' && !status?.verifiedDispatch ? '旧版回执，执行结果未核实' : run.status})
                                </span>
                                {(run.status === 'running' || run.status === 'waiting-approval') && (
                                  <button
                                    type="button"
                                    className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--danger"
                                    onClick={async () => {
                                      await cancelMeshDispatchRun(run.runId)
                                      setRuns(await listMeshDispatchRuns())
                                    }}
                                  >
                                    取消
                                  </button>
                                )}
                              </div>
                              {run.outputText && <pre className="peer-mesh-run-output">{run.outputText}</pre>}
                              {run.error && <div style={{ fontSize: 12, color: 'var(--danger-fg)' }}>错误：{run.error}</div>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              ) : !selectedPeer ? (
                <div className="peer-mesh-empty">
                  <div className="peer-mesh-empty__icon" aria-hidden="true">
                    <Icon name="source-merge" size={22} />
                  </div>
                  <div className="peer-mesh-empty__title">选择一台设备</div>
                  <div className="peer-mesh-empty__desc">
                    配对后可同步会话、让对方代跑任务，或一键切换为该设备的引擎。
                  </div>
                  <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                    <Icon name="shield" size={13} />
                    <span>生成配对码</span>
                  </button>
                </div>
              ) : (
                <>
                  <div className="peer-mesh-toolbar">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13.5 }}>{selectedPeer.displayName}</strong>
                      <div className="peer-mesh-segmented" role="tablist">
                        <button
                          type="button"
                          className={direction === 'pull' ? 'active' : ''}
                          onClick={() => { setDirection('pull'); setSelectedIds(new Set()) }}
                        >
                          拉取到本机
                        </button>
                        <button
                          type="button"
                          className={direction === 'push' ? 'active' : ''}
                          onClick={() => { setDirection('push'); setSelectedIds(new Set()) }}
                        >
                          推送到对端
                        </button>
                      </div>
                      {filteredEntries.length > 0 && (
                        <button type="button" className="peer-mesh-btn" onClick={handleSelectAll}>
                          {selectedIds.size === filteredEntries.length ? '取消全选' : `全选 (${filteredEntries.length})`}
                        </button>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {peerMatchesEngineTarget(selectedPeer, currentEngineTarget, currentEngineMode) ? (
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          style={{ height: 28, fontSize: 12 }}
                          disabled={switchBusy}
                          onClick={() => void handleSwitchBackLocal()}
                        >
                          <Icon name="engine" size={12} />
                          <span>切回本机引擎</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          style={{ height: 28, fontSize: 12 }}
                          title="将当前客户端直接连接到这台设备的引擎"
                          disabled={switchBusy}
                          onClick={() => openSwitchEngineDialog(selectedPeer)}
                        >
                          <Icon name="plug" size={12} />
                          <span>切换为该设备引擎</span>
                        </button>
                      )}
                      <Select
                        ariaLabel="信任等级"
                        value={selectedPeer.trustLevel}
                        options={TRUST_LEVEL_OPTIONS}
                        onChange={value => void handleChangeTrust(selectedPeer, value as PeerTrustLevel)}
                        className="peer-mesh-trust-select"
                        panelClassName="peer-mesh-select-panel"
                        width={260}
                        align="end"
                      />
                      <button
                        type="button"
                        className="peer-mesh-btn"
                        disabled={diffLoading}
                        onClick={() => void loadPeerDiff(selectedPeer.nodeId)}
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                      <button
                        type="button"
                        className="peer-mesh-btn peer-mesh-btn--danger"
                        title="解除配对"
                        onClick={() => void handleRemovePeer(selectedPeer)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </div>
                  </div>

                  <div className="peer-mesh-sessions">
                    {diffLoading ? (
                      <div className="peer-mesh-empty">正在比对两端会话目录与工作区指纹…</div>
                    ) : !diff ? (
                      <div className="peer-mesh-empty">设备当前离线或无法连接，点击右上角刷新重试。</div>
                    ) : filteredEntries.length === 0 ? (
                      <div className="peer-mesh-empty">
                        {direction === 'pull' ? '对端设备暂无可拉取的会话。' : '本机暂无可推送的会话。'}
                      </div>
                    ) : (
                      filteredEntries.map(entry => {
                        const checked = selectedIds.has(entry.sessionId)
                        const meta = direction === 'pull' ? entry.remote : entry.local
                        return (
                          <div
                            key={entry.sessionId}
                            className={`peer-mesh-session-row ${checked ? 'peer-mesh-session-row--selected' : ''}`}
                          >
                            <label className="peer-mesh-session-pick">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSelectSession(entry.sessionId)}
                              />
                              <div style={{ minWidth: 0 }}>
                                <div className="peer-mesh-session-title">{entry.title}</div>
                                <div className="peer-mesh-session-sub">
                                  <span>{meta?.messageCount ?? 0} 条消息</span>
                                  <span>· {AFFINITY_LABEL[entry.workspaceAffinity]}</span>
                                  {meta?.workspace.normalizedName && <span>· {meta.workspace.normalizedName}</span>}
                                  {meta && meta.workspace.totalBytes > 0 && (
                                    <span>· {formatBundleBytes(meta.workspace.totalBytes)}</span>
                                  )}
                                </div>
                              </div>
                            </label>
                            <div className="peer-mesh-session-actions">
                              {canQuickHandoff && direction === 'push' && entry.local && (
                                <button
                                  type="button"
                                  className="peer-mesh-btn peer-mesh-btn--xs"
                                  disabled={handoffingId === entry.sessionId}
                                  title={`将会话接力至 ${selectedPeer.displayName}，不自动执行任务`}
                                  onClick={() => void handleQuickHandoff(entry)}
                                >
                                  <Icon name="sparkles" size={11} />
                                  <span>{handoffingId === entry.sessionId ? '接力中…' : '接力会话'}</span>
                                </button>
                              )}
                              <span className={`peer-mesh-badge peer-mesh-badge--${entry.status}`}>
                                {DIFF_STATUS_LABEL[entry.status]}
                              </span>
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>

                  <div className="peer-mesh-footer">
                    <div className="peer-mesh-footer-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="peer-mesh-footer-hint">工作区选项：</span>
                        <div className="peer-mesh-segmented">
                          <button
                            type="button"
                            className={workspaceMode === 'none' ? 'active' : ''}
                            onClick={() => setWorkspaceMode('none')}
                          >
                            仅上下文（秒传）
                          </button>
                          <button
                            type="button"
                            className={workspaceMode === 'delta' ? 'active' : ''}
                            onClick={() => setWorkspaceMode('delta')}
                          >
                            增量工作区（只传差异）
                          </button>
                          <button
                            type="button"
                            className={workspaceMode === 'full' ? 'active' : ''}
                            onClick={() => setWorkspaceMode('full')}
                          >
                            完整工作区
                          </button>
                        </div>
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                        <input type="checkbox" checked={asCopy} onChange={e => setAsCopy(e.target.checked)} />
                        <span>作为新副本导入（不覆盖同 ID 会话）</span>
                      </label>
                    </div>

                    {workspaceMode !== 'none' && (
                      <div className="peer-mesh-footer-row">
                        <input
                          className="peer-mesh-input"
                          style={{ flex: 1, minWidth: 220 }}
                          placeholder="可选：指定目标工作区目录（留空则自动匹配本机同 Git 仓库或默认目录）"
                          value={targetWorkspaceDir}
                          onChange={e => setTargetWorkspaceDir(e.target.value)}
                        />
                        {direction === 'pull' && (
                          <button
                            type="button"
                            className="peer-mesh-btn"
                            onClick={async () => {
                              const picked = await pickFolder()
                              if (picked) setTargetWorkspaceDir(picked)
                            }}
                          >
                            <Icon name="folder-open-outline" size={14} />
                            <span>选择目录</span>
                          </button>
                        )}
                      </div>
                    )}

                    <div className="peer-mesh-footer-row">
                      <span className="peer-mesh-footer-hint">
                        已勾选 {selectedIds.size} 个会话 · 自动排除 .git / node_modules / .env 等敏感与缓存文件
                      </span>
                      <button
                        type="button"
                        className="peer-mesh-btn peer-mesh-btn--primary"
                        disabled={syncing || selectedIds.size === 0 || !diff?.peerOnline}
                        onClick={() => void handleSync()}
                      >
                        <Icon name="source-pull" size={14} />
                        <span>
                          {syncing
                            ? '正在安全同步…'
                            : `${direction === 'pull' ? '拉取' : '推送'}所选会话 (${selectedIds.size})`}
                        </span>
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>

      {switchMotion.present && switchPeerShown && (
        <OverlayScope id={switchOverlay.id}>
        <div
          className="peer-mesh-modal-backdrop"
          {...switchMotion.motionProps}
          {...switchOverlay.layerProps}
          style={{ zIndex: switchOverlay.zIndex }}
          data-motion-axis="y"
          onClick={e => {
            e.stopPropagation()
            if (!switchBusy) setSwitchPeer(null)
          }}
        >
          <div
            ref={switchModalRef}
            className="peer-mesh-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`切换为「${switchPeerShown.displayName}」的引擎`}
            tabIndex={-1}
            onClick={e => e.stopPropagation()}
          >
            <div className="peer-mesh-modal__title">
              <Icon name="plug" size={16} />
              <span>切换为「{switchPeerShown.displayName}」的引擎</span>
            </div>
            <div className="peer-mesh-modal__desc">
              切换后，本机客户端将直接连接这台设备，使用它的配置、模型、会话和项目目录。随时可在这里或「设置 → 引擎」切回本机引擎。
            </div>
            <label className="peer-mesh-field" htmlFor="peer-mesh-switch-url">
              <span>对方引擎服务地址</span>
              <input
                id="peer-mesh-switch-url"
                className="peer-mesh-input"
                value={switchUrl}
                placeholder={`http://192.168.1.20:${DEFAULT_ENGINE_PORT}`}
                disabled={switchBusy}
                onChange={e => { setSwitchUrl(e.target.value); if (switchError) setSwitchError('') }}
              />
              <span className="peer-mesh-field__hint">
                已按该设备局域网 IP 自动填入默认端口 {DEFAULT_ENGINE_PORT}；如对方改过端口或使用反向代理，请修改为实际地址。
              </span>
            </label>
            <label className="peer-mesh-field" htmlFor="peer-mesh-switch-token">
              <span>访问令牌（选填）</span>
              <input
                id="peer-mesh-switch-token"
                type="password"
                className="peer-mesh-input"
                value={switchToken}
                placeholder="若对方开启了实例令牌鉴权，请在此填入"
                disabled={switchBusy}
                onChange={e => { setSwitchToken(e.target.value); if (switchError) setSwitchError('') }}
              />
            </label>
            {switchError && (
              <div className="peer-mesh-modal__error" role="alert">
                {switchError}
              </div>
            )}
            <div className="peer-mesh-modal__actions">
              <button
                type="button"
                className="peer-mesh-btn"
                disabled={switchBusy}
                onClick={() => setSwitchPeer(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="peer-mesh-btn peer-mesh-btn--primary"
                disabled={switchBusy}
                onClick={() => void handleConfirmSwitchEngine()}
              >
                <Icon name="plug" size={14} />
                <span>{switchBusy ? '正在连接…' : '切换并连接'}</span>
              </button>
            </div>
          </div>
        </div>
        </OverlayScope>
      )}
    </div>
    </OverlayScope>
    </PeerMeshErrorBoundary>
  )

  return typeof document !== 'undefined' ? createPortal(drawerContent, document.body) : drawerContent
}
