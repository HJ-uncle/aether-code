import { useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { mediaAspectPair } from '@shared/media-resolution'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import './media-preset-input.css'

export function mediaQualityPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  const notes: Record<string, string> = { low: '低画质', medium: '中等画质', high: '高清', hd: '高清', standard: '标准画质', auto: '自动' }
  return values.map(value => ({ value, label: value, note: notes[value] }))
}

export function mediaTextPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  const notes: Record<string, string> = { '480p': '标清', '720p': '高清', '1080p': '全高清', auto: '自动' }
  return values.map(value => ({ value, label: value, note: notes[value] }))
}

export function mediaAspectNote(value: string): string | undefined {
  const notes: Record<string, string> = {
    auto: '自动', '1:1': '方形', '2:3': '竖幅照片', '3:2': '照片', '3:4': '竖幅标准',
    '4:3': '标准', '9:16': '竖幅宽屏', '16:9': '宽屏', '21:9': '超宽屏', '9:21': '超竖屏',
    '5:4': '近方形横屏', '4:5': '近方形竖屏', '2:1': '宽幅横屏', '1:2': '长幅竖屏'
  }
  if (notes[value]) return notes[value]
  const pair = mediaAspectPair(value)
  if (!pair) return undefined
  const [width, height] = pair.map(Number)
  return width === height ? '方形' : width > height ? '横屏' : '竖屏'
}

export function mediaAspectPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  return values.map(value => ({ value, label: value, note: mediaAspectNote(value) }))
}

function MediaAspectPreview({ value }: { value: string }): JSX.Element | null {
  const pair = mediaAspectPair(value)
  if (!pair) return null
  const [width, height] = pair.map(Number)
  const scale = 24 / Math.max(width, height)
  return <span className="media-preset-input__aspect" aria-hidden="true"
    style={{ width: `${Math.max(2, width * scale)}px`, height: `${Math.max(2, height * scale)}px` }} />
}

interface MediaPresetInputProps {
  ariaLabel: string
  value: string
  placeholder: string
  disabled: boolean
  presets: readonly { value: string; label: string; note?: string }[]
  problem?: string
  problemId?: string
  maxLength?: number
  clearLabel?: string
  clearButton?: boolean
  placement?: 'up' | 'down'
  onChange: (value: string) => void
  onSubmit?: (event: KeyboardEvent<HTMLInputElement>) => void
}

export function MediaPresetInput({
  ariaLabel, value, placeholder, disabled, presets, problem, problemId, maxLength, clearLabel, clearButton = false, placement, onChange, onSubmit
}: MediaPresetInputProps): JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const hintId = useId()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const current = value.trim()
  const options = useMemo(() => {
    const unique = new Map(presets.map(preset => [preset.value, preset]))
    if (current && unique.size) unique.set('', { value: '', label: clearLabel ?? '清空' })
    return [...unique.values()]
  }, [presets, current, clearLabel])
  const hasOptions = options.length > 0
  const hasAspectPreview = useMemo(() => options.some(option => Boolean(mediaAspectPair(option.value))), [options])
  const expanded = open && !disabled && hasOptions
  const active = expanded ? options[activeIndex] : undefined
  const selectedIndex = options.findIndex(option => option.value === current)

  useLayoutEffect(() => {
    const panel = list.current
    const item = panel?.children[activeIndex]
    if (!expanded || !panel || !item) return
    const row = item.getBoundingClientRect()
    const top = panel.getBoundingClientRect().top + panel.clientTop
    const bottom = top + panel.clientHeight
    if (row.top < top) panel.scrollTop += row.top - top
    else if (row.bottom > bottom) panel.scrollTop += row.bottom - bottom
  }, [expanded, activeIndex])

  function showOptions(index = selectedIndex): void {
    setActiveIndex(index)
    setOpen(true)
  }

  function choose(next: string): void {
    onChange(next)
    setOpen(false)
    input.current?.focus({ preventScroll: true })
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || disabled) return
    if (hasOptions && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const last = options.length - 1
      const down = event.key === 'ArrowDown'
      const first = down ? 0 : last
      if (!expanded) showOptions(selectedIndex >= 0 ? selectedIndex : first)
      else setActiveIndex(index => index < 0 ? first : Math.max(0, Math.min(last, index + (down ? 1 : -1))))
    } else if (expanded && (event.key === 'Enter' || event.key === 'Escape')) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Enter' && active) choose(active.value)
      else setOpen(false)
    } else if (event.key === 'Tab') {
      setOpen(false)
    } else if (onSubmit) {
      onSubmit(event)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return (
    <div className="media-preset-field">
      <Popover
        className="media-preset-input"
        panelClassName="media-preset-input__panel"
        label={`${ariaLabel}预设`}
        placement={placement}
        width={260}
        flush
        fitHeight
        restoreFocus={false}
        disabled={disabled}
        open={expanded}
        onOpenChange={setOpen}
        trigger={() => (
          <div className="media-preset-input__control">
            <input
              ref={input}
              className={`field__input sg__input sg__input--wide${hasOptions ? ' media-preset-input__value' : ''}`}
              role={hasOptions ? 'combobox' : undefined}
              aria-label={ariaLabel}
              aria-autocomplete={hasOptions ? 'none' : undefined}
              aria-expanded={hasOptions ? expanded : undefined}
              aria-controls={expanded ? listId : undefined}
              aria-activedescendant={active ? `${listId}-${activeIndex}` : undefined}
              aria-invalid={Boolean(problem || problemId) || undefined}
              aria-describedby={problemId ?? (problem ? hintId : undefined)}
              data-input-unstyled={clearButton ? '' : undefined}
              value={value}
              placeholder={placeholder}
              disabled={disabled}
              maxLength={maxLength}
              autoComplete="off"
              spellCheck={false}
              onClick={event => {
                event.stopPropagation()
                if (hasOptions && !expanded) showOptions()
              }}
              onChange={event => {
                onChange(event.target.value)
                setOpen(false)
              }}
              onBlur={() => setOpen(false)}
              onKeyDown={onKeyDown}
            />
            {clearButton && current ? (
              <button
                type="button"
                className="media-preset-input__toggle media-preset-input__clear"
                aria-label={clearLabel ?? `清空${ariaLabel}`}
                title={clearLabel ?? `清空${ariaLabel}`}
                tabIndex={-1}
                disabled={disabled}
                onMouseDown={event => event.preventDefault()}
                onClick={event => {
                  event.stopPropagation()
                  onChange('')
                  setOpen(false)
                }}
              >
                <Icon name="close" size={12} />
              </button>
            ) : hasOptions && (
              <button
                type="button"
                className="media-preset-input__toggle"
                aria-label={`选择${ariaLabel}预设`}
                aria-haspopup="listbox"
                aria-expanded={expanded}
                aria-controls={expanded ? listId : undefined}
                tabIndex={-1}
                disabled={disabled}
                onMouseDown={event => event.preventDefault()}
                onClick={event => {
                  event.stopPropagation()
                  input.current?.focus({ preventScroll: true })
                  if (expanded) setOpen(false)
                  else showOptions()
                }}
              >
                <Icon name="chevron" size={16} />
              </button>
            )}
          </div>
        )}
      >
        <div ref={list} id={listId} className="select__panel" role="listbox" aria-label={`${ariaLabel}预设`} aria-hidden={!expanded || undefined}>
          {options.map((option, index) => (
            <button
              key={option.value}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              tabIndex={-1}
              className={`select__item${index === activeIndex ? ' is-highlight' : ''}`}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(option.value)}
            >
              <span className="select__item-head media-preset-input__option">
                {hasAspectPreview && <span className="media-preset-input__aspect-slot" aria-hidden="true">
                  {option.value !== '' ? <MediaAspectPreview value={option.value} /> : null}
                </span>}
                <span className="media-preset-input__option-value">{option.label}</span>
                {option.note && <span className="media-preset-input__option-note">{option.note}</span>}
                <span className="media-preset-input__check-slot">
                  {index === selectedIndex ? <Icon name="check" size={16} className="select__check" /> : null}
                </span>
              </span>
            </button>
          ))}
        </div>
      </Popover>
      {problem && <div id={hintId} className="field__hint media-preset-input__error">{problem}</div>}
    </div>
  )
}
