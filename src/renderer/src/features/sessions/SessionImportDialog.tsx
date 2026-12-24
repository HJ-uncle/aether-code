import { useCallback, useEffect, useState, type JSX } from 'react'
import type {
  SessionBundleInspection,
  SessionBundleWorkspaceMode,
  SessionImportPickResult
} from '@shared/session-portability'
import { getEngineStorageKey, getExpectedEngine, isRemoteEngine } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Dialog } from '@renderer/ui/Dialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import {
  applyImportedSessionToClient,
  captureClientRollbackSnapshot,
  collectRegisteredProjectPaths,
  formatBundleBytes,
  rollbackImportedSessionInClient
} from './session-portability'
import './session-portability.css'

const PLAN_LABELS: Record<SessionBundleInspection['workspacePlan']['kind'], { title: string; badge: string; fast?: boolean }> = {
  'local-direct-ref': { title: '本机原目录零拷贝直引', badge: '本机直引 · 零拷贝秒开', fast: true },
  'smart-relink': { title: '自动匹配本机 Git 仓库', badge: '智能重连本机仓库', fast: true },
  materialize: { title: '释放工作区文件到目标目录', badge: '跨机释放工作区' },
  'scratch-only': { title: '仅恢复会话私有文件与附件', badge: '私有工作区' },
  skip: { title: '仅导入对话上下文', badge: '跳过工作区' }
}

export function SessionImportDialog({
  initialFile,
  onOpenSession,
  onClose
}: {
  initialFile?: SessionImportPickResult
  onOpenSession: (sessionId: string) => void
  onClose: () => void
}): JSX.Element {
  const source = getEngineStorageKey()
  const [picked, setPicked] = useState<SessionImportPickResult | null>(initialFile?.filePath ? initialFile : null)
  const [passphrase, setPassphrase] = useState('')
  const [submittedPassphrase, setSubmittedPassphrase] = useState<string | undefined>(undefined)
  const [workspaceMode, setWorkspaceMode] = useState<SessionBundleWorkspaceMode>('auto')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState<string | undefined>(undefined)
  const [overwriteWorkspaceFiles, setOverwriteWorkspaceFiles] = useState(false)
  const [asCopy, setAsCopy] = useState(false)
  const [forceOverwriteRunning, setForceOverwriteRunning] = useState(false)

  const [inspection, setInspection] = useState<SessionBundleInspection | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const chooseFile = useCallback(async () => {
    setError(null)
    try {
      const result = await window.aether.sessionPortability.pickImportBundle()
      if (result.canceled || !result.filePath) return
      setPicked(result)
      setSubmittedPassphrase(undefined)
      setPassphrase('')
      setWorkspaceMode('auto')
      setTargetWorkspaceDir(undefined)
      setOverwriteWorkspaceFiles(false)
      setAsCopy(false)
      setForceOverwriteRunning(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // If opened without a pre-selected file, trigger native picker once.
  useEffect(() => {
    if (picked?.filePath) return
    let cancelled = false
    void window.aether.sessionPortability.pickImportBundle().then(result => {
      if (cancelled) return
      if (result.canceled || !result.filePath) {
        onClose()
      } else {
        setPicked(result)
      }
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Fast pre-flight inspection whenever file or options change.
  useEffect(() => {
    if (!picked?.filePath) return
    let cancelled = false
    setInspecting(true)
    setError(null)
    void window.aether.sessionPortability.inspectBundle({
      expectedEngine: getExpectedEngine(),
      filePath: picked.filePath,
      passphrase: submittedPassphrase,
      workspaceMode,
      targetWorkspaceDir,
      overwriteWorkspaceFiles,
      registeredProjectPaths: collectRegisteredProjectPaths(source)
    }).then(data => {
      if (cancelled) return
      setInspection(data)
      if (data.existingSession.exists && data.existingSession.isRunning) {
        setAsCopy(true)
      }
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setInspecting(false)
    })
    return () => { cancelled = true }
  }, [picked?.filePath, submittedPassphrase, workspaceMode, targetWorkspaceDir, overwriteWorkspaceFiles, source])

  const handleChooseTargetDir = async (): Promise<void> => {
    if (isRemoteEngine()) return
    const dir = await pickFolder()
    if (!dir) return
    setTargetWorkspaceDir(dir)
    setWorkspaceMode('materialize')
  }

  const handleImport = async (): Promise<void> => {
    if (!picked?.filePath || !inspection || importing) return
    if (inspection.needsPassphrase && !submittedPassphrase) {
      setError('请先输入加密口令解锁此会话包')
      return
    }
    setImporting(true)
    setError(null)
    try {
      const targetSessionId = inspection.session.sessionId
      const rollbackSnapshot = !asCopy
        ? await captureClientRollbackSnapshot(source, targetSessionId)
        : null

      const result = await window.aether.sessionPortability.importBundle({
        expectedEngine: getExpectedEngine(),
        filePath: picked.filePath,
        passphrase: submittedPassphrase,
        workspaceMode,
        targetWorkspaceDir,
        overwriteWorkspaceFiles,
        asCopy,
        forceOverwriteRunning,
        registeredProjectPaths: collectRegisteredProjectPaths(source)
      })

      await applyImportedSessionToClient(source, result, {
        fallbackTitle: inspection.session.title,
        onOpen: onOpenSession
      })

      const planBadge = PLAN_LABELS[result.workspacePlan.kind]?.badge ?? ''
      const summaryMsg = result.overwroteExisting
        ? `已覆盖导入会话（${planBadge}）`
        : `已导入会话（${planBadge}）`

      const snapshotForUndo = rollbackSnapshot ?? {
        sessionId: result.sessionId,
        previousTask: null,
        previousCanvasSerialized: null,
        wasActive: false
      }

      toast.success(summaryMsg, {
        durationMs: result.backupAvailable ? 10_000 : 4000,
        ...(result.backupAvailable
          ? {
              action: {
                label: '撤回',
                onClick: () => {
                  void rollbackImportedSessionInClient(source, result.txId, snapshotForUndo, {
                    onOpen: onOpenSession
                  }).then(() => {
                    toast.info('已撤回本次会话导入并恢复原状态')
                  }).catch((err: unknown) => {
                    toast.error(err instanceof Error ? err.message : String(err))
                  })
                }
              }
            }
          : {})
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  const planInfo = inspection ? PLAN_LABELS[inspection.workspacePlan.kind] : null
  const blockedByRunning = Boolean(
    inspection?.existingSession.exists &&
    inspection.existingSession.isRunning &&
    !asCopy &&
    !forceOverwriteRunning
  )
  const canConfirm = Boolean(
    picked?.filePath &&
    inspection &&
    !inspection.needsPassphrase &&
    !inspecting &&
    !importing &&
    !blockedByRunning
  )

  return (
    <Dialog
      open
      title="导入会话包"
      width={540}
      closeDisabled={importing}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" disabled={importing} onClick={() => { void chooseFile() }}>
            重新选择…
          </button>
          <span className="session-portability__footer-meta">
            {picked?.sizeBytes !== undefined ? formatBundleBytes(picked.sizeBytes) : ''}
          </span>
          <button type="button" className="btn" disabled={importing} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canConfirm}
            onClick={() => { void handleImport() }}
          >
            {importing ? '正在导入…' : inspection?.existingSession.exists && !asCopy ? '覆盖并导入' : '确认导入'}
          </button>
        </>
      }
    >
      <div className="session-portability">
        {!picked?.filePath || (inspecting && !inspection) ? (
          <div className="session-portability__loading">
            <Spinner size={15} />
            <span>正在预检会话包…</span>
          </div>
        ) : inspection ? (
          <>
            <div className="session-portability__summary">
              <div className="session-portability__summary-head">
                <span className="session-portability__title" title={inspection.session.title || inspection.session.sessionId}>
                  {inspection.session.title || inspection.session.sessionId}
                </span>
                {inspection.encrypted ? (
                  <span className="session-portability__badge">
                    <Icon name="shield" size={12} /> 已加密
                  </span>
                ) : null}
              </div>
              <div className="session-portability__stats">
                <span className="session-portability__stat">消息 {inspection.session.messageCount} 条</span>
                {inspection.session.subagentCount > 0 && <span className="session-portability__stat">子代理 {inspection.session.subagentCount} 个</span>}
                {inspection.session.artifactCount > 0 && <span className="session-portability__stat">交付物 {inspection.session.artifactCount} 项</span>}
                {inspection.session.mediaCount > 0 && <span className="session-portability__stat">媒体 {inspection.session.mediaCount} 项</span>}
                <span className="session-portability__stat">来源 {inspection.source.platform}/{inspection.source.arch}</span>
              </div>
            </div>

            {inspection.needsPassphrase ? (
              <div className="session-portability__section">
                <div className="session-portability__section-head">
                  <span>此会话包已使用口令加密</span>
                </div>
                <div className="session-portability__input-row">
                  <input
                    type="password"
                    className="ui-input"
                    placeholder="输入导出时设置的口令"
                    value={passphrase}
                    disabled={inspecting || importing}
                    onChange={e => setPassphrase(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && passphrase) setSubmittedPassphrase(passphrase)
                    }}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={!passphrase || inspecting}
                    onClick={() => setSubmittedPassphrase(passphrase)}
                  >
                    解锁
                  </button>
                </div>
              </div>
            ) : (
              <>
                {inspection.existingSession.exists ? (
                  <div className="session-portability__section">
                    <div className="session-portability__section-head">
                      <span>检测到本机已有同 ID 会话</span>
                      <span className="session-portability__badge session-portability__badge--warn">
                        {inspection.existingSession.isRunning ? '任务运行中' : '将覆盖原会话'}
                      </span>
                    </div>
                    <div className="session-portability__segmented">
                      <button
                        type="button"
                        className="session-portability__choice"
                        aria-pressed={!asCopy}
                        disabled={importing || inspection.existingSession.isRunning}
                        onClick={() => setAsCopy(false)}
                      >
                        <span className="session-portability__choice-title">覆盖原有会话</span>
                        <span className="session-portability__choice-desc">
                          {inspection.existingSession.isRunning
                            ? '当前会话正在运行，请先停止或另存副本'
                            : '更新上下文与受管工作区，支持 10 秒内一键撤回'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="session-portability__choice"
                        aria-pressed={asCopy}
                        disabled={importing}
                        onClick={() => setAsCopy(true)}
                      >
                        <span className="session-portability__choice-title">另存为新副本</span>
                        <span className="session-portability__choice-desc">保留原会话不动，生成全新会话 ID</span>
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="session-portability__section">
                  <div className="session-portability__section-head">
                    <span>工作空间策略</span>
                    {planInfo ? (
                      <span className={`session-portability__badge${planInfo.fast ? ' session-portability__badge--fast' : ''}`}>
                        {planInfo.badge}
                      </span>
                    ) : null}
                  </div>
                  <span className="session-portability__hint">{inspection.workspacePlan.reason}</span>

                  {inspection.workspacePlan.targetPath ? (
                    <div className="session-portability__path" title={inspection.workspacePlan.targetPath}>
                      <Icon name="folder-outline" size={14} />
                      <span className="session-portability__path-text">{inspection.workspacePlan.targetPath}</span>
                      {!isRemoteEngine() && inspection.workspace.included && inspection.workspace.kind === 'project' ? (
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 24, padding: '0 8px', fontSize: 12 }}
                          disabled={importing || inspecting}
                          onClick={() => { void handleChooseTargetDir() }}
                        >
                          更改目录…
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {inspection.workspacePlan.kind === 'local-direct-ref' && inspection.workspace.included ? (
                    <label className="session-portability__option">
                      <input
                        type="checkbox"
                        checked={overwriteWorkspaceFiles}
                        disabled={importing || inspecting}
                        onChange={e => setOverwriteWorkspaceFiles(e.target.checked)}
                      />
                      <span className="session-portability__option-body">
                        <span className="session-portability__option-label">
                          用会话包中的文件覆盖本机工作区（{inspection.workspace.fileCount} 个文件）
                        </span>
                        <span className="session-portability__hint">
                          不勾选则直接零拷贝引用本机当前目录文件（极速）；勾选将差异同步覆盖变更文件（支持撤回）。
                        </span>
                      </span>
                    </label>
                  ) : null}

                  {inspection.workspace.kind === 'project' ? (
                    <label className="session-portability__option">
                      <input
                        type="checkbox"
                        checked={workspaceMode === 'skip'}
                        disabled={importing || inspecting}
                        onChange={e => setWorkspaceMode(e.target.checked ? 'skip' : 'auto')}
                      />
                      <span className="session-portability__option-body">
                        <span className="session-portability__option-label">仅导入对话上下文（暂不绑定/释放项目工作区）</span>
                      </span>
                    </label>
                  ) : null}
                </div>
              </>
            )}

            {inspection.warnings.length > 0 ? (
              <div className="session-portability__notice session-portability__notice--warn">
                <Icon name="warning" size={15} />
                <ul className="session-portability__warnings">
                  {inspection.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            ) : null}
          </>
        ) : null}

        {error ? <ErrorText message={error} /> : null}
      </div>
    </Dialog>
  )
}
