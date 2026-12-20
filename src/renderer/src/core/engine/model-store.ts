/**
 * 模型列表共享状态
 *
 * 模型列表同时被「输入框旁的快捷选择器」和「模型管理页」使用。
 * 保存成功立即发布响应中的有效能力，再用新的列表请求同步服务端状态。
 */
import { useSyncExternalStore } from 'react'
import {
  createModel,
  deleteModel,
  listModels,
  updateModel,
  type CreateModelInput,
  type EngineModel,
  type SavedModelIdentity,
  type UpdateModelInput
} from './models'
import { gatewayModelKey } from './image-model-routing'
import type { ModelGatewayModelSelection } from './model-gateway-import'
import { assertEngineSource, getEngineSource, sessionStorageKey } from './source'

export interface ModelStoreState {
  models: EngineModel[]
  removedGatewayModels: EngineModel[]
  loading: boolean
  error: string | null
  /** 是否已成功拉取过至少一次 */
  loaded: boolean
}

const emptyState: ModelStoreState = { models: [], removedGatewayModels: [], loading: false, error: null, loaded: false }
const gatewayPrefix = 'gateway:'
const removedGatewayModelsKey = (): string => sessionStorageKey('aether:removed-gateway-models')
const modelOrderKey = (): string => sessionStorageKey('aether:model-order')
let state = emptyState
let catalog: EngineModel[] = []
let catalogSource: number | null = null
const listeners = new Set<() => void>()

function setState(patch: Partial<ModelStoreState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

function isGatewayModel(model: EngineModel): boolean {
  return model.provider.startsWith(gatewayPrefix)
}

function readRemovedGatewayIds(): Set<string> {
  const saved = window.localStorage.getItem(removedGatewayModelsKey())
  try {
    const ids: unknown = JSON.parse(saved ?? '[]')
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [])
  } catch { return new Set() }
}

function readModelOrder(): string[] {
  try {
    const saved = window.localStorage.getItem(modelOrderKey())
    const ids: unknown = JSON.parse(saved ?? '[]')
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch { return [] }
}

function applyModelOrder(models: readonly EngineModel[], order: readonly string[]): EngineModel[] {
  if (!order.length || models.length <= 1) return [...models]
  const rank = new Map<string, number>()
  order.forEach((id, index) => { if (!rank.has(id)) rank.set(id, index) })
  return models
    .map((model, index) => ({ model, index, pos: rank.get(model.id) }))
    .sort((a, b) => {
      if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos
      if (a.pos !== undefined) return -1
      if (b.pos !== undefined) return 1
      return a.index - b.index
    })
    .map(entry => entry.model)
}

function publishCatalog(patch: Partial<ModelStoreState> = {}, removed?: ReadonlySet<string>): void {
  if (!removed) {
    try { removed = readRemovedGatewayIds() }
    catch { removed = new Set(state.removedGatewayModels.map(model => model.id)) }
  }
  const visible: EngineModel[] = [], removedGatewayModels: EngineModel[] = []
  for (const model of catalog) {
    (isGatewayModel(model) && removed.has(model.id) ? removedGatewayModels : visible).push(model)
  }
  const models = applyModelOrder(visible, readModelOrder())
  setState({ ...patch, models, removedGatewayModels })
}

/** 按用户拖拽结果重排一组模型（通常是同一模型类型标签页内的模型），并持久化顺序。 */
export function reorderModels(groupOrderedIds: readonly string[]): void {
  if (groupOrderedIds.length <= 1) return
  const groupSet = new Set(groupOrderedIds)
  let cursor = 0
  const nextOrder = state.models.map(model => (groupSet.has(model.id) ? groupOrderedIds[cursor++] : model.id))
  try {
    window.localStorage.setItem(modelOrderKey(), JSON.stringify(nextOrder))
  } catch {
    // 忽略存储受限，仍更新当前会话视图顺序
  }
  setState({ models: applyModelOrder(state.models, nextOrder) })
}

function updateRemovedGatewayIds(remove: readonly string[], restore: ReadonlySet<string>): { removed: number; restored: number } {
  if (!remove.length && !restore.size) return { removed: 0, restored: 0 }
  const ids = readRemovedGatewayIds()
  let removed = 0, restored = 0
  for (const id of restore) if (ids.delete(id)) restored++
  for (const id of remove) {
    if (ids.has(id)) continue
    ids.add(id)
    removed++
  }
  if (removed || restored) {
    window.localStorage.setItem(removedGatewayModelsKey(), JSON.stringify([...ids]))
    if (catalogSource === getEngineSource()) publishCatalog({}, ids)
  }
  return { removed, restored }
}

export function removeGatewayModel(id: string, source: number): void {
  assertEngineSource(source)
  if (catalogSource !== source || !state.models.some(model => model.id === id && isGatewayModel(model))) {
    throw new Error('该网关模型已不在当前列表中。请刷新后重试。')
  }
  try { updateRemovedGatewayIds([id], new Set()) }
  catch { throw new Error('无法保存模型移除记录，列表未更改。请检查本客户端存储后重试。') }
}

export function applyGatewayImportSelection(
  source: number,
  selection: ModelGatewayModelSelection,
  overwriteIds: readonly string[],
  restoreKeys: ReadonlySet<string>,
  importedModels: readonly Pick<EngineModel, 'id' | 'provider' | 'modelId'>[] | undefined
): { removed: number; restored: number; overwriteSkipped: boolean; restoreSkipped: boolean } {
  assertEngineSource(source)
  const confirmed = new Map<string, string>()
  for (const model of Array.isArray(importedModels) ? importedModels : []) {
    if (typeof model?.id !== 'string' || !model.id || typeof model.provider !== 'string' ||
      !model.provider.startsWith(gatewayPrefix) || typeof model.modelId !== 'string') continue
    confirmed.set(gatewayModelKey(model.provider.slice(gatewayPrefix.length), model.modelId), model.id)
  }
  const chosen = Object.entries(selection).flatMap(([key, ids]) => ids.map(id => gatewayModelKey(key, id)))
  const retainedIds = new Set<string>(), restoreIds = new Set<string>()
  for (const key of chosen) {
    const id = confirmed.get(key)
    if (id === undefined) continue
    retainedIds.add(id)
    if (restoreKeys.has(key)) restoreIds.add(id)
  }
  const overwriteSkipped = overwriteIds.length > 0 && (catalogSource !== source || chosen.some(key => !confirmed.has(key)))
  const requested = new Set(overwriteIds)
  const remove = overwriteSkipped ? [] : state.models
    .filter(model => isGatewayModel(model) && requested.has(model.id) && !retainedIds.has(model.id))
    .map(model => model.id)
  const restoreSkipped = [...restoreKeys].some(key => !confirmed.has(key))
  return { ...updateRemovedGatewayIds(remove, restoreIds), overwriteSkipped, restoreSkipped }
}

export function getModelState(): ModelStoreState {
  return state
}

export function onModelStateChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let inflight: Promise<void> | null = null
let inflightSource: number | null = null
// Reads expire after every successful write; mutations expire only on a reset
// or engine change, so concurrent successful writes can all be reconciled.
let generation = 0
let resetGeneration = 0
let mutationSequence = 0
const appliedMutations = new Map<string, number>()

function invalidateReads(): void {
  generation++
  inflight = null
  inflightSource = null
}

interface MutationScope {
  source: number
  reset: number
  sequence: number
}

function mutationScope(): MutationScope {
  return { source: getEngineSource(), reset: resetGeneration, sequence: ++mutationSequence }
}

function assertMutationScope(scope: MutationScope): void {
  if (scope.source !== getEngineSource() || scope.reset !== resetGeneration) {
    throw new Error('引擎连接已变化，请在当前会话重试')
  }
}

/** 拉取模型列表。同一来源的并发读取合并，但保存前的读取不能复用。 */
export function refreshModels(force = false): Promise<void> {
  const source = getEngineSource()
  if (inflight && inflightSource === source && !force) return inflight
  if (inflight) invalidateReads()

  const epoch = generation
  const reset = resetGeneration
  const current = (): boolean => epoch === generation && reset === resetGeneration && source === getEngineSource()
  setState({ loading: true, error: null })
  const request = listModels()
    .then((models) => {
      if (!current()) return
      catalog = models
      catalogSource = source
      publishCatalog({ loading: false, loaded: true, error: null })
    })
    .catch((err: unknown) => {
      if (!current()) return
      setState({
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : String(err)
      })
    })
    .finally(() => {
      if (inflight !== request) return
      inflight = null
      inflightSource = null
    })

  inflight = request
  inflightSource = source
  return request
}

/** 引擎重启或首次就绪后，之前的列表和未完成写操作的响应都已失效。 */
export function resetModelStore(): void {
  resetGeneration++
  invalidateReads()
  appliedMutations.clear()
  catalog = []
  catalogSource = null
  setState(emptyState)
}

async function reconcileMutation(scope: MutationScope, id: string, model?: EngineModel): Promise<void> {
  assertMutationScope(scope)
  invalidateReads()
  // Responses from concurrent edits may arrive out of order. Never let an
  // older edit's optimistic echo undo a later edit; the fresh GET is authoritative.
  if (scope.sequence >= (appliedMutations.get(id) ?? 0)) {
    appliedMutations.set(id, scope.sequence)
    catalog = model
      ? catalog.some(item => item.id === id)
        ? catalog.map(item => item.id === id ? model : item)
        : [...catalog, model]
      : catalog.filter(item => item.id !== id)
    publishCatalog({ error: null })
  }
  await refreshModels()
  assertMutationScope(scope)
}

export async function saveModel(model: SavedModelIdentity, patch: UpdateModelInput): Promise<EngineModel> {
  const scope = mutationScope()
  const updated = await updateModel(model, patch)
  await reconcileMutation(scope, model.id, updated)
  return updated
}

export async function addModel(input: CreateModelInput): Promise<EngineModel> {
  const scope = mutationScope()
  const created = await createModel(input)
  await reconcileMutation(scope, created.id, created)
  return created
}

export async function removeModel(id: string): Promise<void> {
  const scope = mutationScope()
  await deleteModel(id)
  await reconcileMutation(scope, id)
}

/** 订阅模型列表状态（store 内部整体替换 state，引用稳定可作快照） */
export function useModels(): ModelStoreState & { refresh: () => Promise<void> } {
  const snapshot = useSyncExternalStore(onModelStateChanged, getModelState)
  return { ...snapshot, refresh: refreshModels }
}
