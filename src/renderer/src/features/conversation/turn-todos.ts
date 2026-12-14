import type { EngineTodo } from '@shared/ipc'
import type { ChatMessage } from '@renderer/core/engine/useChat'

export interface SessionTurnTodoFrame {
  todos: EngineTodo[]
  runId?: string
  turnId?: string
}

export interface SessionTurnTodoLedgerSnapshot {
  owners: ReadonlyMap<string, string>
  latest: EngineTodo[]
}

const PLAN_TOOLS = new Set(['plan_update', 'todo_create', 'todo_update', 'todo_delete'])

/** The whole table remains the source of truth. Each task keeps its originating
 * turn; a later turn may add a separate card without stealing the old plan. */
export class SessionTurnTodoLedger {
  private owners = new Map<string, string>()
  private latest: EngineTodo[] = []

  update(frame: SessionTurnTodoFrame, fallbackOwner?: string, toolOwner?: string): void {
    const previousIds = new Set(this.latest.map(todo => todo.id))
    const explicit = frame.turnId ? `conversation:${frame.turnId}` : frame.runId ? `run:${frame.runId}` : undefined
    const owner = explicit ?? toolOwner ?? fallbackOwner
    this.latest = frame.todos
    if (!owner) return
    for (const todo of frame.todos) {
      // The engine re-sends the whole session table at each turn start. Only
      // genuinely new ids may claim this frame's turn; an older id seen before
      // (even without recorded origin) predates it and must not be stolen.
      if (!previousIds.has(todo.id) && !this.owners.has(todo.id)) this.owners.set(todo.id, owner)
    }
  }

  /** Recovery replays the whole session table without per-item frames. Only
   * creation receipts prove an origin; a later plan touch must not steal it. */
  attribute(origins: ReadonlyMap<string, string>): void {
    for (const todo of this.latest) {
      const owner = origins.get(todo.id)
      if (owner && !this.owners.has(todo.id)) this.owners.set(todo.id, owner)
    }
  }

  reset(): void { this.owners.clear(); this.latest = [] }

  snapshot(): SessionTurnTodoLedgerSnapshot {
    return { owners: new Map(this.owners), latest: [...this.latest] }
  }

  restore(state: SessionTurnTodoLedgerSnapshot): void {
    this.owners = new Map(state.owners)
    this.latest = [...state.latest]
  }

  assign(groups: readonly { id: string; identity?: string; owners?: readonly string[] }[]): Map<string, EngineTodo[]> {
    if (!this.latest.length) return new Map()
    const result = new Map<string, EngineTodo[]>()
    const unowned: EngineTodo[] = []
    for (const todo of this.latest) {
      const owner = this.owners.get(todo.id)
      const group = owner ? groups.find(item => item.identity === owner || item.id === owner || item.owners?.includes(owner)) : undefined
      // An owned item whose turn is not loaded (partial history) must not leak
      // into the tail card: a running later turn would display a stale plan.
      if (!group) { if (!owner) unowned.push(todo); continue }
      const todos = result.get(group.id) ?? []
      todos.push(todo)
      result.set(group.id, todos)
    }
    // A legacy snapshot with no origin is kept visible rather than assigned to
    // an arbitrary last turn. Known cards are never duplicated at the tail.
    if (unowned.length && !result.size) result.set('', unowned)
    return result
  }
}

/** Per-item creation evidence for recovery: the first successful receipt that
 * introduces an id owns it. plan_update returns the whole plan, so later
 * updates mention old ids without creating them; todo_create names its id. */
export function sessionTodoOrigins(messages: readonly ChatMessage[]): Map<string, string> {
  const origins = new Map<string, string>()
  const claim = (id: unknown, owner: string): void => {
    if (typeof id === 'string' && id && !origins.has(id)) origins.set(id, owner)
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const owner = message.conversationId ? `conversation:${message.conversationId}` : message.runId ? `run:${message.runId}` : undefined
    if (!owner) continue
    for (const tool of message.tools) {
      if (tool.state !== 'done') continue
      if (tool.name === 'plan_update') {
        let plan: unknown
        try { plan = (JSON.parse(tool.result) as { plan?: unknown }).plan } catch { plan = undefined }
        if (!Array.isArray(plan)) {
          try { plan = (JSON.parse(tool.args) as { plan?: unknown }).plan } catch { plan = undefined }
        }
        if (Array.isArray(plan)) for (const item of plan) claim((item as { id?: unknown } | null)?.id, owner)
      } else if (tool.name === 'todo_create') {
        claim(/\[([^\]]+)\]/.exec(tool.result)?.[1], owner)
      }
    }
  }
  return origins
}

/** Old servers omit turn identity from todo frames. Only successful plan tools
 * are evidence: a failed or merely requested plan cannot claim ownership. */
export function sessionTodoToolOwners(messages: readonly ChatMessage[]): Map<string, string> {
  const owners = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const tool of message.tools) {
      if (!PLAN_TOOLS.has(tool.name) || tool.state !== 'done') continue
      if (message.conversationId) owners.set(tool.id, `conversation:${message.conversationId}`)
      else if (message.runId) owners.set(tool.id, `run:${message.runId}`)
    }
  }
  return owners
}
