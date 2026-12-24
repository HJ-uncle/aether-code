
// ── 打开设置时定位到指定分区 ────────────────────────────────────────────────
// 原先「模型」「安全」是主区独立标签，现已并入 AppSettingsView；命令/快捷键/对话页的
// 跳转统一走 openAppSettings(section)，既处理未打开时的初始定位，也处理
// 已打开时再次触发（如 Ctrl+Shift+M 切到模型分区）的分区切换。
// 历史分区 ID 通过 LEGACY_SECTION_MAP 自动映射到收敛后的新分区与对应子 Tab。

export const DEFAULT_SETTINGS_SECTION = 'general'

export interface ResolvedSettingsTarget {
  section: string
  tab?: string
}

const LEGACY_SECTION_MAP: Record<string, ResolvedSettingsTarget> = {
  files: { section: 'files-search', tab: 'files' },
  search: { section: 'files-search', tab: 'search' },
  knowledge: { section: 'knowledge-memory', tab: 'knowledge' },
  memory: { section: 'knowledge-memory', tab: 'memory' },
  codegraph: { section: 'knowledge-memory', tab: 'codegraph' },
  mcp: { section: 'extensions', tab: 'mcp' },
  skills: { section: 'extensions', tab: 'skills' }
}

/** 将历史或规范分区 ID 解析为当前设置页的分区与可选子 Tab */
export function resolveSettingsSection(section?: string, tab?: string): ResolvedSettingsTarget {
  const raw = section || DEFAULT_SETTINGS_SECTION
  const mapped = LEGACY_SECTION_MAP[raw]
  if (mapped) return { section: mapped.section, tab: tab ?? mapped.tab }
  return tab ? { section: raw, tab } : { section: raw }
}

export interface SectionRequest {
  section: string
  tab?: string
  nonce: number
}

let sectionRequest: SectionRequest | null = null
let nonceCounter = 0
const sectionListeners = new Set<() => void>()

/** 打开设置主区视图；传分区 id 时定位到该分区（兼容历史分区 ID，默认引擎管理） */
export function openAppSettings(section?: string, tab?: string): void {
  const resolved = resolveSettingsSection(section, tab)
  sectionRequest = { ...resolved, nonce: ++nonceCounter }
  for (const listener of sectionListeners) listener()
}

/** useSyncExternalStore 的快照：返回当前（可能为空）的定位请求 */
export function getSectionRequest(): SectionRequest | null {
  return sectionRequest
}

export function subscribeSectionRequest(listener: () => void): () => void {
  sectionListeners.add(listener)
  return () => sectionListeners.delete(listener)
}
