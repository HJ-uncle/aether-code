import { useState, type JSX } from 'react'
import { requestOrThrow } from '@renderer/core/engine/client'
import { pluginPath, rollbackPluginRevision } from '@renderer/core/engine/plugins'
import { notifyResourceCatalogueChanged } from '@renderer/core/engine/resource-catalogue'
import { requestExtensionPage } from '@renderer/features/extensions/navigation'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Icon } from '@renderer/ui/icons'

export interface PluginDeliveryCardData {
  pluginId: string
  name: string
  version: string
  description: string
  revision: number
  publishedRevision: number | null
  enabled: boolean
  primaryPageId: string | null
  primaryPageKind: string | null
  tools: string[]
  testSummary?: { total: number; passed: number; failed: number }
  rollback: {
    createdNew: boolean
    previousRevision: number | null
    previousPublishedRevision: number | null
  }
}

export function isPluginDeliveryCardData(value: unknown): value is PluginDeliveryCardData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.pluginId === 'string' && typeof record.name === 'string' && typeof record.revision === 'number'
}

export function PluginDeliveryCard({ card }: { card: PluginDeliveryCardData }): JSX.Element {
  const [enabled, setEnabled] = useState(card.enabled)
  const [reverted, setReverted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')

  const handleOpen = (): void => {
    if (card.primaryPageId) {
      requestExtensionPage(`plugin:${card.pluginId}:page:${card.primaryPageId}`)
      return
    }
    requestExtensionPage(`plugin:${card.pluginId}`)
  }

  const handleToggle = async (): Promise<void> => {
    setBusy(true)
    setFeedback('')
    try {
      const next = !enabled
      await requestOrThrow({ method: 'PATCH', path: pluginPath(card.pluginId), body: { enabled: next } })
      setEnabled(next)
      notifyResourceCatalogueChanged({ kind: 'plugin', action: next ? 'enable' : 'disable', id: card.pluginId })
      setFeedback(next ? '已启用插件。' : '已停用插件。')
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRollback = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: card.rollback.createdNew ? `撤销并移除「${card.name}」？` : `回滚「${card.name}」至上一版本？`,
      body: card.rollback.createdNew
        ? '将移除本次新生成的插件，不影响工作区已有文件。'
        : `将恢复发布版本至 r${card.rollback.previousPublishedRevision ?? card.rollback.previousRevision}。`,
      confirmText: card.rollback.createdNew ? '撤销移除' : '确认回滚',
      danger: true,
    })
    if (!confirmed) return
    setBusy(true)
    setFeedback('')
    try {
      if (card.rollback.createdNew) {
        await requestOrThrow({ method: 'DELETE', path: pluginPath(card.pluginId) })
        setReverted(true)
        setEnabled(false)
        setFeedback('已撤销并移除该插件。')
      } else if (card.rollback.previousPublishedRevision) {
        await rollbackPluginRevision(card.pluginId, card.rollback.previousPublishedRevision)
        setReverted(true)
        setFeedback(`已回滚至 r${card.rollback.previousPublishedRevision}。`)
      }
      notifyResourceCatalogueChanged({ kind: 'plugin', action: card.rollback.createdNew ? 'delete' : 'rollback', id: card.pluginId })
    } catch (cause) {
      setFeedback(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const canRollback = !reverted && (card.rollback.createdNew || Boolean(card.rollback.previousPublishedRevision))

  return (
    <section className="plugin-delivery-card" aria-label={`插件交付：${card.name}`}>
      <header className="plugin-delivery-card__head">
        <div className="plugin-delivery-card__title">
          <Icon name="puzzle" size={16} />
          <strong>{card.name}</strong>
          <span className="plugin-delivery-card__meta">v{card.version} · r{card.revision}</span>
        </div>
        <span className={`plugin-delivery-card__badge${reverted ? ' is-muted' : enabled ? ' is-ok' : ''}`}>
          {reverted ? '已撤销' : enabled ? '已启用' : '草稿/已停用'}
        </span>
      </header>
      <p className="plugin-delivery-card__desc">{card.description}</p>
      {card.testSummary && card.testSummary.total > 0 ? (
        <p className="plugin-delivery-card__tests">自动验收：{card.testSummary.passed}/{card.testSummary.total} 用例通过</p>
      ) : null}
      {feedback ? <p className="plugin-delivery-card__feedback" role="status">{feedback}</p> : null}
      {!reverted ? (
        <div className="plugin-delivery-card__actions">
          {enabled && card.primaryPageId ? (
            <button type="button" className="btn btn--primary" disabled={busy} onClick={handleOpen}>立即打开</button>
          ) : null}
          {card.publishedRevision ? (
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void handleToggle() }}>
              {enabled ? '停用' : '启用'}
            </button>
          ) : null}
          {canRollback ? (
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void handleRollback() }}>
              {card.rollback.createdNew ? '撤销生成' : '回滚版本'}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
