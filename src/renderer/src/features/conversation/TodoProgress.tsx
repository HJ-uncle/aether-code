import { GoalRecords, type ActivityScope } from './GoalRecords'
import { memo, useState, useMemo, type JSX } from 'react'
import type { EngineTodo } from '@shared/ipc'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '../../ui/ui-primitives'
import './progress-panel.css'

const labels = { pending: '待开始', in_progress: '进行中', done: '已完成', cancelled: '已取消', unconfirmed: '未确认完成' }

function groupPlan(todos: EngineTodo[]) {
  // Resolve against this turn only. Missing parents stay visible as flat entries.
  const children = new Map<string, EngineTodo[]>()
  for (const todo of todos) if (todo.kind === 'goal') children.set(todo.id, [])
  const roots: EngineTodo[] = []
  for (const todo of todos) {
    const steps = todo.kind === 'step' && todo.parentId ? children.get(todo.parentId) : undefined
    if (steps) steps.push(todo)
    else roots.push(todo)
  }
  return { roots, children }
}

export function todoSummary(todos: EngineTodo[]): string {
  const goals = todos.filter(todo => todo.kind === 'goal')
  const items = goals.length ? goals : todos
  const done = items.filter(item => item.status === 'done').length
  const cancelled = items.filter(item => item.status === 'cancelled').length
  return `${done} / ${items.length} 项${goals.length ? '目标' : ''}完成${cancelled ? ` · ${cancelled} 已取消` : ''}`
}

function displayStatus({ status }: EngineTodo, running: boolean) {
  return !running && (status === 'pending' || status === 'in_progress') ? 'unconfirmed' : status
}

function StatusIcon({ status }: { status: keyof typeof labels }) {
  const icon = status === 'done' ? 'check' : status === 'cancelled' ? 'close' : 'circle'
  return <span className="work-plan__icon" aria-hidden="true">
    {status === 'in_progress' ? <Spinner size={15} variant="pulse" /> : <Icon name={icon} size={16} />}
  </span>
}

const priorities = { low: '低', medium: '中', high: '高' }

function Notes({ todo }: { todo: EngineTodo }) {
  const description = todo.description?.trim()
  return <>
    {description && description !== todo.title ? <div>{description}</div> : null}
    {priorities[todo.priority] && <div>优先级：{priorities[todo.priority]}</div>}
    {todo.progressText?.trim() && <div>进展：{todo.progressText}</div>}
    {todo.resultText?.trim() && <div>结果：{todo.resultText}</div>}
  </>
}

const PlanRow = memo(function PlanRow({ todo, steps, running, scope }: { scope?: ActivityScope; todo: EngineTodo; steps?: EngineTodo[]; running: boolean }) {
  const [open, setOpen] = useState(false)
  const status = displayStatus(todo, running)
  const goalIds = useMemo(() => new Set([todo.id, ...(steps ?? []).map(step => step.id)]), [todo.id, steps])
  const preview = (status === 'done' ? todo.resultText : todo.progressText)?.trim() || todo.description?.trim()
  return <li data-todo-id={todo.id} data-status={status}>
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <StatusIcon status={status} />
        <span className="work-plan__copy">
          <span>{todo.title}</span>
          {preview && preview !== todo.title ? <small className="work-plan__preview">{preview}</small> : null}
        </span>
        <span className="work-plan__state">{labels[status]}</span>
        <Icon name="chevron-right" size={13} className="work-plan__arrow" />
      </summary>
      <div className="work-plan__detail">
        <Notes todo={todo} />
        {steps?.length ? <ol className="work-plan__steps" aria-label={`${todo.title}的步骤`}>
          {steps.map(step => {
            const state = displayStatus(step, running)
            return <li key={step.id} data-status={state} data-todo-id={step.id}>
              <StatusIcon status={state} />
              <div><div className="work-plan__step-title">{step.title}</div><Notes todo={step} /></div>
              <span className="work-plan__state">{labels[state]}</span>
            </li>
          })}
        </ol> : null}
        {open && scope && <GoalRecords key={scope.sessionId + ':' + scope.runId} running={running} scope={scope} ids={goalIds} />}
      </div>
    </details>
  </li>
})

export const TodoProgress = memo(function TodoProgress({ todos, running, scope }: {
  scope?: ActivityScope
  todos: EngineTodo[]
  running: boolean
}): JSX.Element | null {
  const { roots, children } = useMemo(() => groupPlan(todos), [todos])
  if (!roots.length) return null
  return <section className="work-progress-panel" aria-label="任务清单">
    <ol className="work-progress-panel__todos">
      {roots.map(todo => <PlanRow scope={scope} key={todo.id} todo={todo} steps={children.get(todo.id)} running={running} />)}
    </ol>
  </section>
})
