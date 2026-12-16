import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import { sessionProgressChanges } from './progress-state'
import { publishExtensionEvent } from '../extensions'

/** Emit agent file.changed plugin events strictly from in-memory tool write receipts without ledger polling. */
export function useExtensionFileChangeEvents(sessionId: string, tools: ToolActivity[], workspacePath?: string | null, active = true): void {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { ready } = useApp()
  const visible = useWorkbenchVisible()
  const enabled = ready && Boolean(sessionId) && visible && active
  const key = `${source}:${sessionId}`
  const streamed = useMemo(() => sessionProgressChanges(sessionId, tools, [], workspacePath), [sessionId, tools, workspacePath])
  // Text tokens and output chunks do not change the set of file receipts.
  const revision = useMemo(() => {
    let signature = ''
    for (const file of streamed) {
      for (const change of file.records) signature += `${change.id}\u001f${change.status}\u001e`
    }
    return signature
  }, [streamed])
  const receiptEvents = useRef({ key, startedAt: Date.now(), seen: new Map<string, string>() })
  useEffect(() => {
    if (receiptEvents.current.key !== key) receiptEvents.current = { key, startedAt: Date.now(), seen: new Map() }
    if (!enabled) return
    const observed = receiptEvents.current
    // Only actual tool change receipts enter this path. Directory reads and
    // ledger polling do not invent file changes; old replayed receipts stay quiet.
    for (const file of streamed) for (const change of file.records) {
      const previous = observed.seen.get(change.id)
      observed.seen.set(change.id, change.status)
      if (previous === change.status || previous === undefined && change.createdAt < observed.startedAt || previous !== undefined && change.status !== 'reverted') continue
      publishExtensionEvent('file.changed', { sessionId, workspacePath, engineReady: true, filePath: change.path }, { changeId: change.id, status: change.status, origin: 'agent' })
    }
    while (observed.seen.size > 2000) observed.seen.delete(observed.seen.keys().next().value!)
  }, [enabled, key, revision, sessionId, workspacePath, streamed])
}
