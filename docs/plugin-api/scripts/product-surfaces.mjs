/** High-signal product capability contract surfaces mapped to public HTML documentation pages.
 * Only small, low-churn contract/registry/constant modules belong here — never large UI components
 * or high-churn runtime orchestration loops. Plugin API surfaces continue to be tracked separately
 * by check.mjs's live SDK and integration-point discovery.
 */

export const PRODUCT_SURFACE_GROUPS = [
  // 1. 快速上手
  {
    id: 'learn-navigation-preview',
    section: '快速上手',
    title: '主导航、页签、预览与快捷命令',
    pages: ['learn', 'workflow', 'workspace-tools', 'config-settings', 'config-workbench', 'config-workspace'],
    files: [
      'frontend/src/renderer/src/app/navigation.tsx',
      'frontend/src/renderer/src/features/projects/project-preferences.ts',
      'frontend/src/renderer/src/app/register-builtins.ts',
      'frontend/src/renderer/src/features/workspace/workspace-tabs.ts',
      'frontend/src/renderer/src/features/workspace/workspace-menu-contract.ts',
      'frontend/src/shared/native-application-menu.ts',
      'frontend/src/renderer/src/core/editor/editor-display-options.ts',
      'frontend/src/renderer/src/features/documents/document-kind.ts',
      'frontend/src/renderer/src/core/editor/preview.ts',
      'frontend/src/renderer/src/core/workbench/capabilities.ts'
    ]
  },
  {
    id: 'learn-dev-workspace',
    section: '快速上手',
    title: '终端、Git 与内置浏览器偏好',
    pages: ['dev-workspace', 'config-settings', 'config-workbench'],
    files: [
      'frontend/src/renderer/src/features/terminal/terminal-preferences.ts',
      'frontend/src/renderer/src/core/git/git-pref.ts',
      'engine/src/workspace/repository-platform.ts',
      'frontend/src/main/browser/local-file-content.ts',
      'frontend/src/shared/browser-api.ts',
      'frontend/src/renderer/src/features/browser/index.ts',
      'frontend/src/renderer/src/features/browser/viewport-display.ts'
    ]
  },
  {
    id: 'learn-collaboration-review',
    section: '快速上手',
    title: '变更回滚、分支、建议、排队与文件交付',
    pages: ['workflow', 'collaboration', 'review-and-studio', 'multimedia'],
    files: [
      'engine/src/storage/changes/index.ts',
      'engine/src/storage/changes/net-projection.ts',
      'engine/src/storage/changes/rollback-journal.ts',
      'engine/src/core/final-result.ts',
      'engine/src/tools/results/index.ts',
      'frontend/src/shared/delivery-fallback-contract.ts',
      'engine/src/storage/session/fork-lineage.ts',
      'frontend/src/renderer/src/features/sessions/conversation-fork.ts',
      'frontend/src/renderer/src/features/conversation/next-step-recommendations.ts',
      'frontend/src/shared/next-turn-queue.ts',
      'frontend/src/renderer/src/features/conversation/shared/root-followup.ts',
      'frontend/src/renderer/src/features/conversation/shared/input-limits.ts'
    ]
  },
  {
    id: 'learn-media-studio',
    section: '快速上手',
    title: '项目素材库、图片标注、短片画布、深链接与角标',
    pages: ['multimedia', 'workflow', 'review-and-studio'],
    files: [
      'frontend/src/shared/project-material-contract.ts',
      'frontend/src/renderer/src/features/materials/material-tags-contract.ts',
      'frontend/src/renderer/src/features/conversation/shared/image-annotations.ts',
      'frontend/src/shared/conversation-link.ts',
      'frontend/src/shared/taskbar.ts',
      'engine/src/core/media-graph/types.ts',
      'engine/src/core/media-graph/validator.ts'
    ]
  },

  // 2. 模型
  {
    id: 'models-catalog-routing',
    section: '模型',
    title: '模型分类、协议路由、验证态与轻任务',
    pages: ['models-overview', 'models-providers', 'multimedia', 'collaboration', 'learn', 'workflow'],
    files: [
      'frontend/src/shared/model-kind.ts',
      'frontend/src/shared/media-resolution.ts',
      'frontend/src/shared/media-turn-overrides-contract.ts',
      'frontend/src/shared/direct-media-contract.ts',
      'frontend/src/renderer/src/core/engine/media-resolution-contract.ts',
      'frontend/src/renderer/src/core/engine/image-delegate.ts',
      'frontend/src/renderer/src/features/sessions/task-title.ts',
      'engine/src/core/model-kind.ts',
      'engine/src/shared/direct-media-contract.ts',
      'engine/src/core/model-capabilities/index.ts',
      'engine/src/core/llm-adapter/protocol.ts',
      'engine/src/core/llm-adapter/factory.ts',
      'engine/src/core/llm-adapter/resolve-model.ts',
      'engine/src/storage/models/verification-state.ts',
      'engine/src/core/image-generation/request-headers.ts',
      'engine/src/core/image-generation/client.ts'
    ]
  },
  {
    id: 'models-gateway-import',
    section: '模型',
    title: '网关与 Codex 批量导入',
    pages: ['models-gateway'],
    files: [
      'frontend/src/shared/codex-model-catalog.ts',
      'engine/src/core/model-gateways/contract.ts',
      'engine/src/core/image-generation/responses.ts'
    ]
  },
  {
    id: 'models-runtime-budget',
    section: '模型',
    title: '思考模式、重试降级与上下文压缩',
    pages: ['models-runtime'],
    files: [
      'engine/src/core/llm-adapter/thinking.ts',
      'engine/src/core/llm-adapter/thinking-family.ts',
      'engine/src/core/llm-adapter/retry.ts',
      'engine/src/core/context-budget.ts',
      'engine/src/storage/conversation/compression.ts'
    ]
  },

  // 3. 配置
  {
    id: 'config-hierarchy-osm',
    section: '配置',
    title: '分层配置、项目白名单与能力档位',
    pages: ['config-hierarchy', 'config-env-cli'],
    files: [
      'engine/src/core/config-contract.ts',
      'engine/src/core/aether-config.ts',
      'engine/src/core/config-policy.ts',
      'engine/src/core/osm.ts'
    ]
  },
  {
    id: 'config-settings-instructions',
    section: '配置',
    title: '桌面设置、问答输出测量与分层指令文件',
    pages: ['config-settings', 'config-workbench', 'workflow'],
    files: [
      'frontend/src/renderer/src/features/settings/settings-registry.ts',
      'frontend/src/renderer/src/features/conversation/turn-output-contract.ts',
      'frontend/src/main/engine/protocol.ts',
      'frontend/src/shared/turn-output.ts',
      'engine/src/core/turn-output.ts',
      'engine/src/core/project-instructions.ts'
    ]
  },
  {
    id: 'config-security-workspace',
    section: '配置',
    title: '安全策略、源码保护与命令运行时',
    pages: ['config-security', 'config-workspace', 'config-engine-ops'],
    files: [
      'frontend/src/renderer/src/core/engine/security.ts',
      'engine/src/security/project-rules.ts',
      'engine/src/security/network-policy.ts',
      'engine/src/security/cmd-whitelist.ts',
      'engine/src/api/http/routes/security.ts',
      'engine/src/runtime/workspace-runtime.ts',
      'engine/src/runtime/source-change-protocol.ts'
    ]
  },
  {
    id: 'config-account-family',
    section: '配置',
    title: '账号体系、传输信任与家庭子账号',
    pages: ['config-account'],
    files: [
      'frontend/src/shared/account.ts',
      'frontend/src/main/account/family-contract.ts',
      'frontend/src/main/account/child-login-contract.ts',
      'frontend/src/main/account/transport-contract.ts',
      'frontend/src/main/account/transport-trust.ts',
      'frontend/src/main/engine/remote-auth-contract.ts',
      'engine/src/auth/account-scope.ts',
      'engine/src/auth/account-family-types.ts',
      'engine/src/auth/account-family.ts',
      'engine/src/auth/account-session-policy.ts',
      'engine/src/auth/account-providers.ts'
    ]
  },
  {
    id: 'config-engine-ops',
    section: '配置',
    title: '引擎运行包、监控、图形容错与运维治理',
    pages: ['config-engine-ops', 'config-settings'],
    files: [
      'frontend/src/shared/graphics.ts',
      'frontend/src/main/graphics.ts',
      'frontend/src/shared/engine-import.ts',
      'frontend/src/main/engine/runtime-import-support.ts',
      'frontend/src/main/local-toolchains.ts',
      'frontend/src/main/application-menu.ts',
      'frontend/src/shared/application-diagnostics.ts',
      'frontend/src/renderer/src/features/help/help-menu.ts',
      'frontend/src/renderer/src/features/services/service-model.ts',
      'frontend/src/renderer/src/features/services/activity-history.ts',
      'engine/src/api/http/admin/rbac-contract.ts',
      'engine/src/api/http/admin/monitor.ts',
      'engine/src/api/http/admin/rules-store.ts',
      'engine/src/core/utils/concurrency-pool.ts',
      'engine/src/api/http/routes/performance.ts',
      'engine/src/security/audit-log.ts',
      'engine/src/security/audit-maintenance.ts',
      'engine/src/storage/conversation/history-cold.ts',
      'engine/src/admin-cli.ts'
    ]
  },

  // 4. 能力扩展
  {
    id: 'ext-mcp-skills-knowledge',
    section: '能力扩展',
    title: 'MCP、Skills、知识库与长期记忆',
    pages: ['ext-mcp', 'ext-skills', 'ext-knowledge-memory'],
    files: [
      'engine/src/storage/mcp/mcp-config.ts',
      'engine/src/tools/mcp/types.ts',
      'engine/src/skills/external-loader.ts',
      'engine/src/skills/skills-registry.ts',
      'engine/src/skills/project-skills.ts',
      'engine/src/storage/knowledge/types.ts',
      'engine/src/storage/knowledge/content-extractor.ts',
      'engine/src/storage/memory/settings.ts',
      'engine/src/storage/memory/types.ts',
      'engine/src/storage/memory/schema.ts'
    ]
  },
  {
    id: 'ext-agents-automation',
    section: '能力扩展',
    title: 'Agent 模板、子代理协作、Flows 与 Cron v2',
    pages: ['ext-agents-automation'],
    files: [
      'frontend/src/shared/subagent.ts',
      'frontend/src/shared/builtin-agents.ts',
      'frontend/src/renderer/src/core/engine/collaboration-contract.ts',
      'frontend/src/shared/automation.ts',
      'engine/src/core/builtin-agents.ts',
      'engine/src/core/subagent/builtin-roles.ts',
      'engine/src/core/subagent/project-agents.ts',
      'engine/src/core/subagent/concurrency.ts',
      'engine/src/core/subagent/collaborators.ts',
      'engine/src/tools/subagent/async-tools.ts',
      'engine/src/scheduler/cron-schedule.ts',
      'engine/src/scheduler/cron-service.ts',
      'engine/src/scheduler/cron-dispatch.ts',
      'engine/src/api/http/routes/flows/flow-types.ts'
    ]
  },
  {
    id: 'ext-tools-codegraph-cli',
    section: '能力扩展',
    title: '内置工具、浏览器自动化、代码图与 CLI',
    pages: ['ext-tools-cli', 'config-env-cli', 'config-workbench', 'dev-workspace', 'models-overview'],
    files: [
      'frontend/src/shared/toolkits.ts',
      'frontend/src/shared/browser.ts',
      'frontend/src/main/browser/validation.ts',
      'frontend/src/renderer/src/core/engine/codegraph-index-state.ts',
      'engine/src/tools/tool-profile.ts',
      'engine/src/tools/toolkits.ts',
      'engine/src/tools/tool-exposure.ts',
      'engine/src/tools/model-tool-loading.ts',
      'engine/src/core/agent-loop/tool-output-limit.ts',
      'engine/src/tools/file/constants.ts',
      'engine/src/tools/file/vision-proxy.ts',
      'engine/src/tools/file/ocr.ts',
      'engine/src/tools/file/trash.ts',
      'engine/src/tools/get-context/search-history-tool.ts',
      'engine/src/tools/browser/browser-tools.ts',
      'engine/src/tools/codegraph/codegraph-tool.ts',
      'engine/src/cli/args.ts'
    ]
  }
]

/** Format changed product-surface files grouped by capability area with suggested HTML pages to review. */
export function formatProductSurfaceDrift(differences, groups = PRODUCT_SURFACE_GROUPS) {
  if (!differences.length) return []
  const byFile = new Map()
  for (const group of groups) {
    for (const file of group.files) {
      if (!byFile.has(file)) byFile.set(file, [])
      byFile.get(file).push(group)
    }
  }
  const grouped = new Map()
  const unmapped = []
  for (const diff of differences) {
    const owners = byFile.get(diff.file)
    if (!owners?.length) {
      unmapped.push(`${diff.change}: ${diff.file}`)
      continue
    }
    for (const group of owners) {
      if (!grouped.has(group.id)) grouped.set(group.id, { group, changes: [] })
      grouped.get(group.id).changes.push(`${diff.change}: ${diff.file}`)
    }
  }
  const lines = []
  for (const { group, changes } of grouped.values()) {
    lines.push(`  [${group.section} · ${group.title}]`)
    for (const entry of changes) lines.push(`    ${entry}`)
    lines.push(`    review pages: ${group.pages.map((id) => `docs/plugin-api/content/${id}.html`).join(', ')}`)
  }
  if (unmapped.length) {
    lines.push('  [已移除映射条目]')
    for (const entry of unmapped) lines.push(`    ${entry}`)
  }
  return lines
}
