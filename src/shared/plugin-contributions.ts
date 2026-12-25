/** Declarative UI capabilities of one immutable plugin revision. No host modules are executable here. */
export type PluginContributionScope = 'global' | 'session'
export interface PluginContributionWhen { session?: boolean; workspace?: boolean; engineReady?: boolean }
export interface PluginContributionBase { id: string; title: string; scope?: PluginContributionScope; when?: PluginContributionWhen; order?: number }
export type PluginPageContribution = PluginContributionBase & (
  | { kind: 'tool'; tool?: string }
  | { kind: 'webview'; entry: string; tools: string[] }
  | { kind: 'native'; entry: string; tools: string[] }
)
export interface PluginNavigationContribution extends PluginContributionBase { page: string; icon?: string }
export interface PluginWorkspaceTabContribution extends PluginContributionBase { page: string; icon?: string }
export interface PluginServiceContribution extends PluginContributionBase {
  tool: string
  stopTool?: string
  statusTool?: string
  page?: string
  args?: Record<string, unknown>
}
export interface PluginContributions {
  pages?: PluginPageContribution[]
  navigation?: PluginNavigationContribution[]
  workspaceTabs?: PluginWorkspaceTabContribution[]
  services?: PluginServiceContribution[]
  commands?: PluginCommandContribution[]
  menus?: PluginMenuContribution[]
  views?: PluginViewContribution[]
  statusBar?: PluginStatusBarContribution[]
  settings?: PluginSettingsContribution[]
  editorDecorations?: PluginEditorDecorationContribution[]
  hooks?: PluginHookContribution[]
  background?: PluginBackgroundContribution[]
  skills?: PluginSkillContribution[]
  connectors?: PluginConnectorContribution[]
  markdownFences?: PluginMarkdownFenceContribution[]
  toolRenderers?: PluginToolRendererContribution[]
  diffAnnotations?: PluginDiffAnnotationContribution[]
}

export const PLUGIN_FENCE_DOCUMENT_PREFIX = 'fence--'
export const PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX = 'tool-renderer--'

export type PluginMenuLocation = 'message.actions' | 'session.context' | 'file.context' | 'editor.context' | 'editor.toolbar' | 'app.menu' | 'service.context' | 'composer.toolbar' | 'selection.actions' | 'session.header' | 'artifact.actions'
export type PluginViewLocation = 'message.inline' | 'composer.panel' | 'workspace.panel'
export type PluginHostEventName = 'app.started' | 'app.stopping' | 'session.opened' | 'session.closed' | 'session.changed' | 'message.created' | 'message.completed' | 'workspace.changed' | 'file.changed' | 'editor.selectionChanged' | 'composer.changed'
/** Agent lifecycle facts originate in the engine; hooks may subscribe without widening host publishers. */
export type PluginEventName = PluginHostEventName | 'agent.started' | 'agent.completed' | 'agent.failed' | 'agent.cancelled'
export type PluginCommandContribution = PluginContributionBase & ({ tool: string; page?: never } | { page: string; tool?: never }) & { args?: Record<string, unknown>; shortcut?: string; slash?: boolean }
export interface PluginMenuContribution extends PluginContributionBase { location: PluginMenuLocation; command: string; icon?: string }
export interface PluginViewContribution extends PluginContributionBase { location: PluginViewLocation; page: string; height?: number }
export interface PluginStatusBarContribution extends PluginContributionBase { command: string; icon?: string }
export interface PluginSettingsContribution extends PluginContributionBase { page: string }
export interface PluginEditorDecorationContribution extends PluginContributionBase { pattern?: string; text: string; tooltip?: string; severity?: 'info' | 'warning' | 'error' }
export interface PluginHookContribution extends PluginContributionBase { event: PluginEventName; tool: string; args?: Record<string, unknown> }
export interface PluginBackgroundContribution extends PluginContributionBase { tool: string; args?: Record<string, unknown>; intervalMs: number; runOnStartup?: boolean }
export interface PluginSkillContribution extends PluginContributionBase { description: string; entry: string }
export interface PluginConnectorAuth {
  kind: 'none' | 'bearer' | 'apiKey' | 'oauth'
  secretKey?: string
  headerName?: string
  authorizeUrl?: string
}
export interface PluginConnectorContribution extends PluginContributionBase {
  description?: string
  transportType: 'http' | 'sse' | 'streamableHttp'
  url: string
  headers?: Record<string, string>
  toolLoading?: 'on-demand' | 'eager'
  auth?: PluginConnectorAuth
}
export interface PluginMarkdownFenceContribution extends PluginContributionBase {
  languages: string[]
  renderer: 'native-template' | 'tool'
  entry?: string
  inputFormat?: 'json' | 'text'
  tool?: string
  defaultView?: 'preview' | 'tab'
  maxHeight?: number
  tools?: string[]
}
export interface PluginToolRendererContribution extends PluginContributionBase {
  tool: string
  entry: string
  summaryTemplate?: string
  maxHeight?: number
  tools?: string[]
}
export interface PluginDiffStaticRule {
  contains: string
  lineKind?: 'added' | 'removed' | 'both'
  caseSensitive?: boolean
  severity: 'info' | 'warning' | 'error'
  badge: string
  message: string
  command?: string
}
export interface PluginDiffAnnotationContribution extends PluginContributionBase {
  filePatterns?: string[]
  rules?: PluginDiffStaticRule[]
  tool?: string
  trigger?: 'manual' | 'on-open'
}
