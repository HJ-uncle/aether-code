/**
 * 纯函数用例：验证共享提示条关闭状态（dismissed-value）的值匹配、清空重置与作用域切换语义。
 */
import { expect, test } from '@playwright/test'
import { isNoticeDismissed, reconcileDismissedNotice, type DismissedNoticeEntry } from '../src/renderer/src/ui/dismissed-value'

test.describe('inline-notice dismissal state', () => {
  test('仅在相同作用域且相同非空值时视为已关闭，值变更或清空后自动恢复显示', () => {
    const dismissed: DismissedNoticeEntry<string> = { scope: 'tab-1', value: 'network error' }

    expect(isNoticeDismissed(dismissed, 'network error', 'tab-1')).toBe(true)
    expect(isNoticeDismissed(dismissed, 'another error', 'tab-1')).toBe(false)
    expect(isNoticeDismissed(dismissed, 'network error', 'tab-2')).toBe(false)
    expect(isNoticeDismissed(dismissed, '', 'tab-1')).toBe(false)
    expect(isNoticeDismissed(dismissed, null, 'tab-1')).toBe(false)
    expect(isNoticeDismissed(null, 'network error', 'tab-1')).toBe(false)
  })

  test('错误恢复为空后 reconcile 清空旧记录，后续再次出现相同错误可重新弹出', () => {
    const dismissed: DismissedNoticeEntry<string> = { scope: 'session-a', value: 'sync failed' }

    expect(reconcileDismissedNotice(dismissed, 'sync failed', 'session-a')).toBe(dismissed)
    const afterCleared = reconcileDismissedNotice(dismissed, '', 'session-a')
    expect(afterCleared).toBeNull()
    expect(isNoticeDismissed(afterCleared, 'sync failed', 'session-a')).toBe(false)

    // 切换作用域或出现不同错误值时同样清除过期的已关闭记录
    expect(reconcileDismissedNotice(dismissed, 'sync failed', 'session-b')).toBeNull()
    expect(reconcileDismissedNotice(dismissed, 'new failure', 'session-a')).toBeNull()
  })
})
