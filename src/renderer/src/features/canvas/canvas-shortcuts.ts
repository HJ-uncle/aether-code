export interface CanvasShortcutItem {
  readonly id: string
  readonly label: string
  /** Each entry is a key sequence joined by "+"; multiple entries represent alternatives separated by "/". */
  readonly combos: readonly (readonly string[])[]
}

export interface CanvasShortcutGroup {
  readonly id: string
  readonly title: string
  readonly items: readonly CanvasShortcutItem[]
}

export interface CanvasShortcutTitles {
  readonly pan: string
  readonly select: string
  readonly undo: string
  readonly clearSelection: string
  readonly zoomOut: string
  readonly zoomIn: string
  readonly fit: string
  readonly shortcuts: string
}

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
}

export function primaryModifierKey(mac = isMacPlatform()): string {
  return mac ? '⌘' : 'Ctrl'
}

export function canvasShortcutTitles(mac = isMacPlatform()): CanvasShortcutTitles {
  const mod = primaryModifierKey(mac)
  return {
    pan: '平移模式（H / 按住空格临时平移）',
    select: '框选模式（V / 按住 Shift 拖拽框选）',
    undo: `撤销移除（${mod}+Z）`,
    clearSelection: '取消选择（Esc）',
    zoomOut: '缩小（−）',
    zoomIn: '放大（+）',
    fit: '适应全部（0）',
    shortcuts: '画布快捷键（?）'
  }
}

export function canvasShortcutGroups(mac = isMacPlatform()): readonly CanvasShortcutGroup[] {
  const mod = primaryModifierKey(mac)
  return [
    {
      id: 'view',
      title: '视图与导航',
      items: [
        { id: 'pan', label: '平移模式 / 临时平移', combos: [['H'], ['Space', '拖拽']] },
        { id: 'zoom', label: '缩放画布', combos: [['+'], ['-'], ['滚轮']] },
        { id: 'fit', label: '适应全部内容', combos: [['0']] },
        { id: 'pan-arrows', label: '平移视口（无选中时）', combos: [['方向键'], ['Shift', '方向键']] },
        { id: 'wheel-mod', label: '横向平移 / 强制缩放', combos: [['Shift', '滚轮'], [mod, '滚轮']] }
      ]
    },
    {
      id: 'selection',
      title: '选择与编排',
      items: [
        { id: 'select', label: '框选模式 / 临时框选', combos: [['V'], ['Shift', '拖拽']] },
        { id: 'multi-select', label: '追加框选 / 切换多选', combos: [[mod, '框选'], [mod, '点击']] },
        { id: 'select-all', label: '全选全部卡片', combos: [[mod, 'A']] },
        { id: 'nudge', label: '微调选中卡片（8px / 32px）', combos: [['方向键'], ['Shift', '方向键']] },
        { id: 'remove-undo', label: '移除所选 / 撤销移除', combos: [['Delete'], ['Backspace'], [mod, 'Z']] },
        { id: 'clear-selection', label: '取消选择', combos: [['Esc']] }
      ]
    },
    {
      id: 'cards',
      title: '卡片与媒体',
      items: [
        { id: 'open-card', label: '进入便签 / 打开原图或预览', combos: [['Enter'], ['双击']] },
        { id: 'prepare-note', label: '便签直接准备出图', combos: [[mod, 'Enter']] },
        { id: 'context-menu', label: '打开卡片操作菜单', combos: [['Shift', 'F10'], ['右键']] },
        { id: 'media-seek', label: '音视频进度微调（聚焦进度条时）', combos: [['←'], ['→'], ['Home'], ['End']] }
      ]
    }
  ]
}
