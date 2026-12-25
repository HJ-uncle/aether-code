import { useEffect, useSyncExternalStore } from 'react'
import { isCustomAgent } from './agent-catalogue'
import { requestOrThrow } from './client'
import { agentReferenceCache, startReferenceCatalogues, type AgentCatalogueReference } from './reference-catalogues'
import { getEngineSource, subscribeEngineSource } from './source'
import { useCatalogue } from './use-catalogue'

type CatalogueEntry = AgentCatalogueReference & { builtIn?: boolean }

/** Mounted pickers share one source-scoped request. Never cache prompts, tool lists or credentials. */
export function useAgentCatalogue(enabled = true) {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  useEffect(startReferenceCatalogues, [])
  return useCatalogue(agentReferenceCache, String(source), enabled, async () => {
    const result = await requestOrThrow<CatalogueEntry[] | { list?: CatalogueEntry[] }>({
      method: 'GET', path: '/agents'
    })
    const rows = Array.isArray(result) ? result : result?.list
    if (!Array.isArray(rows)) throw new Error('无法读取 Agent 列表')
    return rows.filter(isCustomAgent).map(({ id, name, description }) => ({
      id, name, description: typeof description === 'string' ? description.trim() || undefined : undefined
    }))
  })
}
