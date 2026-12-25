import { useCallback, useRef, useState, type JSX, type ReactNode } from 'react'
import { sendSteer, type SendSteerResult } from '@renderer/core/engine/steer-queue'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { Select } from '@renderer/ui/Select'

export type RootFollowupDeliveryMode = 'current' | 'next' | 'draft'

export function useRootFollowup(input: {
  sessionId: string | null
  rootRunId?: string
  source: number
  active: boolean
  ready: boolean
  toolProfile: 'code' | 'general'
}): {
  busy: boolean
  error: string
  clearError: () => void
  submit: (message: string, attachments?: readonly ChatAttachment[]) => Promise<SendSteerResult>
  delivery: RootFollowupDeliveryMode
  setDelivery: (value: RootFollowupDeliveryMode) => void
  immediate: boolean
  drafting: boolean
  attachmentsSupported: true
} {
  const scope = JSON.stringify([input.source, input.sessionId, input.rootRunId])
  const [choice, setChoice] = useState<{ scope: string; value: RootFollowupDeliveryMode }>()
  const [busy, setBusy] = useState(false)
  const [errorState, setErrorState] = useState<{ scope: string; message: string }>()
  const busyRef = useRef(false)

  const delivery: RootFollowupDeliveryMode = choice?.scope === scope ? choice.value : 'current'
  const drafting = input.active && delivery === 'draft'
  const error = errorState?.scope === scope ? errorState.message : ''

  const setDelivery = useCallback((value: RootFollowupDeliveryMode) => {
    setChoice({ scope, value })
  }, [scope])

  const clearError = useCallback(() => {
    setErrorState(undefined)
  }, [])

  const submit = useCallback(async (
    message: string,
    attachments?: readonly ChatAttachment[]
  ): Promise<SendSteerResult> => {
    if (!input.sessionId || !input.active || busyRef.current) {
      const result: SendSteerResult = { outcome: 'not_active', error: '当前任务已结束' }
      setErrorState({ scope, message: result.error })
      return result
    }
    busyRef.current = true
    setBusy(true)
    setErrorState(undefined)
    try {
      const result = await sendSteer({
        sessionId: input.sessionId,
        runId: input.rootRunId,
        message,
        attachments: attachments?.length ? [...attachments] : undefined,
        toolProfile: input.toolProfile
      })
      if (result.outcome !== 'queued') {
        setErrorState({ scope, message: result.error })
      }
      return result
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [input.active, input.rootRunId, input.sessionId, input.toolProfile, scope])

  return {
    busy,
    error,
    clearError,
    submit,
    delivery,
    setDelivery,
    immediate: input.active && delivery === 'current',
    drafting,
    attachmentsSupported: true
  }
}

export function RootFollowupDelivery({ controller, disabled = false, queueOnly = false }: {
  controller: ReturnType<typeof useRootFollowup>; disabled?: boolean; queueOnly?: boolean
}): JSX.Element {
  const value: RootFollowupDeliveryMode = controller.delivery === 'draft'
    ? 'draft'
    : queueOnly ? 'next' : controller.delivery
  const triggerLabel = value === 'draft'
    ? '暂存草稿'
    : queueOnly || value === 'next' ? '排到下一轮' : '立即补充'
  const options: Array<{ value: RootFollowupDeliveryMode; label: string; description: string }> = queueOnly ? [
    { value: 'next', label: '排到下一轮', description: '当前出图任务结束后发送，可单独选择模型' },
    { value: 'draft', label: '暂存草稿', description: '连续收进草稿列表，不会发送给 Agent' }
  ] : [
    { value: 'current', label: '立即补充', description: '补充当前任务，沿用当前模型和设置' },
    { value: 'next', label: '排到下一轮', description: '当前任务结束后发送，可单独选择模型' },
    { value: 'draft', label: '暂存草稿', description: '连续收进草稿列表，不会发送给 Agent' }
  ]
  return <Select className={`input-composer__delivery${value === 'draft' ? ' input-composer__delivery--draft' : ''}`} ariaLabel="发送方式" title="选择发送去向"
    triggerLabel={triggerLabel}
    placement="up" align="end" width={264} panelClassName="input-composer__delivery-menu"
    value={value} disabled={disabled}
    onChange={next => controller.setDelivery(next === 'draft' ? 'draft' : next === 'next' ? 'next' : 'current')}
    options={options} />
}

export function RootFollowupFeedback({ controller, active, limitation, currentHint = '', fallbackHint, footerLeading, footerAction }: {
  controller: ReturnType<typeof useRootFollowup>
  active: boolean
  limitation: string
  currentHint?: string
  fallbackHint: string
  footerLeading?: ReactNode
  footerAction?: ReactNode
}): JSX.Element {
  const isDraftMode = controller.delivery === 'draft'
  const hint = controller.error || (isDraftMode
    ? fallbackHint
    : active && controller.delivery === 'current'
      ? limitation || currentHint || 'Enter 补充当前任务 · Shift + Enter 换行'
      : '') || fallbackHint
  return <div className="input-composer__followup" aria-label="当前任务补充状态">
    <div className="input-composer__followup-row">
      {footerLeading}
      <p className={`input-composer__followup-hint${controller.error ? ' input-composer__followup-hint--error' : isDraftMode ? ' input-composer__followup-hint--draft' : ''}`} role={controller.error ? 'alert' : 'status'}>
        {hint}
      </p>
      {footerAction ? <div className="input-composer__followup-actions">{footerAction}</div> : null}
    </div>
  </div>
}
