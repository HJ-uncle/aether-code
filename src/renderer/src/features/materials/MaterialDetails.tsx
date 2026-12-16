import { ErrorText } from '@renderer/ui/ErrorText'
import { useId, useState, type JSX } from 'react'
import { MATERIAL_KINDS, MATERIAL_MAX_NAME, type MaterialCard, type MaterialMedia } from '@shared/project-material-contract'
import { Dialog } from '@renderer/ui/Dialog'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Icon } from '@renderer/ui/icons'
import { MaterialImagePreview, MaterialSubjectGallery, MaterialVoice, OriginPrompt } from './MaterialPreview'
import type { MaterialScope } from './material-store'
import { materialError, type MaterialTarget } from './material-ui-scope'
import type { MaterialTags } from './material-tags-contract'

export interface MaterialAddProps {
  firstImageNumber: number
  addProblem: (images: readonly MaterialMedia[]) => string
  onAdd: (scope: MaterialScope, card: MaterialCard, imageIds: readonly string[]) => Promise<void>
}

export function MaterialDetails({ scope, target, card, tags, firstImageNumber, addProblem, onAdd, onEdit, onArchive, onSwitchPrimary, onCopy }: MaterialAddProps & {
  scope: MaterialScope
  target: MaterialTarget
  card: MaterialCard
  tags?: MaterialTags
  onEdit?: () => void
  onArchive?: () => Promise<void>
  onSwitchPrimary?: (imageId: string) => Promise<void>
  onCopy?: (name: string, aliases: readonly string[]) => Promise<void>
}): JSX.Element {
  const [localPrimaryId, setLocalPrimaryId] = useState(card.defaultImageId)
  const [preview, setPreview] = useState<MaterialMedia | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [copyDraft, setCopyDraft] = useState<{ name: string; keepAliases: boolean } | null>(null)
  const copyNameId = useId()
  const closeCopy = (): void => { setCopyDraft(null); setError('') }

  const activePrimaryId = onSwitchPrimary ? card.defaultImageId : localPrimaryId
  const primary = card.images.find(image => image.id === activePrimaryId) ?? card.images[0]
  const chosen = primary ? [primary] : []
  const issue = !chosen.length ? '该素材没有可用的主图。' : card.archived ? '已归档的素材不能加入本轮。' : addProblem(chosen)
  const mergedDescription = [card.description, card.details].filter(Boolean).join('\n')
  const alternateCount = Math.max(0, card.images.length - 1)

  const action = async (operation: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true); setError('')
    try { await operation() } catch (e) { setError(materialError(e)) } finally { setBusy(false) }
  }

  const handleSwitchPrimary = (imageId: string): void => {
    if (card.archived || imageId === activePrimaryId) return
    if (onSwitchPrimary) void action(() => onSwitchPrimary(imageId))
    else { setLocalPrimaryId(imageId); setError('') }
  }

  return <article className="material-detail" data-material-id={card.id} data-material-version={card.version}>
    <div className="material-scroll">
      <section className="material-card">
        <header className="material-card__head">
          <div className="material-card__identity">
            <div className="material-card__pills">
              <span className={`material-kind-pill material-kind-pill--${card.kind}`}>{MATERIAL_KINDS[card.kind]}</span>
              <span className="material-badge">v{card.version}</span>
              {card.archived && <span className="material-badge material-badge--warn">已归档</span>}
            </div>
            <h3>{card.name}</h3>
            {card.aliases.length > 0 && <p className="material-card__sub">历史别名：{card.aliases.join('、')}</p>}
            {scope.library === 'shared' && <div className="material-tags" role="group" aria-label="素材标签">
              {tags?.labels.length ? tags.labels.map(label => <span className="material-tag" key={label}>{label}</span>) : <span className="material-hint">未打标签</span>}
            </div>}
          </div>
          {!card.archived && (onEdit || onCopy) && <div className="material-row">
            {onEdit && <button type="button" className="btn btn--sm" disabled={busy} onClick={onEdit}><Icon name="file-edit-outline" size={13} />编辑素材</button>}
            {onCopy && <button type="button" className="btn btn--sm" disabled={busy} onClick={() => {
              setError(''); setCopyDraft({ name: card.name, keepAliases: true })
            }}>复制到共享库</button>}
          </div>}
        </header>

        <div className="material-section-title">
          <h4>参考主体</h4>
          <span className="material-badge">{alternateCount > 0 ? `1 主图 · ${alternateCount} 张备用图` : '1 张主图'}</span>
        </div>

        <MaterialSubjectGallery
          scope={scope}
          target={target}
          images={card.images}
          primaryId={activePrimaryId}
          disabled={busy || card.archived}
          onSelectPrimary={handleSwitchPrimary}
          onPreview={setPreview}
        />

        {alternateCount > 0 && !card.archived && (
          <p className="material-hint">
            {onSwitchPrimary
              ? '悬停或点击右侧备用图可一键设为主图（生成新版本，不影响已发送或排队中的历史图片）。'
              : '点击右侧备用图可切换本轮使用的主图。'}
          </p>
        )}

        {primary && <OriginPrompt media={primary} />}

        {mergedDescription && (
          <div className="material-desc-box">
            <span className="material-desc-box__label">描述</span>
            <p className="material-desc-box__text">{mergedDescription}</p>
          </div>
        )}
      </section>

      {(card.voice || card.voiceId) && <section className="material-card" aria-label="参考音频">
        <div className="material-section-title">
          <h4>参考音频</h4>
          <span className="material-badge">仅供本地试听</span>
        </div>
        {card.voice && <MaterialVoice scope={scope} target={target} media={card.voice} />}
        {card.voiceId && <p className="material-note">历史音色 ID：{card.voiceId}</p>}
        <small className="material-hint">仅本地保存与试听，暂不随对话或视频生成发送。</small>
      </section>}
    </div>

    <div className="material-pane-footer">
      {!card.archived && primary && <div className="material-banner" aria-live="polite">
        <div className="material-banner__stack">
          <strong>{card.name} · v{card.version}</strong>
          <span>预计图{firstImageNumber}（主图）：{primary.label || primary.name}</span>
        </div>
      </div>}
      {issue && <div className="material-banner material-banner--warn">{issue}</div>}
      {error && !copyDraft && <div className="material-error-bar" role="alert"><span className="material-error"><ErrorText message={error} /></span><DismissButton onDismiss={() => setError('')} /></div>}

      <div className="material-footer-actions">
        {onArchive ? <button type="button" className="btn btn--sm btn--danger-ghost" disabled={busy} onClick={() => setConfirmArchive(true)}><Icon name="archive" size={13} />归档素材</button> : <span />}
        {!card.archived && primary && <button type="button" className="btn btn--sm btn--primary" disabled={busy || Boolean(issue)} onClick={() => void action(() => onAdd(scope, card, [primary.id]))}>加入本轮</button>}
      </div>
    </div>

    {copyDraft && onCopy && <Dialog title="复制到共享库" width={440} open closeDisabled={busy} onClose={closeCopy}>
      <form className="material-field" onSubmit={event => {
        event.preventDefault()
        const { name, keepAliases } = copyDraft
        void action(() => onCopy(name, keepAliases ? card.aliases : []))
      }}>
        <p>复制后，其他工作区的会话也能选用这张卡。原卡片和已发送的图片不变。</p>
        <label htmlFor={copyNameId}>副本名称</label>
        <input id={copyNameId} className="material-input" autoFocus required value={copyDraft.name} disabled={busy}
          maxLength={MATERIAL_MAX_NAME * 2} onChange={event => { setCopyDraft({ ...copyDraft, name: event.target.value }); setError('') }} />
        {card.aliases.length > 0 && <label className="material-row">
          <input type="checkbox" checked={copyDraft.keepAliases} disabled={busy}
            onChange={event => { setCopyDraft({ ...copyDraft, keepAliases: event.target.checked }); setError('') }} />
          保留旧别名
        </label>}
        {error && <p className="material-error" role="alert"><ErrorText message={error} /></p>}
        <div className="material-footer-actions material-footer-actions--end">
          <button type="button" className="btn btn--sm" disabled={busy} onClick={closeCopy}>取消</button>
          <button type="submit" className="btn btn--sm btn--primary" disabled={busy || !copyDraft.name.trim()}>{busy ? '正在复制…' : '确认复制'}</button>
        </div>
      </form>
    </Dialog>}
    {confirmArchive && onArchive && <Dialog title="归档素材" open closeDisabled={busy} onClose={() => setConfirmArchive(false)}
      footer={<><button type="button" className="btn" disabled={busy} onClick={() => setConfirmArchive(false)}>取消</button><button type="button" className="btn btn--danger" disabled={busy} onClick={() => { setConfirmArchive(false); void action(onArchive) }}>确认归档</button></>}>
      <p>归档「{card.name}」后，{scope.library === 'shared' ? '其他会话也将无法再选用它。' : '将不能再编辑或选择它。'}已发送的参考图不受影响。</p></Dialog>}
    {preview && <Dialog title="查看素材主图" width={760} open onClose={() => setPreview(null)}><MaterialImagePreview scope={scope} target={target} media={preview} /><OriginPrompt media={preview} /></Dialog>}
  </article>
}
