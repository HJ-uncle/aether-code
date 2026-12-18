import { expect, test } from 'vitest'
import { sortSessionSidebarTasks } from '../sessions/sidebar-task'
import type { SessionTask } from '../sessions/state'

test('color order follows the palette, with pins first and unmarked sessions last in both directions', () => {
  const tasks = ['green', 'purple', 'orange', 'yellow', 'blue', 'red', undefined, 'blue', 'green'].map((labelColor, i) =>
    ({ labelColor, updatedAt: i, pinned: i === 8, createdAt: i }) as SessionTask)
  const order = (direction: 'asc' | 'desc') => sortSessionSidebarTasks(tasks, { field: 'color', direction }).map(t => t.createdAt)
  expect(order('asc')).toEqual([8, 5, 2, 3, 0, 7, 4, 1, 6])
  expect(order('desc')).toEqual([8, 1, 7, 4, 0, 3, 2, 5, 6])
  expect(tasks[0].createdAt).toBe(0)
})

test('activity includes run start; creation and natural title sorting are independent', () => {
  const tasks = [{ title: '任务10', updatedAt: 2, createdAt: 1, runStartedAt: 5 },
    { title: '任务2', updatedAt: 4, createdAt: 3 }] as SessionTask[]
  expect(sortSessionSidebarTasks(tasks)[0]).toBe(tasks[0])
  expect(sortSessionSidebarTasks(tasks, { field: 'created', direction: 'desc' })[0]).toBe(tasks[1])
  expect(sortSessionSidebarTasks(tasks, { field: 'name', direction: 'asc' })[0]).toBe(tasks[1])
})
