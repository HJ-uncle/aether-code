import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Icon } from '@renderer/ui/icons'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { toast } from '@renderer/core/toast'
import { getPluginUiDocument } from '@renderer/core/engine/plugins'
import {
  PLUGIN_FENCE_DOCUMENT_PREFIX,
  PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX,
  type PluginDiffAnnotationContribution,
  type PluginMarkdownFenceContribution,
  type PluginToolRendererContribution,
} from '@shared/plugin-contributions'
import { observeViewportOnce, scheduleProgressiveWork } from '@renderer/features/conversation/shared/viewport-gate'
import {
  COMMON_FENCE_LANGUAGES,
  matchDiffFilePatterns,
  parseDiffAnnotationOutput,
  parseNativeFragment,
  resolveSlotSummaryTemplate,
  type DiffAnnotationItem,
  type NativeFragmentDocument,
} from './native-document'
import { NativeFragment } from './NativeFragment'
import { extensionRegistry } from './registry'
import { invokeExtensionTool } from './host'
import { executeExtensionCommand } from './interactions'
import type { ExtensionContext, ExtensionContribution } from './types'
import './extensions.css'

const MAX_FENCE_CODE_BYTES = 64 * 1024
const MAX_FENCE_CONCURRENT_TOOLS = 2
const FENCE_TOOL_TIMEOUT_MS = 3000
const FENCE_RESULT_CACHE_LIMIT = 64

const MAX_DIFF_HUNKS_BYTES = 128 * 1024
const DIFF_TOOL_TIMEOUT_MS = 2000
const DIFF_RESULT_CACHE_LIMIT = 32

function fastHash(text: string): string {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return `${text.length}:${h.toString(36)}`
}

function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return }
    const timer = window.setTimeout(() => reject(new Error('插件渲染超时')), ms)
    const onAbort = (): void => { window.clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { window.clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value) },
      error => { window.clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

// ---------- Slot 1: Markdown Fences ----------

interface FenceToolCacheEntry {
  fragment: NativeFragmentDocument
  summary?: string
}

const fenceToolCache = new Map<string, FenceToolCacheEntry>()
let activeFenceTools = 0
const fenceToolQueue: Array<() => void> = []

function acquireFenceSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  if (activeFenceTools < MAX_FENCE_CONCURRENT_TOOLS) {
    activeFenceTools++
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const start = (): void => {
      signal.removeEventListener('abort', cancel)
      activeFenceTools++
      resolve()
    }
    const cancel = (): void => {
      const idx = fenceToolQueue.indexOf(start)
      if (idx >= 0) fenceToolQueue.splice(idx, 1)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', cancel, { once: true })
    fenceToolQueue.push(start)
  })
}

function releaseFenceSlot(): void {
  activeFenceTools = Math.max(0, activeFenceTools - 1)
  const next = fenceToolQueue.shift()
  if (next) next()
}

function setFenceCache(key: string, entry: FenceToolCacheEntry): void {
  fenceToolCache.delete(key)
  fenceToolCache.set(key, entry)
  if (fenceToolCache.size > FENCE_RESULT_CACHE_LIMIT) {
    const oldest = fenceToolCache.keys().next().value
    if (oldest) fenceToolCache.delete(oldest)
  }
}

export function effectiveFenceDefaultView(
  fence: PluginMarkdownFenceContribution,
  normalizedLang: string,
): 'preview' | 'tab' {
  if (COMMON_FENCE_LANGUAGES.has(normalizedLang)) return 'tab'
  return fence.defaultView ?? 'preview'
}

export interface PluginFenceBlockProps {
  fences: readonly ExtensionContribution<PluginMarkdownFenceContribution>[]
  lang: string
  code: string
  streaming: boolean
  context: ExtensionContext
  renderSource: () => JSX.Element
}

/**
 * Lightweight plugin code-fence renderer mounted inside Markdown.tsx.
 * Common programming languages are forced to 'tab' view so plugins never hijack default code reading.
 */
export function PluginFenceBlock({
  fences,
  lang,
  code,
  streaming,
  context,
  renderSource,
}: PluginFenceBlockProps): JSX.Element {
  const normalizedLang = lang.trim().toLowerCase()
  const primary = fences[0]
  const candidates = useMemo(() => fences.slice(0, 2), [fences])
  const initialMode = primary ? effectiveFenceDefaultView(primary, normalizedLang) : 'tab'
  const [selectedId, setSelectedId] = useState<string>(initialMode === 'preview' && primary ? primary.id : '__source__')
  const [viewportReady, setViewportReady] = useState(false)
  const [templateDoc, setTemplateDoc] = useState<NativeFragmentDocument | null>(null)
  const [toolResult, setToolResult] = useState<FenceToolCacheEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)

  const activeFence = candidates.find(item => item.id === selectedId) ?? null
  const oversized = code.length > MAX_FENCE_CODE_BYTES

  // Observe viewport lazily just like CodeBlock syntax highlighting.
  useEffect(() => {
    if (!activeFence || streaming || oversized || viewportReady) return
    const element = hostRef.current
    if (!element || typeof IntersectionObserver === 'undefined') { setViewportReady(true); return }
    let cancelWork: (() => void) | null = null
    const stop = observeViewportOnce(element, '400px', () => {
      cancelWork = scheduleProgressiveWork(() => { cancelWork = null; setViewportReady(true) })
    })
    return () => { stop(); cancelWork?.() }
  }, [activeFence, streaming, oversized, viewportReady])

  // Load native-template (0 tool IPC) or run bounded tool renderer.
  useEffect(() => {
    if (!activeFence || streaming || oversized || !viewportReady) return
    let cancelled = false
    const controller = new AbortController()
    setFailed(false)

    if (activeFence.renderer === 'native-template') {
      setLoading(true)
      const docKey = `${PLUGIN_FENCE_DOCUMENT_PREFIX}${activeFence.localId}`
      void getPluginUiDocument(activeFence.identity.pluginId, activeFence.identity.revision, activeFence.identity.hash, docKey)
        .then(raw => {
          if (cancelled) return
          const doc = parseNativeFragment(raw)
          setTemplateDoc(doc)
        })
        .catch(() => { if (!cancelled) setFailed(true) })
        .finally(() => { if (!cancelled) setLoading(false) })
      return () => { cancelled = true; controller.abort() }
    }

    // Tool mode
    const cacheKey = `${activeFence.identity.pluginId}:${activeFence.identity.revision}:${normalizedLang}:${fastHash(code)}`
    const cached = fenceToolCache.get(cacheKey)
    if (cached) {
      setToolResult(cached)
      return
    }
    const registration = extensionRegistry.getRegistration(activeFence.identity.pluginId)
    if (!registration || !activeFence.tool) { setFailed(true); return }
    setLoading(true)
    void (async () => {
      let acquired = false
      try {
        await acquireFenceSlot(controller.signal)
        acquired = true
        const output = await withTimeout(
          invokeExtensionTool(registration, activeFence.tool!, { lang: normalizedLang, code }, context),
          FENCE_TOOL_TIMEOUT_MS,
          controller.signal,
        )
        if (cancelled) return
        const payload = output.result && typeof output.result === 'object' && !Array.isArray(output.result)
          ? output.result as Record<string, unknown>
          : null
        if (!payload || !payload.fragment) throw new Error('无效围栏片段')
        const fragment = parseNativeFragment(payload.fragment)
        const summary = typeof payload.summary === 'string' ? payload.summary.slice(0, 120) : undefined
        const entry: FenceToolCacheEntry = { fragment, summary }
        setFenceCache(cacheKey, entry)
        setToolResult(entry)
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        if (acquired) releaseFenceSlot()
        if (!cancelled) setLoading(false)
      }
    })()

    return () => { cancelled = true; controller.abort() }
  }, [activeFence, streaming, oversized, viewportReady, normalizedLang, code, context])

  const templateData = useMemo<Record<string, unknown> | null>(() => {
    if (!activeFence || activeFence.renderer !== 'native-template') return null
    const raw = code.slice(0, MAX_FENCE_CODE_BYTES)
    if ((activeFence.inputFormat ?? 'json') === 'json') {
      try {
        const parsed: unknown = JSON.parse(raw)
        return { $fence: { lang: normalizedLang, raw, data: parsed }, fence: { lang: normalizedLang, raw, data: parsed } }
      } catch {
        return null
      }
    }
    return { $fence: { lang: normalizedLang, raw }, fence: { lang: normalizedLang, raw } }
  }, [activeFence, code, normalizedLang])

  const canRenderFragment = Boolean(
    activeFence
    && !streaming
    && !oversized
    && !failed
    && (activeFence.renderer === 'native-template' ? Boolean(templateDoc && templateData) : Boolean(toolResult)),
  )

  return (
    <div ref={hostRef} className="plugin-fence-slot" data-plugin-fence={activeFence?.identity.pluginId ?? ''}>
      <div className="plugin-fence-slot__bar">
        <div className="plugin-fence-slot__tabs" role="tablist" aria-label="代码块视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={selectedId === '__source__'}
            className={`plugin-fence-slot__tab${selectedId === '__source__' ? ' is-active' : ''}`}
            onClick={() => setSelectedId('__source__')}
          >源码</button>
          {candidates.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selectedId === item.id}
              className={`plugin-fence-slot__tab${selectedId === item.id ? ' is-active' : ''}`}
              onClick={() => setSelectedId(item.id)}
            >{item.title}</button>
          ))}
        </div>
        {toolResult?.summary && selectedId !== '__source__' ? (
          <span className="plugin-fence-slot__summary">{toolResult.summary}</span>
        ) : null}
      </div>
      {selectedId === '__source__' || streaming || oversized || failed ? (
        renderSource()
      ) : loading ? (
        <div className="plugin-fence-slot__loading">正在渲染插件视图…</div>
      ) : canRenderFragment && activeFence ? (
        <NativeFragment
          document={activeFence.renderer === 'native-template' ? templateDoc! : toolResult!.fragment}
          data={activeFence.renderer === 'native-template' ? templateData! : {}}
          identity={activeFence.identity}
          allowedTools={activeFence.tools ?? []}
          context={context}
          maxHeight={activeFence.maxHeight ?? 320}
          fallback={renderSource()}
        />
      ) : (
        renderSource()
      )}
    </div>
  )
}

// ---------- Slot 2: Tool Result Card ----------

export interface ToolResultProjectionInput {
  rawResult?: string
  rawArgs?: string
  status: 'done' | 'error' | 'cancelled'
  durationMs?: number
  error?: string
}

export function buildToolResultProjection(input: ToolResultProjectionInput): Record<string, unknown> {
  let parsedResult: unknown = input.rawResult ?? null
  let artifacts: Array<{ path: string }> = []
  if (typeof input.rawResult === 'string' && input.rawResult.trim()) {
    try {
      const json: unknown = JSON.parse(input.rawResult)
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        const rec = json as Record<string, unknown>
        parsedResult = Object.hasOwn(rec, 'result') ? rec.result : rec
        if (Array.isArray(rec.artifacts)) {
          artifacts = rec.artifacts
            .filter((item): item is { path: string } => Boolean(item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string'))
            .map(item => ({ path: item.path }))
        }
      } else {
        parsedResult = { value: json }
      }
    } catch {
      parsedResult = { value: input.rawResult }
    }
  }
  let parsedArgs: Record<string, unknown> = {}
  if (typeof input.rawArgs === 'string' && input.rawArgs.trim()) {
    try {
      const json: unknown = JSON.parse(input.rawArgs)
      if (json && typeof json === 'object' && !Array.isArray(json)) parsedArgs = json as Record<string, unknown>
    } catch { /* ignore invalid args */ }
  }
  return {
    result: parsedResult,
    args: parsedArgs,
    artifacts,
    meta: {
      status: input.status,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.error ? { error: input.error } : {}),
    },
  }
}

export function resolvePluginToolSummary(
  renderer: ExtensionContribution<PluginToolRendererContribution> | undefined,
  input: ToolResultProjectionInput,
): string | undefined {
  if (!renderer?.summaryTemplate || input.status !== 'done') return undefined
  const projection = buildToolResultProjection(input)
  const text = resolveSlotSummaryTemplate(renderer.summaryTemplate, projection)
  return text || undefined
}

export function PluginToolResultCard({
  renderer,
  input,
  context,
  fallback,
}: {
  renderer: ExtensionContribution<PluginToolRendererContribution>
  input: ToolResultProjectionInput
  context: ExtensionContext
  fallback: ReactNode
}): JSX.Element {
  const [showRaw, setShowRaw] = useState(false)
  const [document, setDocument] = useState<NativeFragmentDocument | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setFailed(false)
    const docKey = `${PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX}${renderer.localId}`
    void getPluginUiDocument(renderer.identity.pluginId, renderer.identity.revision, renderer.identity.hash, docKey)
      .then(raw => {
        if (!cancelled) setDocument(parseNativeFragment(raw))
      })
      .catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [renderer.identity.pluginId, renderer.identity.revision, renderer.identity.hash, renderer.localId])

  const data = useMemo(() => buildToolResultProjection(input), [input.rawResult, input.rawArgs, input.status, input.durationMs, input.error])

  if (failed || input.status !== 'done') return <>{fallback}</>

  return (
    <div className="plugin-tool-card" data-plugin-tool-card={renderer.identity.pluginId}>
      <div className="plugin-tool-card__header">
        <span className="plugin-tool-card__title">{renderer.title}</span>
        <button
          type="button"
          className="plugin-tool-card__toggle"
          onClick={() => setShowRaw(prev => !prev)}
        >
          <Icon name={showRaw ? 'puzzle' : 'code'} size={12} />
          <span>{showRaw ? '插件卡片' : '查看原始 JSON'}</span>
        </button>
      </div>
      {showRaw || !document ? (
        fallback
      ) : (
        <NativeFragment
          document={document}
          data={data}
          identity={renderer.identity}
          allowedTools={renderer.tools ?? []}
          context={context}
          maxHeight={renderer.maxHeight ?? 320}
          fallback={fallback}
        />
      )}
    </div>
  )
}

// ---------- Slot 3: Diff Line Annotations ----------

export interface DiffAnnotationLine {
  kind: 'context' | 'add' | 'remove'
  oldNo?: number
  newNo?: number
  text: string
}

export interface DiffHunkSlice {
  oldStart: number
  newStart: number
  lines: DiffAnnotationLine[]
}

export function buildBoundedDiffHunks(lines: readonly DiffAnnotationLine[]): { hunks: DiffHunkSlice[]; truncated: boolean } {
  const hunks: DiffHunkSlice[] = []
  let current: DiffHunkSlice | null = null
  let bytes = 0
  let truncated = false
  for (const line of lines) {
    const lineBytes = line.text.length + 24
    if (bytes + lineBytes > MAX_DIFF_HUNKS_BYTES) {
      truncated = true
      break
    }
    if (!current) {
      current = { oldStart: line.oldNo ?? 1, newStart: line.newNo ?? 1, lines: [] }
      hunks.push(current)
    }
    current.lines.push(line)
    bytes += lineBytes
  }
  return { hunks, truncated }
}

/** Pure O(lines * rules) linear matcher; zero regexes, zero IPC. */
export function evaluateStaticDiffRules(
  contributions: readonly ExtensionContribution<PluginDiffAnnotationContribution>[],
  filePath: string,
  lines: readonly DiffAnnotationLine[],
): DiffAnnotationItem[] {
  const matching = contributions.filter(item => item.rules?.length && matchDiffFilePatterns(filePath, item.filePatterns))
  if (!matching.length) return []
  const result: DiffAnnotationItem[] = []
  for (const item of matching) {
    for (const line of lines) {
      if (line.kind === 'context') continue
      const side: 'modified' | 'original' = line.kind === 'remove' ? 'original' : 'modified'
      const lineNo = side === 'original' ? line.oldNo : line.newNo
      if (!lineNo) continue
      for (const rule of item.rules!) {
        const expectedKind = rule.lineKind ?? 'added'
        if (expectedKind === 'added' && line.kind !== 'add') continue
        if (expectedKind === 'removed' && line.kind !== 'remove') continue
        const haystack = rule.caseSensitive === false ? line.text.toLowerCase() : line.text
        const needle = rule.caseSensitive === false ? rule.contains.toLowerCase() : rule.contains
        if (!haystack.includes(needle)) continue
        result.push({
          side,
          line: lineNo,
          severity: rule.severity,
          badge: rule.badge,
          message: rule.message,
          command: rule.command,
          pluginId: item.identity.pluginId,
          contributionId: item.id,
        })
        if (result.length >= 200) return result
      }
    }
  }
  return result
}

const diffToolCache = new Map<string, { annotations: DiffAnnotationItem[]; truncated: boolean }>()

function setDiffToolCache(key: string, value: { annotations: DiffAnnotationItem[]; truncated: boolean }): void {
  diffToolCache.delete(key)
  diffToolCache.set(key, value)
  if (diffToolCache.size > DIFF_RESULT_CACHE_LIMIT) {
    const oldest = diffToolCache.keys().next().value
    if (oldest) diffToolCache.delete(oldest)
  }
}

export function useDiffAnnotationsController({
  contributions,
  filePath,
  language,
  source,
  lines,
  context,
}: {
  contributions: readonly ExtensionContribution<PluginDiffAnnotationContribution>[]
  filePath: string
  language?: string
  source: 'git' | 'file-change'
  lines: readonly DiffAnnotationLine[]
  context: ExtensionContext
}) {
  const matchingToolProviders = useMemo(
    () => contributions.filter(item => Boolean(item.tool) && matchDiffFilePatterns(filePath, item.filePatterns)),
    [contributions, filePath],
  )
  const staticAnnotations = useMemo(
    () => evaluateStaticDiffRules(contributions, filePath, lines),
    [contributions, filePath, lines],
  )
  const [dynamicAnnotations, setDynamicAnnotations] = useState<DiffAnnotationItem[]>([])
  const [running, setRunning] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const diffFingerprint = useMemo(() => fastHash(lines.map(l => `${l.kind}:${l.oldNo ?? ''}:${l.newNo ?? ''}:${l.text}`).join('\n')), [lines])

  // Cancel any in-flight tool run whenever file or diff changes or component unmounts.
  useEffect(() => {
    setDynamicAnnotations([])
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [filePath, diffFingerprint])

  const runToolProviders = useCallback(async (mode: 'manual' | 'on-open'): Promise<void> => {
    const targets = matchingToolProviders.filter(item =>
      mode === 'manual' ? true : item.trigger === 'on-open',
    )
    if (!targets.length) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    try {
      const { hunks, truncated } = buildBoundedDiffHunks(lines)
      const collected: DiffAnnotationItem[] = []
      await Promise.all(targets.map(async item => {
        const cacheKey = `${item.identity.pluginId}:${item.identity.revision}:${item.id}:${filePath}:${diffFingerprint}`
        const cached = diffToolCache.get(cacheKey)
        if (cached) { collected.push(...cached.annotations); return }
        const registration = extensionRegistry.getRegistration(item.identity.pluginId)
        if (!registration || !item.tool) return
        if (mode === 'on-open' && registration.application?.manifest.executionMode !== 'persistent') return
        try {
          const out = await withTimeout(
            invokeExtensionTool(
              registration,
              item.tool,
              { path: filePath, ...(language ? { language } : {}), source, hunks, ...(truncated ? { truncated: true } : {}) },
              context,
            ),
            DIFF_TOOL_TIMEOUT_MS,
            controller.signal,
          )
          if (controller.signal.aborted) return
          const commands = new Set((registration.contributes.commands ?? []).map(c => c.id))
          const parsed = parseDiffAnnotationOutput(out.result, item.identity.pluginId, item.id, commands)
          setDiffToolCache(cacheKey, parsed)
          collected.push(...parsed.annotations)
        } catch (error) {
          // on-open silently skips unauthorized/failed checks so Diff browsing is never interrupted.
          if (mode === 'manual' && !controller.signal.aborted) {
            toast.error(`插件「${item.title}」检查失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }))
      if (!controller.signal.aborted) setDynamicAnnotations(collected)
    } finally {
      if (!controller.signal.aborted) setRunning(false)
    }
  }, [matchingToolProviders, lines, filePath, language, source, diffFingerprint, context])

  // Debounced auto-trigger ONLY for persistent plugins explicitly declaring trigger: 'on-open'.
  useEffect(() => {
    const hasAuto = matchingToolProviders.some(item => item.trigger === 'on-open')
    if (!hasAuto || !lines.length) return
    const timer = window.setTimeout(() => { void runToolProviders('on-open') }, 500)
    return () => window.clearTimeout(timer)
  }, [matchingToolProviders, lines.length, runToolProviders])

  const allAnnotations = useMemo(
    () => [...staticAnnotations, ...dynamicAnnotations],
    [staticAnnotations, dynamicAnnotations],
  )

  const byLine = useMemo(() => {
    const map = new Map<string, DiffAnnotationItem[]>()
    for (const item of allAnnotations) {
      const key = `${item.side}:${item.line}`
      const bucket = map.get(key)
      if (bucket) bucket.push(item)
      else map.set(key, [item])
    }
    return map
  }, [allAnnotations])

  return {
    annotations: allAnnotations,
    byLine,
    hasToolProviders: matchingToolProviders.length > 0,
    running,
    runManualCheck: () => { void runToolProviders('manual') },
  }
}

const SEVERITY_RANK: Record<DiffAnnotationItem['severity'], number> = { error: 3, warning: 2, info: 1 }

/** Single-line compact pill for VirtualFileChangeDiff (preserves strict 22px ROW_HEIGHT). */
export function DiffLineAnnotationPill({
  items,
  context,
}: {
  items: readonly DiffAnnotationItem[]
  context: ExtensionContext
}): JSX.Element | null {
  const highest = useMemo(() => {
    let best = items[0]
    for (const item of items) if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[best.severity]) best = item
    return best
  }, [items])

  const triggerCommand = (item: DiffAnnotationItem): void => {
    if (!item.command) return
    const reg = extensionRegistry.getRegistration(item.pluginId)
    if (!reg) return
    void executeExtensionCommand(reg, item.command, context, item.args).catch(error => {
      toast.error(error instanceof Error ? error.message : String(error))
    })
  }

  const label = items.length === 1 ? highest.badge : `${highest.badge} +${items.length - 1}`
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: items.length > 0,
    label,
    preferredSide: 'above',
    content: (
      <div className="diff-annotation-popover">
        {items.map((item, idx) => (
          <div key={`${item.pluginId}:${item.contributionId}:${idx}`} className={`diff-annotation-popover__item is-${item.severity}`}>
            <div className="diff-annotation-popover__head">
              <strong>{item.badge}</strong>
              <span>{item.pluginId}</span>
            </div>
            <p>{item.message}</p>
            {item.command ? (
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => triggerCommand(item)}>
                执行快捷修复
              </button>
            ) : null}
          </div>
        ))}
      </div>
    ),
  })

  if (!items.length) return null
  return (
    <>
      <span
        {...triggerProps}
        className={`diff-annotation-pill diff-annotation-pill--${highest.severity}`}
        data-diff-annotation-count={items.length}
      >
        {label}
      </span>
      {tooltip}
    </>
  )
}
