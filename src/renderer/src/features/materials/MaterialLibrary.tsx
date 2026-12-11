import { useMemo, useState, type JSX } from 'react'
import { MATERIAL_KINDS, type MaterialCard, type MaterialKind } from '@shared/project-material-contract'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { MaterialDetails, type MaterialAddProps } from './MaterialDetails'
import { MaterialEditor } from './MaterialEditor'
import { MaterialThumbnail } from './MaterialPreview'
import { matchesMaterial } from './MaterialOptions'
import { saveMaterialCard } from './material-store'
import { assertMaterialTarget, verifyMaterialTarget, type CanvasMaterialSeed, type MaterialCatalogue, type MaterialTarget } from './material-ui-scope'

const KIND_ENTRIES = Object.entries(MATERIAL_KINDS) as [MaterialKind, string][]

export type LibraryPage = { mode: 'manage' } | { mode: 'canvas'; seed: CanvasMaterialSeed } | { mode: 'pick'; card: MaterialCard }

export function MaterialLibrary({ target, catalogue, page, adding, onClose, ...add }: MaterialAddProps & {
  target: MaterialTarget; catalogue: MaterialCatalogue; page: LibraryPage; adding: boolean; onClose: () => void
}): JSX.Element {
  const [editor, setEditor] = useState<{ card?: MaterialCard; seed?: CanvasMaterialSeed } | null>(() => page.mode === 'canvas' ? { seed: page.seed } : null)
  const [search, setSearch] = useState(''), [kind, setKind] = useState<'' | MaterialKind>('')
  const [selected, setSelected] = useState<string | null>(page.mode === 'pick' ? page.card.id : null)
  const scope = catalogue.scope, choosing = page.mode === 'pick'
  const activeCards = useMemo(() => catalogue.cards.filter(item => !item.archived), [catalogue.cards])
  const kindCounts = useMemo(() => {
    const counts: Record<MaterialKind, number> = { character: 0, scene: 0, object: 0, product: 0, style: 0, other: 0 }
    for (const item of activeCards) counts[item.kind] = (counts[item.kind] ?? 0) + 1
    return counts
  }, [activeCards])
  const filtered = activeCards.filter(item => (!kind || item.kind === kind) && matchesMaterial(item, search))
  const card = choosing
    ? activeCards.find(item => item.id === page.card.id && item.version === page.card.version)
    : filtered.find(item => item.id === selected) ?? filtered[0]
  const saved = (next: MaterialCard): void => { catalogue.saved(next); setEditor(null); setSelected(next.id); setKind(''); setSearch('') }
  const activeCount = activeCards.length
  const isDefaultWorkspace = target.root === null
  const title = choosing ? '选择素材参考图' : '项目素材库'

  return <Dialog title={title} hideHeader width={choosing ? 560 : 860} className="material-library" open closeDisabled={adding} onClose={onClose}>
    <header className="material-header">
      <div className="material-header__top">
        <div className="material-header__title">
          <Icon name="library" size={15} />
          <strong>{title}</strong>
          {scope && (editor
            ? <span className="material-badge material-badge--accent">{editor.card?.version ? `编辑 v${editor.card.version}` : '新建素材'}</span>
            : <span className="material-badge">{activeCount} 张素材</span>)}
          <span className={`material-badge${isDefaultWorkspace ? ' material-badge--ok' : ''}`} title={target.root ?? '默认素材库（临时工作区共享）'}>
            <Icon name="folder-outline" size={12} />
            <bdi>{isDefaultWorkspace ? '默认素材库（临时工作区共享）' : target.root}</bdi>
          </span>
        </div>
        <div className="material-header__actions">
          <button type="button" className="material-icon-btn" aria-label="关闭" title="关闭" disabled={adding} onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>
    </header>
    <div className="material-body">
      {!scope ? <div className="material-empty-card material-empty-card--fill" role={catalogue.error ? 'alert' : 'status'}><span>{catalogue.error || '正在确认工作区并读取素材…'}</span>
        {catalogue.error && <button type="button" className="btn btn--sm" onClick={catalogue.retry}>重试读取素材库</button>}</div> : editor ?
        <MaterialEditor key={editor.card?.id ?? 'new'} target={target} scope={scope} cards={catalogue.cards} original={editor.card} seed={editor.seed} onSaved={saved} onCancel={() => page.mode === 'canvas' ? onClose() : setEditor(null)} /> :
        <div className={choosing ? 'material-pick' : 'material-layout'}>
          <div className="material-main">
            {card ? <MaterialDetails key={`${card.id}:${card.version}`} scope={scope} target={target} card={card} {...add}
              onEdit={choosing ? undefined : () => setEditor({ card })}
              onSwitchPrimary={choosing ? undefined : async imageId => {
                await verifyMaterialTarget(target, scope)
                const updated = await saveMaterialCard(scope, { ...card, defaultImageId: imageId })
                assertMaterialTarget(target)
                catalogue.saved(updated)
              }}
              onArchive={choosing ? undefined : async () => {
                await verifyMaterialTarget(target, scope)
                const updated = await saveMaterialCard(scope, { ...card, archived: !card.archived })
                assertMaterialTarget(target); catalogue.saved(updated); setSelected(null)
              }} /> : <div className="material-empty-card material-empty-card--fill"><Icon name="library" size={24} /><strong>{choosing ? '素材版本已变化或已归档' : kind ? `「${MATERIAL_KINDS[kind]}」分类暂无素材` : '没有匹配的素材'}</strong>
              <span>{choosing ? '请关闭后重新搜索并确认要使用的版本。' : '可按分类浏览或搜索名称，或新建一张角色、场景、道具、产品、风格素材卡。'}</span></div>}
          </div>
          {!choosing && <aside className="material-list" aria-label="项目素材列表">
            <div className="material-section-title">
              <span>素材分类</span>
              <button type="button" className="btn btn--sm btn--primary" onClick={() => setEditor({})}><Icon name="plus" size={13} />新建素材</button>
            </div>
            <div className="material-list__controls">
              <input className="material-input" type="search" aria-label="搜索素材" value={search} onChange={e => setSearch(e.target.value)} placeholder="查找素材名称" />
              <div className="material-kind-tabs" role="group" aria-label="素材类型分类器">
                <button
                  type="button"
                  className={`material-kind-tab${kind === '' ? ' is-active' : ''}`}
                  aria-pressed={kind === ''}
                  onClick={() => setKind('')}
                >
                  全部 <span>{activeCount}</span>
                </button>
                {KIND_ENTRIES.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={`material-kind-tab${kind === value ? ' is-active' : ''}`}
                    aria-pressed={kind === value}
                    data-material-kind={value}
                    onClick={() => setKind(value)}
                  >
                    {label} <span>{kindCounts[value]}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="material-list__items">{filtered.map(item => {
              const cover = item.images.find(image => image.id === item.defaultImageId) ?? item.images[0]
              const alternates = Math.max(0, item.images.length - 1)
              return <button type="button" key={item.id} className="material-list__card" aria-pressed={item.id === card?.id} data-material-id={item.id} onClick={() => setSelected(item.id)}>
                {cover && <MaterialThumbnail scope={scope} target={target} media={cover} />}
                <span className="material-list__meta">
                  <strong>{item.name}</strong>
                  <small>{MATERIAL_KINDS[item.kind]} · {alternates > 0 ? `主图 + ${alternates} 备用` : '主图'} · v{item.version}</small>
                </span>
              </button>
            })}</div>
          </aside>}
        </div>}
    </div>
  </Dialog>
}
