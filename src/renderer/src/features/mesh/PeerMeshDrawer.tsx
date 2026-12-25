import { Component, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '@renderer/core/app-context'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { Select, type SelectOption } from '@renderer/ui/Select'
import type {
  CatalogDiffEntry,
  CatalogDiffSummary,
  DiscoveredPeerRecord,
  MeshNodeRole,
  MeshSyncDirection,
  MeshWorkspaceSyncMode,
  PairingTicket,
  PeerMeshLocalEvent,
  PeerMeshStatus,
  PeerProbeResult,
  PeerTrustLevel,
  TrustedPeerRecord
} from '@shared/peer-mesh'
import { formatBundleBytes } from '../sessions/session-portability'
import {
  closePeerPairing,
  configurePeerMesh,
  diffPeerSessions,
  getPeerMeshStatus,
  listMeshPeers,
  openPeerPairing,
  pairWithPeer,
  probeMeshPeer,
  removeMeshPeer,
  subscribePeerMeshDrawer,
  subscribePeerMeshEvents,
  syncSessionsWithPeer,
  updatePeerTrust
} from './peer-mesh-client'
import './peer-mesh-drawer.css'

const TRUST_LEVEL_OPTIONS: SelectOption[] = [
  {
    value: 'dispatch',
    label: '同步会话 + 允许接管引擎',
    description: '允许拉取/推送会话与项目文件，并支持一键接管本机引擎。'
  },
  {
    value: 'sync',
    label: '仅同步会话',
    description: '仅允许拉取或推送对话与项目文件，不可接管本机引擎。'
  }
]

const TRUST_SHORT_LABEL: Record<PeerTrustLevel, string> = {
  view: '仅查看',
  sync: '仅同步会话',
  dispatch: '可同步并接管'
}

const DIFF_STATUS_LABEL: Record<CatalogDiffEntry['status'], string> = {
  'remote-only': '仅对端',
  'local-only': '仅本机',
  'in-sync': '已同步',
  'remote-ahead': '对端较新',
  'local-ahead': '本机较新',
  diverged: '存在分叉'
}

const AFFINITY_LABEL: Record<CatalogDiffEntry['workspaceAffinity'], string> = {
  'local-direct-ref': '本机目录命中',
  'same-git-remote': '同 Git 仓库可增量',
  'needs-copy': '需同步工作区',
  'scratch-only': '仅对话区'
}

function resolveActivePairingTicket(s: PeerMeshStatus | null | undefined): PairingTicket | null {
  if (!s) return null
  if (s.activePairingTicket && s.activePairingTicket.code) return s.activePairingTicket
  if (s.activePairing && s.activePairing.code) {
    return {
      ...s.activePairing,
      nodeId: s.nodeId,
      displayName: s.displayName,
      deviceClass: s.deviceClass,
      publicKeyFingerprint: s.publicKeyFingerprint,
      createdAt: Date.now()
    }
  }
  return null
}

function formatPeerDiffError(diff: CatalogDiffSummary): string {
  if (diff.peerErrorCode === 'UNAUTHORIZED') {
    return `身份验证未通过：对方可能已解除配对，或两台设备系统时间相差超过 2 分钟。${diff.peerError ? `（${diff.peerError}）` : ''}`
  }
  if (diff.peerErrorCode === 'FORBIDDEN_TRUST_LEVEL') {
    return diff.peerError || '权限不足：对方未授予查看会话目录的权限。'
  }
  return diff.peerError || '设备当前离线或无法连接，点击右上角刷新重试。'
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
                <span>设备协同</span>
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
  const activeMeshPeer = engine.snapshot.mode === 'remote' ? (engine.snapshot.meshPeer ?? null) : null

  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<PeerMeshStatus | null>(null)
  const [trusted, setTrusted] = useState<TrustedPeerRecord[]>([])
  const [discovered, setDiscovered] = useState<DiscoveredPeerRecord[]>([])
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, PeerProbeResult>>({})
  const [sseState, setSseState] = useState<'connecting' | 'connected' | 'fallback'>('connecting')
  const selectedPeerIdRef = useRef<string | null>(null)
  selectedPeerIdRef.current = selectedPeerId

  // Initial setup draft
  const [draftName, setDraftName] = useState('')
  const [draftRole, setDraftRole] = useState<MeshNodeRole>('host')
  const [savingConfig, setSavingConfig] = useState(false)

  // Pairing UI
  const [ticket, setTicket] = useState<PairingTicket | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairEndpoint, setPairEndpoint] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [pairingBusy, setPairingBusy] = useState(false)

  // One-click Mesh bridge engine takeover
  const [switchingPeerId, setSwitchingPeerId] = useState<string | null>(null)

  // Diff & sync selection UI
  const [diff, setDiff] = useState<CatalogDiffSummary | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [direction, setDirection] = useState<MeshSyncDirection>('pull')
  const [workspaceMode, setWorkspaceMode] = useState<MeshWorkspaceSyncMode>('none')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState('')
  const [asCopy, setAsCopy] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const currentRole: MeshNodeRole = status?.role ?? draftRole
  const isHostMode = currentRole === 'host'

  const refreshState = useCallback(async () => {
    if (activeMeshPeer) return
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
      if (s.role === 'host' || s.role === 'client') setDraftRole(s.role)
      setTrusted(nextTrusted)
      setDiscovered(nextDiscovered)
      setTicket(resolveActivePairingTicket(s))
      setSelectedPeerId(prev => {
        if (prev && nextTrusted.some(p => p.nodeId === prev)) return prev
        return nextTrusted[0]?.nodeId ?? null
      })
    } catch (error) {
      toast.error(`读取设备协同状态失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [activeMeshPeer])

  const loadPeerDiff = useCallback(async (peerId: string) => {
    setDiffLoading(true)
    setSelectedIds(new Set())
    try {
      const [probeSettled, diffSettled] = await Promise.allSettled([
        probeMeshPeer(peerId),
        diffPeerSessions(peerId)
      ])
      if (probeSettled.status === 'fulfilled') {
        setProbes(prev => ({ ...prev, [peerId]: probeSettled.value }))
      }
      if (diffSettled.status === 'fulfilled') {
        const summary = diffSettled.value
        setDiff(summary)
        if (probeSettled.status === 'rejected' && !summary.peerOnline) {
          setProbes(prev => ({ ...prev, [peerId]: { online: false, error: summary.peerError } }))
        }
      } else {
        setDiff(null)
        const err = diffSettled.reason
        toast.error(`拉取设备会话目录失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      setDiffLoading(false)
    }
  }, [])

  useEffect(() => subscribePeerMeshDrawer(() => {
    setOpen(true)
    if (!activeMeshPeer) void refreshState()
  }), [refreshState, activeMeshPeer])

  const drawerRef = useRef<HTMLDivElement>(null)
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

  // Real-time SSE event subscription while drawer is open on local engine
  useEffect(() => {
    if (!open || activeMeshPeer) return
    const handleEvent = (event: PeerMeshLocalEvent) => {
      if (event.status) {
        setStatus(event.status)
        setDraftName(prev => prev || event.status?.displayName || '')
        if (event.status.role === 'host' || event.status.role === 'client') setDraftRole(event.status.role)
        setTicket(resolveActivePairingTicket(event.status))
      }
      if (Array.isArray(event.trusted)) {
        const nextTrusted = event.trusted
        setTrusted(nextTrusted)
        setSelectedPeerId(prev => {
          if (event.kind === 'peer_paired' && event.peerNodeId) return event.peerNodeId
          if (prev && nextTrusted.some(p => p.nodeId === prev)) return prev
          return nextTrusted[0]?.nodeId ?? null
        })
      }
      if (Array.isArray(event.discovered)) {
        setDiscovered(event.discovered)
      }
      if (event.kind === 'peer_paired' && event.role === 'responder') {
        const label = event.peerDisplayName || event.peer?.displayName || '新设备'
        toast.success(`「${label}」已连接到本机`)
        if (event.peerNodeId && selectedPeerIdRef.current === event.peerNodeId) {
          void loadPeerDiff(event.peerNodeId)
        }
      } else if (event.kind === 'peer_removed' && event.reason === 'removed_by_peer') {
        const label = event.peerDisplayName || '对端设备'
        toast.info(`「${label}」已断开与本机的连接`)
      } else if (event.kind === 'session_synced' && event.direction === 'push') {
        const label = event.peerDisplayName || '对端设备'
        toast.info(`收到来自「${label}」的会话同步`)
        if (event.peerNodeId && selectedPeerIdRef.current === event.peerNodeId) {
          void loadPeerDiff(event.peerNodeId)
        }
      }
    }
    return subscribePeerMeshEvents(handleEvent, setSseState)
  }, [open, activeMeshPeer, loadPeerDiff])

  // Polling fallback ONLY when connected to a legacy engine without SSE /events
  useEffect(() => {
    if (!open || activeMeshPeer || !status?.running || sseState !== 'fallback') return
    const poll = () => {
      void Promise.all([getPeerMeshStatus(), listMeshPeers()]).then(([s, res]) => {
        if (s && typeof s === 'object') {
          setStatus(s)
          setTicket(resolveActivePairingTicket(s))
        }
        if (Array.isArray(res?.trusted)) {
          setTrusted(res.trusted)
          setSelectedPeerId(prev => (prev && res.trusted.some(p => p.nodeId === prev) ? prev : (res.trusted[0]?.nodeId ?? null)))
        }
        if (Array.isArray(res?.discovered)) setDiscovered(res.discovered)
      }).catch(() => undefined)
    }
    poll()
    const timer = window.setInterval(poll, 4000)
    return () => window.clearInterval(timer)
  }, [open, activeMeshPeer, status?.running, sseState])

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
    if (!open || activeMeshPeer || !status?.running || !selectedPeerId) {
      setDiff(null)
      return
    }
    void loadPeerDiff(selectedPeerId)
  }, [open, activeMeshPeer, status?.running, selectedPeerId, loadPeerDiff])

  const selectedPeer = useMemo(
    () => trusted.find(p => p.nodeId === selectedPeerId) ?? null,
    [trusted, selectedPeerId]
  )

  const filteredEntries = useMemo(() => {
    if (!diff) return []
    return diff.entries.filter(entry => (direction === 'pull' ? Boolean(entry.remote) : Boolean(entry.local)))
  }, [diff, direction])

  const nearbyHosts = useMemo(
    () => discovered.filter(d => !d.paired && d.role !== 'client'),
    [discovered]
  )

  const handleEnableRole = async (role: MeshNodeRole) => {
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({
        enabled: true,
        role,
        defaultTrustLevel: 'dispatch',
        ...(draftName.trim() ? { displayName: draftName.trim() } : {})
      })
      setStatus(next)
      setDraftRole(role)
      if (role === 'host') {
        const nextTicket = await openPeerPairing('dispatch')
        setTicket(nextTicket)
        setNowTick(Date.now())
        toast.success(`已开启本机共享，一次性配对码：${nextTicket.code}`)
      } else {
        setTicket(null)
        toast.success('已开启连接模式，正在搜索同一局域网内的共享主机')
      }
      await refreshState()
    } catch (error) {
      toast.error(`开启设备协同失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleSwitchRole = async (role: MeshNodeRole) => {
    if (savingConfig || role === currentRole) return
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({ enabled: true, role, defaultTrustLevel: 'dispatch' })
      setStatus(next)
      setDraftRole(role)
      if (role === 'client') {
        setTicket(null)
        toast.info('已切换为「连接主机」模式（不再对外开放配对）')
      } else {
        toast.info('已切换为「共享本机（主机）」模式')
      }
      await refreshState()
    } catch (error) {
      toast.error(`切换角色失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleDisable = async () => {
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({ enabled: false })
      setStatus(next)
      setTicket(null)
      toast.success('已关闭设备协同（零后台监听）')
      await refreshState()
    } catch (error) {
      toast.error(`关闭设备协同失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSavingConfig(false)
    }
  }

  const handleOpenPairing = async () => {
    try {
      const next = await openPeerPairing('dispatch')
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
      toast.info('请先点击上方发现的主机，或粘贴 aether://pair?... 配对链接')
      return
    }
    setPairingBusy(true)
    try {
      const peer = raw.toLowerCase().startsWith('aether://pair')
        ? await pairWithPeer({ pairUrl: raw, trustLevel: 'dispatch' })
        : await pairWithPeer({ endpoint: raw, code: pairCode.trim(), trustLevel: 'dispatch' })
      toast.success(`已连接到主机「${peer.displayName}」`)
      setPairEndpoint('')
      setPairCode('')
      await refreshState()
      setSelectedPeerId(peer.nodeId)
    } catch (error) {
      toast.error(`连接失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setPairingBusy(false)
    }
  }

  const handleTakeoverEngine = async (peer: TrustedPeerRecord) => {
    if (switchingPeerId) return
    if (!peer.endpoints || peer.endpoints.length === 0) {
      toast.error('该主机暂无可用网络地址，请先刷新设备状态。')
      return
    }
    setSwitchingPeerId(peer.nodeId)
    try {
      const result = await window.aether.engine.connectMeshPeer({
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        endpoints: peer.endpoints
      })
      if (result.phase === 'error') {
        throw new Error(result.error || '无法通过协同桥接接管主机引擎')
      }
      toast.success(`已一键切换为「${peer.displayName}」的引擎`)
      setOpen(false)
    } catch (err) {
      toast.error(`接管主机引擎失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSwitchingPeerId(null)
    }
  }

  const handleSwitchBackLocal = async () => {
    if (switchingPeerId) return
    setSwitchingPeerId('__local__')
    try {
      const result = await window.aether.engine.applyConnection({
        engineMode: userSettings.engineMode,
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
      setSwitchingPeerId(null)
    }
  }

  const handleChangeTrust = async (peer: TrustedPeerRecord, trustLevel: PeerTrustLevel) => {
    try {
      await updatePeerTrust(peer.nodeId, trustLevel)
      toast.success(`已更新「${peer.displayName}」权限为「${TRUST_SHORT_LABEL[trustLevel]}」`)
      await refreshState()
    } catch (error) {
      toast.error(`更新权限失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const handleRemovePeer = async (peer: TrustedPeerRecord) => {
    try {
      await removeMeshPeer(peer.nodeId)
      toast.info(`已断开与「${peer.displayName}」的连接`)
      if (selectedPeerId === peer.nodeId) setSelectedPeerId(null)
      await refreshState()
    } catch (error) {
      toast.error(`断开连接失败：${error instanceof Error ? error.message : String(error)}`)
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

  if (!drawerMotion.present) return null

  const remainingSec = ticket ? Math.max(0, Math.ceil((ticket.expiresAt - nowTick) / 1000)) : 0
  const canTakeoverPeer = (peer: TrustedPeerRecord): boolean => !isHostMode && peer.relation !== 'client'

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
              {activeMeshPeer ? (
                <div className="peer-mesh-header__meta">
                  正在通过加密桥接使用「{activeMeshPeer.displayName}」的引擎
                </div>
              ) : status?.running ? (
                <div
                  className="peer-mesh-header__meta"
                  title={status.publicKeyFingerprint ? `设备指纹：${status.publicKeyFingerprint}` : undefined}
                >
                  {status.displayName} · {isHostMode ? '主机（共享本机）' : '连接端'} · {(status.endpoints ?? [])[0] ?? `端口 ${status.listenPort}`}
                </div>
              ) : null}
            </div>
          </div>
          <div className="peer-mesh-header__actions">
            {!activeMeshPeer && status?.enabled && (
              <>
                <div className="peer-mesh-segmented" role="tablist" aria-label="设备角色">
                  <button
                    type="button"
                    className={isHostMode ? 'active' : ''}
                    disabled={savingConfig}
                    onClick={() => void handleSwitchRole('host')}
                  >
                    主机共享
                  </button>
                  <button
                    type="button"
                    className={!isHostMode ? 'active' : ''}
                    disabled={savingConfig}
                    onClick={() => void handleSwitchRole('client')}
                  >
                    连接主机
                  </button>
                </div>
                {isHostMode && (
                  <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                    <Icon name="shield" size={13} />
                    <span>生成配对码</span>
                  </button>
                )}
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
                  onClick={() => void handleDisable()}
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

        {activeMeshPeer ? (
          <div className="peer-mesh-off">
            <div className="peer-mesh-off__icon">
              <Icon name="engine" size={28} />
            </div>
            <div className="peer-mesh-off__title">正在使用主机「{activeMeshPeer.displayName}」的引擎</div>
            <div className="peer-mesh-off__desc">
              当前所有对话、文件读写、Git 与终端均通过 Ed25519 加密协同通道运行在对方主机上。
              你可以随时切回本机引擎，或直接点击窗口左下角状态栏的「切回本机」。
            </div>
            <button
              type="button"
              className="peer-mesh-btn peer-mesh-btn--primary peer-mesh-btn--lg"
              disabled={Boolean(switchingPeerId)}
              onClick={() => void handleSwitchBackLocal()}
            >
              <Icon name="engine" size={14} />
              <span>{switchingPeerId ? '正在切回本机…' : '切回本机引擎'}</span>
            </button>
          </div>
        ) : (
          <>
            {ticket && isHostMode && (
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
                        () => toast.success('已复制配对链接，可在另一台设备直接粘贴连接'),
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
                <div className="peer-mesh-off__title">局域网设备协同（默认关闭，不占后台资源）</div>
                <div className="peer-mesh-off__desc">
                  选择这台设备在协同中的角色：一台作为「主机」共享会话与引擎，其他设备作为「连接端」配对后即可同步会话或一键接管主机引擎。
                </div>
                <div className="peer-mesh-off__card">
                  <label className="peer-mesh-field" htmlFor="peer-mesh-device-name">
                    <span>这台设备的名称</span>
                    <input
                      id="peer-mesh-device-name"
                      className="peer-mesh-input"
                      value={draftName}
                      placeholder="例如：办公室台式机 / 随身笔记本"
                      onChange={e => setDraftName(e.target.value)}
                    />
                  </label>
                  <div className="peer-mesh-role-grid">
                    <button
                      type="button"
                      className="peer-mesh-role-card"
                      disabled={savingConfig}
                      onClick={() => void handleEnableRole('host')}
                    >
                      <div className="peer-mesh-role-card__head">
                        <Icon name="engine" size={16} />
                        <strong>共享本机（作为主机）</strong>
                      </div>
                      <span className="peer-mesh-role-card__desc">
                        开启后直接生成 6 位配对码，允许其他设备同步会话或一键接管本机引擎。
                      </span>
                    </button>
                    <button
                      type="button"
                      className="peer-mesh-role-card"
                      disabled={savingConfig}
                      onClick={() => void handleEnableRole('client')}
                    >
                      <div className="peer-mesh-role-card__head">
                        <Icon name="plug" size={16} />
                        <strong>连接其他主机（作为连接端）</strong>
                      </div>
                      <span className="peer-mesh-role-card__desc">
                        自动发现局域网内开放共享的主机，输入配对码即可同步会话或接管对方引擎。
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="peer-mesh-body">
                <aside className="peer-mesh-sidebar">
                  <div className="peer-mesh-sidebar-section">
                    <div className="peer-mesh-section-title">
                      <span>{isHostMode ? '已接入的设备' : '已连接的主机'}</span>
                      <span className="peer-mesh-section-count">{trusted.length}</span>
                    </div>
                    <div className="peer-mesh-peer-list">
                      {trusted.length === 0 && (
                        <div className="peer-mesh-inset-note">
                          {isHostMode
                            ? '还没有设备连入。点击右上角「生成配对码」，在另一台设备的连接端输入即可。'
                            : '还没有连接主机。点击下方附近主机或粘贴配对链接即可连接。'}
                        </div>
                      )}
                      {trusted.map(peer => {
                        const probe = probes[peer.nodeId]
                        const active = peer.nodeId === selectedPeerId
                        const allowTakeover = canTakeoverPeer(peer)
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
                              <span className="peer-mesh-tag">{peer.relation === 'client' ? '连接端' : '主机'}</span>
                            </div>
                            <div className="peer-mesh-peer-meta">
                              <span>{probe?.online && probe.latencyMs !== undefined ? `在线 · ${probe.latencyMs}ms` : (peer.endpoints ?? [])[0] ?? '未知地址'}</span>
                              <span>{TRUST_SHORT_LABEL[peer.trustLevel] ?? peer.trustLevel}</span>
                            </div>
                            {allowTakeover && (
                              <div className="peer-mesh-peer-actions">
                                <button
                                  type="button"
                                  className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--primary"
                                  title="通过加密协同桥接一键切换为这台主机的引擎，无需手填地址或令牌"
                                  disabled={Boolean(switchingPeerId)}
                                  onClick={e => {
                                    e.stopPropagation()
                                    void handleTakeoverEngine(peer)
                                  }}
                                >
                                  <Icon name="plug" size={11} />
                                  <span>{switchingPeerId === peer.nodeId ? '正在接管…' : '接管主机引擎'}</span>
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {!isHostMode && (
                    <>
                      <div className="peer-mesh-sidebar-section">
                        <div className="peer-mesh-section-title">
                          <span>附近共享主机</span>
                          <span className="peer-mesh-section-count">{nearbyHosts.length}</span>
                        </div>
                        <div className="peer-mesh-peer-list">
                          {nearbyHosts.length === 0 && (
                            <div className="peer-mesh-inset-note">
                              正在安静搜索同一局域网内开启共享的主机…
                            </div>
                          )}
                          {nearbyHosts.map(d => (
                            <div key={d.nodeId} className="peer-mesh-peer-card" onClick={() => setPairEndpoint(d.endpoint)}>
                              <div className="peer-mesh-peer-row">
                                <span className="peer-mesh-peer-name">{d.displayName}</span>
                                <span className="peer-mesh-tag">{d.pairingOpen ? '等待配对' : '主机'}</span>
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
                          <span>连接主机</span>
                        </div>
                        <div className="peer-mesh-input-group">
                          <input
                            className="peer-mesh-input"
                            placeholder="主机地址或配对链接"
                            title="支持 http://192.168.x.x:端口 或粘贴 aether://pair?... 配对链接"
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
                          <span>{pairingBusy ? '正在连接…' : '立即连接'}</span>
                        </button>
                      </div>
                    </>
                  )}
                </aside>

                <section className="peer-mesh-main">
                  {!selectedPeer ? (
                    <div className="peer-mesh-empty">
                      <div className="peer-mesh-empty__icon" aria-hidden="true">
                        <Icon name="source-merge" size={22} />
                      </div>
                      <div className="peer-mesh-empty__title">
                        {isHostMode ? '等待其他设备连接本机' : '选择或连接一台主机'}
                      </div>
                      <div className="peer-mesh-empty__desc">
                        {isHostMode
                          ? '本机已开启主机共享。生成 6 位配对码交给连接端输入后，即可在这里实时看到接入状态与权限管理。'
                          : '从左侧点击局域网发现的主机或粘贴配对链接，连接后即可拉取/推送会话，或一键接管主机引擎。'}
                      </div>
                      {isHostMode && (
                        <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                          <Icon name="shield" size={13} />
                          <span>生成配对码</span>
                        </button>
                      )}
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
                          {canTakeoverPeer(selectedPeer) && (
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--primary"
                              style={{ height: 28, fontSize: 12 }}
                              title="通过加密协同桥接一键切换为这台主机的引擎"
                              disabled={Boolean(switchingPeerId)}
                              onClick={() => void handleTakeoverEngine(selectedPeer)}
                            >
                              <Icon name="plug" size={12} />
                              <span>{switchingPeerId === selectedPeer.nodeId ? '正在接管…' : '接管主机引擎'}</span>
                            </button>
                          )}
                          {isHostMode && (
                            <Select
                              ariaLabel="设备授权"
                              value={selectedPeer.trustLevel === 'sync' ? 'sync' : 'dispatch'}
                              options={TRUST_LEVEL_OPTIONS}
                              onChange={value => void handleChangeTrust(selectedPeer, value as PeerTrustLevel)}
                              className="peer-mesh-trust-select"
                              panelClassName="peer-mesh-select-panel"
                              width={260}
                              align="end"
                            />
                          )}
                          <button
                            type="button"
                            className="peer-mesh-btn"
                            disabled={diffLoading}
                            title="刷新会话目录"
                            aria-label="刷新会话目录"
                            onClick={() => void loadPeerDiff(selectedPeer.nodeId)}
                          >
                            <Icon name="refresh" size={13} />
                          </button>
                          <button
                            type="button"
                            className="peer-mesh-btn peer-mesh-btn--danger"
                            title="断开并解除配对"
                            aria-label="断开并解除配对"
                            onClick={() => void handleRemovePeer(selectedPeer)}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      </div>

                      <div className="peer-mesh-sessions">
                        {diffLoading ? (
                          <div className="peer-mesh-empty">正在比对两端会话目录…</div>
                        ) : !diff ? (
                          <div className="peer-mesh-empty">设备当前离线或无法连接，点击右上角刷新重试。</div>
                        ) : direction === 'pull' && !diff.peerOnline ? (
                          <div className="peer-mesh-empty">{formatPeerDiffError(diff)}</div>
                        ) : filteredEntries.length === 0 ? (
                          <div className="peer-mesh-empty">
                            {direction === 'pull' ? '对端设备暂无可拉取的会话。' : '本机暂无可推送的会话。'}
                          </div>
                        ) : (
                          <>
                            {direction === 'push' && !diff.peerOnline && (
                              <div className="peer-mesh-inset-note" style={{ marginBottom: 8 }}>
                                {formatPeerDiffError(diff)}
                              </div>
                            )}
                            {filteredEntries.map(entry => {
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
                                        {meta?.workspace?.normalizedName && <span>· {meta.workspace.normalizedName}</span>}
                                        {meta?.workspace && meta.workspace.totalBytes > 0 && (
                                          <span>· {formatBundleBytes(meta.workspace.totalBytes)}</span>
                                        )}
                                      </div>
                                    </div>
                                  </label>
                                  <div className="peer-mesh-session-actions">
                                    <span className={`peer-mesh-badge peer-mesh-badge--${entry.status}`}>
                                      {DIFF_STATUS_LABEL[entry.status]}
                                    </span>
                                  </div>
                                </div>
                              )
                            })}
                          </>
                        )}
                      </div>

                      <div className="peer-mesh-footer">
                        <div className="peer-mesh-footer-row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="peer-mesh-footer-hint">工作区：</span>
                            <div className="peer-mesh-segmented">
                              <button
                                type="button"
                                className={workspaceMode === 'none' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('none')}
                              >
                                仅对话（秒传）
                              </button>
                              <button
                                type="button"
                                className={workspaceMode === 'delta' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('delta')}
                              >
                                含代码差异
                              </button>
                              <button
                                type="button"
                                className={workspaceMode === 'full' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('full')}
                              >
                                含完整项目
                              </button>
                            </div>
                          </div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                            <input type="checkbox" checked={asCopy} onChange={e => setAsCopy(e.target.checked)} />
                            <span>作为新副本导入</span>
                          </label>
                        </div>

                        {workspaceMode !== 'none' && (
                          <div className="peer-mesh-footer-row">
                            <input
                              className="peer-mesh-input"
                              style={{ flex: 1, minWidth: 220 }}
                              placeholder="可选：指定目标工作区目录（留空则自动匹配本机同 Git 仓库）"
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
                            已选 {selectedIds.size} 个会话 · 自动排除 .git / node_modules / .env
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
          </>
        )}
      </div>
    </div>
    </OverlayScope>
    </PeerMeshErrorBoundary>
  )

  return typeof document !== 'undefined' ? createPortal(drawerContent, document.body) : drawerContent
}
