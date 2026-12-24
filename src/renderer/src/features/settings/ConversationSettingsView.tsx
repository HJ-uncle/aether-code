import type { JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { AgentExecutionSettings } from '../models/AgentExecutionSettings'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import './settings-pages.css'

/**
 * 对话与执行设置
 *
 * 聚合原寄居在「引擎管理」中的会话显示/交互偏好与原寄居在「模型」中的
 * Agent 执行策略，让「引擎管理」回归连接管理、「模型」回归模型与密钥管理。
 */
export function ConversationSettingsView(): JSX.Element {
  const { userSettings: settings, updateSettings } = useApp()

  return (
    <div className="settings-view settings-view--conversation">
      <SettingsGroup title="会话显示与交互" ariaLabel="会话显示">
        <SettingsRow
          label="显示会话用量"
          description="显示 Token、模型用量与详情；关闭后仅保留超过 30 分钟的运行时间。"
          ariaLabel="显示会话用量"
        >
          <Toggle
            checked={settings.showConversationUsage}
            label="显示会话用量"
            onChange={(checked) => void updateSettings({ showConversationUsage: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="下一步建议"
          description="回答结束后生成下一步建议。生成建议会额外调用轻任务模型。"
          ariaLabel="下一步建议"
        >
          <Toggle
            checked={settings.showNextStepRecommendations}
            label="下一步建议"
            onChange={(checked) => void updateSettings({ showNextStepRecommendations: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="Work 任务模式"
          description="开启后，Work 会话将按目标卡片收拢工具调用、子代理调度、协作消息与文件变更；关闭后恢复为传统的线性过程流展示。"
          ariaLabel="Work 任务模式"
        >
          <Toggle
            checked={settings.taskModeWork}
            label="Work 任务模式"
            onChange={(checked) => void updateSettings({ taskModeWork: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="Code 任务模式"
          description="开启后，Code 会话也将过程记录按目标卡片收拢展示；关闭后保留目标计划清单，同时下方继续以传统线性方式展开过程记录。"
          ariaLabel="Code 任务模式"
        >
          <Toggle
            checked={settings.taskModeCode}
            label="Code 任务模式"
            onChange={(checked) => void updateSettings({ taskModeCode: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label="发送快捷键"
          description="选择输入框发送消息的按键方式。任务运行中按 Ctrl+Shift+Enter（macOS 为 ⌘+Shift+Enter）可单次反转排队与立即补充。"
          ariaLabel="发送快捷键"
        >
          <div className="segmented" role="radiogroup" aria-label="发送快捷键">
            <button
              type="button"
              role="radio"
              aria-checked={settings.sendKeyMode !== 'mod-enter'}
              className={`segmented__item${settings.sendKeyMode !== 'mod-enter' ? ' is-active' : ''}`}
              onClick={() => void updateSettings({ sendKeyMode: 'enter' })}
            >
              Enter 发送
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={settings.sendKeyMode === 'mod-enter'}
              className={`segmented__item${settings.sendKeyMode === 'mod-enter' ? ' is-active' : ''}`}
              onClick={() => void updateSettings({ sendKeyMode: 'mod-enter' })}
            >
              Ctrl+Enter 发送
            </button>
          </div>
        </SettingsRow>
        <SettingsRow
          label="自动归档不活跃会话"
          description="启动或切换引擎时自动归档超过指定天数未活跃的会话。已置顶、运行中、有未读提醒、有草稿或正在查看的会话不会被自动归档，归档后可一键撤销。"
          ariaLabel="自动归档不活跃会话"
        >
          <div className="segmented" role="radiogroup" aria-label="自动归档不活跃会话">
            {([
              [0, '关闭'],
              [7, '7 天'],
              [14, '14 天'],
              [30, '30 天'],
              [90, '90 天']
            ] as const).map(([days, label]) => (
              <button
                key={days}
                type="button"
                role="radio"
                aria-checked={(settings.autoArchiveInactiveDays ?? 0) === days}
                className={`segmented__item${(settings.autoArchiveInactiveDays ?? 0) === days ? ' is-active' : ''}`}
                onClick={() => void updateSettings({ autoArchiveInactiveDays: days })}
              >
                {label}
              </button>
            ))}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <AgentExecutionSettings />
    </div>
  )
}
