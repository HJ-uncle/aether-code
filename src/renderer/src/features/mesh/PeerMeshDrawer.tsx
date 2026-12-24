import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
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
  desktop: '桌面端',
  server: '服务器',
  'iot-edge': '物联网/边缘'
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
  'local-direct-ref': '本机目录直接命中',
  'same-git-remote': '同 Git 仓库可增量',
  'needs-copy': '需同步工作区',
  'scratch-only': '仅临时区'
}

export function PeerMeshDrawer({
  onOpenSession
}: {
  onOpenSession: (sessionId: string) => void
}): JSX.Element | null {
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

  // Diff & sync selection UI
  const [diff, setDiff] = useState<CatalogDiffSummary | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [direction, setDirection] = useState<MeshSyncDirection>('pull')
  const [workspaceMode, setWorkspaceMode] = useState<MeshWorkspaceSyncMode>('none')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState('')
  const [asCopy, setAsCopy] = useState(false)
  const [syncing, setSyncing] = useState(false)

  // Phase 3B & 3C main tabs: sync | dispatch | iot
  const [activeTab, setActiveTab] = useState<'sync' | 'dispatch' | 'iot'>('sync')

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
      setStatus(s)
      setDraftName(prev => prev || s.displayName)
      setDraftClass(s.deviceClass)
      setTrusted(peers.trusted)
      setDiscovered(peers.discovered)
      setTicket(s.activePairing ? {
        ...s.activePairing,
        nodeId: s.nodeId,
        displayName: s.displayName,
        publicKeyFingerprint: s.publicKeyFingerprint,
        createdAt: Date.now()
      } : null)
      setSelectedPeerId(prev => {
        if (prev && peers.trusted.some(p => p.nodeId === prev)) return prev
        return peers.trusted[0]?.nodeId ?? null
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

  // Close on Escape
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // Poll nearby discovery, live remote dispatch runs, and offline queue while drawer is open
  useEffect(() => {
    if (!open || !status?.running) return
    const refreshLive = () => {
      void listMeshPeers().then(res => {
        setTrusted(res.trusted)
        setDiscovered(res.discovered)
      }).catch(() => undefined)
      void listMeshDispatchRuns().then(setRuns).catch(() => undefined)
      void listMeshOfflineQueue().then(setOfflineQueue).catch(() => undefined)
      void getMeshRelayStatus().then(r => {
        setRelayStatus(r)
        setRelayUrlDraft(prev => prev || r.url || '')
      }).catch(() => undefined)
    }
    refreshLive()
    const timer = window.setInterval(refreshLive, activeTab === 'dispatch' ? 1500 : 4000)
    return () => window.clearInterval(timer)
  }, [open, status?.running, activeTab])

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

  if (!open) return null

  const remainingSec = ticket ? Math.max(0, Math.ceil((ticket.expiresAt - nowTick) / 1000)) : 0

  return (
    <div className="peer-mesh-backdrop" onClick={() => setOpen(false)}>
      <div className="peer-mesh-drawer" role="dialog" aria-label="局域网设备协同" onClick={e => e.stopPropagation()}>
        <div className="peer-mesh-header">
          <div>
            <div className="peer-mesh-header__title">
              <Icon name="globe" size={16} />
              <span>设备协同与会话同步</span>
              {status?.running && (
                <span className="peer-mesh-tag">
                  {status.displayName} · {DEVICE_CLASS_LABEL[status.deviceClass]}
                </span>
              )}
            </div>
            {status?.running && (
              <div className="peer-mesh-header__meta">
                指纹 {status.publicKeyFingerprint} · {status.endpoints[0] ?? `端口 ${status.listenPort}`}
              </div>
            )}
          </div>
          <div className="peer-mesh-header__actions">
            {status?.enabled && (
              <>
                <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                  <Icon name="shield" size={14} />
                  <span>生成配对码</span>
                </button>
                <button type="button" className="peer-mesh-btn" disabled={loading} onClick={() => void refreshState()}>
                  <Icon name="refresh" size={14} />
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
              <Icon name="close" size={15} />
            </button>
          </div>
        </div>

        {ticket && (
          <div className="peer-mesh-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span>一次性配对码（{remainingSec}s 后失效）：</span>
              <span className="peer-mesh-code">{ticket.code}</span>
              <span style={{ color: 'var(--text-secondary)' }}>{ticket.endpoint}</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="peer-mesh-btn"
                onClick={() => {
                  void navigator.clipboard.writeText(ticket.pairUrl)
                  toast.success('已复制配对链接，可在另一台设备直接粘贴配对')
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
            <Icon name="globe" size={34} />
            <div style={{ fontSize: 16, fontWeight: 600 }}>局域网与物联网设备协同（默认关闭，零后台开销）</div>
            <div style={{ maxWidth: 460, fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              开启后，本机将启动独立的 Ed25519 签名协同端口并支持局域网自动发现，仅通过一次性 6 位配对码建立双向信任。
              可按需多选会话拉取或推送，并自由选择「仅上下文 / 增量工作区 / 完整工作区」。
            </div>
            <div className="peer-mesh-off__card">
              <label className="peer-mesh-field">
                <span>本机显示名称</span>
                <input
                  className="peer-mesh-input"
                  value={draftName}
                  placeholder="例如：办公室台式机 / 客厅树莓派"
                  onChange={e => setDraftName(e.target.value)}
                />
              </label>
              <label className="peer-mesh-field">
                <span>设备形态</span>
                <select
                  className="peer-mesh-select"
                  value={draftClass}
                  onChange={e => setDraftClass(e.target.value as DeviceClass)}
                >
                  <option value="desktop">桌面端（Desktop）</option>
                  <option value="server">服务器（Server）</option>
                  <option value="iot-edge">物联网 / 边缘设备（IoT Edge）</option>
                </select>
              </label>
              <button
                type="button"
                className="peer-mesh-btn peer-mesh-btn--primary"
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
              <div>
                <div className="peer-mesh-section-title">
                  <span>已配对设备 ({trusted.length})</span>
                </div>
                <div className="peer-mesh-peer-list">
                  {trusted.length === 0 && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '6px 2px' }}>
                      暂无已配对设备，点击上方「生成配对码」或从下方配对新设备。
                    </div>
                  )}
                  {trusted.map(peer => {
                    const probe = probes[peer.nodeId]
                    const active = peer.nodeId === selectedPeerId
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
                        <div className="peer-mesh-peer-row" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          <span>{probe?.online && probe.latencyMs !== undefined ? `在线 · ${probe.latencyMs}ms` : peer.endpoints[0] ?? '未知地址'}</span>
                          <span>权限: {peer.trustLevel}</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div>
                <div className="peer-mesh-section-title">
                  <span>局域网附近发现 ({discovered.filter(d => !d.paired).length})</span>
                </div>
                <div className="peer-mesh-peer-list">
                  {discovered.filter(d => !d.paired).length === 0 && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '4px 2px' }}>
                      正在安静监听局域网设备广播…
                    </div>
                  )}
                  {discovered.filter(d => !d.paired).map(d => (
                    <div key={d.nodeId} className="peer-mesh-peer-card" onClick={() => setPairEndpoint(d.endpoint)}>
                      <div className="peer-mesh-peer-row">
                        <span className="peer-mesh-peer-name">{d.displayName}</span>
                        <span className="peer-mesh-tag">{d.pairingOpen ? '等待配对' : DEVICE_CLASS_LABEL[d.deviceClass]}</span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {d.endpoint} · 点击填入地址
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="peer-mesh-pair-box">
                <div className="peer-mesh-section-title" style={{ marginBottom: 2 }}>
                  <span>配对新设备（局域网 / 服务器）</span>
                </div>
                <input
                  className="peer-mesh-input"
                  placeholder="http://192.168.x.x:41235 或粘贴配对链接"
                  value={pairEndpoint}
                  onChange={e => setPairEndpoint(e.target.value)}
                />
                {!pairEndpoint.trim().toLowerCase().startsWith('aether://pair') && (
                  <input
                    className="peer-mesh-input"
                    placeholder="对方显示的 6 位配对码"
                    value={pairCode}
                    maxLength={8}
                    onChange={e => setPairCode(e.target.value)}
                  />
                )}
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--primary"
                  disabled={pairingBusy || !pairEndpoint.trim()}
                  onClick={() => void handlePairSubmit()}
                >
                  <Icon name="plus" size={14} />
                  <span>{pairingBusy ? '正在握手配对…' : '立即配对'}</span>
                </button>
              </div>
            </aside>

            {/* Right main: Phase 3A sync + Phase 3B handoff/dispatch/approval + Phase 3C relay/queue/wakeup */}
            <section className="peer-mesh-main">
              <div className="peer-mesh-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'sync'}
                  className={`peer-mesh-tab ${activeTab === 'sync' ? 'peer-mesh-tab--active' : ''}`}
                  onClick={() => setActiveTab('sync')}
                >
                  <Icon name="source-pull" size={13} />
                  <span>会话同步</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'dispatch'}
                  className={`peer-mesh-tab ${activeTab === 'dispatch' ? 'peer-mesh-tab--active' : ''}`}
                  onClick={() => setActiveTab('dispatch')}
                >
                  <Icon name="sparkles" size={13} />
                  <span>
                    接力与远程调度
                    {runs.some(r => r.pendingApprovals.length > 0) ? ' · 待审批' : runs.some(r => r.status === 'running') ? ` (${runs.filter(r => r.status === 'running').length})` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'iot'}
                  className={`peer-mesh-tab ${activeTab === 'iot' ? 'peer-mesh-tab--active' : ''}`}
                  onClick={() => setActiveTab('iot')}
                >
                  <Icon name="refresh" size={13} />
                  <span>
                    中继、队列与唤醒
                    {offlineQueue.filter(t => t.status === 'pending' || t.status === 'retrying').length > 0
                      ? ` (${offlineQueue.filter(t => t.status === 'pending' || t.status === 'retrying').length})`
                      : ''}
                  </span>
                </button>
              </div>

              {activeTab === 'dispatch' ? (
                <div className="peer-mesh-panel">
                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">能力打分调度推荐</span>
                      <button
                        type="button"
                        className="peer-mesh-btn"
                        disabled={scheduling}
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
                        <span>{scheduling ? '正在评估节点…' : '评估最优节点'}</span>
                      </button>
                    </div>
                    <div className="peer-mesh-form-grid">
                      <input
                        className="peer-mesh-input"
                        placeholder="必需标签（可选，逗号分隔，如 gpu,docker）"
                        value={scheduleTags}
                        onChange={e => setScheduleTags(e.target.value)}
                      />
                    </div>
                    {scheduleResult && (
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div>
                          最优推荐：
                          <strong style={{ color: 'var(--text-primary)' }}>
                            {scheduleResult.recommended
                              ? `${scheduleResult.recommended.displayName}（得分 ${scheduleResult.recommended.score}）`
                              : '暂无可用 dispatch 节点（请将目标设备权限调整为 dispatch）'}
                          </strong>
                        </div>
                        {scheduleResult.candidates.map(c => (
                          <div key={c.nodeId}>
                            · {c.displayName} [{DEVICE_CLASS_LABEL[c.deviceClass]}] — {c.eligible ? `得分 ${c.score}（${c.reasons.join('，')}）` : `不可用：${c.disqualifyReason}`}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">发起会话接力 / 远程子代理委派</span>
                    </div>
                    <div className="peer-mesh-form-grid">
                      <input
                        className="peer-mesh-input"
                        placeholder="会话 ID（可填当前会话或从左侧同步页勾选）"
                        value={dispatchSessionId}
                        onChange={e => setDispatchSessionId(e.target.value)}
                      />
                      <input
                        className="peer-mesh-input"
                        placeholder="子代理角色（可选，如 executor / research）"
                        value={dispatchRole}
                        onChange={e => setDispatchRole(e.target.value)}
                      />
                    </div>
                    <input
                      className="peer-mesh-input"
                      placeholder="远端执行指令 / 任务目标（如：在 GPU 服务器上运行完整测试并汇报结果）"
                      value={dispatchPrompt}
                      onChange={e => setDispatchPrompt(e.target.value)}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                        <input type="checkbox" checked={dispatchAutoSelect} onChange={e => setDispatchAutoSelect(e.target.checked)} />
                        <span>自动按能力调度选节点</span>
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                        <input type="checkbox" checked={dispatchWakeOffline} onChange={e => setDispatchWakeOffline(e.target.checked)} />
                        <span>离线先尝试唤醒</span>
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                        <input type="checkbox" checked={dispatchEnqueueOffline} onChange={e => setDispatchEnqueueOffline(e.target.checked)} />
                        <span>离线自动进入队列</span>
                      </label>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="peer-mesh-btn peer-mesh-btn--primary"
                        disabled={dispatching || !dispatchSessionId.trim() || !dispatchPrompt.trim()}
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
                              toast.info(`目标节点离线，任务已进入离线队列（${res.queuedTask.taskId}）`)
                            } else if (res.run) {
                              toast.success(`已委派至 ${res.run.targetDisplayName}（runId=${res.run.runId}）`)
                            }
                            setDispatchPrompt('')
                            const latest = await listMeshDispatchRuns()
                            setRuns(latest)
                          } catch (err) {
                            toast.error(`远程委派失败：${err instanceof Error ? err.message : String(err)}`)
                          } finally {
                            setDispatching(false)
                          }
                        }}
                      >
                        <Icon name="sparkles" size={13} />
                        <span>{dispatching ? '正在委派…' : '远程委派执行'}</span>
                      </button>
                      {selectedPeer && (
                        <button
                          type="button"
                          className="peer-mesh-btn"
                          disabled={dispatching || !dispatchSessionId.trim()}
                          onClick={async () => {
                            setDispatching(true)
                            try {
                              const res = await handoffSessionToPeer({
                                peerNodeId: selectedPeer.nodeId,
                                sessionId: dispatchSessionId.trim(),
                                workspaceMode,
                                continuePrompt: dispatchPrompt.trim() || undefined
                              })
                              toast.success(`已接力至 ${res.targetDisplayName}（租约 epoch=${res.lease.epoch}）`)
                              const latest = await listMeshDispatchRuns()
                              setRuns(latest)
                            } catch (err) {
                              toast.error(`会话接力失败：${err instanceof Error ? err.message : String(err)}`)
                            } finally {
                              setDispatching(false)
                            }
                          }}
                        >
                          <span>整会话接力到 {selectedPeer.displayName}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">实时观测与跨设备审批透传 ({runs.length})</span>
                    </div>
                    {runs.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>暂无远程执行记录。</div>
                    ) : (
                      runs.map(run => (
                        <div key={run.runId} style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div className="peer-mesh-card-head">
                            <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                              {run.targetDisplayName} · {run.sessionId} ({run.status})
                            </span>
                            {(run.status === 'running' || run.status === 'waiting-approval') && (
                              <button
                                type="button"
                                className="peer-mesh-btn peer-mesh-btn--danger"
                                onClick={async () => {
                                  await cancelMeshDispatchRun(run.runId)
                                  setRuns(await listMeshDispatchRuns())
                                }}
                              >
                                取消
                              </button>
                            )}
                          </div>
                          {run.pendingApprovals.map(appr => (
                            <div key={appr.approvalId} className="peer-mesh-approval-box">
                              <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                                待审批 [{appr.riskLevel}] · 工具：{appr.toolName}
                              </div>
                              <div style={{ fontSize: 12 }}>{appr.summary}</div>
                              <div style={{ display: 'flex', gap: 8 }}>
                                <button
                                  type="button"
                                  className="peer-mesh-btn peer-mesh-btn--primary"
                                  onClick={async () => {
                                    await respondMeshApproval({ runId: run.runId, approvalId: appr.approvalId, approved: true })
                                    toast.success('已允许远端执行该操作')
                                    setRuns(await listMeshDispatchRuns())
                                  }}
                                >
                                  允许执行
                                </button>
                                <button
                                  type="button"
                                  className="peer-mesh-btn peer-mesh-btn--danger"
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
                          {run.error && <div style={{ fontSize: 12, color: 'var(--status-danger, #e5484d)' }}>错误：{run.error}</div>}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : activeTab === 'iot' ? (
                <div className="peer-mesh-panel">
                  <div className="peer-mesh-card">
                    <div className="peer-mesh-card-head">
                      <span className="peer-mesh-card-title">反向 WSS 端到端加密中继（NAT / 弱网穿透）</span>
                      <span className="peer-mesh-badge peer-mesh-badge--in-sync">
                        {relayStatus?.connected ? `已连接 · 在线设备 ${relayStatus.onlinePeersViaRelay.length}` : relayStatus?.enabled ? '重连中' : '未启用'}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      中继仅转发 X25519 + AES-256-GCM 密文信封与 Ed25519 签名，无法读取任何会话内容或工作区文件。
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        className="peer-mesh-input"
                        style={{ flex: 1, minWidth: 240 }}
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
                      <span className="peer-mesh-card-title">离线异步存储转发队列 ({offlineQueue.length})</span>
                      <button
                        type="button"
                        className="peer-mesh-btn"
                        disabled={drainingQueue || offlineQueue.length === 0}
                        onClick={async () => {
                          setDrainingQueue(true)
                          try {
                            const stats = await drainMeshOfflineQueue({ forceImmediate: true })
                            setOfflineQueue(await listMeshOfflineQueue())
                            toast.info(`队列重放完成：成功 ${stats.delivered} / 失败 ${stats.failed}`)
                          } finally {
                            setDrainingQueue(false)
                          }
                        }}
                      >
                        <Icon name="refresh" size={13} />
                        <span>{drainingQueue ? '重放中…' : '立即重放'}</span>
                      </button>
                    </div>
                    {offlineQueue.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>当前没有待投递的离线任务。</div>
                    ) : (
                      offlineQueue.map(task => (
                        <div key={task.taskId} className="peer-mesh-card-head" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 8, fontSize: 12 }}>
                          <div>
                            <strong>[{task.status}]</strong> {task.type} → {task.peerDisplayName} · 尝试 {task.attempts}/{task.maxAttempts}
                            {task.lastError ? <span style={{ color: 'var(--text-secondary)' }}> · {task.lastError}</span> : null}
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
                        <span className="peer-mesh-card-title">设备唤醒配置（{selectedPeer.displayName}）</span>
                      </div>
                      <div className="peer-mesh-form-grid">
                        <input
                          className="peer-mesh-input"
                          placeholder="WOL MAC（如 AA:BB:CC:DD:EE:FF）"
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
                          保存唤醒配置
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
                          <span>{waking ? '正在唤醒…' : '立即发送唤醒信号'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : !selectedPeer ? (
                <div className="peer-mesh-empty">
                  <Icon name="source-merge" size={28} />
                  <div>请从左侧选择一台已配对设备，查看并勾选要同步的会话。</div>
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
                      <select
                        className="peer-mesh-select"
                        style={{ height: 28, fontSize: 12 }}
                        aria-label="信任等级"
                        value={selectedPeer.trustLevel}
                        onChange={e => void handleChangeTrust(selectedPeer, e.target.value as PeerTrustLevel)}
                      >
                        <option value="view">权限：仅浏览 (view)</option>
                        <option value="sync">权限：双向同步 (sync)</option>
                        <option value="dispatch">权限：同步+调度 (dispatch)</option>
                      </select>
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
                          <label
                            key={entry.sessionId}
                            className={`peer-mesh-session-row ${checked ? 'peer-mesh-session-row--selected' : ''}`}
                          >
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
                            <span className={`peer-mesh-badge peer-mesh-badge--${entry.status}`}>
                              {DIFF_STATUS_LABEL[entry.status]}
                            </span>
                          </label>
                        )
                      })
                    )}
                  </div>

                  <div className="peer-mesh-footer">
                    <div className="peer-mesh-footer-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>工作区选项：</span>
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
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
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
    </div>
  )
}
