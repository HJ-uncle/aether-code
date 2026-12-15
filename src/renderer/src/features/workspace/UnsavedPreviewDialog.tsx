import { useSyncExternalStore, type JSX } from 'react'
import {
  formatUnsavedFileSummary,
  getUnsavedPreviewDialogState,
  resolveUnsavedPreviewDialog,
  subscribeUnsavedPreviewDialog
} from './unsaved-preview-guard'

export function UnsavedPreviewDialog(): JSX.Element | null {
  const state = useSyncExternalStore(subscribeUnsavedPreviewDialog, getUnsavedPreviewDialogState)
  if (!state) return null
  const isSwitch = state.kind === 'switch-session'
  const actionLabel = isSwitch ? '切换' : '关闭'
  const { visible, extraCount } = formatUnsavedFileSummary(state.files.map(file => file.name), 5)

  return <div className="dialog-backdrop" role="presentation" onClick={event => {
    if (event.target === event.currentTarget && !state.saving) void resolveUnsavedPreviewDialog('cancel')
  }}>
    <div className="dialog" role="dialog" aria-modal="true" aria-label="未保存的更改">
      <div className="dialog__header">
        <strong>有 {state.files.length} 个文件尚未保存</strong>
      </div>
      <div className="dialog__body">
        <p>{isSwitch ? '切换会话前，是否保存工作区中的未保存更改？' : '关闭预览面板前，是否保存工作区中的未保存更改？'}</p>
        <ul className="work-code-preview__unsaved-list">
          {visible.map((name, index) => <li key={`${name}:${index}`}>{name}</li>)}
          {extraCount > 0 ? <li>等 {state.files.length} 个文件</li> : null}
        </ul>
        {state.error ? <p className="work-code-preview__unsaved-error" role="alert">{state.error}</p> : null}
      </div>
      <div className="dialog__footer">
        <button type="button" className="btn btn--ghost" disabled={state.saving}
          onClick={() => void resolveUnsavedPreviewDialog('cancel')}>取消</button>
        <button type="button" className="btn btn--ghost" disabled={state.saving}
          onClick={() => void resolveUnsavedPreviewDialog('discard')}>全部放弃并{actionLabel}</button>
        <button type="button" className="btn btn--primary" disabled={state.saving}
          onClick={() => void resolveUnsavedPreviewDialog('save')}>{state.saving ? '保存中…' : `全部保存并${actionLabel}`}</button>
      </div>
    </div>
  </div>
}
