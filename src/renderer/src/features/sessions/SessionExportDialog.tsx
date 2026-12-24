import { useEffect, useState, type JSX } from 'react'
import type { SessionExportEstimate } from '@shared/session-portability'
import { getEngineStorageKey, getExpectedEngine } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getSessionState } from './state'
import { collectClientShellMetadata, formatBundleBytes } from './session-portability'
import './session-portability.css'

export function SessionExportDialog({
  sessionId,
  onClose
}: {
  sessionId: string
  onClose: () => void
}): JSX.Element {
  const source = getEngineStorageKey()
  const task = getSessionState(source).tasks.find(item => item.id === sessionId)

  const [includeWorkspace, setIncludeWorkspace] = useState(false)
  const [includeScratch, setIncludeScratch] = useState(true)
  const [includeSubagents, setIncludeSubagents] = useState(true)
  const [includeMedia, setIncludeMedia] = useState(true)
  const [includeDeliverables, setIncludeDeliverables] = useState(true)
  const [includeSessionMemory, setIncludeSessionMemory] = useState(true)
  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')

  const [estimate, setEstimate] = useState<SessionExportEstimate | null>(null)
  const [loadingEstimate, setLoadingEstimate] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoadingEstimate(true)
    setError(null)
    void window.aether.sessionPortability.estimate({
      expectedEngine: getExpectedEngine(),
      sessionId,
      includeWorkspace,
      includeScratch,
      includeSubagents,
      includeMedia,
      includeDeliverables,
      includeSessionMemory
    }).then(data => {
      if (!cancelled) setEstimate(data)
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setLoadingEstimate(false)
    })
    return () => { cancelled = true }
  }, [sessionId, includeWorkspace, includeScratch, includeSubagents, includeMedia, includeDeliverables, includeSessionMemory])

  const hasProjectWorkspace = estimate?.workspaceKind === 'project' || Boolean(task?.workspacePath)
  const title = task?.title || estimate?.title || sessionId

  const handleExport = async (): Promise<void> => {
    if (exporting) return
    if (passphrase && passphrase !== confirmPassphrase) {
      setError('两次输入的加密口令不一致')
      return
    }
    setExporting(true)
    setError(null)
    try {
      const clientMetadata = await collectClientShellMetadata(source, sessionId)
      const result = await window.aether.sessionPortability.exportBundle({
        expectedEngine: getExpectedEngine(),
        sessionId,
        suggestedTitle: title,
        includeWorkspace,
        includeScratch,
        includeSubagents,
        includeMedia,
        includeDeliverables,
        includeSessionMemory,
        passphrase: passphrase || undefined,
        clientMetadata
      })
      if (!result.exported) return
      const sizeText = result.sizeBytes !== undefined ? `（${formatBundleBytes(result.sizeBytes)}）` : ''
      const savedPath = result.filePath
      toast.success(`已导出会话包${sizeText}`, {
        durationMs: 6000,
        ...(savedPath
          ? {
              action: {
                label: '打开位置',
                onClick: () => { void window.aether.fs.reveal(savedPath).catch(() => undefined) }
              }
            }
          : {})
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  return (
    <Dialog
      open
      title="导出会话包"
      width={500}
      closeDisabled={exporting}
      onClose={onClose}
      footer={
        <>
          <span className="session-portability__footer-meta">
            {loadingEstimate
              ? '正在估算体积…'
              : estimate
                ? `预计体积 ${formatBundleBytes(estimate.estimatedBundleBytes)}`
                : ''}
          </span>
          <button type="button" className="btn" disabled={exporting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={exporting || loadingEstimate}
            onClick={() => { void handleExport() }}
          >
            {exporting ? '正在导出…' : '导出会话包…'}
          </button>
        </>
      }
    >
      <div className="session-portability">
        <div className="session-portability__summary">
          <div className="session-portability__summary-head">
            <span className="session-portability__title" title={title}>{title}</span>
            <span className="session-portability__badge">.aether-session</span>
          </div>
          {loadingEstimate && !estimate ? (
            <div className="session-portability__hint" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Spinner size={13} /> 正在扫描会话上下文与资产…
            </div>
          ) : estimate ? (
            <div className="session-portability__stats">
              <span className="session-portability__stat">消息 {estimate.messageCount} 条</span>
              {estimate.subagentCount > 0 && <span className="session-portability__stat">子代理 {estimate.subagentCount} 个</span>}
              {estimate.artifactCount > 0 && <span className="session-portability__stat">交付物 {estimate.artifactCount} 项</span>}
              {estimate.mediaCount > 0 && <span className="session-portability__stat">媒体 {estimate.mediaCount} 项</span>}
              <span className="session-portability__stat">上下文 {formatBundleBytes(estimate.contextBytes)}</span>
            </div>
          ) : null}
        </div>

        <div className="session-portability__section">
          <label className="session-portability__option">
            <input
              type="checkbox"
              checked={includeWorkspace}
              disabled={exporting || !hasProjectWorkspace}
              onChange={event => setIncludeWorkspace(event.target.checked)}
            />
            <span className="session-portability__option-body">
              <span className="session-portability__option-label">
                <span>同时打包项目工作区文件</span>
                {hasProjectWorkspace && estimate ? (
                  <span className="session-portability__hint">
                    {estimate.workspaceFileCount} 个文件 · {formatBundleBytes(estimate.workspaceBytes)}
                  </span>
                ) : null}
              </span>
              <span className="session-portability__hint">
                {hasProjectWorkspace
                  ? '本机导入会自动零拷贝直引原目录，无需打包；跨电脑或服务器迁移时可勾选（自动排除 .git、node_modules 与密钥文件）。'
                  : '当前为独立会话，无绑定的项目工作区目录；私有附件与临时文件将默认随包导出。'}
              </span>
            </span>
          </label>
          {(estimate?.workspacePath || task?.workspacePath) ? (
            <div className="session-portability__path" title={estimate?.workspacePath || task?.workspacePath || ''}>
              <Icon name="folder-outline" size={14} />
              <span className="session-portability__path-text">{estimate?.workspacePath || task?.workspacePath}</span>
            </div>
          ) : null}
        </div>

        <details className="session-portability__details">
          <summary>
            <span>更多导出内容与加密（可选）</span>
            <Icon name="chevron-down" size={14} />
          </summary>
          <div className="session-portability__details-body">
            <label className="session-portability__option">
              <input type="checkbox" checked={includeScratch} disabled={exporting} onChange={e => setIncludeScratch(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">包含会话私有文件与附件</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeSubagents} disabled={exporting} onChange={e => setIncludeSubagents(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">包含子代理协作历史与产物</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeDeliverables} disabled={exporting} onChange={e => setIncludeDeliverables(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">包含交付物资产</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeMedia} disabled={exporting} onChange={e => setIncludeMedia(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">包含图片与音视频媒体</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeSessionMemory} disabled={exporting} onChange={e => setIncludeSessionMemory(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">包含本会话记忆（不包含全局记忆）</span>
              </span>
            </label>

            <div className="session-portability__field" style={{ marginTop: 4 }}>
              <label htmlFor="session-export-passphrase">AES-256-GCM 口令加密（留空则不加密）</label>
              <input
                id="session-export-passphrase"
                type="password"
                className="ui-input"
                placeholder="可选：输入口令保护敏感会话包"
                value={passphrase}
                disabled={exporting}
                onChange={e => setPassphrase(e.target.value)}
              />
            </div>
            {passphrase ? (
              <div className="session-portability__field">
                <label htmlFor="session-export-passphrase-confirm">确认加密口令</label>
                <input
                  id="session-export-passphrase-confirm"
                  type="password"
                  className="ui-input"
                  placeholder="再次输入口令"
                  value={confirmPassphrase}
                  disabled={exporting}
                  onChange={e => setConfirmPassphrase(e.target.value)}
                />
              </div>
            ) : null}
          </div>
        </details>

        {estimate?.warnings?.length ? (
          <div className="session-portability__notice">
            <Icon name="info" size={15} />
            <ul className="session-portability__warnings">
              {estimate.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          </div>
        ) : null}

        {error ? <ErrorText message={error} /> : null}
      </div>
    </Dialog>
  )
}
