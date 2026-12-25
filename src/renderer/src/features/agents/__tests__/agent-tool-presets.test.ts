import { describe, expect, it } from 'vitest'
import {
  AGENT_TOOL_PRESETS,
  matchesToolSelection,
  resolveAgentToolPreset
} from '../agent-tool-presets'

const fullCatalogue = [
  'read_file',
  'write_file',
  'edit_file',
  'list_files',
  'delete_file',
  'create_dir',
  'glob',
  'grep',
  'office_document',
  'office_inspect',
  'office_environment',
  'workbench_context',
  'workbench_open',
  'workbench_render',
  'deliver_files',
  'execute_cmd',
  'command_output',
  'wait_command',
  'wait_commands',
  'cancel_command',
  'write_command_stdin',
  'code_diagnose',
  'codegraph',
  'web_fetch',
  'http_request',
  'browser_open',
  'browser_snapshot',
  'browser_save_screenshot',
  'ask_user',
  'subagent_start',
  'subagent_message',
  'report_to_parent',
  'search_history',
  'list_skills',
  'get_skill',
  'run_skill_script',
  'cron_capabilities',
  'cron_list',
  'cron_create',
  'agent_create',
  'mcp_server_create',
  'todo_list',
  'task_list'
]

describe('AGENT_TOOL_PRESETS domain recommendations', () => {
  const byId = new Map(AGENT_TOOL_PRESETS.map((preset) => [preset.id, preset]))

  it('software-engineering includes full files, code analysis, full terminal, browser and collaboration without office_document/cron/management', () => {
    const tools = resolveAgentToolPreset(byId.get('software-engineering')!, fullCatalogue)
    expect(tools).toEqual(
      expect.arrayContaining([
        'read_file',
        'edit_file',
        'delete_file',
        'execute_cmd',
        'write_command_stdin',
        'codegraph',
        'code_diagnose',
        'browser_open',
        'subagent_message',
        'report_to_parent'
      ])
    )
    expect(tools).not.toContain('office_document')
    expect(tools).not.toContain('cron_create')
    expect(tools).not.toContain('agent_create')
    expect(tools).not.toContain('mcp_server_create')
    expect(tools).not.toContain('todo_list')
  })

  it('code-review allows terminal verification (git diff / tests), code analysis, docs lookup and subagents while blocking file mutations', () => {
    const tools = resolveAgentToolPreset(byId.get('code-review')!, fullCatalogue)
    expect(tools).toEqual(
      expect.arrayContaining([
        'read_file',
        'grep',
        'glob',
        'codegraph',
        'code_diagnose',
        'execute_cmd',
        'command_output',
        'write_command_stdin',
        'web_fetch',
        'subagent_start',
        'subagent_message',
        'report_to_parent'
      ])
    )
    for (const forbidden of [
      'write_file',
      'edit_file',
      'delete_file',
      'create_dir',
      'http_request',
      'browser_open',
      'office_document',
      'cron_create',
      'run_skill_script'
    ]) {
      expect(tools, forbidden).not.toContain(forbidden)
    }
  })

  it('office-documents includes full web/browser research, Office delivery and subagents while excluding commands, code and cron tools', () => {
    const tools = resolveAgentToolPreset(byId.get('office-documents')!, fullCatalogue)
    expect(tools).toEqual(
      expect.arrayContaining([
        'web_fetch',
        'http_request',
        'browser_open',
        'browser_save_screenshot',
        'office_document',
        'office_inspect',
        'workbench_render',
        'deliver_files',
        'subagent_start',
        'subagent_message',
        'report_to_parent',
        'run_skill_script'
      ])
    )
    expect(tools).not.toContain('execute_cmd')
    expect(tools).not.toContain('codegraph')
    expect(tools).not.toContain('code_diagnose')
    expect(tools).not.toContain('cron_create')
    expect(tools).not.toContain('agent_create')
  })

  it('research-analysis enables web, browser, data-script commands, reports and subagents without code/cron/management tools', () => {
    const tools = resolveAgentToolPreset(byId.get('research-analysis')!, fullCatalogue)
    expect(tools).toEqual(
      expect.arrayContaining([
        'web_fetch',
        'browser_open',
        'execute_cmd',
        'write_command_stdin',
        'office_document',
        'deliver_files',
        'subagent_start',
        'subagent_message'
      ])
    )
    expect(tools).not.toContain('codegraph')
    expect(tools).not.toContain('code_diagnose')
    expect(tools).not.toContain('cron_create')
    expect(tools).not.toContain('agent_create')
  })

  it('automation-ops enables cron scheduling, terminal, network/browser checks and delivery without code/office_document/management tools', () => {
    const tools = resolveAgentToolPreset(byId.get('automation-ops')!, fullCatalogue)
    expect(tools).toEqual(
      expect.arrayContaining([
        'cron_capabilities',
        'cron_list',
        'cron_create',
        'execute_cmd',
        'write_command_stdin',
        'http_request',
        'browser_open',
        'deliver_files',
        'subagent_start'
      ])
    )
    expect(tools).not.toContain('codegraph')
    expect(tools).not.toContain('office_document')
    expect(tools).not.toContain('agent_create')
    expect(tools).not.toContain('task_list')
  })

  it('local-read-only blocks all writes, commands, network and code tools', () => {
    const tools = resolveAgentToolPreset(byId.get('local-read-only')!, fullCatalogue)
    expect(tools).toEqual(expect.arrayContaining(['read_file', 'list_files', 'grep', 'office_inspect', 'search_history']))
    for (const forbidden of ['write_file', 'edit_file', 'delete_file', 'execute_cmd', 'web_fetch', 'browser_open', 'codegraph', 'office_document', 'cron_create']) {
      expect(tools, forbidden).not.toContain(forbidden)
    }
  })

  it('keeps every domain preset distinct and excludes legacy todo/task tools', () => {
    const resolvedSets = AGENT_TOOL_PRESETS.map((preset) => {
      const resolved = resolveAgentToolPreset(preset, fullCatalogue)
      expect(resolved).not.toContain('todo_list')
      expect(resolved).not.toContain('task_list')
      return resolved.sort().join(',')
    })
    expect(new Set(resolvedSets).size).toBe(AGENT_TOOL_PRESETS.length)
  })

  it('filters strictly to available catalogue IDs and matches selections regardless of order', () => {
    const limited = resolveAgentToolPreset(byId.get('code-review')!, ['read_file', 'codegraph'])
    expect(limited).toEqual(['read_file', 'codegraph'])
    expect(matchesToolSelection(['codegraph', 'read_file'], limited)).toBe(true)
    expect(matchesToolSelection(['read_file'], limited)).toBe(false)
  })
})
