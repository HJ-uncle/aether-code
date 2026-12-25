import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { OPEN_WITH_APP_IDS, type OpenWithApp, type OpenWithAppId } from '@shared/ipc'
import { getEngineSource, isEngineReady, isRemoteEngine, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import { sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { toast } from '@renderer/core/toast'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import { isMacPlatform } from '@renderer/core/platform/platform'
import type { SessionTask } from '../sessions/state'
import { getLastOpenWithApp, recordLastOpenWithApp, sortOpenWithApps } from './open-with-preference'

const supportedApplications = new Set<string>(OPEN_WITH_APP_IDS)

/** Resolve the task being acted on, including scratch workspaces; the active
 * workspace folder and a persisted task hint can both belong to a different root. */
export function useSessionOpenWithMenu(task: SessionTask): ContextMenuItem {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const remote = isRemoteEngine()
  const draft = task.status === 'draft'
  const scope = JSON.stringify([source, task.id, draft, task.workspacePath])
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const pending = useRef<string | null>(null)
  const opening = useRef(false)
  const [catalog, setCatalog] = useState<{ scope: string; apps?: OpenWithApp[]; error?: string }>()
  const [lastUsedApp, setLastUsedApp] = useState<OpenWithAppId | null>(() => getLastOpenWithApp())
  const current = catalog?.scope === scope ? catalog : undefined
  const disabledReason = remote ? '远端工作区无法使用本机应用打开'
    : draft && !task.workspacePath ? '请先选择工作目录'
    : !draft && !ready && !task.workspacePath ? '连接引擎后可打开当前工作区' : undefined

  const taskRef = useRef(task)
  taskRef.current = task
  const assertCurrent = useCallback((): void => {
    if (source !== getEngineSource() || scopeRef.current !== scope || isRemoteEngine())
      throw new Error('工作区连接已变化，请重新打开菜单。')
  }, [source, scope])
  const loadApps = useCallback((): void => {
    if (disabledReason || pending.current === scope) return
    pending.current = scope
    void window.aether.system.getOpenWithApps().then(apps => {
      if (scopeRef.current === scope) setCatalog({ scope, apps })
    }).catch((error: unknown) => {
      if (scopeRef.current === scope) setCatalog({ scope, error: error instanceof Error ? error.message : '无法检测应用，请重新打开菜单' })
    }).finally(() => { if (pending.current === scope) pending.current = null })
  }, [disabledReason, scope])
  // Native macOS menus cannot wait for a renderer submenu's onOpen callback.
  // Load only the installed-app labels; workspace authorization still happens
  // only after the user explicitly chooses an application.
  useEffect(() => { if (isMacPlatform()) loadApps() }, [loadApps])
  const openWith = useCallback((app: OpenWithAppId): void => {
    if (opening.current) return
    opening.current = true
    void (async () => {
      assertCurrent()
      const currentTask = taskRef.current
      const root = draft || (app === 'file-explorer' && !isEngineReady())
        ? currentTask.workspacePath : (await sessionWorkspaceContext(currentTask.id)).root
      assertCurrent()
      if (!root) throw new Error('请先为任务选择工作目录。')
      if (app !== 'file-explorer') await window.aether.fs.allowRoot(root)
      assertCurrent()
      await window.aether.system.openWith(root, app)
      recordLastOpenWithApp(app)
      setLastUsedApp(app)
    })().catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : '打开失败，请重试。')
    }).finally(() => { opening.current = false })
  }, [assertCurrent, draft])

  // A renderer hot update can briefly share an older desktop process. Only
  // project tools from this UI's contract belong in the menu, even then.
  return useMemo<ContextMenuItem>(() => {
    const apps = current?.apps?.filter(app => app.available && supportedApplications.has(app.id))
    const rawTools = draft || ready ? apps?.filter(app => app.id !== 'file-explorer') ?? [] : []
    const { apps: tools, lastUsedId } = sortOpenWithApps(rawTools, lastUsedApp)
    const directory = apps?.find(app => app.id === 'file-explorer')
    const children: ContextMenuItem[] = tools.map((app, index) => ({
      id: `open-with-${app.id}`,
      label: app.label,
      hint: app.id === lastUsedId ? '上次使用' : undefined,
      separatorBefore: index > 0 && app.id !== lastUsedId && tools[index - 1]?.category !== app.category && tools[index - 1]?.id !== lastUsedId,
      onSelect: () => openWith(app.id)
    }))
    if (directory) children.push({ id: 'open-with-file-explorer', label: '项目目录',
      hint: directory.id === lastUsedApp ? '上次使用' : undefined,
      separatorBefore: tools.length > 0, onSelect: () => openWith(directory.id) })

    return {
      id: 'open-with', label: '打开方式',
      disabled: Boolean(disabledReason), hint: disabledReason, onSelect: () => {}, onOpen: loadApps,
      children: children.length ? children : [{ id: 'open-with-loading', label: current?.error ? '无法检测应用' : '正在检测应用…',
        title: current?.error, disabled: true, onSelect: () => {} }]
    }
  }, [current, disabledReason, draft, ready, lastUsedApp, loadApps, openWith])
}
