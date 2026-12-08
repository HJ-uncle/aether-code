import { useLayoutEffect, type RefObject } from 'react'

/** Fit inline and docked inspectors to their conversation without clipping headers or actions. */
export function usePendingCardBodySpace(body: RefObject<HTMLDivElement | null>, page: string | number | null): void {
  useLayoutEffect(() => {
    const content = body.current
    const card = content?.closest<HTMLElement>('.work-pending')
    if (!content || !card) return
    const viewport = card.closest<HTMLElement>('.work-conversation__scroll, .chat__messages')
    const footer = viewport ? null : card.closest<HTMLElement>('.work-conversation__footer')
    const conversation = footer?.closest<HTMLElement>('.work-conversation') ?? null
    if (!viewport && (!footer || !conversation)) return
    // Window vh alone ignores both the composer and the trailing run status;
    // keep the card's heading, decision footer, and conversation reading space visible.
    const measure = (): void => {
      const cardBounds = card.getBoundingClientRect()
      const bodyBounds = content.getBoundingClientRect()
      let limit: number
      if (viewport) {
        if (!viewport.clientHeight) return
        const viewportTop = viewport.getBoundingClientRect().top + viewport.clientTop
        const tail = Math.max(0, viewport.scrollHeight - (cardBounds.bottom - viewportTop + viewport.scrollTop))
        const chrome = cardBounds.height - bodyBounds.height
        limit = Math.floor(viewport.clientHeight - tail - chrome - 16)
      } else if (footer && conversation) {
        if (!conversation.clientHeight) return
        // During the tray's 0fr -> 1fr entrance transition, footer's clipped height
        // lags behind trayInner's natural height; add back the clipped delta so
        // --pending-body-space stays stable instead of ballooning mid-animation.
        const trayInner = card.closest<HTMLElement>('.work-run-status-tray__inner')
        const trayClip = trayInner
          ? Math.max(0, trayInner.scrollHeight - trayInner.getBoundingClientRect().height)
          : 0
        const nonBodyFooter = footer.getBoundingClientRect().height + trayClip - bodyBounds.height
        const readingFloor = Math.min(180, Math.floor(conversation.clientHeight * 0.28))
        limit = Math.floor(conversation.clientHeight - readingFloor - nonBodyFooter - 12)
      } else {
        return
      }
      const available = `${Math.max(96, limit)}px`
      if (content.style.getPropertyValue('--pending-body-space') !== available) {
        content.style.setProperty('--pending-body-space', available)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(card)
    if (viewport) {
      observer.observe(viewport)
      const flow = card.closest('.chat__turn') ?? viewport.firstElementChild
      if (flow) observer.observe(flow)
    } else if (footer && conversation) {
      observer.observe(conversation)
      observer.observe(footer)
    }
    return () => observer.disconnect()
  }, [body, page])
}
