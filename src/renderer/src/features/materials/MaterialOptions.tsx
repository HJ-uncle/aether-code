import { useMemo, type JSX, type PointerEvent } from 'react'
import { MATERIAL_KINDS, materialNameKey, type MaterialCard } from '@shared/project-material-contract'
import { Icon } from '@renderer/ui/icons'
import './material-library.css'

export interface MaterialPickerProps {
  cards: readonly MaterialCard[]
  notice?: string
  onSelect: (card: MaterialCard) => void
}
export function matchesMaterial(card: MaterialCard, keyword: string): boolean {
  const key = materialNameKey(keyword)
  return [card.name, ...card.aliases].some(value => {
    const name = materialNameKey(value)
    return name.includes(key) || name.replace(/\s/g, '').includes(key.replace(/\s/g, ''))
  })
}
export function useMaterialOptions(materials: MaterialPickerProps | undefined, query: string) {
  return useMemo(() => materials?.cards.filter(card => !card.archived && matchesMaterial(card, query))
    .sort((a, b) => Number(![a.name, ...a.aliases].some(text => materialNameKey(text) === materialNameKey(query))) -
      Number(![b.name, ...b.aliases].some(text => materialNameKey(text) === materialNameKey(query))))
    .slice(0, query.trim() ? 24 : 4).map(card => ({ id: `material:${card.id}:${card.version}`, kind: 'material' as const, card })) ?? [], [materials?.cards, query])
}
export function MaterialOption({ card, active, id, onActivate, onSelect }: {
  card: MaterialCard; active: boolean; id?: string
  onActivate: (event: PointerEvent<HTMLButtonElement>) => void; onSelect: () => void
}): JSX.Element {
  const alternates = Math.max(0, card.images.length - 1)
  const description = `${MATERIAL_KINDS[card.kind]} · v${card.version} · ${alternates > 0 ? `主图 + ${alternates} 备用` : '主图'}`
  return <button type="button" role="option" tabIndex={-1} id={id} aria-selected={active} data-reference-kind="material" data-material-id={card.id}
    className={`mention-ref-picker__item${active ? ' is-active' : ''}`} title={[card.name, description, card.aliases.join('、'), card.description].filter(Boolean).join('\n')}
    onMouseDown={event => event.preventDefault()} onPointerEnter={onActivate} onPointerMove={onActivate} onClick={onSelect}>
    <span className="mention-ref-picker__icon" aria-hidden="true"><Icon name="library" size={16} /></span>
    <span className="mention-ref-picker__copy"><strong>{card.name}</strong><small>{description}</small></span>
  </button>
}
export function MaterialOptionGroup({ children, notice }: { children: JSX.Element[]; notice?: string }): JSX.Element {
  return <div role="group" aria-label="项目素材" className="mention-ref-picker__group">
    <div className="mention-ref-picker__heading" aria-hidden="true">项目素材</div>{children}
    {!children.length && <div className="mention-ref-picker__more" role="status">{notice || '没有匹配的素材。可在项目素材库中新建。'}</div>}
  </div>
}
