import { EngineRequestError, requestOrThrow } from '@renderer/core/engine/client'
import { grantPluginSessionPermission, pluginPath, type PluginRecord } from '@renderer/core/engine/plugins'
import { grantedPluginPermissions } from '@renderer/core/engine/plugin-permissions'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { notifyResourceCatalogueChanged } from '@renderer/core/engine/resource-catalogue'
import { permissionBucketOf, permissionLabelOf } from '../plugins/plugin-permission-groups'

export type JitConsentDecision = 'session' | 'always' | 'deny'

export interface JitConsentRequest {
  id: string
  pluginId: string
  pluginName: string
  revision: number
  capability: string
  capabilityTitle: string
  capabilitySummary: string
  riskBucket: ReturnType<typeof permissionBucketOf>
  sessionId?: string | null
  reexecutesTool: boolean
}

interface PendingEntry {
  request: JitConsentRequest
  promise: Promise<JitConsentDecision>
  resolve: (decision: JitConsentDecision) => void
}

const listeners = new Set<() => void>()
const queue: PendingEntry[] = []
const inflightByKey = new Map<string, Promise<JitConsentDecision>>()
/** Per-session denial cooldown: prevents malicious plugins from spamming modals. */
const deniedCooldown = new Set<string>()

let currentSnapshot: JitConsentRequest | null = null

function notify(): void {
  currentSnapshot = queue[0]?.request ?? null
  for (const listener of listeners) listener()
}

subscribeEngineSource(() => {
  for (const entry of queue.splice(0)) entry.resolve('deny')
  inflightByKey.clear()
  deniedCooldown.clear()
  notify()
})

export function subscribeJitConsent(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getActiveJitConsent(): JitConsentRequest | null {
  return currentSnapshot
}

export function hasActiveJitConsent(): boolean {
  return queue.length > 0
}

export function resolveActiveJitConsent(requestId: string, decision: JitConsentDecision): void {
  const index = queue.findIndex(item => item.request.id === requestId)
  if (index < 0) return
  const [entry] = queue.splice(index, 1)
  entry.resolve(decision)
  notify()
}

export function clearJitConsentStateForTests(): void {
  for (const entry of queue.splice(0)) entry.resolve('deny')
  inflightByKey.clear()
  deniedCooldown.clear()
  notify()
}

function requestJitDecision(input: Omit<JitConsentRequest, 'id' | 'capabilityTitle' | 'capabilitySummary' | 'riskBucket'>): Promise<JitConsentDecision> {
  const cooldownKey = `${getEngineSource()}:${input.sessionId ?? 'global'}:${input.pluginId}:${input.capability}`
  if (deniedCooldown.has(cooldownKey)) {
    return Promise.resolve('deny')
  }
  const mergeKey = `${getEngineSource()}:${input.pluginId}:${input.revision}:${input.capability}`
  const existing = inflightByKey.get(mergeKey)
  if (existing) return existing

  const label = permissionLabelOf(input.capability)
  const request: JitConsentRequest = {
    id: crypto.randomUUID(),
    ...input,
    capabilityTitle: label.title,
    capabilitySummary: label.summary,
    riskBucket: permissionBucketOf(input.capability),
  }

  let resolveFn!: (decision: JitConsentDecision) => void
  const promise = new Promise<JitConsentDecision>(resolve => {
    resolveFn = resolve
  }).then(decision => {
    if (decision === 'deny') deniedCooldown.add(cooldownKey)
    return decision
  }).finally(() => {
    inflightByKey.delete(mergeKey)
  })

  inflightByKey.set(mergeKey, promise)
  queue.push({ request, promise, resolve: resolveFn })
  notify()
  return promise
}

async function persistAlwaysGrant(pluginId: string, revision: number, capability: string): Promise<void> {
  const { plugin } = await requestOrThrow<{ plugin: PluginRecord }>({ method: 'GET', path: pluginPath(pluginId) })
  const current = new Set(grantedPluginPermissions(plugin))
  current.add(capability)
  await requestOrThrow<{ plugin: PluginRecord }>({
    method: 'PUT',
    path: `${pluginPath(pluginId)}/permissions`,
    body: { grants: [...current], expectedRevision: plugin.revision === revision ? revision : plugin.revision },
  })
  notifyResourceCatalogueChanged({ kind: 'plugin', action: 'permissions', id: pluginId })
}

export interface JitConsentContext {
  pluginId: string
  pluginName: string
  revision: number
  sessionId?: string | null
  /** Disabled for dev sessions or undeclared capabilities. */
  disabled?: boolean
  /** True when retrying will re-run a Node tool rather than a single atomic capability call. */
  reexecutesTool?: boolean
}

function extractDeclaredPermissionError(error: unknown): { pluginId: string; revision: number; capability: string } | null {
  if (!(error instanceof EngineRequestError)) return null
  if (error.errorCode !== 'PLUGIN_PERMISSION') return null
  const details = error.details
  if (!details || details.declared !== true) return null
  const capability = typeof details.capability === 'string' ? details.capability : ''
  const pluginId = typeof details.pluginId === 'string' ? details.pluginId : ''
  const revision = typeof details.revision === 'number' ? details.revision : 0
  if (!capability || !pluginId || revision < 1) return null
  return { pluginId, revision, capability }
}

/**
 * Wrap a plugin capability or tool invocation with Just-In-Time (JIT) consent.
 * - Catches structured `PLUGIN_PERMISSION` (`declared: true`) errors.
 * - Deduplicates concurrent prompts for the same `(pluginId, revision, capability)`.
 * - Enforces per-session denial cooldown to prevent modal spam.
 * - Grants either session-only (in-memory) or persistent permission and retries once.
 */
export async function withPluginJitConsent<T>(action: () => Promise<T>, ctx: JitConsentContext): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (ctx.disabled) throw error
    const missing = extractDeclaredPermissionError(error)
    if (!missing || missing.pluginId !== ctx.pluginId) throw error

    const decision = await requestJitDecision({
      pluginId: ctx.pluginId,
      pluginName: ctx.pluginName,
      revision: missing.revision,
      capability: missing.capability,
      sessionId: ctx.sessionId,
      reexecutesTool: Boolean(ctx.reexecutesTool),
    })

    if (decision === 'deny') {
      const label = permissionLabelOf(missing.capability)
      throw new Error(`已拒绝「${ctx.pluginName}」使用「${label.title}」权限。如需开启，请前往「插件管理 → 权限」。`)
    }

    if (decision === 'session' && ctx.sessionId) {
      try {
        await grantPluginSessionPermission(ctx.pluginId, missing.revision, ctx.sessionId, missing.capability)
      } catch (grantError) {
        if (grantError instanceof EngineRequestError && (grantError.code === 404 || grantError.code === 405)) {
          await persistAlwaysGrant(ctx.pluginId, missing.revision, missing.capability)
        } else {
          throw grantError
        }
      }
    } else {
      await persistAlwaysGrant(ctx.pluginId, missing.revision, missing.capability)
    }

    // Retry at most once after user explicitly granted the missing capability.
    return action()
  }
}
