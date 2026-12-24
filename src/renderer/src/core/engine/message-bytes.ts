import type { ChatMessage } from './useChat'

/** Approximate retained strings without serializing a message tree on the scroll path. */
export function estimateMessageBytes(message: ChatMessage): number {
  let bytes = 256 + message.content.length * 2 + message.thinking.length * 2
  for (const tool of message.tools) {
    bytes += 128 + tool.args.length * 2 + tool.result.length * 2
    if (tool.error) bytes += tool.error.length * 2
  }
  if (message.items) {
    for (const item of message.items) {
      bytes += 64
      if (item.kind === 'content' || item.kind === 'thinking') bytes += item.text.length * 2
    }
  }
  return bytes
}
