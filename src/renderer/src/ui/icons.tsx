/**
 * 内联图标
 *
 * 刻意不引入图标库：P0 只需要几个图标，引入一个 1MB+ 的依赖不值得。
 * 后续若图标数量增长，替换为 vscode-icons / lucide 也只影响本文件。
 */
import { type JSX, type ReactNode } from 'react'
import type { BuiltinAgentIconName } from '@shared/builtin-agents'
import { OUTLINE_ICON_PATHS, OUTLINE_ICON_STROKE } from './outline-icons'

type OutlineOnlyIconName = 'canvas-board' | 'dashboard' | 'panels' | 'puzzle' | 'globe' | 'activity' | 'bell' | 'list-play' | 'library' | 'users' | 'refresh' | 'folder-plus' | 'folder-open-outline' | 'file-check' | 'book-open' | 'extensions' | 'plug' | 'archive' | 'redo' | 'send-outline' | 'sun' | 'moon' | 'chat-plus' | 'code'
/**
 * Kept as a compatibility boundary for callers that already wrap an app surface.
 * The legacy filled template family is no longer selectable: all non-brand UI glyphs
 * use the Aether monochrome outline family below.
 */
export function IconProvider({ children }: { variant: 'default' | 'outline'; children: ReactNode }): JSX.Element {
  return <>{children}</>
}

export type IconName =
  | BuiltinAgentIconName
  | OutlineOnlyIconName
  | 'chat'
  | 'chat-outline'
  | 'vscode'
  | 'open-in-new'
  | 'palette'
  | 'graph'
  | 'settings'
  | 'output'
  | 'play'
  | 'stop'
  | 'pin-outline'
  | 'restart'
  | 'undo'
  | 'send'
  | 'close'
  | 'trash'
  | 'plus'
  | 'model'
  | 'usage-meter'
  | 'sticky-note'
  | 'sticky-note-plus'
  | 'explorer'
  | 'shield'
  | 'lock-open'
  | 'git'
  | 'terminal'
  | 'search'
  | 'chevron'
  | 'chevrons-up-down'
  | 'copy'
  | 'chevron-up'
  | 'chevron-down'
  | 'chevron-right'
  | 'chevron-left'
  | 'collapse-all'
  | 'sort'
  | 'check'
  | 'warning'
  | 'info'
  | 'circle'
  | 'circle-dot'
  | 'file'
  | 'paperclip'
  | 'image'
  | 'brain'
  | 'keyboard'
  | 'minimize'
  | 'maximize'
  | 'restore'
  | 'locate'
  | 'file-plus-outline'
  | 'file-remove-outline'
  | 'file-edit-outline'
  | 'file-question-outline'
  | 'source-merge'
  | 'source-pull'
  | 'source-branch'
  | 'sync'
  | 'rotate-clockwise'
  | 'download'
  | 'cloud-upload-outline'
  | 'cloud-download-outline'
  | 'dots-horizontal'
  | 'dots-vertical'
  | 'sparkles'
  | 'filter-remove'
  | 'magnify'
  | 'check-all'
  | 'check-bold'
  | 'content-copy'
  | 'account-outline'
  | 'clock-outline'
  | 'package-variant-closed'
  | 'package-up'
  | 'upload-outline'
  | 'eye-outline'
  | 'delete-outline'
  | 'checkbox-multiple-marked-outline'
  | 'folder-outline'
  | 'tag-outline'
  | 'minus'
  | 'chevron-double-down'
  | 'chevron-double-up'
  | 'layout-sidebar'
  | 'layout-panel'
  | 'layout-panel-left'
  | 'swap-horizontal'
  | 'pin'
  | 'pencil'
  | 'star'
  | 'star-outline'
  | 'fit-screen'
  | 'engine'
  | 'alert-circle'
  | 'hand'
  | 'cursor-select'
  | 'pause'
  | 'volume-high'
  | 'volume-off'
  | 'video'
  | 'music'
  | 'mic'
  | 'grip-vertical'

/** Shared with the contenteditable reference chips, which create their SVG in the DOM. */
export const CHAT_OUTLINE_PATH = 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z'
export type AgentReferenceIconName = BuiltinAgentIconName | 'account-outline'

/** Resource menus, inline labels and history use the same glyphs as the settings entry. */
export const RESOURCE_ICON_GLYPHS: Record<'skill' | 'mcp' | 'kb', {
  path: string; fill: 'none' | 'currentColor'; strokeWidth?: number
}> = {
  skill: { path: OUTLINE_ICON_PATHS['package-variant-closed'], fill: 'none', strokeWidth: OUTLINE_ICON_STROKE },
  mcp: { path: OUTLINE_ICON_PATHS.plug, fill: 'none', strokeWidth: OUTLINE_ICON_STROKE },
  kb: { path: OUTLINE_ICON_PATHS['book-open'], fill: 'none', strokeWidth: OUTLINE_ICON_STROKE }
}

export function ResourceIcon({ kind, size = 16, className }: { kind: keyof typeof RESOURCE_ICON_GLYPHS; size?: number; className?: string }): JSX.Element {
  const glyph = RESOURCE_ICON_GLYPHS[kind]
  return <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
    <path d={glyph.path} fill={glyph.fill} stroke={glyph.strokeWidth ? 'currentColor' : undefined}
      strokeWidth={glyph.strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

/** The picker, history and imperative composer share geometry, including custom agents. */
export const AGENT_ICON_GLYPHS: Readonly<Record<AgentReferenceIconName, {
  path: string
  fill: 'none' | 'currentColor'
  strokeWidth?: number
}>> = {
  'agent-research': {
    path: OUTLINE_ICON_PATHS['agent-research'],
    fill: 'none', strokeWidth: OUTLINE_ICON_STROKE
  },
  'agent-executor': {
    path: OUTLINE_ICON_PATHS['agent-executor'],
    fill: 'none', strokeWidth: OUTLINE_ICON_STROKE
  },
  'agent-general': {
    path: OUTLINE_ICON_PATHS['agent-general'],
    fill: 'none', strokeWidth: OUTLINE_ICON_STROKE
  },
  'account-outline': {
    path: OUTLINE_ICON_PATHS['account-outline'],
    fill: 'none', strokeWidth: OUTLINE_ICON_STROKE
  }
}

/** Brand exception: keep the VS Code mark; every other UI glyph uses the Aether outline family. */
const BRAND_PATHS = {
  vscode: <path fill="currentColor" d="M17 16.47V7.39l-6 4.54M2.22 9.19a.86.86 0 0 1-.02-1.15l1.2-1.11c.2-.18.69-.26 1.05 0l3.42 2.61 7.93-7.25c.32-.32.87-.45 1.5-.12l4 1.91c.36.21.7.54.7 1.15v13.5c0 .4-.29.83-.6 1l-4.4 2.1c-.32.13-.92.01-1.13-.2l-8.02-7.3-3.4 2.6c-.38.26-.85.19-1.05 0l-1.2-1.1c-.32-.33-.28-.87.05-1.2l3-2.7" />
} as const

export function Icon({
  name,
  size = 16,
  className
}: {
  name: IconName
  size?: number
  className?: string
}): JSX.Element {
  const brand = name === 'vscode'
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className}
      data-icon={name} data-icon-style={brand ? 'default' : 'outline'}>
      {brand ? BRAND_PATHS.vscode : <path d={OUTLINE_ICON_PATHS[name]} fill="none" stroke="currentColor" strokeWidth={OUTLINE_ICON_STROKE}
        strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  )
}
