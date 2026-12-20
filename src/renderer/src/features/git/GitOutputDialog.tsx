import { useCallback, useEffect, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import type { GitOutputEntry } from '@shared/git-types'
import { Icon } from '@renderer/ui/icons'
import './git-output-dialog.css'

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function GitOutputDialog({
  open,
  cwd,
  onClose
}: {
  open: boolean
  cwd?: string
  onClose: () => void
}): JSX.Element | null {
  const [entries, setEntries] = useState<GitOutputEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    const api = window.aether?.git
    if (!api?.outputList) return
    setLoading(true)
    try {
      const res = await api.outputList(cwd || undefined)
      if (res.success && Array.isArray(res.entries)) {
        setEntries([...res.entries].reverse())
      }
    } finally {
      setLoading(false)
    }
  }, [cwd])

  useEffect(() => {
    if (!open) return
    void load()
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, load, onClose])

  if (!open) return null

  const handleClear = async (): Promise<void> => {
    const api = window.aether?.git
    if (!api?.outputClear) return
    await api.outputClear(cwd || undefined)
    setEntries([])
  }

  const handleCopy = async (): Promise<void> => {
    const text = entries
      .map((item) =>
        `[${formatTime(item.timestamp)}] [${item.ok ? 'OK' : 'ERR'} ${item.durationMs}ms] ${item.command}` +
        (item.stderr ? `\n${item.stderr}` : '')
      )
      .join('\n\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* ignore clipboard failures */
    }
  }

  return createPortal(
    <div className="git-output-dialog__backdrop" onClick={onClose} role="dialog" aria-label="Git 命令日志">
      <div className="git-output-dialog" onClick={(e) => e.stopPropagation()}>
        <header className="git-output-dialog__header">
          <div className="git-output-dialog__title">
            <Icon name="terminal" size={15} />
            <strong>Git 命令日志</strong>
            <span className="git-output-dialog__count">{entries.length} 条</span>
          </div>
          <div className="git-output-dialog__actions">
            <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
              刷新
            </button>
            <button type="button" className="btn" onClick={() => void handleCopy()} disabled={entries.length === 0}>
              {copied ? '已复制' : '复制'}
            </button>
            <button type="button" className="btn" onClick={() => void handleClear()} disabled={entries.length === 0}>
              清空
            </button>
            <button type="button" className="git-output-dialog__close" aria-label="关闭" onClick={onClose}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>
        <div className="git-output-dialog__body">
          {entries.length === 0 ? (
            <div className="git-output-dialog__empty">暂无 Git 命令执行记录。</div>
          ) : (
            entries.map((item) => (
              <div
                key={item.id}
                className={`git-output-dialog__row${item.ok ? '' : ' git-output-dialog__row--error'}`}
              >
                <div className="git-output-dialog__meta">
                  <span className="git-output-dialog__time">{formatTime(item.timestamp)}</span>
                  <span className={`git-output-dialog__badge${item.ok ? ' is-ok' : ' is-err'}`}>
                    {item.ok ? 'OK' : 'ERR'}
                  </span>
                  <span className="git-output-dialog__duration">{item.durationMs}ms</span>
                  <code className="git-output-dialog__cmd">{item.command}</code>
                </div>
                {item.stderr && <pre className="git-output-dialog__stderr">{item.stderr}</pre>}
              </div>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
