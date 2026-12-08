/** Automatic session titles: prompt boundaries, response validation, and persistence. */
import { expect, test } from '@playwright/test'
import { mentionToken, type Mention } from '../src/renderer/src/features/conversation/shared/mention-context'
import { normalizeSessionState } from '../src/renderer/src/features/sessions/state'
import { parseGeneratedSessionTitle, sessionTaskTitle, sessionTitlePrompt } from '../src/renderer/src/features/sessions/task-title'

test('title prompt preserves authored text without chip labels, paths, or snapshots', () => {
  const prefix = 'Compare with '
  const reference: Mention = { source: 'code', displayText: 'Private file', path: 'private/file.ts',
    content: 'PRIVATE_SNAPSHOT', startLine: 3, endLine: 4 }
  const token = mentionToken(reference)
  const label = { ...reference, textOffset: prefix.length + token.length + 1 }
  const text = `${prefix}${token} ${token} and summarize the changes.`
  expect(sessionTitlePrompt(text, [label])).toBe(`${prefix}${token}   and summarize the changes.`)
  expect(sessionTitlePrompt(`${token}​`, [reference])).toBe('')
  expect(sessionTitlePrompt(`  ${'字'.repeat(1999)}😀尾部  `, [])).toBe('字'.repeat(1999))
  expect(sessionTaskTitle('  a\n b  ' + '字'.repeat(52))).toBe('a b ' + '字'.repeat(48))
})

test('title response accepts concise single-line text, not model formatting or commentary', () => {
  expect(parseGeneratedSessionTitle('  修复窗口缩放问题  ')).toBe('修复窗口缩放问题')
  expect(parseGeneratedSessionTitle('Fix the window resize issue')).toBe('Fix the window resize issue')
  expect(parseGeneratedSessionTitle('题'.repeat(50))).toBe('题'.repeat(50))
  for (const value of [undefined, {}, '', '题'.repeat(51), '标题：修复窗口', 'Title: Window resize', '标题\n说明',
    'A B', '```text\nTitle\n```', '[]', '{"title":"修复窗口"}', '“修复窗口”', '- 修复窗口', '## 修复窗口', '<think>…']) {
    expect(parseGeneratedSessionTitle(value)).toBeUndefined()
  }
})

test('reload keeps first-send eligibility only for unclaimed normal drafts', () => {
  const base = { title: '新任务', createdAt: 1, status: 'draft' }
  const restored = normalizeSessionState({ tasks: [
    { ...base, id: 'work-legacy' },
    { ...base, id: 'work-unstarted', autoTitle: 'eligible' },
    { ...base, id: 'work-rejected', status: 'error', autoTitle: 'eligible' },
    { ...base, id: 'work-in-flight', autoTitle: { runId: 'first-root' } },
    { ...base, id: 'work-manual', autoTitle: 'settled' },
    { ...base, id: 'work-fork', autoTitle: 'eligible', forkedFrom: { sourceSessionId: 'work-source', sourceTitle: '原会话', forkedAt: 1 } },
    { ...base, id: 'automation-task', autoTitle: 'eligible', origin: { kind: 'automation', jobId: 'job', runId: 'automation-root' } },
  ] })
  expect(restored.tasks.map(({ id, autoTitle }) => [id, autoTitle])).toEqual([
    ['work-legacy', undefined], ['work-unstarted', 'eligible'], ['work-rejected', 'eligible'], ['work-in-flight', 'settled'],
    ['work-manual', 'settled'], ['work-fork', 'settled'], ['automation-task', 'settled']
  ])
})
