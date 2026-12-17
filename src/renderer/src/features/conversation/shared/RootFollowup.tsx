import { useCallback, useRef, useState, type JSX, type ReactNode } from 'react'
import { sendSteer, type SendSteerResult } from '@renderer/core/engine/steer-queue'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { Select } from '@renderer/ui/Select'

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
  delivery: 'current' | 'next'
  setDelivery: (value: 'current' | 'next') => void
  immediate: boolean
  attachmentsSupported: true
} {
  const scope = JSON.stringify([input.source, input.sessionId, input.rootRunId])
  const [choice, setChoice] = useState<{ scope: string; value: 'current' | 'next' }>()
  const [busy, setBusy] = useState(false)
  const [errorState, setErrorState] = useState<{ scope: string; message: string }>()
  const busyRef = useRef(false)

  const delivery = choice?.scope === scope ? choice.value : 'current'
  const error = errorState?.scope === scope ? errorState.message : ''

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
    setDelivery: value => setChoice({ scope, value }),
    immediate: input.active && delivery === 'current',
    attachmentsSupported: true
  }
}

export function RootFollowupDelivery({ controller, disabled = false, queueOnly = false }: {
  controller: ReturnType<typeof useRootFollowup>; disabled?: boolean; queueOnly?: boolean
}): JSX.Element {
  return <Select className="input-composer__delivery" ariaLabel="发送方式" title="选择补充方式"
    triggerLabel={queueOnly || controller.delivery === 'next' ? '排到下一轮' : '立即补充'}
    placement="up" align="end" width={260} panelClassName="input-composer__delivery-menu"
    value={queueOnly ? 'next' : controller.delivery} disabled={disabled || queueOnly}
    onChange={value => controller.setDelivery(value === 'next' ? 'next' : 'current')}
    options={queueOnly ? [
      { value: 'next', label: '排到下一轮', description: '当前出图任务结束后发送，可单独选择模型' }
    ] : [
      { value: 'current', label: '立即补充', description: '补充当前任务，沿用当前模型和设置' },
      { value: 'next', label: '排到下一轮', description: '当前任务结束后发送，可单独选择模型' }
    ]} />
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
  const hint = controller.error || (active && controller.delivery === 'current'
    ? limitation || currentHint || 'Enter 补充当前任务 · Shift + Enter 换行'
    : '') || fallbackHint
  return <div className="input-composer__followup" aria-label="当前任务补充状态">
    <div className="input-composer__followup-row">
      {footerLeading}
      <p className={`input-composer__followup-hint${controller.error ? ' input-composer__followup-hint--error' : ''}`} role={controller.error ? 'alert' : 'status'}>
        {hint}
      </p>
      {footerAction ? <div className="input-composer__followup-actions">{footerAction}</div> : null}
    </div>
  </div>
}
