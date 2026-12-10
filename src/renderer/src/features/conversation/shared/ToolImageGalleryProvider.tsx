import { createContext, useContext, useMemo, useRef, type JSX, type ReactNode } from 'react'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { toolPresentation } from './tool-presentation'
import { buildToolImageGallery, type ToolImageGalleryIndex } from './tool-image-gallery'

const GalleryContext = createContext<{ index: ToolImageGalleryIndex; active: boolean } | null>(null)
export const useToolImageGallery = (): { index: ToolImageGalleryIndex; active: boolean } | null => useContext(GalleryContext)

export function ToolImageGalleryProvider({ messages, source, sessionId, active = true, children }: {
  messages: readonly ChatMessage[]; source: number; sessionId: string; active?: boolean; children: ReactNode
}): JSX.Element {
  // Text/thinking streaming replaces the active message object while leaving
  // every message.tools array reference untouched. Reuse the gallery index until
  // a tool list or session scope actually changes so consumers skip re-renders.
  const cacheRef = useRef<{ source: number; sessionId: string; sources: readonly ToolActivity[][]; index: ToolImageGalleryIndex } | null>(null)
  const index = useMemo(() => {
    const previous = cacheRef.current
    if (
      previous &&
      previous.source === source &&
      previous.sessionId === sessionId &&
      previous.sources.length === messages.length &&
      messages.every((message, idx) => message.tools === previous.sources[idx])
    ) {
      return previous.index
    }
    const sources = messages.map(message => message.tools)
    const next = buildToolImageGallery(
      messages.flatMap(message => message.tools.filter(isVisibleToolActivity)
        .map(tool => ({ toolId: tool.id, toolName: tool.name, args: tool.args, result: toolPresentation(tool) }))),
      { source, sessionId }
    )
    cacheRef.current = { source, sessionId, sources, index: next }
    return next
  }, [messages, source, sessionId])
  const value = useMemo(() => ({ index, active }), [index, active])
  return <GalleryContext.Provider value={value}>{children}</GalleryContext.Provider>
}
