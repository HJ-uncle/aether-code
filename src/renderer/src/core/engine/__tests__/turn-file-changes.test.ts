import { describe, expect, it } from 'vitest'
import type { EngineFileChange } from '@shared/ipc'
import type { ChatMessage } from '../useChat'
import { reducePayload } from '../chat-payload'
import { collectTurnFileChanges, mergeFileChanges } from '../tool-file-changes'

function createAssistantMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    thinking: '',
    tools: [],
    items: [],
    status: 'streaming',
    createdAt: 1700000000000,
    ...overrides
  }
}

function makeChange(overrides: Partial<EngineFileChange> & { id: string; path: string }): EngineFileChange {
  return {
    sessionId: 'sess-1',
    kind: 'write',
    oldContent: 'before',
    newContent: 'after',
    truncated: false,
    status: 'pending',
    createdAt: 1700000001000,
    ...overrides
  }
}

describe('collectTurnFileChanges and fileChange SSE aggregation', () => {
  it('returns 0 files when the turn has no file changes and no completed file mutation tools', () => {
    const msg = createAssistantMessage({
      tools: [
        { id: 't1', name: 'read_file', args: '{"path":"src/a.ts"}', result: 'ok', state: 'done' },
        { id: 't2', name: 'write_file', args: '{"path":"src/b.ts"}', result: '', state: 'running' },
        { id: 't3', name: 'edit_file', args: '{"path":"src/c.ts"}', result: '', state: 'error', error: 'denied' }
      ]
    })
    const summary = collectTurnFileChanges(msg)
    expect(summary.totalFiles).toBe(0)
    expect(summary.files).toEqual([])
  })

  it('aggregates live fileChange SSE frames onto message.fileChanges and deduplicates repeated edits', () => {
    let msg = createAssistantMessage()
    msg = reducePayload(msg, {
      toolStart: { id: 'call-1', name: 'write_file', args: '{"path":"src/new.ts"}' }
    })
    msg = reducePayload(msg, {
      fileChange: makeChange({
        id: 'fc-1',
        toolCallId: 'call-1',
        path: 'src/new.ts',
        kind: 'write',
        oldContent: null,
        newContent: 'export const x = 1'
      })
    })
    msg = reducePayload(msg, {
      fileChange: makeChange({
        id: 'fc-2',
        toolCallId: 'call-1',
        path: 'src/new.ts',
        kind: 'write',
        oldContent: 'export const x = 1',
        newContent: 'export const x = 2'
      })
    })
    // Unlinked fileChange (e.g. from command execution) still updates turn summary
    msg = reducePayload(msg, {
      fileChange: makeChange({
        id: 'fc-3',
        path: 'src/old.ts',
        kind: 'delete',
        oldContent: 'legacy',
        newContent: null
      })
    })

    const summary = collectTurnFileChanges(msg)
    expect(summary.totalFiles).toBe(2)
    expect(summary.createdCount).toBe(1)
    expect(summary.deletedCount).toBe(1)
    expect(summary.modifiedCount).toBe(0)
    expect(summary.files).toEqual([
      { path: 'src/new.ts', kind: 'created', count: 2 },
      { path: 'src/old.ts', kind: 'deleted', count: 1 }
    ])
  })

  it('falls back to completed write_file/edit_file/delete_file args when fileChange envelopes are absent', () => {
    const msg = createAssistantMessage({
      tools: [
        { id: 't1', name: 'write_file', args: JSON.stringify({ path: 'docs/readme.md' }), result: 'ok', state: 'done' },
        {
          id: 't2',
          name: 'edit_file',
          args: JSON.stringify({ files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] }),
          result: 'ok',
          state: 'done'
        },
        { id: 't3', name: 'delete_file', args: JSON.stringify({ path: 'src/obsolete.ts' }), result: 'ok', state: 'done' }
      ]
    })

    const summary = collectTurnFileChanges(msg)
    expect(summary.totalFiles).toBe(4)
    expect(summary.modifiedCount).toBe(3)
    expect(summary.deletedCount).toBe(1)
    expect(summary.files.map((item) => item.path)).toEqual([
      'docs/readme.md',
      'src/a.ts',
      'src/b.ts',
      'src/obsolete.ts'
    ])
  })

  it('includes commandJob.changes fallback and filters foreign sessions when sessionId is provided', () => {
    const msg = createAssistantMessage({
      fileChanges: [
        makeChange({ id: 'fc-foreign', sessionId: 'other-session', path: 'src/foreign.ts', oldContent: null, newContent: 'x' })
      ],
      tools: [
        {
          id: 'cmd-1',
          name: 'execute_cmd',
          args: '{}',
          result: 'ok',
          state: 'done',
          commandJob: {
            sessionId: 'sess-1',
            changes: [
              makeChange({ id: 'fc-cmd-1', sessionId: 'sess-1', path: 'src/generated.ts', oldContent: null, newContent: 'export const ok = true' })
            ]
          }
        },
        {
          id: 'cmd-2',
          name: 'execute_cmd',
          args: '{}',
          result: 'ok',
          state: 'done',
          commandJob: {
            sessionId: 'other-session',
            changes: [
              makeChange({ id: 'fc-cmd-foreign', sessionId: 'other-session', path: 'src/other.ts', oldContent: null, newContent: 'no' })
            ]
          }
        }
      ]
    })

    const summary = collectTurnFileChanges({ fileChanges: msg.fileChanges, tools: msg.tools, sessionId: 'sess-1' })
    expect(summary.totalFiles).toBe(1)
    expect(summary.createdCount).toBe(1)
    expect(summary.files).toEqual([{ path: 'src/generated.ts', kind: 'created', count: 1 }])
  })

  it('includes parent-owned child producer changes in child transcripts and respects isNew/deferredContent', () => {
    const summary = collectTurnFileChanges({
      sessionId: 'child',
      receiptParentSessionId: 'parent',
      fileChanges: [
        makeChange({
          id: 'fc-child-new',
          sessionId: 'parent',
          producerChildSessionId: 'child',
          path: 'src/new-helper.ts',
          oldContent: null,
          newContent: 'export const a = 1',
          isNew: true
        }),
        makeChange({
          id: 'fc-child-deferred-mod',
          sessionId: 'parent',
          producerChildSessionId: 'child',
          path: 'src/existing.ts',
          oldContent: null,
          newContent: null,
          deferredContent: true,
          isNew: false
        }),
        makeChange({
          id: 'fc-child-deferred-new',
          sessionId: 'parent',
          producerChildSessionId: 'child',
          path: 'src/large-new.ts',
          oldContent: null,
          newContent: null,
          deferredContent: true,
          isNew: true
        }),
        makeChange({
          id: 'fc-sibling',
          sessionId: 'parent',
          producerChildSessionId: 'sibling',
          path: 'src/sibling.ts',
          oldContent: null,
          newContent: 'no',
          isNew: true
        }),
        makeChange({
          id: 'fc-parent',
          sessionId: 'parent',
          path: 'src/parent.ts',
          oldContent: 'a',
          newContent: 'b'
        })
      ],
      tools: [
        {
          id: 'cmd-child',
          name: 'execute_cmd',
          args: '{}',
          state: 'done',
          commandJob: {
            sessionId: 'parent',
            changes: [
              makeChange({
                id: 'fc-cmd-child',
                sessionId: 'parent',
                producerChildSessionId: 'child',
                path: 'src/cmd-out.ts',
                oldContent: null,
                newContent: 'ok',
                isNew: true
              }),
              makeChange({
                id: 'fc-cmd-sibling',
                sessionId: 'parent',
                producerChildSessionId: 'sibling',
                path: 'src/cmd-sibling.ts',
                oldContent: null,
                newContent: 'nope',
                isNew: true
              })
            ]
          }
        }
      ]
    })

    expect(summary.totalFiles).toBe(4)
    expect(summary.createdCount).toBe(3)
    expect(summary.modifiedCount).toBe(1)
    expect(summary.files).toEqual([
      { path: 'src/new-helper.ts', kind: 'created', count: 1 },
      { path: 'src/existing.ts', kind: 'modified', count: 1 },
      { path: 'src/large-new.ts', kind: 'created', count: 1 },
      { path: 'src/cmd-out.ts', kind: 'created', count: 1 }
    ])
  })

  it('preserves existing full snapshot when merged with a deferredContent summary', () => {
    const full = makeChange({
      id: 'fc-1',
      path: 'src/a.ts',
      oldContent: 'old',
      newContent: 'new',
      deferredContent: false
    })
    const deferred = makeChange({
      id: 'fc-1',
      path: 'src/a.ts',
      oldContent: null,
      newContent: null,
      deferredContent: true
    })
    const merged = mergeFileChanges(full, deferred)
    expect(merged).toHaveLength(1)
    expect(merged[0].oldContent).toBe('old')
    expect(merged[0].newContent).toBe('new')
    expect(merged[0].deferredContent).toBe(false)
  })
})
