import { useEffect, useRef, useSyncExternalStore, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { getActiveJitConsent, resolveActiveJitConsent, subscribeJitConsent } from './jit-consent'

/**
 * Trusted host modal for plugin Just-In-Time (JIT) capability authorization.
 * Mounted at the application root outside all plugin sandboxes so plugins can
 * never forge, obscure, or clickjack consent prompts.
 */
export function JitConsentHost(): JSX.Element | null {
  const activeRequest = useSyncExternalStore(subscribeJitConsent, getActiveJitConsent)
  const request = useMotionValue(activeRequest)
  const motion = useMotionPresence(Boolean(activeRequest))
  const panelRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const overlay = useOverlay({
    open: Boolean(activeRequest),
    present: motion.present,
    modal: true,
    panelRef,
    closeOnOutside: false,
    closeOnEscape: true,
    onClose: () => {
      if (activeRequest) resolveActiveJitConsent(activeRequest.id, 'deny')
    }
  })

  useEffect(() => {
    if (!activeRequest) return
    primaryRef.current?.focus({ preventScroll: true })
  }, [activeRequest])

  if (!motion.present || !request) return null

  const canSessionGrant = Boolean(request.sessionId)
  const highRisk = request.riskBucket === 'ai-background' || request.riskBucket === 'data-write'

  return (
    <OverlayScope id={overlay.id}>
    <div
      className="jit-consent__backdrop"
      role="presentation"
      {...motion.motionProps}
      {...overlay.layerProps}
      data-motion-axis="y"
    >
      <div
        ref={panelRef}
        className="jit-consent__dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="jit-consent-title"
        aria-describedby="jit-consent-desc"
        tabIndex={-1}
      >
        <header className="jit-consent__header">
          <span className={`jit-consent__badge jit-consent__badge--${highRisk ? 'warn' : 'info'}`}>
            <Icon name="shield" size={18} />
          </span>
          <div>
            <h2 id="jit-consent-title">「{request.pluginName}」请求权限</h2>
            <p className="jit-consent__subtitle">插件在运行当前操作时需要使用以下平台能力</p>
          </div>
        </header>

        <div id="jit-consent-desc" className="jit-consent__body">
          <div className="jit-consent__capability">
            <strong>{request.capabilityTitle}</strong>
            <code>{request.capability}</code>
          </div>
          <p>{request.capabilitySummary}</p>
          {highRisk ? (
            <p className="jit-consent__warning">
              此权限涉及数据写入、外部调用或模型费用，请确认你信任此插件并预期执行该操作。
            </p>
          ) : null}
          {request.reexecutesTool ? (
            <p className="jit-consent__note">授权后将重新运行刚才中断的插件工具。</p>
          ) : null}
        </div>

        <footer className="jit-consent__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => resolveActiveJitConsent(request.id, 'deny')}
          >
            拒绝
          </button>
          <div className="jit-consent__allow-group">
            <button
              type="button"
              className="btn"
              onClick={() => resolveActiveJitConsent(request.id, 'always')}
            >
              {request.reexecutesTool ? '始终允许并重跑' : '始终允许'}
            </button>
            {canSessionGrant ? (
              <button
                ref={primaryRef}
                type="button"
                className="btn btn--primary"
                onClick={() => resolveActiveJitConsent(request.id, 'session')}
              >
                {request.reexecutesTool ? '本次会话允许并重跑' : '仅本次会话允许'}
              </button>
            ) : (
              <button
                ref={primaryRef}
                type="button"
                className="btn btn--primary"
                onClick={() => resolveActiveJitConsent(request.id, 'always')}
              >
                允许并继续
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
    </OverlayScope>
  )
}
