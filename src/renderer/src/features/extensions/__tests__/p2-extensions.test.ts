import { describe, expect, it } from 'vitest'
import { remoteRequestError } from '../../../../../main/engine/protocol'
import {
  evaluateVisibleWhen,
  parseNativeDocument,
  readSafeStatePath,
  resolveNativeArgs,
  setSafeStatePath,
} from '../native-document'

describe('P2 frontend extension upgrades (WP-22 / WP-23 / WP-24)', () => {
  it('WP-22: parses Native v2 documents, resolves $state/$item/$field bindings safely, and blocks prototype pollution', () => {
    const doc = parseNativeDocument(JSON.stringify({
      version: 2,
      initialState: { board: { status: '就绪', items: [{ id: 't1', title: '任务 1' }] } },
      onMount: { tool: 'list_items', args: {}, resultTarget: 'board' },
      root: {
        type: 'stack',
        children: [
          { type: 'badge', textFrom: 'board.status', variant: 'success' },
          {
            type: 'list',
            itemsFrom: 'board.items',
            searchable: true,
            itemAction: { tool: 'inspect', args: { id: { $item: 'id' }, status: { $state: 'board.status' }, note: { $field: 'note' } }, resultTarget: 'selected' },
          },
          { type: 'input', bind: 'note', value: 'hi' },
          { type: 'progress', valueFrom: 'progress.pct', max: 100 },
        ],
      },
    }))
    expect(doc.version).toBe(2)

    const nextState = setSafeStatePath({ board: { status: '就绪' } }, 'selected.id', 't1')
    expect(readSafeStatePath(nextState, 'selected.id')).toBe('t1')
    expect(evaluateVisibleWhen({ stateKey: 'selected.id', equals: 't1' }, nextState)).toBe(true)
    expect(evaluateVisibleWhen({ stateKey: 'selected.id', equals: 't2' }, nextState)).toBe(false)

    const resolved = resolveNativeArgs(
      { id: { $item: 'id' }, status: { $state: 'board.status' }, note: { $field: 'note' } },
      { note: 'hello' },
      nextState,
      { id: 't1' },
    )
    expect(resolved).toEqual({ id: 't1', status: '就绪', note: 'hello' })

    // Prototype pollution path must be rejected by validator
    expect(() => parseNativeDocument(JSON.stringify({
      version: 2,
      root: { type: 'text', textFrom: 'constructor.prototype' },
    }))).toThrow()
  })

  it('WP-23 & WP-24: allows remote engine routes for market discovery and plugin ZIP export while rejecting invalid methods', () => {
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/market/sources')).toBeNull()
    expect(remoteRequestError('remote', 'PUT', '/api/v1/plugins/market/sources')).toBeNull()
    expect(remoteRequestError('remote', 'DELETE', '/api/v1/plugins/market/sources')).not.toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/market/catalogue?refresh=1')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/plugins/market/preview')).toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/my-plugin/export')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/plugins/my-plugin/export')).not.toBeNull()
  })
})
