import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource } from '@renderer/core/engine/source'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { listKnowledgeBases, type KnowledgeBase } from '@renderer/core/engine/knowledge'
import { useToolkitCatalogue } from '@renderer/core/engine/toolkit-catalogue'
import { isMotionInteractive } from '@renderer/ui/motion'
import { isTopOverlay } from '@renderer/ui/overlay'
import { sessionWorkspaceQuery } from '@renderer/core/workspace/fs-client'
import { usePickerPointerSelection } from '@renderer/ui/usePickerPointerSelection'
import { Icon, ResourceIcon } from '@renderer/ui/icons'
import type { ExtensionSlashCommand } from '@renderer/features/extensions'
import { ToolkitIcon } from './toolkit-icons'
import { buildToolkitResourceItems, filterResourceItems, groupResourceItems, type ResourceItem, type ResourceKind } from './picker-boundary'
import './resource-picker.css'

export type { ResourceItem, ResourceKind }

const NO_TOOLKITS: readonly string[] = []
const NO_PLUGIN_COMMANDS: readonly ExtensionSlashCommand[] = []

interface Props {
  query: string
  open?: boolean
  projectPath?: string
  sessionId?: string
  /** Engine generation; forces a fresh query when local/remote source changes. */
  source?: number
  selectedKnowledgeBases?: readonly string[]
  selectedToolkits?: readonly string[]
  pluginCommands?: readonly ExtensionSlashCommand[]
  toolkitSessionId?: string
  toolkitAgentId?: string
  toolkitSelectionReady?: boolean
  includeToolkits?: boolean
  onSelect: (item: ResourceItem) => void
  onClose: () => void
}

interface SkillRow { id?: string; name: string; description?: string; enabled?: boolean }
interface McpRow { id: string; name?: string; description?: string; enabled?: boolean; scope?: string }

/** Slash capability & knowledge palette. It is deliberately read-only: management remains in Settings. */
export function ResourcePicker({
  query,
  open = true,
  projectPath,
  sessionId,
  source,
  selectedKnowledgeBases,
  selectedToolkits = NO_TOOLKITS,
  pluginCommands = NO_PLUGIN_COMMANDS,
  toolkitSessionId,
  toolkitAgentId,
  toolkitSelectionReady = true,
  includeToolkits = true,
  onSelect,
  onClose
}: Props): JSX.Element {
  const [skillMcpItems, setSkillMcpItems] = useState<ResourceItem[]>([])
  const [kbItems, setKbItems] = useState<ResourceItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const pointerSelection = usePickerPointerSelection(open)
  const toolkits = useToolkitCatalogue(open && includeToolkits, toolkitSessionId ?? sessionId, toolkitAgentId, projectPath ?? null)
  useEffect(() => subscribeResourceCatalogueChanges(['skill', 'knowledge', 'mcp'], () => setReload(value => value + 1)), [source])

  useEffect(() => {
    let alive = true
    const sourceAtStart = source ?? getEngineSource()
    setLoading(true); setSkillMcpItems([]); setKbItems([]); setError(''); setActiveKey(null)
    void (async () => {
      try {
        const workspaceQuery = await sessionWorkspaceQuery(sessionId, projectPath)
        const results = await Promise.allSettled([
          requestOrThrow<{ list?: SkillRow[] }>({ method: 'GET', path: '/skills', query: { reload: 1, available: 1, ...workspaceQuery } }),
          requestOrThrow<McpRow[]>({ method: 'GET', path: '/mcp/servers', query: workspaceQuery }),
          listKnowledgeBases()
        ])
        if (!alive || sourceAtStart !== getEngineSource()) return
        const leading: ResourceItem[] = []
        const knowledge: ResourceItem[] = []
        const failures: string[] = []
        const skills = results[0].status === 'fulfilled' ? results[0].value : (failures.push('技能'), null)
        const mcp = results[1].status === 'fulfilled' ? results[1].value : (failures.push('MCP'), [])
        const bases = results[2].status === 'fulfilled' ? results[2].value : (failures.push('知识库'), [])
        for (const row of skills?.list ?? []) {
          if (row.enabled === false) continue
          leading.push({ kind: 'skill', id: row.id || row.name, label: row.name, description: row.description })
        }
        for (const row of mcp) {
          if (row.enabled === false) continue
          leading.push({ kind: 'mcp', id: row.id, label: row.name || row.id, description: row.description || `${row.id} MCP 服务器` })
        }
        for (const row of bases as KnowledgeBase[]) knowledge.push({ kind: 'kb', id: row.id, label: row.name, description: `${row.documentCount ?? 0} 篇文档` })
        setSkillMcpItems(leading); setKbItems(knowledge); setLoading(false)
        if (failures.length) setError(`资源加载失败：${failures.join('、')}`)
      } catch (error) {
        if (alive && sourceAtStart === getEngineSource()) {
          setLoading(false)
          setError(error instanceof Error ? error.message : '工作区资源加载失败')
        }
      }
    })()
    return () => { alive = false }
  }, [projectPath, sessionId, source, reload])

  const toolkitItems = useMemo(
    () => includeToolkits ? buildToolkitResourceItems(toolkits.items, toolkitSelectionReady) : [],
    [includeToolkits, toolkits.items, toolkitSelectionReady]
  )
  const pluginCommandItems = useMemo<ResourceItem[]>(
    () => pluginCommands.map(cmd => ({
      kind: 'plugin-command',
      id: cmd.id,
      label: cmd.title,
      description: cmd.description,
      available: !cmd.disabled,
    })),
    [pluginCommands]
  )
  // Keep item order aligned with RESOURCE_GROUPS so keyboard traversal matches visible groups.
  const items = useMemo(
    () => [...skillMcpItems, ...toolkitItems, ...pluginCommandItems, ...kbItems],
    [skillMcpItems, toolkitItems, pluginCommandItems, kbItems]
  )

  const filtered = useMemo(() => filterResourceItems(items, query), [items, query])
  const groups = useMemo(() => groupResourceItems(filtered), [filtered])
  const itemKey = (item: ResourceItem): string => `${item.kind}:${item.id}`
  const activeIndex = useMemo(() => {
    if (!filtered.length) return -1
    const index = activeKey ? filtered.findIndex(item => itemKey(item) === activeKey) : -1
    return index >= 0 ? index : 0
  }, [filtered, activeKey])
  const active = activeIndex >= 0 ? activeIndex : 0

  // Narrowing `/mcp foo` or switching category resets highlight to the first match.
  useEffect(() => setActiveKey(null), [query])
  useEffect(() => {
    setActiveKey(previous => previous && filtered.some(item => itemKey(item) === previous) ? previous : filtered[0] ? itemKey(filtered[0]) : null)
  }, [filtered])

  const choose = (item: ResourceItem): void => {
    if (item.available === false) return
    onSelect(item)
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!open || !isMotionInteractive(rootRef.current)) return
      const owner = rootRef.current?.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
      if (owner && (!isTopOverlay(owner) || event.key === 'Escape')) return
      if (event.isComposing) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
      if ((event.key === 'Enter' || event.key === 'Tab') && event.target instanceof HTMLButtonElement && event.target.classList.contains('resource-picker__retry')) return
      // Own the selection keys before the contenteditable handles Enter as send,
      // including the loading/empty state where there is nothing to select yet.
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Tab'].includes(event.key)) return
      pointerSelection.markKeyboard()
      event.preventDefault(); event.stopPropagation()
      if (filtered.length === 0) return
      if (event.key === 'ArrowDown') setActiveKey(itemKey(filtered[(active + 1) % filtered.length]))
      else if (event.key === 'ArrowUp') setActiveKey(itemKey(filtered[(active - 1 + filtered.length) % filtered.length]))
      else if (event.key === 'Home') setActiveKey(itemKey(filtered[0]))
      else if (event.key === 'End') setActiveKey(itemKey(filtered[filtered.length - 1]))
      else choose(filtered[active] ?? filtered[0])
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, active, filtered, onClose, onSelect, pointerSelection.markKeyboard])

  // Match the file palette / context menu behaviour: clicking elsewhere should
  // dismiss the transient picker. Without this, the list stayed pinned above the
  // composer after focus moved to a message, toolbar control, or another pane.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!isMotionInteractive(rootRef.current)) return
      // The shared layer dismisses on mousedown; closing here first would let
      // that same gesture fall through to its parent layer a moment later.
      if (rootRef.current?.closest('[data-overlay-id]')) return
      if (rootRef.current?.contains(event.target as Node)) return
      onClose()
    }
    const onViewportChange = (): void => { if (isMotionInteractive(rootRef.current)) onClose() }
    // CompletionPopover repositions on ancestor scrolling and dismisses only
    // when the composer is actually clipped out of view. Conversation follow-up
    // scrolling must not close a menu that is still visible beside the composer.
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('blur', onViewportChange)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('blur', onViewportChange)
    }
  }, [onClose])

  useEffect(() => {
    if (open && isMotionInteractive(rootRef.current)) rootRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, active, filtered])

  const combinedBusy = loading || (includeToolkits && toolkits.loading)
  const retryAll = (): void => {
    setReload(value => value + 1)
    if (includeToolkits) toolkits.retry()
  }
  const hasError = Boolean(error || (includeToolkits && toolkits.error))
  const errorText = [error, includeToolkits ? toolkits.error : ''].filter(Boolean).join('\n')

  return <div ref={rootRef} className="resource-picker" role="listbox" aria-label="添加能力与知识" aria-busy={combinedBusy}>
    <div className="resource-picker__list">
      {!combinedBusy && hasError ? <div className="resource-picker__hint is-error" role="alert">{errorText}<button type="button" className="resource-picker__retry" onClick={retryAll}>重试加载资源</button></div> : null}
      {combinedBusy && filtered.length === 0 ? <div className="resource-picker__hint" role="status">加载中…</div> : filtered.length === 0 ? <div className="resource-picker__hint">{hasError ? '目录暂不可用，重试后继续选择。' : '没有匹配的能力或知识，请先在设置中创建或安装。'}</div> : groups.map(group => (
        <div key={group.kind} role="group" aria-label={group.label} className="resource-picker__group">
          <div className="resource-picker__heading" aria-hidden="true">{group.label}</div>
          {group.items.map(({ item, index }) => {
            const isKb = item.kind === 'kb'
            const isToolkit = item.kind === 'toolkit'
            const isSelected = isKb
              ? Boolean(selectedKnowledgeBases?.includes(item.id))
              : isToolkit
                ? selectedToolkits.includes(item.id)
                : false
            const toggleable = (isKb && Boolean(selectedKnowledgeBases)) || isToolkit
            const disabled = item.available === false
            const description = item.description || (item.id !== item.label ? item.id : '')
            return <button key={itemKey(item)} type="button" role="option" aria-selected={index === active}
              aria-disabled={disabled || undefined}
              aria-checked={toggleable ? isSelected : undefined}
              aria-label={isSelected ? `${item.label}，当前会话已选，点击取消` : undefined}
              data-resource-kind={item.kind}
              data-toolkit-id={isToolkit ? item.id : undefined}
              data-toolkit-selected={isToolkit ? isSelected : undefined}
              data-checked={isSelected ? 'true' : undefined}
              title={`${item.label}\n${description || item.id}${isSelected ? '\n当前会话已选，点击取消' : ''}`}
              className={`resource-picker__item${index === active ? ' is-active' : ''}`}
              onPointerEnter={event => { if (pointerSelection.canActivate(event)) setActiveKey(itemKey(item)) }}
              onPointerMove={event => { if (pointerSelection.canActivate(event)) setActiveKey(itemKey(item)) }}
              onMouseDown={(event) => { event.preventDefault(); choose(item) }}>
              <span className="resource-picker__icon" aria-hidden="true">{item.kind === 'toolkit' ? <ToolkitIcon id={item.id} /> : item.kind === 'plugin-command' ? <Icon name="puzzle" size={14} /> : <ResourceIcon kind={item.kind} />}</span>
              <span className="resource-picker__copy"><strong>{item.label}</strong><small>{description}</small></span>
              {toggleable ? <span className="resource-picker__check" aria-hidden="true">{isSelected ? <Icon name="check" size={14} /> : null}</span> : null}
            </button>
          })}
        </div>
      ))}
    </div>
  </div>
}
