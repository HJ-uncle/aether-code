import type { ITerminalAddon } from '@xterm/xterm'

/**
 * 终端滚动条状态插件：
 * 滚动后短暂显示滚动条，拖拽期间保持可见；区域及轨道悬停由 CSS 控制。
 */
export function createTerminalScrollbarAddon(): ITerminalAddon {
  let cleanup = (): void => {}
  return {
    activate(term) {
      const root = term.element
      if (!root) return
      const doc = root.ownerDocument
      let timer: ReturnType<typeof setTimeout> | undefined
      let dragging = false
      const show = (): void => {
        clearTimeout(timer)
        root.classList.add('terminal-scrolling')
        if (!dragging) {
          timer = setTimeout(() => root.classList.remove('terminal-scrolling'), 800)
        }
      }
      const startDrag = (event: PointerEvent): void => {
        if (
          event.button !== 0 ||
          !(event.target instanceof Element) ||
          !event.target.closest('.xterm-scrollable-element > .scrollbar')
        ) return
        dragging = true
        show()
      }
      const endDrag = (): void => {
        if (!dragging) return
        dragging = false
        show()
      }
      const subscription = term.onScroll(show)
      root.addEventListener('pointerdown', startDrag, true)
      doc.addEventListener('pointerup', endDrag)
      doc.addEventListener('pointercancel', endDrag)
      doc.defaultView?.addEventListener('blur', endDrag)
      cleanup = () => {
        clearTimeout(timer)
        subscription.dispose()
        root.removeEventListener('pointerdown', startDrag, true)
        doc.removeEventListener('pointerup', endDrag)
        doc.removeEventListener('pointercancel', endDrag)
        doc.defaultView?.removeEventListener('blur', endDrag)
        root.classList.remove('terminal-scrolling')
      }
    },
    dispose() {
      cleanup()
    }
  }
}
