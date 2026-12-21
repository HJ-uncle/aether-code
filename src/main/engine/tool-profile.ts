export type ToolProfile = 'general'

export function toolProfileHeaders(_profile?: string): Record<string, string> {
  return { 'X-Aether-Run-Lifetime': 'durable' }
}
