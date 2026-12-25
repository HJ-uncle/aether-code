import { getEngineSource } from './source'

const AGENTS_CHANGED = 'aether:work-agents-changed'

// These are main Agent identities, not collaboration roles or tool profiles.
export const DEVELOPER_AGENT_ID = 'builtin:developer'
export const BUILTIN_MAIN_AGENTS = [
  { id: '', name: 'Aether Work', description: '创建、学习和探索' },
  { id: DEVELOPER_AGENT_ID, name: 'Aether Code', description: '构建、调试和发布' }
] as const

export function isCustomAgent(item: { id: string; name: string; builtIn?: boolean }): boolean {
  return typeof item?.id === 'string' && Boolean(item.id.trim()) && !item.builtIn && item.id !== DEVELOPER_AGENT_ID &&
    typeof item.name === 'string' && Boolean(item.name.trim())
}

export function canonicalAgentToolName(name: string): string {
  return name.replace(/^agent_do_(create|update|delete)$/, 'agent_$1')
}

/** Old execution aliases are not separate selectable capabilities. */
export function visibleAgentToolCatalogue<T extends { name: string }>(tools: readonly T[]): T[] {
  const seen = new Set<string>()
  return tools.filter(tool => {
    if (canonicalAgentToolName(tool.name) !== tool.name || seen.has(tool.name)) return false
    seen.add(tool.name)
    return true
  })
}

export function notifyAgentCatalogueChanged(source = getEngineSource()): void {
  if (source === getEngineSource()) window.dispatchEvent(new CustomEvent(AGENTS_CHANGED, { detail: { source } }))
}

export function subscribeAgentCatalogueChanges(listener: () => void): () => void {
  const receive = (event: Event): void => {
    if (event instanceof CustomEvent && event.detail?.source === getEngineSource()) listener()
  }
  window.addEventListener(AGENTS_CHANGED, receive)
  return () => window.removeEventListener(AGENTS_CHANGED, receive)
}

/** Only successful, structured management receipts invalidate the catalogue. */
export function hasAgentCatalogueChange(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const result = raw as Record<string, unknown>
  if (typeof result.name !== 'string' || !/^agent_(?:do_)?(?:create|update|delete)$/.test(result.name) ||
    result.success !== true || result.error) return false
  const metadata = result.metadata as Record<string, unknown> | undefined
  const change = metadata?.agentChange
  if (!change || typeof change !== 'object' || Array.isArray(change)) return false
  const value = change as Record<string, unknown>
  return ['create', 'update', 'delete'].includes(String(value.action)) && typeof value.id === 'string' && Boolean(value.id.trim())
}
