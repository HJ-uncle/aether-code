import { useId, useRef, useState, type JSX } from 'react'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { validSessionWorkspacePath } from './workspace-history'

export function WorkspacePathDialog({ action, history, onConfirm, onClose }: {
  action: '打开新工作区' | '添加工作区'
  history: readonly { path: string }[]
  onConfirm: (path: string) => void | Promise<void>
  onClose: () => void
}): JSX.Element {
  const { show, close } = useMotionDismiss(onClose)
  const formId = useId()
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const matchedHistory = history.some(item => item.path === value) ? value : ''
  const changePath = (path: string): void => {
    setValue(path)
    setError(null)
  }
  const submit = async (): Promise<void> => {
    if (submitting.current) return
    const root = value.trim()
    if (!validSessionWorkspacePath(root)) {
      setError('请输入有效的远端绝对目录路径。')
      return
    }
    submitting.current = true
    setBusy(true)
    setError(null)
    try {
      await onConfirm(root)
      close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能使用此工作区，请重试。')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  return <Dialog title={action} open={show} closeDisabled={busy} onClose={close} footer={<>
    <button type="button" className="btn" disabled={busy} onClick={close}>取消</button>
    <button type="submit" form={formId} className="btn btn--primary" disabled={busy || !value.trim()}>
      {busy ? '处理中…' : action === '添加工作区' ? '添加' : '打开'}
    </button>
  </>}>
    <form id={formId} onSubmit={event => { event.preventDefault(); void submit() }}>
      <label className="field">
        <span className="field__label">远端工作区路径</span>
        <input className="field__input" type="text" dir="ltr" value={value} placeholder="远端绝对路径"
          disabled={busy} onChange={event => changePath(event.target.value)} />
      </label>
      {history.length > 0 && <div className="field">
        <span className="field__label">最近使用的工作区</span>
        <Select
          className="field__select field__select--ltr"
          ariaLabel="最近使用的工作区"
          title={matchedHistory || '选择最近使用的目录'}
          value={matchedHistory}
          triggerLabel={matchedHistory ? undefined : '选择最近使用的目录'}
          disabled={busy}
          width={360}
          options={history.map(({ path }) => ({ value: path, label: path }))}
          onChange={changePath}
        />
      </div>}
      <p className="field__hint">{action === '添加工作区'
        ? '只保存目录，不创建会话。新建会话时会检查远端是否允许访问。'
        : '选中的目录将用于一个新会话，原会话不变。'}</p>
      {error && <div className="notice notice--error" role="alert">{error}</div>}
    </form>
  </Dialog>
}
