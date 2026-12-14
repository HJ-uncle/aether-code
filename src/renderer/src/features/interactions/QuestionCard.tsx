import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { PendingInteraction } from '@renderer/core/engine/pending'
import { Icon } from '@renderer/ui/icons'
import { usePendingCardBodySpace } from './usePendingCardBodySpace'
import './question-card.css'

interface Props {
  pending: PendingInteraction
  values: string[][]
  freeText: string[]
  blocked: boolean
  submitting: boolean
  onSelect: (index: number, value: string, checked: boolean) => void
  onText: (index: number, value: string) => void
  onDecline?: () => void
  onCancel?: () => void
  onSkip?: () => void
  allowIncomplete?: boolean
  docked?: boolean
}

/** The request keeps its answers in WorkPending so navigating questions never submits or loses a draft. */
export function QuestionCard({
  pending,
  values,
  freeText,
  blocked,
  submitting,
  onSelect,
  onText,
  onDecline,
  onCancel,
  onSkip,
  allowIncomplete = false,
  docked = false
}: Props): JSX.Element {
  const [active, setActive] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const question = useRef<HTMLLegendElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const focusNext = useRef(false)
  usePendingCardBodySpace(body, active)
  const freeTextValue = freeText[active] ?? ''
  useLayoutEffect(() => {
    const element = input.current
    if (!element || !docked) return
    let previousWidth = 0
    const resize = (): void => {
      element.style.height = '0px'
      const style = getComputedStyle(element)
      const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      const minHeight = parseFloat(style.minHeight)
      const maxHeight = parseFloat(style.lineHeight) * 4 + padding + border
      // Let longer answers grow to four readable lines; keep the first line compact.
      element.style.height = `${Math.min(maxHeight, Math.max(minHeight, element.scrollHeight + border))}px`
    }
    resize()
    const observer = new ResizeObserver(([entry]) => {
      // Reflow wrapped answers when the panel width changes, without reacting to
      // the height updates made here.
      if (entry.contentRect.width === previousWidth) return
      previousWidth = entry.contentRect.width
      resize()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, docked, freeTextValue])
  useLayoutEffect(() => {
    if (!focusNext.current) return
    focusNext.current = false
    question.current?.focus({ preventScroll: true })
  }, [active])
  const id = useId()
  const group = pending.groups[active]
  const compactPills =
    docked
    && Boolean(group?.options.length)
    && group.options.length <= 6
    && group.options.every((option) => option.label.length <= 24 && (option.description?.length ?? 0) <= 36)
  const answered = pending.groups.map((_, index) =>
    Boolean(values[index]?.length || freeText[index]?.trim())
  )
  const count = answered.filter(Boolean).length
  const selectQuestion = (index: number): void => {
    if (index === active) return
    setActive(index)
    if (body.current) body.current.scrollTop = 0
  }
  return (
    <div className={`work-question${docked ? ' work-question--docked' : ''}`}>
      {!docked ? (
        <header className="work-question__header">
          <Icon name="chat-outline" size={16} />
          <h3>需要你的意见</h3>
        </header>
      ) : null}
      {pending.groups.length > 1 ? (
        <div className="work-question__navigation" role="group" aria-label="问题导航">
          <div className="work-permission__segments">
            {pending.groups.map((item, index) => (
              <button
                type="button"
                key={index}
                aria-label={item.tab || `问题 ${index + 1}`}
                aria-pressed={active === index}
                aria-controls={`${id}-question`}
                className={active === index ? 'is-selected' : ''}
                onClick={() => selectQuestion(index)}
              >
                {item.tab || `问题 ${index + 1}`}
                {answered[index] ? <Icon name="check" size={12} /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {group ? (
        <fieldset id={`${id}-question`} disabled={blocked} className="work-question__fieldset">
          <legend ref={question} tabIndex={-1}>
            {group.question}
          </legend>
          {group.options.length && (!docked || group.multiSelect) ? (
            <p className="work-question__hint">
              {docked
                ? '可多选'
                : `${group.multiSelect ? '可多选' : '请选择一项'}${group.allowInput ? ' · 可补充说明' : ''}`}
            </p>
          ) : null}
          <div className="work-question__body" ref={body}>
            {group.options.length ? (
              <div className={`work-question__options${compactPills ? ' work-question__options--pills' : ''}`}>
                {group.options.map((option) => (
                  <label
                    className={`work-question__option${values[active]?.includes(option.value) ? ' is-selected' : ''}`}
                    key={option.value}
                  >
                    <input
                      type={group.multiSelect ? 'checkbox' : 'radio'}
                      name={`${pending.toolCallId}-${active}`}
                      checked={values[active]?.includes(option.value) ?? false}
                      onChange={(event) => onSelect(active, option.value, event.target.checked)}
                    />
                    <span className="work-question__option-copy">
                      <strong>{option.label}</strong>
                      {option.description ? <small>{option.description}</small> : null}
                    </span>
                  </label>
                ))}
              </div>
            ) : null}
            {group.allowInput ? (
              <label className="work-question__input">
                {!docked ? (
                  <span>
                    {group.options.length ? '补充说明' : '你的回答'}
                    {group.options.length ? <small>可选</small> : null}
                  </span>
                ) : null}
                <textarea
                  ref={input}
                  className="ui-input"
                  rows={docked ? 1 : 2}
                  aria-label={`补充回答：${group.question}`}
                  placeholder={docked ? (group.options.length ? '补充说明（可选）…' : '输入你的回答…') : '输入你的想法…'}
                  value={freeTextValue}
                  onChange={(event) => onText(active, event.target.value)}
                />
              </label>
            ) : null}
          </div>
        </fieldset>
      ) : null}
      <footer className="work-question__footer">
        <span className="work-question__progress">
          {pending.groups.length > 1
            ? `已回答 ${count} / ${pending.groups.length}`
            : group?.multiSelect && values[active]?.length
              ? `已选 ${values[active].length} 项`
              : ''}
        </span>
        <div className="work-permission__decisions">
          {onCancel ? (
            <button className="btn" type="button" disabled={submitting} onClick={onCancel}>
              取消
            </button>
          ) : null}
          {onDecline ? (
            <button className="btn" type="button" disabled={blocked} onClick={onDecline}>
              拒绝回答
            </button>
          ) : null}
          {onSkip ? (
            <button className="btn" type="button" disabled={blocked} onClick={onSkip}>
              跳过
            </button>
          ) : null}
          {active > 0 ? (
            <button
              className="btn"
              type="button"
              onClick={() => {
                focusNext.current = true
                selectQuestion(active - 1)
              }}
            >
              上一题
            </button>
          ) : null}
          {active < pending.groups.length - 1 ? (
            <button
              className="btn work-question__next"
              type="button"
              onClick={() => {
                focusNext.current = true
                selectQuestion(active + 1)
              }}
            >
              下一题
            </button>
          ) : null}
          <button
            className="btn btn--primary"
            type="submit"
            disabled={blocked || (!allowIncomplete && count !== pending.groups.length)}
          >
            {submitting ? '正在提交…' : '提交回复'}
          </button>
        </div>
      </footer>
    </div>
  )
}
