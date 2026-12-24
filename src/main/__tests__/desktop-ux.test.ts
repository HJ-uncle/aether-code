import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  blockerSeq: 1,
  startedBlockers: new Set<number>(),
  notifications: [] as Array<{
    options: { title?: string; body?: string; silent?: boolean }
    handlers: Map<string, (...args: unknown[]) => void>
    shown: boolean
  }>,
  notificationSupported: true,
  dialogResponse: 0,
  dialogCalls: 0,
  powerHandlers: new Map<string, () => void>(),
  displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  fileIconEmpty: false
}))

vi.mock('electron', () => {
  class MockNotification {
    static isSupported(): boolean {
      return mockState.notificationSupported
    }
    private record: (typeof mockState.notifications)[number]
    constructor(options: { title?: string; body?: string; silent?: boolean }) {
      this.record = { options, handlers: new Map(), shown: false }
      mockState.notifications.push(this.record)
    }
    on(event: string, listener: (...args: unknown[]) => void): this {
      this.record.handlers.set(event, listener)
      return this
    }
    show(): void {
      this.record.shown = true
    }
  }
  return {
    app: {
      getFileIcon: vi.fn(async () => ({ isEmpty: () => mockState.fileIconEmpty }))
    },
    dialog: {
      showMessageBoxSync: vi.fn(() => {
        mockState.dialogCalls += 1
        return mockState.dialogResponse
      })
    },
    nativeImage: {
      createFromDataURL: vi.fn(() => ({ isEmpty: () => false }))
    },
    Notification: MockNotification,
    powerMonitor: {
      on: vi.fn((event: string, fn: () => void) => {
        mockState.powerHandlers.set(event, fn)
      })
    },
    powerSaveBlocker: {
      start: vi.fn(() => {
        const id = mockState.blockerSeq++
        mockState.startedBlockers.add(id)
        return id
      }),
      stop: vi.fn((id: number) => {
        mockState.startedBlockers.delete(id)
      }),
      isStarted: vi.fn((id: number) => mockState.startedBlockers.has(id))
    },
    screen: {
      getAllDisplays: vi.fn(() => mockState.displays),
      getDisplayMatching: vi.fn(() => mockState.displays[0])
    }
  }
})

import { writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clampWindowBoundsToWorkArea,
  clearRunningTasksForOwner,
  confirmCloseWithRunningTasks,
  disposeDesktopUx,
  hasVisibleDisplayOverlap,
  isPowerSaveBlockerActive,
  setRunningTaskCountForOwner,
  showDesktopNotification,
  startNativeFileDrag
} from '../desktop-ux'
import { IPC } from '../../shared/ipc'

describe('desktop-ux (#1, #2, #5, #6)', () => {
  beforeEach(() => {
    disposeDesktopUx()
    mockState.notifications.length = 0
    mockState.notificationSupported = true
    mockState.dialogResponse = 0
    mockState.dialogCalls = 0
    mockState.powerHandlers.get('unlock-screen')?.()
    mockState.powerHandlers.get('resume')?.()
  })

  it('acquires powerSaveBlocker while tasks run and releases when all finish (#1)', () => {
    expect(isPowerSaveBlockerActive()).toBe(false)
    setRunningTaskCountForOwner(1, 2)
    expect(isPowerSaveBlockerActive()).toBe(true)
    setRunningTaskCountForOwner(2, 1)
    expect(isPowerSaveBlockerActive()).toBe(true)
    clearRunningTasksForOwner(1)
    expect(isPowerSaveBlockerActive()).toBe(true)
    setRunningTaskCountForOwner(2, 0)
    expect(isPowerSaveBlockerActive()).toBe(false)
  })

  it('confirms window close only when tasks are running and not quitting (#6a)', () => {
    const fakeWin = { isDestroyed: () => false } as unknown as Electron.BrowserWindow
    expect(confirmCloseWithRunningTasks(fakeWin, false)).toBe(true)
    expect(mockState.dialogCalls).toBe(0)

    setRunningTaskCountForOwner(1, 1)
    mockState.dialogResponse = 0 // user cancels close ("继续运行")
    expect(confirmCloseWithRunningTasks(fakeWin, false)).toBe(false)
    expect(mockState.dialogCalls).toBe(1)

    mockState.dialogResponse = 1 // user confirms close ("仍然关闭")
    expect(confirmCloseWithRunningTasks(fakeWin, false)).toBe(true)
    expect(confirmCloseWithRunningTasks(fakeWin, true)).toBe(true)
  })

  it('clamps off-screen window bounds back inside display workArea (#6b)', () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1040 }
    const offscreen = { x: 3200, y: -200, width: 1440, height: 900 }
    expect(hasVisibleDisplayOverlap(offscreen, [primary])).toBe(false)
    const clamped = clampWindowBoundsToWorkArea(offscreen, primary)
    expect(clamped.y).toBeGreaterThanOrEqual(primary.y)
    expect(clamped.x).toBeLessThanOrEqual(primary.x + primary.width - 160)
    expect(hasVisibleDisplayOverlap(clamped, [primary])).toBe(true)
  })

  it('skips notifications when focused, shows when unfocused/locked, and focuses session on click (#2)', () => {
    const send = vi.fn()
    const restore = vi.fn()
    const show = vi.fn()
    const focus = vi.fn()
    let focused = true
    let minimized = false
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => minimized,
      isFocused: () => focused,
      restore,
      show,
      focus,
      webContents: { send }
    } as unknown as Electron.BrowserWindow

    // Focused window skips unfocused-mode notification
    expect(
      showDesktopNotification(fakeWin, {
        kind: 'completed',
        sessionId: 'sess-1',
        title: '任务已完成',
        body: '测试会话',
        mode: 'unfocused'
      }).shown
    ).toBe(false)

    // Unfocused window shows notification and emits session click payload
    focused = false
    minimized = true
    expect(
      showDesktopNotification(fakeWin, {
        kind: 'approval',
        sessionId: 'sess-2',
        title: '任务等待确认',
        body: '需要审批',
        mode: 'unfocused'
      }).shown
    ).toBe(true)
    expect(mockState.notifications).toHaveLength(1)
    expect(mockState.notifications[0].shown).toBe(true)

    mockState.notifications[0].handlers.get('click')?.()
    expect(restore).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(IPC.event.desktopNotificationClicked, {
      sessionId: 'sess-2',
      kind: 'approval'
    })

    // Screen locked overrides focused window check
    focused = true
    minimized = false
    mockState.powerHandlers.get('lock-screen')?.()
    expect(
      showDesktopNotification(fakeWin, {
        kind: 'completed',
        sessionId: 'sess-3',
        title: '锁屏期间完成',
        body: '会话3',
        mode: 'unfocused'
      }).shown
    ).toBe(true)
  })

  it('starts native file drag only for existing absolute files (#5)', async () => {
    const startDrag = vi.fn()
    const wc = { isDestroyed: () => false, startDrag } as unknown as Electron.WebContents

    expect(await startNativeFileDrag(wc, 'relative/file.txt')).toBe(false)
    expect(await startNativeFileDrag(wc, join(tmpdir(), 'definitely-missing-aether-drag.txt'))).toBe(false)
    expect(startDrag).not.toHaveBeenCalled()

    const file = join(tmpdir(), `aether-drag-test-${Date.now()}.txt`)
    writeFileSync(file, 'hello')
    try {
      expect(await startNativeFileDrag(wc, file)).toBe(true)
      expect(startDrag).toHaveBeenCalledTimes(1)
      expect(startDrag.mock.calls[0][0].file).toBe(file)
    } finally {
      rmSync(file, { force: true })
    }
  })
})
