import type { CSSProperties, JSX } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import folderTree from '@renderer/assets/tool-icons/folder-tree.png'
import fileRead from '@renderer/assets/tool-icons/file-read.png'
import contentSearch from '@renderer/assets/tool-icons/content-search.png'
import terminalRun from '@renderer/assets/tool-icons/terminal-run.png'
import fileCreate from '@renderer/assets/tool-icons/file-create.png'
import fileEdit from '@renderer/assets/tool-icons/file-edit.png'
import fileDelete from '@renderer/assets/tool-icons/file-delete.png'
import codeDiagnose from '@renderer/assets/tool-icons/code-diagnose.png'
import dependencyGraph from '@renderer/assets/tool-icons/dependency-graph.png'
import deliverFiles from '@renderer/assets/tool-icons/deliver-files.png'
import skillScript from '@renderer/assets/tool-icons/skill-script.png'
import workspacePanel from '@renderer/assets/tool-icons/workspace-panel.png'
import browserTabs from '@renderer/assets/tool-icons/browser-tabs.png'
import browserOpen from '@renderer/assets/tool-icons/browser-open.png'
import browserSnapshot from '@renderer/assets/tool-icons/browser-snapshot.png'
import browserInteract from '@renderer/assets/tool-icons/browser-interact.png'
import imageGenerate from '@renderer/assets/tool-icons/image-generate.png'
import renderPreview from '@renderer/assets/tool-icons/render-preview.png'
import videoGenerate from '@renderer/assets/tool-icons/video-generate.png'
import audioGenerate from '@renderer/assets/tool-icons/audio-generate.png'
import audioTranscribe from '@renderer/assets/tool-icons/audio-transcribe.png'
import musicGenerate from '@renderer/assets/tool-icons/music-generate.png'
import externalOpen from '@renderer/assets/tool-icons/external-open.png'
import resultOutput from '@renderer/assets/tool-icons/result-output.png'
import { quietToolIcon } from './quiet-tool-icon'
import './tool-icon.css'

/** Generated tool marks. The alpha is used as a mask so the glyph follows the current monochrome text color. */
const TOOL_ICON_ASSETS: Readonly<Record<string, string>> = {
  list_files: folderTree,
  read_file: fileRead,
  grep: contentSearch,
  search_content: contentSearch,
  search_files: contentSearch,
  search_history: contentSearch,
  execute_cmd: terminalRun,
  run_command: terminalRun,
  command_output: terminalRun,
  wait_command: terminalRun,
  wait_commands: terminalRun,
  cancel_command: terminalRun,
  write_file: fileCreate,
  create_dir: fileCreate,
  edit_file: fileEdit,
  office_document: fileEdit,
  delete_file: fileDelete,
  code_diagnose: codeDiagnose,
  codegraph: dependencyGraph,
  deliver_files: deliverFiles,
  report_artifacts: resultOutput,
  run_skill_script: skillScript,
  list_skills: skillScript,
  get_skill: skillScript,
  workbench_context: workspacePanel,
  office_inspect: fileRead,
  office_environment: workspacePanel,
  browser_tabs: browserTabs,
  browser_open: browserOpen,
  browser_navigate: browserOpen,
  browser_snapshot: browserSnapshot,
  browser_screenshot: browserSnapshot,
  browser_save_screenshot: browserSnapshot,
  browser_click: browserInteract,
  browser_fill: browserInteract,
  browser_scroll: browserInteract,
  browser_press_key: browserInteract,
  browser_wait: browserInteract,
  browser_console: browserInteract,
  browser_network: browserInteract,
  browser_network_request: browserInteract,
  browser_set_viewport: browserInteract,
  browser_close: browserInteract,
  web_fetch: browserOpen,
  http_request: browserOpen,
  workbench_open: externalOpen,
  generate_image: imageGenerate,
  workbench_render: renderPreview,
  generate_video: videoGenerate,
  generate_audio: audioGenerate,
  transcribe_audio: audioTranscribe,
  generate_music: musicGenerate,
}

export function toolIconAsset(name: string): string | undefined {
  return TOOL_ICON_ASSETS[name]
}

export function ToolIcon({ name, size = 16, className }: {
  name: string
  size?: number
  className?: string
}): JSX.Element {
  const asset = toolIconAsset(name)
  if (!asset) {
    return <Icon name={quietToolIcon(name) as IconName} size={size} className={className} />
  }
  const style: CSSProperties = {
    width: size,
    height: size,
    WebkitMaskImage: `url("${asset}")`,
    maskImage: `url("${asset}")`
  }
  return <span className={`aether-tool-icon${className ? ` ${className}` : ''}`} style={style} data-tool-icon={name} />
}
