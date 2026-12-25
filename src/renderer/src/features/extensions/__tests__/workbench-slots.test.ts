import { describe, expect, it } from 'vitest'
import {
  matchDiffFilePatterns,
  parseDiffAnnotationOutput,
  parseNativeFragment,
  resolveSlotSummaryTemplate,
} from '../native-document'
import {
  buildBoundedDiffHunks,
  buildToolResultProjection,
  effectiveFenceDefaultView,
  evaluateStaticDiffRules,
} from '../workbench-slots'
import type { ExtensionContribution, ExtensionContext, ExtensionIdentity, PluginDiffAnnotationContribution } from '../types'
import { extensionHostContext } from '../interactions'
import { ExtensionRegistry } from '../registry'
import { buildSelectionMenuItems } from '../../conversation/shared/SelectionQuoteBar'
import { filterResourceItems, groupResourceItems, type ResourceItem } from '../../conversation/shared/picker-boundary'

const identity: ExtensionIdentity = {
  pluginId: 'demo-slot',
  revision: 1,
  hash: 'sha256:abc',
  source: 1,
  instanceId: 'inst-1',
}

describe('Client NativeFragment & 3 Workbench Slots contracts', () => {
  it('validates NativeFragment strict subset (disallows onMount, form inputs, stream, excess nodes/depth)', () => {
    const valid = parseNativeFragment(JSON.stringify({
      version: 2,
      root: {
        type: 'stack',
        children: [
          { type: 'heading', text: '概览' },
          { type: 'badge', textFrom: 'result.status', variant: 'success' },
        ],
      },
    }))
    expect(valid.version).toBe(2)

    expect(() => parseNativeFragment(JSON.stringify({
      version: 2,
      onMount: { tool: 'x' },
      root: { type: 'text', text: 'no' },
    }))).toThrow()

    expect(() => parseNativeFragment(JSON.stringify({
      version: 2,
      root: { type: 'input', bind: 'a', label: 'A' },
    }))).toThrow()

    expect(() => parseNativeFragment(JSON.stringify({
      version: 2,
      root: { type: 'button', label: 'Run', action: { stream: 'ai.run', target: 'out' } },
    }))).toThrow()

    expect(() => parseNativeFragment({
      version: 2,
      root: { type: 'stack', children: Array.from({ length: 65 }, (_, i) => ({ type: 'text', text: String(i) })) },
    })).toThrow(/节点数/)
  })

  it('forces common programming and built-in preview fence languages to tab view', () => {
    const contrib = {
      id: 'f1',
      title: '预览',
      languages: ['ts', 'sql-plan'],
      renderer: 'native-template' as const,
      entry: 'ui/f.json',
      defaultView: 'preview' as const,
    }
    expect(effectiveFenceDefaultView(contrib, 'ts')).toBe('tab')
    expect(effectiveFenceDefaultView(contrib, 'svg')).toBe('tab')
    expect(effectiveFenceDefaultView(contrib, 'json')).toBe('tab')
    expect(effectiveFenceDefaultView(contrib, 'sql-plan')).toBe('preview')
  })

  it('safely projects tool result and interpolates collapsed summaryTemplate without expressions', () => {
    const proj = buildToolResultProjection({
      rawResult: JSON.stringify({ result: { amount: 120, currency: 'USD' }, artifacts: [{ path: 'out.csv' }] }),
      rawArgs: JSON.stringify({ from: 'CNY' }),
      status: 'done',
      durationMs: 42,
    })
    expect(resolveSlotSummaryTemplate('已换算 {{result.amount}} {{result.currency}} ({{result.missing}})', proj))
      .toBe('已换算 120 USD ()')
    expect(resolveSlotSummaryTemplate('{{__proto__.polluted}}', proj)).toBe('')
  })

  it('evaluates static diffAnnotation rules linearly, caps hunks at 128KiB, and bounds tool annotations at 50', () => {
    expect(matchDiffFilePatterns('src/app/main.ts', ['*.ts'])).toBe(true)
    expect(matchDiffFilePatterns('src/app/main.py', ['*.ts'])).toBe(false)
    expect(matchDiffFilePatterns('src/db/query.sql', ['src/**/*.sql'])).toBe(true)

    const provider: ExtensionContribution<PluginDiffAnnotationContribution> = {
      id: 'plugin:demo-slot:lint',
      localId: 'lint',
      title: '安全规则',
      identity,
      filePatterns: ['*.ts'],
      rules: [
        { contains: 'TODO_SECRET', lineKind: 'added', severity: 'warning', badge: '敏感标记', message: '请移除临时标记' },
      ],
    }
    const items = evaluateStaticDiffRules([provider], 'src/index.ts', [
      { kind: 'context', oldNo: 1, newNo: 1, text: 'const ok = 1' },
      { kind: 'add', newNo: 2, text: 'const k = "TODO_SECRET"' },
      { kind: 'remove', oldNo: 2, text: 'const old = "TODO_SECRET"' },
    ])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ side: 'modified', line: 2, severity: 'warning', badge: '敏感标记' })

    const bigLines = Array.from({ length: 4000 }, (_, i) => ({ kind: 'add' as const, newNo: i + 1, text: 'x'.repeat(60) }))
    const sliced = buildBoundedDiffHunks(bigLines)
    expect(sliced.truncated).toBe(true)

    const rawMany = {
      annotations: Array.from({ length: 65 }, (_, i) => ({
        side: 'modified', line: i + 1, severity: 'info', badge: `b${i}`, message: `msg ${i}`, command: i === 0 ? 'fix' : 'unknown',
      })),
    }
    const parsed = parseDiffAnnotationOutput(rawMany, 'demo-slot', 'lint', new Set(['fix']))
    expect(parsed.annotations).toHaveLength(50)
    expect(parsed.truncated).toBe(true)
    expect(parsed.annotations[0].command).toBe('fix')
    expect(parsed.annotations[1].command).toBeUndefined()
  })

  it('supports selection.actions, session.header, artifact.actions, slash commands, and artifact host context', () => {
    const hostCtx = extensionHostContext({
      sessionId: 's1',
      filePath: '/ws/out.md',
      artifactName: 'out.md',
      mimeType: 'text/markdown',
      selectionText: 'quoted text',
    })
    expect(hostCtx).toEqual({
      filePath: '/ws/out.md',
      selectionText: 'quoted text',
      artifactName: 'out.md',
      mimeType: 'text/markdown',
    })

    const registry = new ExtensionRegistry()
    registry.register({
      identity,
      contributes: {
        commands: [
          { id: 'sum', title: '总结会话', tool: 'run' },
          { id: 'quiet', title: '仅菜单', tool: 'run', slash: false },
        ],
        menus: [
          { id: 'sel', title: '翻译划词', location: 'selection.actions', command: 'sum' },
          { id: 'hdr', title: '总结', location: 'session.header', command: 'sum' },
          { id: 'art', title: '归档', location: 'artifact.actions', command: 'quiet' },
        ],
      },
    })
    const snap = registry.getSnapshot()
    expect(snap.menus.map(m => m.location)).toEqual(['artifact.actions', 'session.header', 'selection.actions'])
    expect(snap.commands.filter(c => c.slash !== false).map(c => c.localId)).toEqual(['sum'])

    let receivedContext: ExtensionContext | undefined
    const selectionMenu = buildSelectionMenuItems({
      rawText: '  hello plugin  ',
      onQuote: () => {},
      messageId: 'm-42',
      messageRole: 'assistant',
      extensionContext: { sessionId: 's-1', engineReady: true },
      pluginItems: [{
        id: 'plugin:demo:sel',
        label: '翻译划词',
        onSelect: () => {},
        onSelectWithContext: ctx => { receivedContext = ctx },
      }],
    })
    const pluginEntry = selectionMenu.find(item => item.id === 'plugin:plugin:demo:sel')
    expect(pluginEntry?.label).toBe('翻译划词')
    pluginEntry?.onSelect()
    expect(receivedContext).toMatchObject({
      sessionId: 's-1',
      selectionText: 'hello plugin',
      messageId: 'm-42',
      messageRole: 'assistant',
    })

    const resources: ResourceItem[] = [
      { kind: 'skill', id: 's1', label: '代码审查' },
      { kind: 'plugin-command', id: 'plugin:demo:sum', label: '总结会话', description: 'Demo · 执行插件命令' },
    ]
    const cmdOnly = filterResourceItems(resources, 'command 总结')
    expect(cmdOnly).toHaveLength(1)
    expect(cmdOnly[0].kind).toBe('plugin-command')
    const grouped = groupResourceItems(resources)
    expect(grouped.map(g => g.kind)).toEqual(['skill', 'plugin-command'])
  })
})
