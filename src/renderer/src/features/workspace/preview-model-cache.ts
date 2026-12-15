export const PREVIEW_MODEL_CACHE_MAX_ENTRIES = 12
export const PREVIEW_MODEL_CACHE_MAX_CHARS = 4 * 1024 * 1024
export const PREVIEW_MODEL_CACHE_MAX_SINGLE_CHARS = 512 * 1024
export const PREVIEW_DIFF_CACHE_MAX_ENTRIES = 32
export const PREVIEW_DIFF_CACHE_TTL_MS = 30_000

export type PreviewFileConflict = 'modified' | 'deleted' | null

export interface PreviewModelEntry<TModel, TViewState> {
  key: string
  path: string
  name: string
  model: TModel
  content: string
  savedContent: string
  language: string
  viewState: TViewState | null
  dirty: boolean
  diskContent: string | null
  conflict: PreviewFileConflict
  ephemeral: boolean
}

export function previewModelCacheKey(
  sessionId: string | null | undefined,
  workspacePath: string | null | undefined,
  path: string
): string {
  return `${sessionId ?? ''}\0${workspacePath ?? ''}\0${path}`
}

export function previewDiffCacheKey(
  sessionId: string,
  workspacePath: string,
  path: string,
  contentHash: string
): string {
  return `${sessionId}\0${workspacePath}\0${path}\0${contentHash}`
}

/** Bounded LRU pool for read-only preview models. Oversized files stay ephemeral
 * so a single large file never evicts the rest of the working set. */
export class PreviewModelCache<TModel, TViewState> {
  private readonly entries = new Map<string, PreviewModelEntry<TModel, TViewState>>()
  private ephemeralEntry: PreviewModelEntry<TModel, TViewState> | null = null
  private totalChars = 0

  constructor(
    private readonly disposeModel: (model: TModel) => void,
    private readonly limits = {
      maxEntries: PREVIEW_MODEL_CACHE_MAX_ENTRIES,
      maxTotalChars: PREVIEW_MODEL_CACHE_MAX_CHARS,
      maxSingleChars: PREVIEW_MODEL_CACHE_MAX_SINGLE_CHARS
    }
  ) {}

  get size(): number {
    return this.entries.size
  }

  get chars(): number {
    return this.totalChars
  }

  get(key: string): PreviewModelEntry<TModel, TViewState> | undefined {
    if (this.ephemeralEntry?.key === key) return this.ephemeralEntry
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  saveViewState(key: string, viewState: TViewState | null): void {
    const entry = this.entries.get(key)
    if (entry) entry.viewState = viewState
  }

  dirtyEntries(): PreviewModelEntry<TModel, TViewState>[] {
    const dirty: PreviewModelEntry<TModel, TViewState>[] = []
    for (const entry of this.entries.values()) {
      if (entry.dirty) dirty.push(entry)
    }
    if (this.ephemeralEntry?.dirty) dirty.push(this.ephemeralEntry)
    return dirty
  }

  hasDirty(): boolean {
    if (this.ephemeralEntry?.dirty) return true
    for (const entry of this.entries.values()) {
      if (entry.dirty) return true
    }
    return false
  }

  setDirty(key: string, dirty: boolean): void {
    const entry = this.entries.get(key) ?? (this.ephemeralEntry?.key === key ? this.ephemeralEntry : undefined)
    if (!entry) return
    entry.dirty = dirty
    if (!dirty) {
      entry.conflict = null
      entry.diskContent = null
    }
  }

  markSaved(key: string, savedContent: string): void {
    const entry = this.entries.get(key) ?? (this.ephemeralEntry?.key === key ? this.ephemeralEntry : undefined)
    if (!entry) return
    if (this.entries.has(key)) {
      this.totalChars += savedContent.length - entry.content.length
    }
    entry.content = savedContent
    entry.savedContent = savedContent
    entry.dirty = false
    entry.diskContent = null
    entry.conflict = null
  }

  markConflict(key: string, conflict: PreviewFileConflict, diskContent: string | null): void {
    const entry = this.entries.get(key) ?? (this.ephemeralEntry?.key === key ? this.ephemeralEntry : undefined)
    if (!entry) return
    entry.conflict = conflict
    entry.diskContent = diskContent
  }

  put(
    entry: Omit<PreviewModelEntry<TModel, TViewState>, 'ephemeral' | 'path' | 'name' | 'savedContent' | 'dirty' | 'diskContent' | 'conflict'> & {
      path?: string
      name?: string
      savedContent?: string
      dirty?: boolean
      diskContent?: string | null
      conflict?: PreviewFileConflict
    },
    activeKey: string
  ): PreviewModelEntry<TModel, TViewState> {
    const normalized = {
      ...entry,
      path: entry.path ?? entry.key,
      name: entry.name ?? entry.key,
      savedContent: entry.savedContent ?? entry.content,
      dirty: entry.dirty ?? false,
      diskContent: entry.diskContent ?? null,
      conflict: entry.conflict ?? null
    }
    const oversized = normalized.content.length > this.limits.maxSingleChars
    if (oversized) {
      const existing = this.entries.get(normalized.key)
      if (existing) {
        this.entries.delete(normalized.key)
        this.totalChars -= existing.content.length
        if (existing.model !== normalized.model) this.disposeModel(existing.model)
      }
      if (this.ephemeralEntry && this.ephemeralEntry.model !== normalized.model) {
        this.disposeModel(this.ephemeralEntry.model)
      }
      const next: PreviewModelEntry<TModel, TViewState> = { ...normalized, viewState: null, ephemeral: true }
      this.ephemeralEntry = next
      return next
    }

    const existing = this.entries.get(normalized.key)
    if (existing) {
      this.totalChars -= existing.content.length
      this.entries.delete(normalized.key)
      if (existing.model !== normalized.model) this.disposeModel(existing.model)
    }
    const next: PreviewModelEntry<TModel, TViewState> = { ...normalized, ephemeral: false }
    this.entries.set(normalized.key, next)
    this.totalChars += next.content.length
    this.evict(activeKey)
    return next
  }

  updateContent(key: string, content: string, language: string, activeKey: string): void {
    const entry = this.entries.get(key)
    if (!entry) {
      if (this.ephemeralEntry?.key === key) {
        this.ephemeralEntry.content = content
        this.ephemeralEntry.language = language
        this.ephemeralEntry.viewState = null
      }
      return
    }
    this.totalChars -= entry.content.length
    entry.content = content
    entry.language = language
    entry.viewState = null
    if (content.length > this.limits.maxSingleChars) {
      this.entries.delete(key)
      entry.ephemeral = true
      if (this.ephemeralEntry && this.ephemeralEntry.model !== entry.model) {
        this.disposeModel(this.ephemeralEntry.model)
      }
      this.ephemeralEntry = entry
      return
    }
    this.totalChars += content.length
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.evict(activeKey)
  }

  releaseEphemeral(activeKey: string): void {
    if (this.ephemeralEntry && this.ephemeralEntry.key !== activeKey) {
      this.disposeModel(this.ephemeralEntry.model)
      this.ephemeralEntry = null
    }
  }

  private evict(activeKey: string): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.limits.maxEntries && this.totalChars <= this.limits.maxTotalChars) break
      // Never silently discard unsaved user edits during LRU eviction.
      if (key === activeKey || entry.dirty) continue
      this.entries.delete(key)
      this.totalChars -= entry.content.length
      this.disposeModel(entry.model)
    }
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) this.disposeModel(entry.model)
    this.entries.clear()
    this.totalChars = 0
    if (this.ephemeralEntry) {
      this.disposeModel(this.ephemeralEntry.model)
      this.ephemeralEntry = null
    }
  }
}

export class PreviewDiffCache<TRange> {
  private readonly entries = new Map<string, { ranges: readonly TRange[]; cachedAt: number }>()

  constructor(
    private readonly maxEntries = PREVIEW_DIFF_CACHE_MAX_ENTRIES,
    private readonly ttlMs = PREVIEW_DIFF_CACHE_TTL_MS
  ) {}

  get(key: string, now = Date.now()): readonly TRange[] | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (now - entry.cachedAt > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.ranges
  }

  set(key: string, ranges: readonly TRange[], now = Date.now()): void {
    this.entries.delete(key)
    this.entries.set(key, { ranges, cachedAt: now })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
