import { useEffect, useMemo, useRef, useState } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import type { MaterialCard } from '@shared/project-material-contract'
import { getEngineSource, getEngineStorageKey, isEngineReady } from '@renderer/core/engine/source'
import { getSessionState } from '../sessions/state'
import { isSessionScratchPath, sessionWorkspacePathKey, validSessionWorkspacePath } from '../workspace/workspace-history'
import { assertMaterialScope, forMaterialLibrary, listMaterialCards, openMaterialScope, type MaterialLibraryKind, type MaterialScope } from './material-store'
import { readMaterialTagCatalogue } from './material-tags'
import type { MaterialTags } from './material-tags-contract'

export interface MaterialTarget { readonly source: number; readonly sessionId: string; readonly root: string | null }
export const NO_PROJECT = '请先进入活动会话后再打开共享素材库。'
export const materialError = (error: unknown): string => error instanceof Error ? error.message : '素材暂时不可用，请检查工作区与连接后重试。'

/** A home selection or a restored path is not a binding. The store verifies the engine's actual root before we show any cards. */
export function currentMaterialTarget(source: number, sessionId: string | null | undefined): MaterialTarget | null {
  if (!sessionId || source !== getEngineSource() || !isEngineReady()) return null
  const state = getSessionState(getEngineStorageKey())
  const task = state.activeTaskId === sessionId && state.tasks.find(item => item.id === sessionId)
  if (!task || task.archived) return null
  if (task.workspacePath === null) return { source, sessionId, root: null }
  if (!validSessionWorkspacePath(task.workspacePath)) return null
  return { source, sessionId, root: isSessionScratchPath(task.workspacePath) ? null : task.workspacePath }
}
export const sameMaterialTarget = (a: MaterialTarget | null, b: MaterialTarget | null): boolean => Boolean(a && b &&
  a.source === b.source && a.sessionId === b.sessionId &&
  (a.root === null || b.root === null ? a.root === b.root : sessionWorkspacePathKey(a.root) === sessionWorkspacePathKey(b.root)))
export function assertMaterialTarget(target: MaterialTarget): void {
  if (!sameMaterialTarget(target, currentMaterialTarget(target.source, target.sessionId))) throw new Error('工作区、会话或连接已变化。请在当前会话重新打开素材库。')
}
export async function verifyMaterialTarget(target: MaterialTarget, scope: MaterialScope): Promise<void> {
  assertMaterialTarget(target)
  if (target.source !== scope.source || target.sessionId !== scope.sessionId ||
    (target.root === null ? !scope.isDefault : scope.isDefault || sessionWorkspacePathKey(scope.root) !== sessionWorkspacePathKey(target.root)))
    throw new Error('请重新确认当前工作区。')
  await assertMaterialScope(scope)
  assertMaterialTarget(target)
}

export interface CanvasMaterialSeed {
  readonly target: MaterialTarget
  readonly result: Readonly<FinalResult>
  readonly item: Readonly<FinalResultItem>
  readonly prompt?: string
}
// The canvas and composer are siblings. No global DOM event, persisted payload or mutable file path can initiate an import.
const receivers = new Set<(seed: CanvasMaterialSeed) => boolean>()
export function receiveCanvasMaterial(receiver: (seed: CanvasMaterialSeed) => boolean): () => void {
  receivers.add(receiver)
  return () => { receivers.delete(receiver) }
}
export function requestCanvasMaterial(seed: CanvasMaterialSeed): boolean {
  for (const receive of receivers) if (receive(seed)) return true
  return false
}
const openReceivers = new Set<(target: MaterialTarget) => boolean>()
export function receiveOpenMaterialLibrary(receiver: (target: MaterialTarget) => boolean): () => void {
  openReceivers.add(receiver)
  return () => { openReceivers.delete(receiver) }
}
export function requestOpenMaterialLibrary(target: MaterialTarget): boolean {
  for (const receive of openReceivers) if (receive(target)) return true
  return false
}

type LibraryContents = { scope: MaterialScope; cards: readonly MaterialCard[]; tags?: Readonly<Record<string, MaterialTags | undefined>> }
type Libraries = Record<MaterialLibraryKind, LibraryContents>
type Catalogue = { target: MaterialTarget; attempt: number; libraries?: Libraries; error?: string; tagError?: string }
export interface MaterialChoice { readonly scope: MaterialScope; readonly card: MaterialCard }

/** Load metadata on an explicit library visit or @ trigger, not on every keystroke or composer render. */
export function useMaterialCatalogue(target: MaterialTarget | null, visible: boolean) {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<Catalogue | null>(null)
  const live = useRef(target)
  live.current = target
  useEffect(() => {
    setLoaded(null)
    if (!target || !visible) return
    let active = true
    void (async () => {
      assertMaterialTarget(target)
      const shared = await openMaterialScope(target.sessionId, target.root)
      if (!active || live.current !== target) return
      assertMaterialTarget(target)
      const legacy = forMaterialLibrary(shared, 'legacy')
      const [sharedCards, legacyCards] = await Promise.all([listMaterialCards(shared), listMaterialCards(legacy)])
      const sharedTags = await readMaterialTagCatalogue(shared, sharedCards).catch((error: unknown) => {
        if (active && live.current === target) setLoaded({ target, attempt, tagError: `标签读取失败，不影响素材选图。${materialError(error)}` })
        return undefined
      })
      assertMaterialTarget(target)
      if (active && live.current === target) setLoaded(prev => ({ target, attempt, tagError: prev?.tagError, libraries: {
        shared: { scope: shared, cards: sharedCards, tags: sharedTags }, legacy: { scope: legacy, cards: legacyCards }
      } }))
    })().catch(error => { if (active && live.current === target) setLoaded({ target, attempt, error: materialError(error) }) })
    return () => { active = false }
  }, [target, visible, attempt])
  const current = visible && target && loaded?.target === target && loaded.attempt === attempt ? loaded : null
  const libraries = current?.libraries
  const choices = useMemo<readonly MaterialChoice[]>(() => libraries
    ? [libraries.shared, libraries.legacy].flatMap(({ scope, cards }) => cards.map(card => ({ scope, card }))) : [], [libraries])
  return {
    libraries, choices, loading: Boolean(target && visible && !current), error: current?.error, tagError: current?.tagError,
    retry: () => setAttempt(n => n + 1),
    saved(scope: MaterialScope, card: MaterialCard) {
      setLoaded(prev => {
        const library = prev?.libraries?.[scope.library]
        if (!prev?.libraries || prev.target !== target || library?.scope !== scope) return prev
        const cards = [...(card.archived ? [] : [card]), ...library.cards.filter(item => item.id !== card.id)]
        return { ...prev, libraries: { ...prev.libraries, [scope.library]: { ...library, scope, cards } } }
      })
    },
    tagsSaved(scope: MaterialScope, cardId: string, tags: MaterialTags) {
      setLoaded(prev => {
        const library = prev?.libraries?.[scope.library]
        if (!prev?.libraries || prev.target !== target || library?.scope !== scope || !library.tags) return prev
        return { ...prev, libraries: { ...prev.libraries, [scope.library]: { ...library, tags: { ...library.tags, [cardId]: tags } } } }
      })
    }
  }
}
export type MaterialCatalogue = ReturnType<typeof useMaterialCatalogue>
