import { ErrorText } from '@renderer/ui/ErrorText'
import { useMemo, useState, type JSX } from 'react'
import { MATERIAL_KINDS, type MaterialCard, type MaterialKind } from '@shared/project-material-contract'
import { Dialog } from '@renderer/ui/Dialog'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Icon } from '@renderer/ui/icons'
import { MaterialDetails, type MaterialAddProps } from './MaterialDetails'
import { MaterialEditor } from './MaterialEditor'
import { MaterialThumbnail } from './MaterialPreview'
import { matchesMaterial } from './MaterialOptions'
import { copyMaterialToShared, saveMaterialCard, type MaterialLibraryKind, type MaterialScope } from './material-store'
import { assertMaterialTarget, verifyMaterialTarget, type CanvasMaterialSeed, type MaterialCatalogue, type MaterialTarget } from './material-ui-scope'
import { materialTagKey, type MaterialTagKey } from './material-tags-contract'
import { EMPTY_MATERIAL_TAGS } from './material-tags'

const KIND_ENTRIES = Object.entries(MATERIAL_KINDS) as [MaterialKind, string][]
const EMPTY_CARDS: readonly MaterialCard[] = []

export type LibraryPage = { mode: 'manage' } | { mode: 'canvas'; seed: CanvasMaterialSeed } | { mode: 'pick'; card: MaterialCard; library: MaterialLibraryKind }

export function MaterialLibrary({ target, catalogue, page, adding, onClose, ...add }: MaterialAddProps & {
  target: MaterialTarget; catalogue: MaterialCatalogue; page: LibraryPage; adding: boolean; onClose: () => void
}): JSX.Element {
  const [library, setLibrary] = useState<MaterialLibraryKind>(() => page.mode === 'pick' ? page.library : 'shared')
  const [editor, setEditor] = useState<{ library: MaterialLibraryKind; card?: MaterialCard; seed?: CanvasMaterialSeed } | null>(
    () => page.mode === 'canvas' ? { library: 'shared', seed: page.seed } : null
  )
  const [search, setSearch] = useState(''), [kind, setKind] = useState<'' | MaterialKind>('')
  const [tagFilter, setTagFilter] = useState<readonly MaterialTagKey[]>([]), [untagged, setUntagged] = useState(false)
  const [selected, setSelected] = useState<string | null>(page.mode === 'pick' ? page.card.id : null)
  const contents = catalogue.libraries?.[editor?.library ?? library]
  const sharedScope = catalogue.libraries?.shared.scope
  const scope = contents?.scope, choosing = page.mode === 'pick'
  const tagErrorNotice = useDismissedValue(catalogue.tagError, scope?.library ?? library)
  const activeCards = contents?.cards ?? EMPTY_CARDS
  const kindCounts = useMemo(() => {
    const counts: Record<MaterialKind, number> = { character: 0, scene: 0, object: 0, product: 0, style: 0, other: 0 }
    for (const item of activeCards) counts[item.kind] = (counts[item.kind] ?? 0) + 1
    return counts
  }, [activeCards])
  const filtered = activeCards.filter(item => {
    const keys = contents?.tags?.[item.id]?.keys
    return (!kind || item.kind === kind) && matchesMaterial(item, search) &&
      (untagged ? keys?.length === 0 : tagFilter.every(key => keys?.includes(key)))
  })
  const availableTags = useMemo(() => [...new Map(Object.values(contents?.tags ?? {})
    .flatMap(tags => tags?.labels.map(label => [materialTagKey(label), label] as const) ?? [])).values()], [contents?.tags])
  const card = choosing
    ? activeCards.find(item => item.id === page.card.id && item.version === page.card.version)
    : filtered.find(item => item.id === selected) ?? filtered[0]
  const switchLibrary = (next: MaterialLibraryKind): void => {
    setLibrary(next); setSelected(null); setKind(''); setSearch(''); setTagFilter([]); setUntagged(false)
  }
  const saved = (savedScope: MaterialScope, next: MaterialCard): void => {
    catalogue.saved(savedScope, next)
    if (savedScope.library === 'legacy' && sharedScope) catalogue.tagsSaved(sharedScope, next.id, EMPTY_MATERIAL_TAGS)
    switchLibrary(savedScope.library); setEditor(null); setSelected(next.id)
  }
  const activeCount = activeCards.length
  const legacyLabel = target.root === null ? '旧素材（临时工作区）' : '旧素材（当前工作区）'
  const title = choosing ? '选择素材参考图' : '共享素材库'

  return <Dialog title={title} hideHeader width={choosing ? 560 : 860} className="material-library" open closeDisabled={adding} onClose={onClose}>
    <header className="material-header">
      <div className="material-header__top">
        <div className="material-header__title">
          <Icon name="library" size={15} />
          <strong>{title}</strong>
          {scope && (editor
            ? <span className="material-badge material-badge--accent">{editor.card?.version ? `编辑 v${editor.card.version}` : '新建素材'}</span>
            : <span className="material-badge">{activeCount} 张素材</span>)}
          {scope && <span className={`material-badge${scope.library === 'shared' ? ' material-badge--ok' : ''}`} title={scope.library === 'legacy' ? target.root ?? legacyLabel : undefined}>
            {scope.library === 'shared' ? '跨工作区可用' : legacyLabel}
          </span>}
        </div>
        <div className="material-header__actions">
          <button type="button" className="material-icon-btn" aria-label="关闭" title="关闭" disabled={adding} onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>
      {scope && !editor && !choosing && <div className="material-kind-tabs" role="group" aria-label="素材库范围">
        <button type="button" className={`material-kind-tab${library === 'shared' ? ' is-active' : ''}`} aria-pressed={library === 'shared'} disabled={adding} onClick={() => switchLibrary('shared')}>共享素材</button>
        <button type="button" className={`material-kind-tab${library === 'legacy' ? ' is-active' : ''}`} aria-pressed={library === 'legacy'} disabled={adding} onClick={() => switchLibrary('legacy')}>{legacyLabel}</button>
      </div>}
    </header>
    <div className="material-body">
      {!scope ? <div className="material-empty-card material-empty-card--fill" role={catalogue.error ? 'alert' : 'status'}><span>{catalogue.error ? <ErrorText message={catalogue.error} /> : '正在确认工作区并读取素材…'}</span>
        {catalogue.error && <button type="button" className="btn btn--sm" onClick={catalogue.retry}>重试读取素材库</button>}</div> : editor ?
        <MaterialEditor key={`${scope.library}:${editor.card?.id ?? 'new'}`} target={target} scope={scope} cards={activeCards} original={editor.card} seed={editor.seed}
          initialTags={scope.library === 'shared' && editor.card ? contents?.tags?.[editor.card.id] : undefined}
          suggestions={availableTags}
          onSaved={(next, tags) => {
            catalogue.tagsSaved(scope, next.id, tags)
            saved(scope, next)
          }} onCancel={() => page.mode === 'canvas' ? onClose() : setEditor(null)} /> :
        <div className={choosing ? 'material-pick' : 'material-layout'}>
          <div className="material-main">
            {card ? <MaterialDetails key={`${scope.library}:${card.id}:${card.version}`} scope={scope} target={target} card={card} tags={contents?.tags?.[card.id]} {...add}
              onEdit={choosing || (scope.library === 'shared' && !contents?.tags) ? undefined : () => setEditor({ library: scope.library, card })}
              onCopy={!choosing && scope.library === 'legacy' && sharedScope ? async (name, aliases) => {
                await verifyMaterialTarget(target, scope)
                const copied = await copyMaterialToShared(scope, card.id, card.version, name, aliases)
                assertMaterialTarget(target)
                catalogue.tagsSaved(sharedScope, copied.id, EMPTY_MATERIAL_TAGS)
                saved(sharedScope, copied)
              } : undefined}
              onSwitchPrimary={choosing ? undefined : async imageId => {
                await verifyMaterialTarget(target, scope)
                const updated = await saveMaterialCard(scope, { ...card, defaultImageId: imageId })
                assertMaterialTarget(target)
                catalogue.saved(scope, updated)
              }}
              onArchive={choosing ? undefined : async () => {
                await verifyMaterialTarget(target, scope)
                const updated = await saveMaterialCard(scope, { ...card, archived: true })
                assertMaterialTarget(target); catalogue.saved(scope, updated); setSelected(null)
              }} /> : <div className="material-empty-card material-empty-card--fill"><Icon name="library" size={24} /><strong>{choosing ? '素材版本已变化或已归档' : kind || tagFilter.length || untagged || search ? '没有匹配的素材' : '还没有素材'}</strong>
              <span>{choosing ? '请关闭后重新搜索并确认要使用的版本。' : kind && !search && !tagFilter.length && !untagged ? `「${MATERIAL_KINDS[kind]}」分类暂无素材` : library === 'legacy' ? '这里保留当前工作区的旧素材。在卡片详情里可将需要复用的素材复制到共享库。' : '收藏的素材可在其他工作区的会话中选用。可按分类浏览、搜索名称，或新建素材。'}</span></div>}
          </div>
          {!choosing && <aside className="material-list" aria-label="素材列表">
            <div className="material-section-title">
              <span>素材分类</span>
              <button type="button" className="btn btn--sm btn--primary" onClick={() => setEditor({ library: 'shared' })}><Icon name="plus" size={13} />新建素材</button>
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
              {scope.library === 'shared' && tagErrorNotice.visible && <div className="material-error-bar" role="alert">
                <span className="material-error">{tagErrorNotice.value}</span>
                <div className="ui-inline-notice__actions">
                  <button type="button" className="btn btn--sm" onClick={catalogue.retry}>重试读取标签</button>
                  <DismissButton onDismiss={tagErrorNotice.dismiss} />
                </div>
              </div>}
              {scope.library === 'shared' && !catalogue.tagError && <div className="material-kind-tabs" role="group" aria-label="素材标签筛选">
                <button type="button" className={`material-kind-tab${untagged ? ' is-active' : ''}`} aria-pressed={untagged}
                  onClick={() => { setUntagged(!untagged); setTagFilter([]) }}>未打标签</button>
                {availableTags.map(label => {
                  const key = materialTagKey(label), selected = tagFilter.includes(key)
                  return <button key={key} type="button" className={`material-kind-tab${selected ? ' is-active' : ''}`} aria-pressed={selected}
                    onClick={() => { setTagFilter(selected ? tagFilter.filter(item => item !== key) : [...tagFilter, key]); setUntagged(false) }}>{label}</button>
                })}
                {(tagFilter.length > 0 || untagged) && <button type="button" className="btn btn--sm" onClick={() => { setTagFilter([]); setUntagged(false) }}>清除标签筛选</button>}
              </div>}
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
