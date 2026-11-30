import { useState, useSyncExternalStore, type JSX } from 'react'
import { formatApplicationDiagnostics } from '@shared/application-diagnostics'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { closeHelpDialog, getHelpDialogState, subscribeHelpDialogs } from './help-store'
import './help-dialog.css'

function CopyButton({ content, label }: { content: string; label: string }): JSX.Element {
  const [busy, setBusy] = useState(false)
  return <button type="button" className="btn btn--primary" disabled={busy} onClick={() => {
    setBusy(true)
    void navigator.clipboard.writeText(content)
      .then(() => toast.success('已复制到剪贴板'), error => toast.error(error instanceof Error ? error.message : '复制失败，请重试。'))
      .finally(() => setBusy(false))
  }}>{busy ? '复制中…' : label}</button>
}

/** ApplicationShell owns this host. Commands only publish state to this store. */
export function HelpDialogs(): JSX.Element | null {
  const state = useSyncExternalStore(subscribeHelpDialogs, getHelpDialogState)
  if (!state) return null
  if (state.kind === 'guide') {
    return <Dialog title={state.title} width={760} className="modal--help" open onClose={closeHelpDialog}
      footer={<CopyButton content={state.content} label="复制 Markdown" />}>
      <pre className="help-document" tabIndex={0}>{state.content}</pre>
    </Dialog>
  }
  const summary = state.diagnostics ? formatApplicationDiagnostics(state.diagnostics) : null
  return <Dialog title="关于 Aether" width={560} className="modal--help" open onClose={closeHelpDialog}
    footer={summary ? <CopyButton content={summary} label="复制诊断摘要" /> : undefined}>
    <p className="help-about__intro">诊断摘要只包含应用版本和运行环境，不包含账号、路径、引擎地址或凭据。</p>
    {summary ? <pre className="help-diagnostics">{summary}</pre> : <p className="help-about__status">{state.error ?? '正在读取版本信息…'}</p>}
  </Dialog>
}
