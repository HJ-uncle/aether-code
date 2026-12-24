import { useEffect, useRef, type JSX } from 'react'
import { FilesExcludeSettingsView } from './FilesExcludeSettingsView'
import { SearchExcludeSettingsView } from './SearchExcludeSettingsView'
import './settings-pages.css'

export type FilesSearchFocusTab = 'files' | 'search'

/**
 * 文件与搜索合并分区
 *
 * 上块为资源管理器文件排除（filesExclude），下块为全局搜索排除（searchExclude）。
 * 保留各自持久化键与作用域语义不变。
 */
export function FilesAndSearchSettingsView({
  focusTab,
  focusNonce = 0
}: {
  focusTab?: FilesSearchFocusTab
  focusNonce?: number
}): JSX.Element {
  const filesRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!focusTab) return
    const target = focusTab === 'search' ? searchRef.current : filesRef.current
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [focusTab, focusNonce])

  return (
    <div className="settings-combined-stack">
      <div ref={filesRef} data-settings-subtab="files">
        <FilesExcludeSettingsView />
      </div>
      <div ref={searchRef} data-settings-subtab="search">
        <SearchExcludeSettingsView />
      </div>
    </div>
  )
}
