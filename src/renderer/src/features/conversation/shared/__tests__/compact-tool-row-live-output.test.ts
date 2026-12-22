import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ToolActivity } from '@renderer/core/engine/useChat'

let mockedMemory: boolean | undefined

vi.mock('@renderer/core/app-context', () => ({ useApp: () => ({ engine: { snapshot: {} } }) }))
vi.mock('../useCollapseMemory', () => ({ useCollapseMemory: () => [mockedMemory, vi.fn()] }))

import { CompactToolRow } from '../CompactToolRow'

const runningCommand: ToolActivity = {
  id: 'cmd-1',
  name: 'execute_cmd',
  args: JSON.stringify({ command: 'npm', args: ['run', 'build'] }),
  state: 'running',
  result: '',
  liveOutput: '> aether-code@1.2.2 build\n> npm run docs:check\n'
}

describe('CompactToolRow live command output disclosure', () => {
  beforeEach(() => {
    mockedMemory = undefined
  })

  it.each([
    { quiet: true, defaultOpen: false, label: 'Work (quiet, defaultOpen=false)' },
    { quiet: true, defaultOpen: undefined, label: 'Work (quiet, defaultOpen=undefined)' },
    { quiet: false, defaultOpen: undefined, label: 'Code (default)' }
  ])('keeps running command live output collapsed by default in $label', ({ quiet, defaultOpen }) => {
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: runningCommand, quiet, defaultOpen }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('data-live-output="true"')
    expect(html).not.toContain('aether-code@1.2.2 build')
  })

  it('renders live command output inside logline__detail only when explicitly expanded', () => {
    mockedMemory = true
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: runningCommand, quiet: true, defaultOpen: false }))
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('class="logline__detail"')
    expect(html).toContain('data-live-output="true"')
    expect(html).toContain('aether-code@1.2.2 build')
  })

  it('does not render live output preview after the command settles', () => {
    mockedMemory = true
    const settled: ToolActivity = { ...runningCommand, state: 'done', result: 'ok', liveOutput: undefined }
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: settled, quiet: true, defaultOpen: false }))
    expect(html).not.toContain('data-live-output="true"')
  })
})
