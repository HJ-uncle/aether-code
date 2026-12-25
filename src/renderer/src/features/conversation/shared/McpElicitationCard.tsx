import { useEffect, useId, useMemo, useState, type FormEvent, type JSX } from 'react'
import type { McpElicitationWireEvent } from '@shared/ipc'
import {
  buildInitialElicitationValues,
  parseMcpElicitationSchema,
  validateAndConvertElicitationForm,
  type McpElicitationDraftValues,
  type McpElicitationField,
  type McpEventState
} from '@renderer/core/engine/mcp-elicitation-state'
import { Icon } from '@renderer/ui/icons'
import { Select } from '@renderer/ui/Select'
import './mcp-elicitation-card.css'

export interface McpElicitationRespondOutcome {
  ok: boolean
  code?: number
  message?: string
}

export interface McpElicitationCardProps {
  elicitation: McpElicitationWireEvent
  disabled?: boolean
  onRespond: (
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ) => Promise<McpElicitationRespondOutcome>
}

function formatRemaining(ms: number): string {
  if (ms <= 0) return '已超时'
  const totalSec = Math.ceil(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins > 0) return `剩余 ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  return `剩余 ${secs}s`
}

export function McpElicitationCard({
  elicitation,
  disabled = false,
  onRespond
}: McpElicitationCardProps): JSX.Element {
  const idPrefix = useId()
  const fields = useMemo(
    () => parseMcpElicitationSchema(elicitation.requestedSchema),
    [elicitation.requestedSchema]
  )
  const [draft, setDraft] = useState<McpElicitationDraftValues>(() => buildInitialElicitationValues(fields))
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submittingAction, setSubmittingAction] = useState<'accept' | 'decline' | 'cancel' | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    setDraft(buildInitialElicitationValues(fields))
    setFieldErrors({})
    setSubmitError(null)
    setSubmittingAction(null)
  }, [elicitation.requestId, fields])

  useEffect(() => {
    if (typeof elicitation.expiresAt !== 'number' || !Number.isFinite(elicitation.expiresAt)) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [elicitation.expiresAt])

  const remainingMs = typeof elicitation.expiresAt === 'number' && Number.isFinite(elicitation.expiresAt)
    ? elicitation.expiresAt - now
    : null
  const isExpired = remainingMs !== null && remainingMs <= 0
  const busy = disabled || submittingAction !== null

  const updateField = (name: string, value: string | boolean): void => {
    setDraft((prev) => ({ ...prev, [name]: value }))
    setFieldErrors((prev) => {
      if (!(name in prev)) return prev
      const next = { ...prev }
      delete next[name]
      return next
    })
    if (submitError) setSubmitError(null)
  }

  const submitAction = async (
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ): Promise<void> => {
    if (busy) return
    setSubmittingAction(action)
    setSubmitError(null)
    try {
      const outcome = await onRespond(elicitation.requestId, action, content)
      if (!outcome.ok) {
        const prefix = outcome.code === 40001 ? '参数校验未通过：' : ''
        setSubmitError(`${prefix}${outcome.message || '提交失败，请检查填写内容后重试'}`)
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmittingAction(null)
    }
  }

  const handleAcceptSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busy) return
    const result = validateAndConvertElicitationForm(fields, draft)
    if (!result.ok) {
      setFieldErrors(result.fieldErrors)
      setSubmitError(result.summary)
      return
    }
    setFieldErrors({})
    void submitAction('accept', result.content)
  }

  const serverLabel = elicitation.serverName?.trim() || elicitation.serverId

  return (
    <section
      className="mcp-elicit-card"
      role="region"
      aria-label={`MCP 表单请求：${serverLabel}`}
      data-request-id={elicitation.requestId}
    >
      <header className="mcp-elicit-card__header">
        <div className="mcp-elicit-card__source">
          <span className="mcp-elicit-card__badge">MCP</span>
          <strong className="mcp-elicit-card__server">{serverLabel}</strong>
        </div>
        {remainingMs !== null ? (
          <span
            className={'mcp-elicit-card__countdown' + (isExpired ? ' is-expired' : remainingMs <= 30_000 ? ' is-urgent' : '')}
            aria-live="off"
          >
            {formatRemaining(remainingMs)}
          </span>
        ) : null}
      </header>

      {elicitation.message ? (
        <p className="mcp-elicit-card__message">{elicitation.message}</p>
      ) : null}

      <form className="mcp-elicit-card__form" onSubmit={handleAcceptSubmit} noValidate>
        {fields.length > 0 ? (
          <div className="mcp-elicit-card__fields">
            {fields.map((field) => (
              <ElicitationFieldControl
                key={field.name}
                id={`${idPrefix}-${field.name}`}
                field={field}
                value={draft[field.name]}
                error={fieldErrors[field.name]}
                disabled={busy}
                onChange={(value) => updateField(field.name, value)}
              />
            ))}
          </div>
        ) : null}

        {submitError ? (
          <div className="mcp-elicit-card__error" role="alert">
            {submitError}
          </div>
        ) : null}

        <footer className="mcp-elicit-card__actions">
          <button
            type="submit"
            className="mcp-elicit-card__btn mcp-elicit-card__btn--primary"
            disabled={busy || isExpired}
          >
            {submittingAction === 'accept' ? '提交中…' : '确认提交'}
          </button>
          <button
            type="button"
            className="mcp-elicit-card__btn mcp-elicit-card__btn--danger"
            disabled={busy}
            onClick={() => void submitAction('decline')}
          >
            {submittingAction === 'decline' ? '处理中…' : '拒绝'}
          </button>
          <button
            type="button"
            className="mcp-elicit-card__btn mcp-elicit-card__btn--ghost"
            disabled={busy}
            onClick={() => void submitAction('cancel')}
          >
            {submittingAction === 'cancel' ? '处理中…' : '取消'}
          </button>
        </footer>
      </form>
    </section>
  )
}

function ElicitationFieldControl({
  id,
  field,
  value,
  error,
  disabled,
  onChange
}: {
  id: string
  field: McpElicitationField
  value: string | boolean | undefined
  error?: string
  disabled: boolean
  onChange: (value: string | boolean) => void
}): JSX.Element {
  const hasEnum = Boolean(field.enumOptions && field.enumOptions.length > 0)

  if (field.type === 'boolean' && !hasEnum) {
    const checked = Boolean(value)
    return (
      <div className={'mcp-elicit-field mcp-elicit-field--checkbox' + (error ? ' is-invalid' : '')}>
        <label className="mcp-elicit-field__check-label" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            className="mcp-elicit-field__checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span className="mcp-elicit-field__title">
            {field.title}
            {field.required ? <span className="mcp-elicit-field__req" aria-hidden="true">*</span> : null}
          </span>
        </label>
        {field.description ? <p className="mcp-elicit-field__desc">{field.description}</p> : null}
        {error ? <p className="mcp-elicit-field__error" role="alert">{error}</p> : null}
      </div>
    )
  }

  const textValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)

  return (
    <div className={'mcp-elicit-field' + (error ? ' is-invalid' : '')}>
      <label className="mcp-elicit-field__label" htmlFor={id}>
        <span className="mcp-elicit-field__title">
          {field.title}
          {field.required ? <span className="mcp-elicit-field__req" aria-hidden="true">*</span> : null}
        </span>
      </label>
      {field.description ? <p className="mcp-elicit-field__desc">{field.description}</p> : null}

      {hasEnum && field.enumOptions ? (
        <Select
          id={id}
          className={'mcp-elicit-field__select' + (!textValue ? ' is-placeholder' : '')}
          ariaLabel={field.title}
          ariaInvalid={Boolean(error)}
          disabled={disabled}
          value={textValue}
          triggerLabel={!textValue ? '请选择…' : undefined}
          width={260}
          options={[
            { value: '', label: '请选择…' },
            ...field.enumOptions.map((opt) => ({ value: String(opt.value), label: opt.label }))
          ]}
          onChange={onChange}
        />
      ) : field.type === 'number' || field.type === 'integer' ? (
        <input
          id={id}
          type="number"
          className="mcp-elicit-field__control"
          inputMode={field.type === 'integer' ? 'numeric' : 'decimal'}
          step={field.type === 'integer' ? '1' : 'any'}
          min={field.minimum}
          max={field.maximum}
          value={textValue}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          placeholder={field.type === 'integer' ? '请输入整数' : '请输入数字'}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <input
          id={id}
          type={field.format === 'email' ? 'email' : field.format === 'uri' ? 'url' : 'text'}
          className="mcp-elicit-field__control"
          value={textValue}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          placeholder={field.description || `请输入${field.title}`}
          onChange={(event) => onChange(event.target.value)}
        />
      )}

      {error ? <p className="mcp-elicit-field__error" role="alert">{error}</p> : null}
    </div>
  )
}

export function McpEventStatusStrip({
  state,
  onDismissNotice
}: {
  state: McpEventState
  onDismissNotice: () => void
}): JSX.Element | null {
  const progressList = Object.values(state.progressByKey)
  const latestProgress = progressList.length > 0
    ? progressList.reduce((acc, item) => (item.updatedAt >= acc.updatedAt ? item : acc))
    : null

  if (!latestProgress && !state.latestNotice) return null

  const percent = latestProgress && typeof latestProgress.progress === 'number' && typeof latestProgress.total === 'number' && latestProgress.total > 0
    ? Math.max(0, Math.min(100, Math.round((latestProgress.progress / latestProgress.total) * 100)))
    : null

  return (
    <div className="mcp-event-strip" role="status" aria-live="polite">
      {latestProgress ? (
        <div className="mcp-event-strip__item">
          <span className="mcp-elicit-card__badge">MCP</span>
          <span className="mcp-event-strip__text">
            <strong>{latestProgress.serverName || latestProgress.serverId}</strong>
            {latestProgress.message ? ` · ${latestProgress.message}` : ''}
            {percent !== null
              ? ` (${percent}%)`
              : typeof latestProgress.progress === 'number'
                ? ` (${latestProgress.progress})`
                : ''}
          </span>
        </div>
      ) : null}
      {state.latestNotice ? (
        <div className="mcp-event-strip__item">
          <span className="mcp-elicit-card__badge">MCP</span>
          <span className="mcp-event-strip__text">{state.latestNotice.message}</span>
          <button
            type="button"
            className="mcp-event-strip__dismiss"
            aria-label="关闭 MCP 通知"
            onClick={onDismissNotice}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
