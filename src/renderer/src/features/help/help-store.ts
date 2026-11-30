import { formatApplicationDiagnostics, type ApplicationDiagnostics } from '@shared/application-diagnostics'
import type { HelpDocumentKind } from '@shared/ipc'

export type HelpDialogState =
  | { kind: 'guide'; title: string; content: string }
  | { kind: 'about'; diagnostics: ApplicationDiagnostics | null; error: string | null }

let current: HelpDialogState | null = null
let generation = 0
const listeners = new Set<() => void>()
function publish(state: HelpDialogState | null): void {
  current = state
  for (const listener of listeners) listener()
}
export function subscribeHelpDialogs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function getHelpDialogState(): HelpDialogState | null { return current }
export function closeHelpDialog(): void { generation++; publish(null) }

export async function openHelpGuide(kind: HelpDocumentKind): Promise<void> {
  const request = ++generation
  const result = await window.aether.application.openHelp(kind)
  if (request !== generation || typeof result === 'boolean') return
  publish({ kind: 'guide', title: result.title, content: result.content })
}

export async function openAboutDialog(): Promise<ApplicationDiagnostics> {
  const request = ++generation
  publish({ kind: 'about', diagnostics: null, error: null })
  try {
    const diagnostics = await window.aether.application.getDiagnostics()
    if (request === generation) publish({ kind: 'about', diagnostics, error: null })
    return diagnostics
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取诊断信息。'
    if (request === generation) publish({ kind: 'about', diagnostics: null, error: message })
    throw error
  }
}

export async function copyVisibleDiagnostics(): Promise<void> {
  if (current?.kind !== 'about') await openAboutDialog()
  const visible = current
  const diagnostics = visible?.kind === 'about' ? visible.diagnostics : null
  if (!diagnostics) throw new Error(visible?.kind === 'about' && visible.error ? visible.error : '诊断信息尚未就绪。')
  await navigator.clipboard.writeText(formatApplicationDiagnostics(diagnostics))
}
