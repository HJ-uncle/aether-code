import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '@renderer/ui/icons'

interface AskpassPrompt {
  requestId: string
  prompt: string
  kind: 'username' | 'password' | 'ssh-passphrase' | 'ssh-host-key' | 'other'
  secret: boolean
}

function titleForKind(kind: AskpassPrompt['kind']): string {
  switch (kind) {
    case 'username': return 'Git 账号认证'
    case 'password': return 'Git 密码 / Token 认证'
    case 'ssh-passphrase': return 'SSH 私钥口令'
    case 'ssh-host-key': return 'SSH 主机指纹确认'
    default: return 'Git 凭据输入'
  }
}

export function GitAskpassDialog(): JSX.Element | null {
  const [current, setCurrent] = useState<AskpassPrompt | null>(null)
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const dispose = window.aether?.git?.onAskpassPrompt?.((req) => {
      setValue('')
      setCurrent(req)
    })
    return () => dispose?.()
  }, [])

  useEffect(() => {
    if (!current) return
    inputRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        void window.aether?.git?.replyAskpass?.(current.requestId, null)
        setCurrent(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [current])

  if (!current) return null

  const submit = (e: FormEvent): void => {
    e.preventDefault()
    void window.aether?.git?.replyAskpass?.(current.requestId, value)
    setValue('')
    setCurrent(null)
  }

  const cancel = (): void => {
    void window.aether?.git?.replyAskpass?.(current.requestId, null)
    setValue('')
    setCurrent(null)
  }

  return createPortal(
    <div
      className="git-output-dialog__backdrop"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation()
        if (e.target === e.currentTarget) cancel()
      }}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={titleForKind(current.kind)}
    >
      <form
        className="git-output-dialog"
        style={{ width: 'min(440px, 92vw)', height: 'auto' }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
      >
        <header className="git-output-dialog__header">
          <div className="git-output-dialog__title">
            <Icon name="terminal" size={14} />
            <strong>{titleForKind(current.kind)}</strong>
          </div>
          <button type="button" className="git-output-dialog__close" aria-label="取消" onClick={cancel}>
            <Icon name="close" size={14} />
          </button>
        </header>
        <div className="git-output-dialog__body" style={{ fontFamily: 'inherit', padding: '14px' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10, wordBreak: 'break-word' }}>
            {current.prompt || '请输入 Git 认证凭据'}
          </div>
          <input
            ref={inputRef}
            type={current.secret ? 'password' : 'text'}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={current.kind === 'ssh-host-key' ? '输入 yes 确认连接' : '请输入…'}
            style={{
              width: '100%',
              padding: '7px 10px',
              borderRadius: 6,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-input, var(--bg-surface))',
              color: 'var(--text-primary)',
              fontSize: 13,
              boxSizing: 'border-box'
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
            <button type="button" className="btn" onClick={cancel}>取消</button>
            <button type="submit" className="btn btn-primary">确认</button>
          </div>
        </div>
      </form>
    </div>,
    document.body
  )
}
