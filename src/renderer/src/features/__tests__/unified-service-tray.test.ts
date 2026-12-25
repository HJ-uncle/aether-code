import { expect, test } from 'vitest'
import {
  describeUnifiedTrayTrigger,
  resolveOpenTrayRequest,
  resolveUnifiedTrayTab
} from '../services/unified-tray-model'
import {
  clearActivityHistory,
  clearNotificationHistory,
  getActivityHistory,
  rememberNotificationHistory,
  rememberServiceHistory
} from '../services/activity-history'
import type { ServiceItem, ServiceNotification } from '../services/service-model'

test('统一状态栏按钮按运行中 > 未读/异常 > 空闲低调展示综合状态', () => {
  const idle = describeUnifiedTrayTrigger({ runningCount: 0, unreadCount: 0, hasError: false })
  expect(idle).toMatchObject({ icon: 'bell', countText: null, showDot: false, idle: true, ariaLabel: '活动与通知' })

  const running = describeUnifiedTrayTrigger({ runningCount: 2, unreadCount: 0, hasError: false })
  expect(running).toMatchObject({ icon: 'activity', countText: '2', countTone: 'active', showDot: false, idle: false })
  expect(running.ariaLabel).toContain('2 项进行中')

  const runningWithUnread = describeUnifiedTrayTrigger({ runningCount: 1, unreadCount: 3, hasError: false })
  expect(runningWithUnread).toMatchObject({ icon: 'activity', countText: '1', showDot: true, dotTone: 'accent', idle: false })
  expect(runningWithUnread.ariaLabel).toContain('3 条未读')

  const unreadOnly = describeUnifiedTrayTrigger({ runningCount: 0, unreadCount: 4, hasError: false })
  expect(unreadOnly).toMatchObject({ icon: 'bell', countText: '4', countTone: 'accent', showDot: false, idle: false })

  const errorUnread = describeUnifiedTrayTrigger({ runningCount: 0, unreadCount: 1, hasError: true })
  expect(errorUnread).toMatchObject({ icon: 'bell', countText: '1', countTone: 'error', idle: false })

  const capped = describeUnifiedTrayTrigger({ runningCount: 120, unreadCount: 0, hasError: false })
  expect(capped.countText).toBe('99+')
})

test('打开统一托盘时智能定位默认 Tab：有进行中落「进行中」，仅未读落「通知历史」，否则沿用上次或「进行中」', () => {
  expect(resolveUnifiedTrayTab({ runningCount: 2, unreadCount: 5, lastTab: 'history' })).toBe('activity')
  expect(resolveUnifiedTrayTab({ runningCount: 0, unreadCount: 2, lastTab: 'activity' })).toBe('history')
  expect(resolveUnifiedTrayTab({ runningCount: 0, unreadCount: 0, lastTab: 'history' })).toBe('history')
  expect(resolveUnifiedTrayTab({ runningCount: 0, unreadCount: 0, lastTab: null })).toBe('activity')

  // Explicit command target always overrides automatic heuristics.
  expect(resolveUnifiedTrayTab({ runningCount: 3, unreadCount: 0, lastTab: 'activity', requested: 'history' })).toBe('history')
  expect(resolveUnifiedTrayTab({ runningCount: 0, unreadCount: 4, lastTab: 'history', requested: 'activity' })).toBe('activity')
})

test('命令 aether.services.activity 与 aether.services.history 均打开统一托盘并切到对应 Tab，旧 variant 保持兼容', () => {
  const idleState = { runningCount: 0, unreadCount: 0, lastTab: null as null, hasVisibleContent: false }

  expect(resolveOpenTrayRequest('unified', 'activity', idleState)).toEqual({ action: 'open', tab: 'activity' })
  expect(resolveOpenTrayRequest('unified', 'history', idleState)).toEqual({ action: 'open', tab: 'history' })
  expect(resolveOpenTrayRequest('unified', 'unified', { runningCount: 0, unreadCount: 2, lastTab: null, hasVisibleContent: true }))
    .toEqual({ action: 'open', tab: 'history' })
  expect(resolveOpenTrayRequest('unified', 'services', idleState)).toEqual({ action: 'ignore' })

  // Backward compatibility for standalone activity / history / services variants.
  expect(resolveOpenTrayRequest('activity', 'activity', { ...idleState, hasVisibleContent: true })).toEqual({ action: 'open' })
  expect(resolveOpenTrayRequest('activity', 'activity', idleState)).toEqual({ action: 'toast', message: '暂无活动或消息' })
  expect(resolveOpenTrayRequest('history', 'history', idleState)).toEqual({ action: 'toast', message: '暂无消息历史' })
  expect(resolveOpenTrayRequest('history', 'activity', idleState)).toEqual({ action: 'ignore' })
})

test('清空通知历史仅清除 notification 记录，不影响会话服务历史', () => {
  clearActivityHistory()
  const finishedService: ServiceItem = {
    id: 'command:job-1', kind: 'command', label: 'npm run dev', detail: '/workspace',
    status: 'cancelled', statusLabel: '已停止', active: false, attention: false,
    tone: 'quiet', updatedAt: 100, revision: 1
  }
  const readNotification: ServiceNotification = {
    id: 'notice-1:completed:1', serviceId: 'plugin:sample:notice-1', label: '构建完成', detail: '已输出',
    status: 'completed', statusLabel: '已完成', tone: 'quiet', updatedAt: 200, read: true
  }
  const noticeItem: ServiceItem = {
    id: readNotification.serviceId, kind: 'plugin', label: readNotification.label, detail: readNotification.detail,
    status: 'completed', statusLabel: '已完成', active: false, attention: false,
    tone: 'quiet', updatedAt: 200, revision: 1
  }

  rememberServiceHistory(finishedService, 'task-a')
  rememberNotificationHistory(noticeItem, readNotification)
  expect(getActivityHistory().map(entry => entry.kind).sort()).toEqual(['notification', 'service'])

  clearNotificationHistory()
  expect(getActivityHistory().map(entry => [entry.kind, entry.id])).toEqual([['service', 'command:job-1']])
  clearActivityHistory()
})
