import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { conversationFileLink } from '../file-link-target'

class FakeElement {}
const originalElement = globalThis.Element

beforeEach(() => {
  globalThis.Element = FakeElement as unknown as typeof Element
})

afterEach(() => {
  globalThis.Element = originalElement
})

function makeAnchor(href: string, literal?: string): HTMLAnchorElement {
  const attrs = new Map<string, string>([['href', href]])
  if (literal !== undefined) attrs.set('data-work-file-path', literal)
  const anchor = Object.assign(new FakeElement(), {
    getAttribute: (name: string) => attrs.get(name) ?? null,
    closest: (selector: string) => (selector === 'a' ? anchor : null)
  }) as unknown as HTMLAnchorElement
  return anchor
}

describe('conversationFileLink', () => {
  it('normalizes harmless relative dot segments in markdown file links', () => {
    const anchor = makeAnchor('./.e2e-tmp/peer-mesh-dual-e2e/01-host-realtime-paired.png')
    expect(conversationFileLink(anchor, 'task-1', 'http://127.0.0.1:8787')).toEqual({
      anchor,
      target: { kind: 'file', path: '.e2e-tmp/peer-mesh-dual-e2e/01-host-realtime-paired.png' }
    })

    const nested = makeAnchor('.\\./dir/./shot.png:12:4')
    expect(conversationFileLink(nested, 'task-1', 'http://127.0.0.1:8787')).toEqual({
      anchor: nested,
      target: { kind: 'file', path: 'dir/shot.png' },
      line: 12,
      column: 4
    })
  })

  it('normalizes data-work-file-path literals and keeps parent traversal untouched for downstream rejection', () => {
    const literal = makeAnchor('./.e2e-tmp/shot.png', './.e2e-tmp/shot.png')
    expect(conversationFileLink(literal, 'task-1', 'http://127.0.0.1:8787')).toEqual({
      anchor: literal,
      target: { kind: 'file', path: '.e2e-tmp/shot.png' }
    })

    const traversal = makeAnchor('./../secret.png')
    expect(conversationFileLink(traversal, 'task-1', 'http://127.0.0.1:8787')).toEqual({
      anchor: traversal,
      target: { kind: 'file', path: '../secret.png' }
    })
  })
})
