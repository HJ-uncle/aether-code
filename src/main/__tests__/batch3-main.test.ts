import { describe, expect, it } from 'vitest'
import { openWithLaunchArguments } from '../open-with'
import { resolveTaskbarDownloadProgress } from '../window-taskbar'

describe('Batch 3 main helpers (#9 / #10)', () => {
  it('builds line/column goto arguments for editors and directory arguments for terminals (#9)', () => {
    expect(openWithLaunchArguments('vscode', 'D:\\repo\\app.ts', undefined, 'file', { line: 42, column: 7 })).toEqual([
      '--new-window',
      '--goto',
      'D:\\repo\\app.ts:42:7'
    ])
    expect(openWithLaunchArguments('jetbrains', 'D:\\repo\\app.ts', undefined, 'file', { line: 15 })).toEqual([
      '--line',
      '15',
      'D:\\repo\\app.ts'
    ])
    expect(openWithLaunchArguments('zed', 'D:\\repo\\app.ts', undefined, 'file', { line: 9, column: 3 })).toEqual([
      '--new',
      'D:\\repo\\app.ts:9:3'
    ])
    expect(openWithLaunchArguments('notepad-plus-plus', 'D:\\repo\\app.ts', undefined, 'file', { line: 12, column: 4 })).toEqual([
      '-n12',
      '-c4',
      'D:\\repo\\app.ts'
    ])
    expect(openWithLaunchArguments('windows-terminal', 'D:\\repo\\app.ts', undefined, 'file')).toEqual([
      '-d',
      'D:\\repo'
    ])
    expect(openWithLaunchArguments('powershell', 'D:\\repo', undefined, 'directory')).toEqual(['-NoExit'])
  })

  it('maps update download snapshots to Electron taskbar progress modes (#10)', () => {
    expect(resolveTaskbarDownloadProgress({ phase: 'downloading', receivedBytes: 50, totalBytes: 100 })).toEqual({
      progress: 0.5,
      mode: 'normal'
    })
    expect(resolveTaskbarDownloadProgress({ phase: 'downloading', receivedBytes: 50, totalBytes: null })).toEqual({
      progress: 2,
      mode: 'indeterminate'
    })
    expect(resolveTaskbarDownloadProgress({ phase: 'failed', receivedBytes: 50, totalBytes: 100 }, true)).toEqual({
      progress: 1,
      mode: 'error'
    })
    expect(resolveTaskbarDownloadProgress({ phase: 'failed', receivedBytes: 0, totalBytes: null }, false)).toEqual({
      progress: -1,
      mode: 'none'
    })
    expect(resolveTaskbarDownloadProgress({ phase: 'ready', receivedBytes: 100, totalBytes: 100 }, true)).toEqual({
      progress: -1,
      mode: 'none'
    })
  })
})
