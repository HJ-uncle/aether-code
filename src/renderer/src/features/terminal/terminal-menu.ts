import { notifyCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import {
  clearSession,
  closeSession,
  pasteTerminalClipboard,
  reconnectSession,
  type TerminalStatus
} from './terminal-store'

export const TERMINAL_MENU_COMMANDS = {
  rename: 'aether.terminal.rename',
  clear: 'aether.terminal.clear',
  copy: 'aether.terminal.copy',
  paste: 'aether.terminal.paste',
  selectAll: 'aether.terminal.selectAll',
  addOutputToChat: 'aether.terminal.addOutputToChat',
  reconnect: 'aether.terminal.reconnect',
  restart: 'aether.terminal.restart',
  close: 'aether.terminal.close',
  closeOthers: 'aether.terminal.closeOthers',
  closeAll: 'aether.terminal.closeAll'
} as const
export type TerminalMenuCommand = typeof TERMINAL_MENU_COMMANDS[keyof typeof TERMINAL_MENU_COMMANDS]

export interface TerminalMenuTarget {
  id: string
  title: string
  selection: string
  output: string
  status: TerminalStatus
  canCreate: boolean
  creating: boolean
  attaching: boolean
  canAddToChat: boolean
  visibleCount: number
  sessions: { id: string; title: string }[]
}

export interface TerminalMenuActions {
  rename: () => void
  addOutputToChat: () => void | Promise<void>
  restart: () => void | Promise<void>
  closeAll: () => void
  copy: () => void | Promise<void>
  selectAll: () => void
  closeOthers: () => void
  select: (id: string) => void
}

/** The mounted TerminalView, not the globally selected store entry, owns the target. */
let target: TerminalMenuTarget | null = null
let actions: TerminalMenuActions | null = null

export function isTerminalMenuCommandEnabled(id: TerminalMenuCommand, value: TerminalMenuTarget | null): boolean {
  if (!value) return false
  // Every remaining command represents a concrete action on the published view.
  switch (id) {
    case TERMINAL_MENU_COMMANDS.copy: return Boolean(value.selection || value.output)
    case TERMINAL_MENU_COMMANDS.paste: return value.status === 'running'
    case TERMINAL_MENU_COMMANDS.addOutputToChat: return value.canAddToChat && !value.attaching && Boolean(value.selection.trim() || value.output.trim())
    case TERMINAL_MENU_COMMANDS.reconnect: return value.canCreate && value.status === 'disconnected'
    case TERMINAL_MENU_COMMANDS.restart: return value.canCreate && !value.creating && value.status !== 'reconnecting'
    case TERMINAL_MENU_COMMANDS.closeOthers: return value.visibleCount > 1
    default: return true
  }
}

export function setTerminalMenuTarget(value: TerminalMenuTarget | null, nextActions?: TerminalMenuActions): () => void {
  const registeredActions = value ? nextActions ?? null : null
  target = value
  actions = registeredActions
  notifyCommandsChanged()
  return () => {
    if (actions !== registeredActions) return
    target = null
    actions = null
    notifyCommandsChanged()
  }
}

export function getVisibleTerminalMenuSessions(): { id: string; title: string }[] {
  return target?.sessions ?? []
}

export function selectVisibleTerminalMenuSession(id: string): void {
  if (target?.sessions.some(session => session.id === id)) actions?.select(id)
}

function current(id: TerminalMenuCommand): TerminalMenuTarget | null {
  return isTerminalMenuCommandEnabled(id, target) ? target : null
}

function command(id: TerminalMenuCommand, title: string, run: (value: TerminalMenuTarget) => void | Promise<void>): CommandDefinition {
  return { id, title, category: '终端', enabled: () => isTerminalMenuCommandEnabled(id, target),
    run: async () => { const value = current(id); if (value) await run(value) } }
}

export function registerTerminalMenuCommands(): () => void {
  return registerCommands([    command(TERMINAL_MENU_COMMANDS.rename, '重命名当前终端…', () => actions?.rename()),
    command(TERMINAL_MENU_COMMANDS.clear, '清空终端', value => clearSession(value.id)),
    command(TERMINAL_MENU_COMMANDS.copy, '复制终端选区 / 保留的输出', () => actions?.copy()),
    command(TERMINAL_MENU_COMMANDS.paste, '粘贴到终端', value => pasteTerminalClipboard(value.id)),
    command(TERMINAL_MENU_COMMANDS.selectAll, '全选终端输出', () => actions?.selectAll()),
    command(TERMINAL_MENU_COMMANDS.addOutputToChat, '将终端输出添加到对话', () => actions?.addOutputToChat()),
    command(TERMINAL_MENU_COMMANDS.reconnect, '恢复终端连接', value => reconnectSession(value.id)),
    command(TERMINAL_MENU_COMMANDS.restart, '重新启动当前终端…', () => actions?.restart()),
    command(TERMINAL_MENU_COMMANDS.close, '关闭当前终端', value => closeSession(value.id)),
    command(TERMINAL_MENU_COMMANDS.closeOthers, '关闭其他终端', () => actions?.closeOthers()),
    command(TERMINAL_MENU_COMMANDS.closeAll, '关闭全部终端', () => actions?.closeAll())
  ])
}

export type { TerminalStatus }
