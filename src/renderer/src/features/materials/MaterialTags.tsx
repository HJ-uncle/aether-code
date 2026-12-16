import { ErrorText } from '@renderer/ui/ErrorText'
import { useId, useState, type KeyboardEvent, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { MATERIAL_MAX_TAGS_PER_CARD, MATERIAL_TAG_MAX_LENGTH, materialTagKey, normalizeMaterialTags } from './material-tags-contract'

export function MaterialTagEditor({ labels, suggestions, disabled, onChange }: {
  labels: readonly string[]; suggestions: readonly string[]; disabled: boolean; onChange: (labels: readonly string[]) => void
}): JSX.Element {
  const id = useId(), [draft, setDraft] = useState(''), [error, setError] = useState('')
  const add = (label = draft): void => {
    try {
      if (!label.trim()) return
      onChange(normalizeMaterialTags([...labels, label]).labels)
      setDraft(''); setError('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : '标签无效。') }
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); add() }
    else if (event.key === 'Backspace' && !draft && labels.length) { event.preventDefault(); onChange(labels.slice(0, -1)) }
  }
  const keys = new Set(labels.map(materialTagKey))
  const suggested = [...new Map(suggestions.map(label => [materialTagKey(label), label] as const)).values()]
    .filter(label => !keys.has(materialTagKey(label)) && materialTagKey(label).includes(materialTagKey(draft)))
    .slice(0, 8)
  return <div className="material-field">
    <label htmlFor={id}>自定义标签 <span className="material-hint">（可选，最多 {MATERIAL_MAX_TAGS_PER_CARD} 个）</span></label>
    {!!labels.length && <div className="material-tags" role="group" aria-label="已选标签">
      {labels.map(label => <span className="material-tag" key={materialTagKey(label)}>{label}
        <button type="button" disabled={disabled} aria-label={`移除标签 ${label}`} onClick={() => onChange(labels.filter(item => item !== label))}><Icon name="close" size={11} /></button>
      </span>)}
    </div>}
    <div className="material-tag-input">
      <input id={id} className="material-input" value={draft} disabled={disabled} maxLength={MATERIAL_TAG_MAX_LENGTH * 2}
        placeholder="输入新标签，或选择已有标签" autoComplete="off" onChange={event => { setDraft(event.target.value); setError('') }} onKeyDown={keyDown} />
      <button type="button" className="btn btn--sm" disabled={disabled || !draft.trim()} onClick={() => add()}>添加标签</button>
    </div>
    {/* Electron 的 datalist 原生自动填充弹窗会在调整位置时崩溃；候选由界面自身呈现。 */}
    {!!suggested.length && <div className="material-tag-suggestions" role="group" aria-label="已有标签建议">
      {suggested.map(label => <button key={materialTagKey(label)} type="button" className="material-kind-tab"
        disabled={disabled} onClick={() => add(label)}>{label}</button>)}
    </div>}
    <span className="material-hint">按 Enter 添加，或点选已有标签；同一张卡可同时用多个标签查找。</span>
    {error && <span className="material-error" role="alert"><ErrorText message={error} /></span>}
  </div>
}
