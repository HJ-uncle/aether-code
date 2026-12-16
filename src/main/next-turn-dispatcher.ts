import { mergePendingEntries } from '../shared/next-turn-merge'
import { createHash, randomUUID } from 'node:crypto'
import { NextTurnQueueError, type NextTurnQueueEnvelope, type NextTurnQueueScope, type NextTurnQueueState, type QueueCommitResult, type QueueContinuationTarget } from '../shared/next-turn-queue'
import { queueScopeIdentity, sameQueueScope } from '../shared/next-turn-queue-state'
import type { SessionQueueDraft, SessionQueueRead, SessionQueueReconcileState } from '../shared/session-next-turn-api'
import { NextTurnQueueMutationService, type QueueOwnerCapability, type TrustedQueueAuthority } from './next-turn-queue-service'
import type { AdmissionContext, ExactAdmission } from './next-turn-admission-protocol'
import { freezeQueueRequest, assertFrozenQueueRequest, canonicalAdmissionJson, ContinuationRejectedError, QueueDispatchNotSentError } from './next-turn-admission-protocol'

export interface QueueDispatchGateway extends TrustedQueueAuthority {
  setConnected?(taskId: string, sender: { isDestroyed(): boolean }, connected: boolean): Promise<void>
  close?(): void
  context(scope: NextTurnQueueScope): Promise<AdmissionContext>
  prepare(scope: NextTurnQueueScope, envelope: NextTurnQueueEnvelope, context: AdmissionContext): Promise<Record<string, unknown>>
  envelope(scope: NextTurnQueueScope, draft: SessionQueueDraft): Promise<NextTurnQueueEnvelope>
  recoveryEnvelope?(scope: NextTurnQueueScope, target: QueueContinuationTarget): Promise<NextTurnQueueEnvelope>
  editDraft(envelope: NextTurnQueueEnvelope, draft: SessionQueueDraft['draft'], scope?: NextTurnQueueScope): NextTurnQueueEnvelope | Promise<NextTurnQueueEnvelope>
  /** A material retry verifies the main-owned attachment receipts without regenerating any part of the wire body. */
  submit(scope: NextTurnQueueScope, wireBody: string, signal: AbortSignal, envelope?: NextTurnQueueEnvelope): Promise<void>
  receipt(scope: NextTurnQueueScope, entry: Exclude<NextTurnQueueState['entries'][number], { phase: 'pending' }>): Promise<ExactAdmission>
}
const AUTO_RECONCILE_DELAYS_MS = [3000, 10000, 30000] as const
interface Job { capability: QueueOwnerCapability; scope: NextTurnQueueScope; busy?: Promise<void>; error?: string; reconcile?: SessionQueueReconcileState; active: boolean; evictable: boolean; evictionRetryAt?: number; revision: number }

function sameRecoveryTarget(recovery: NextTurnQueueEnvelope['recovery'], target: QueueContinuationTarget): boolean {
  if (!recovery) return false
  const { mediaTurnOverridesVersion: _mediaTurnOverridesVersion, directMediaVersion: _directMediaVersion, ...identity } = recovery
  return canonicalAdmissionJson(identity) === canonicalAdmissionJson(target)
}

/** A queue is owned by main, not by a selected Work view. Every POST follows a durable claim. */
export class NextTurnDispatcher {
  private readonly jobs = new Map<string, Job>()
  private readonly binding = new Map<string, Promise<Job>>()
  private readonly controller = new AbortController()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly pendingEnqueues = new Map<string, { id: string; expectedRevision: number; inputDigest: string; result: Promise<QueueCommitResult> }>()
  private readonly pendingRestarts = new Map<string, Promise<SessionQueueRead>>()
  private readonly retainedTasks = new Map<string, number>()
  private eviction?: Promise<boolean>
  private evictions = 0
  private closing = false
  private closePromise?: Promise<void>
  private running = 0
  private enqueues = 0
  private wakeCursor = 0
  constructor(private readonly service: NextTurnQueueMutationService, private readonly gateway: QueueDispatchGateway,
    private readonly changed: (scope: NextTurnQueueScope, revision: number) => void = () => {}) {}
  private owned<T>(operation: () => Promise<T>, taskId: string): Promise<T> {
    if (this.closing) return Promise.reject(new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing'))
    if (this.operations.size >= 128) return Promise.reject(new NextTurnQueueError('CAPACITY', 'Queue dispatcher is busy'))
    // Retain before the first bind await: another task's capacity check must not evict a caller's just-bound job.
    this.retainedTasks.set(taskId, (this.retainedTasks.get(taskId) ?? 0) + 1)
    const release = (): void => {
      const count = (this.retainedTasks.get(taskId) ?? 1) - 1
      if (count) this.retainedTasks.set(taskId, count); else this.retainedTasks.delete(taskId)
    }
    let current: Promise<T>
    try { current = operation() } catch (error) { release(); return Promise.reject(error) }
    this.operations.add(current)
    const joined = (): void => { this.operations.delete(current); release() }
    current.then(joined, joined)
    return current
  }
  private publish(scope: NextTurnQueueScope, revision: number): void {
    try { this.changed(scope, revision) } catch (error) {
      console.error('[next-turn] queue observer failed:', error instanceof Error ? error.message : 'unknown')
    }
  }
  private observe(job: Job, state: NextTurnQueueState): void {
    if (state.revision < job.revision) return
    job.revision = state.revision
    const unknownEntry = state.entries.find(entry => entry.phase === 'admission-unknown')
    if (!unknownEntry) delete job.reconcile
    else if (!job.reconcile || job.reconcile.entryId !== unknownEntry.id) {
      job.reconcile = {
        entryId: unknownEntry.id,
        status: 'checking',
        attempts: 0,
        maxAttempts: AUTO_RECONCILE_DELAYS_MS.length,
        nextCheckAt: Date.now() + AUTO_RECONCILE_DELAYS_MS[0]
      }
    }
    const exhaustedUnknown = Boolean(unknownEntry && job.reconcile?.status === 'exhausted')
    job.active = state.entries.some(entry => entry.phase !== 'terminal' && (
      entry.phase === 'admission-unknown' ? !exhaustedUnknown
        : entry.phase !== 'pending' || !!entry.envelope.recovery || (!state.paused && !state.recoveryBarrier)
    ))
    // A paused pending item is inactive for polling, but still owns work and must never be evicted.
    job.evictable = state.entries.every(entry => entry.phase === 'terminal')
  }
  private idle(job: Job): boolean { return job.evictable && !job.busy && !this.retainedTasks.has(job.scope.taskId) && !this.binding.has(job.scope.taskId) }
  private evictIdle(): Promise<boolean> {
    if (this.eviction) return this.eviction
    const operation = (async () => {
      for (const [key, job] of [...this.jobs]) {
        if (this.closing) return false
        if (!this.idle(job) || (job.evictionRetryAt ?? 0) > Date.now()) continue
        try {
          const current = await this.service.read(job.capability)
          this.observe(job, current.state)
        } catch (error) {
          job.error = error instanceof Error ? error.message : 'Queue idle authority check failed'
          // A known-obsolete idle authority can release its memory lease after all users joined. Its journal stays in its original scope.
          if (error instanceof NextTurnQueueError && error.code === 'AUTHORITY' && !this.closing && this.jobs.get(key) === job && this.idle(job)) {
            this.service.release(job.capability); this.jobs.delete(key); this.evictions++
            return true
          }
          job.evictionRetryAt = Date.now() + 30000
          continue
        }
        // Foreground use/background work may have started during the disk/authority check.
        if (this.closing || this.jobs.get(key) !== job || !this.idle(job)) continue
        this.service.release(job.capability); this.jobs.delete(key); this.evictions++
        return true
      }
      return false
    })()
    this.eviction = operation
    operation.finally(() => { if (this.eviction === operation) this.eviction = undefined }).catch(() => {})
    return operation
  }
  private async ensureBindingCapacity(): Promise<void> {
    while (this.jobs.size >= 200) {
      if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
      const freed = await this.evictIdle()
      if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
      if (!freed && this.jobs.size >= 200) throw new NextTurnQueueError('CAPACITY', 'Too many retained queue tasks; pending and unconfirmed work is preserved')
    }
  }
  async bind(taskId: string, expectedScope?: NextTurnQueueScope): Promise<Job> {
    const existing = this.binding.get(taskId)
    if (existing) {
      const job = await existing
      if (expectedScope && !sameQueueScope(job.scope, expectedScope)) throw new NextTurnQueueError('AUTHORITY', 'Queue restoration scope changed while binding')
      return job
    }
    const operation = this.bindOnce(taskId, expectedScope)
    this.binding.set(taskId, operation)
    try { return await operation } finally { if (this.binding.get(taskId) === operation) this.binding.delete(taskId) }
  }
  private async bindOnce(taskId: string, expectedScope?: NextTurnQueueScope): Promise<Job> {
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
    const lease = await this.gateway.capture(taskId), key = queueScopeIdentity(lease.scope)
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
    this.gateway.assertCurrent(lease)
    if (expectedScope && !sameQueueScope(lease.scope, expectedScope)) throw new NextTurnQueueError('AUTHORITY', 'Queue restoration scope changed while binding')
    const previous = this.jobs.get(key)
    if (previous) {
      try { await this.service.read(previous.capability); return previous } catch (error) {
        if (!(error instanceof NextTurnQueueError) || error.code !== 'AUTHORITY') throw error
        await previous.busy?.catch(() => {})
        this.service.release(previous.capability); this.jobs.delete(key)
      }
    }
    await this.ensureBindingCapacity()
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
    this.gateway.assertCurrent(lease)
    const capability = await this.service.bind(taskId, lease)
    try {
      const current = await this.service.recover(capability, Date.now())
      this.gateway.assertCurrent(lease)
      if (!sameQueueScope(current.state.scope, lease.scope)) throw new NextTurnQueueError('AUTHORITY', 'Queue authority changed while binding')
      const job: Job = { capability, scope: structuredClone(lease.scope), active: false, evictable: false, revision: -1 }
      this.observe(job, current.state)
      this.jobs.set(key, job)
      return job
    } catch (error) {
      // Repeated recovery faults must not spend a capability slot before any job exists.
      this.service.release(capability)
      throw error
    }
  }
  read(taskId: string): Promise<SessionQueueRead> { return this.owned(() => this.readOnce(taskId), taskId) }
  restart(taskId: string, target: QueueContinuationTarget): Promise<SessionQueueRead> {
    return this.owned(async () => {
      if (!target || Object.keys(target).some(key => !['runId', 'attemptId', 'version', 'turnId', 'childRunId', 'model'].includes(key)) ||
        [target.runId, target.attemptId, target.turnId].some(id => typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) ||
        target.model !== undefined && (target.childRunId !== undefined || typeof target.model !== 'string' || !target.model.trim() || target.model.length > 256 || /[\x00-\x1f\x7f]/.test(target.model)) ||
        target.childRunId !== undefined && (typeof target.childRunId !== 'string' || !target.childRunId.trim() || target.childRunId.length > 256 || /[\x00-\x1f\x7f]/.test(target.childRunId)) ||
        !Number.isSafeInteger(target.version) || target.version < 1)
        throw new NextTurnQueueError('INVALID', '需要明确的待恢复任务身份')
      const job = await this.bind(taskId)
      if (job.scope.owner !== 'work' || !this.gateway.recoveryEnvelope) throw new NextTurnQueueError('AUTHORITY', '此模式不支持恢复 Work 任务')
      const captured = structuredClone(target)
      const key = canonicalAdmissionJson([queueScopeIdentity(job.scope), captured]), pending = this.pendingRestarts.get(key)
      if (pending) return pending
      const operation = this.restartOnce(job, captured)
      this.pendingRestarts.set(key, operation)
      try { return await operation } finally { if (this.pendingRestarts.get(key) === operation) this.pendingRestarts.delete(key) }
    }, taskId)
  }
  private async restartOnce(job: Job, target: QueueContinuationTarget): Promise<SessionQueueRead> {
    while (job.busy) await job.busy
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
    if (this.running >= 2) throw new NextTurnQueueError('CAPACITY', '队列正在核对其他任务，请稍后重试')
    this.running++
    const operation = (async () => {
      const id = 'work-continue-' + createHash('sha256').update(canonicalAdmissionJson([queueScopeIdentity(job.scope), target])).digest('hex')
      let state = (await this.service.read(job.capability)).state
      let entry = state.entries.find(item => item.id === id)
      if (!entry) {
        if (state.entries.some(item => item.envelope.recovery?.runId === target.runId && item.envelope.recovery.attemptId === target.attemptId))
          throw new NextTurnQueueError('CONFLICT', '上次继续请求尚未确认，请先核对原请求，不能重复切换模型。')
        const envelope = await this.gateway.recoveryEnvelope!(job.scope, target)
        if (this.closing) throw new NextTurnQueueError('AUTHORITY', '恢复请求准备期间队列已关闭，尚未提交')
        if (!sameRecoveryTarget(envelope.recovery, target)) throw new NextTurnQueueError('AUTHORITY', '继续请求未关联原执行')
        // A fixed entry identity survives local ACK loss; only its first claim allocates an admission key.
        for (let attempt = 0; attempt < 4; attempt++) {
          state = (await this.service.read(job.capability)).state
          if (this.closing) throw new NextTurnQueueError('AUTHORITY', '恢复请求准备期间队列已关闭，尚未提交')
          entry = state.entries.find(item => item.id === id)
          if (entry) break
          try {
            const result = await this.service.transition(job.capability, state.revision, randomUUID(), { kind: 'enqueue-recovery', id, envelope, at: Date.now() })
            state = result.state; this.observe(job, state); this.publish(state.scope, state.revision)
            entry = state.entries.find(item => item.id === id); break
          } catch (error) {
            if (!(error instanceof NextTurnQueueError) || error.code !== 'CAS' || attempt === 3) throw error
          }
        }
      }
      if (!entry || !sameRecoveryTarget(entry.envelope.recovery, target)) throw new NextTurnQueueError('CONFLICT', '继续请求身份冲突')
      // Terminal retry is observation only. A failed continuation owns its own later restart action.
      if (entry.phase !== 'terminal') await this.run(job, true, id)
      else {
        const exact = await this.gateway.receipt(job.scope, entry)
        if (exact.status !== 'accepted' || canonicalAdmissionJson(exact.receipt) !== canonicalAdmissionJson(entry.receipt))
          throw new NextTurnQueueError('AUTHORITY', '原恢复请求的准确回执尚未确认')
        if (exact.root.startedAt !== undefined && entry.startedAt !== exact.root.startedAt) {
          const result = await this.service.transition(job.capability, state.revision, randomUUID(), { kind: 'confirmed-start', id, startedAt: exact.root.startedAt, at: Date.now() })
          this.observe(job, result.state); this.publish(result.state.scope, result.state.revision)
        }
        delete job.error
      }
    })()
    job.busy = operation
    try { await operation } finally { this.running--; if (job.busy === operation) job.busy = undefined }
    return this.readOnce(job.scope.taskId)
  }
  private async readOnce(taskId: string): Promise<SessionQueueRead> {
    const job = await this.bind(taskId), current = await this.service.read(job.capability)
    this.observe(job, current.state)
    return { state: current.state, ...(job.error ? { dispatchError: job.error } : {}), ...(job.reconcile ? { reconcileState: { ...job.reconcile } } : {}) }
  }
  enqueue(taskId: string, expectedRevision: number, operationId: string, id: string, submission: SessionQueueDraft) {
    return this.owned(() => this.enqueueOnce(taskId, expectedRevision, operationId, id, submission), taskId)
  }
  private async enqueueOnce(taskId: string, expectedRevision: number, operationId: string, id: string, submission: SessionQueueDraft) {
    const captured = structuredClone(submission), job = await this.bind(taskId)
    const inputDigest = createHash('sha256').update(canonicalAdmissionJson(captured)).digest('hex')
    const key = JSON.stringify([queueScopeIdentity(job.scope), operationId]), pending = this.pendingEnqueues.get(key)
    if (pending) {
      if (pending.id !== id || pending.expectedRevision !== expectedRevision || pending.inputDigest !== inputDigest)
        throw new NextTurnQueueError('CONFLICT', 'Queue operation ID was already used for another draft')
      return pending.result
    }
    if (this.enqueues >= 2) throw new NextTurnQueueError('CAPACITY', '队列正在准备附件，请稍后重试')
    this.enqueues++
    const result = this.commitEnqueue(job, expectedRevision, operationId, id, captured, inputDigest)
    this.pendingEnqueues.set(key, { id, expectedRevision, inputDigest, result })
    try { return await result } finally {
      if (this.pendingEnqueues.get(key)?.result === result) this.pendingEnqueues.delete(key)
      this.enqueues--
    }
  }
  private async commitEnqueue(job: Job, expectedRevision: number, operationId: string, id: string, captured: SessionQueueDraft, inputDigest: string): Promise<QueueCommitResult> {
    const prior = await this.service.findCommitted(job.capability, operationId)
    // An ACK-loss replay must return the original local commit, without re-reading files or preparing collaborators.
    if (prior) {
      const current = await this.service.read(job.capability)
      this.observe(job, current.state)
      const entry = prior.state.entries.find(item => item.id === id)
      if (!entry || entry.envelope.submissionDigest !== inputDigest || prior.state.revision !== expectedRevision + 1)
        throw new NextTurnQueueError('CONFLICT', 'Queue operation ID was already used for another draft')
      return { state: current.state, receipt: prior.receipt, replayed: true, durabilityWarnings: [] }
    }
    const envelope = await this.gateway.envelope(job.scope, captured)
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher closed while preparing attachments')
    envelope.submissionDigest = inputDigest
    const result = await this.service.mutate(job.capability, expectedRevision, operationId, { kind: 'enqueue', id, envelope, at: Date.now() })
    this.observe(job, result.state)
    this.publish(result.state.scope, result.state.revision); this.wake(job); return result
  }
  editDraft(taskId: string, expectedRevision: number, operationId: string, id: string, entryRevision: number, draft: SessionQueueDraft['draft']) {
    return this.owned(() => this.editDraftOnce(taskId, expectedRevision, operationId, id, entryRevision, draft), taskId)
  }
  private async editDraftOnce(taskId: string, expectedRevision: number, operationId: string, id: string, entryRevision: number, draft: SessionQueueDraft['draft']) {
    const job = await this.bind(taskId), state = (await this.service.read(job.capability)).state
    const entry = state.entries.find(item => item.id === id)
    if (!entry || entry.phase !== 'pending') throw new NextTurnQueueError('CONFLICT', 'Only pending messages can be edited')
    const envelope = await this.gateway.editDraft(entry.envelope, structuredClone(draft), job.scope)
    const result = await this.service.mutate(job.capability, expectedRevision, operationId, { kind: 'edit', id, entryRevision, envelope, at: Date.now() })
    this.observe(job, result.state)
    this.publish(result.state.scope, result.state.revision); this.wake(job); return result
  }
  mutate(taskId: string, expectedRevision: number, operationId: string, operation: import('../shared/session-next-turn-api').SessionQueueAction & { kind: 'mutate' }) {
    return this.owned(() => this.mutateOnce(taskId, expectedRevision, operationId, operation), taskId)
  }
  private async mutateOnce(taskId: string, expectedRevision: number, operationId: string, operation: import('../shared/session-next-turn-api').SessionQueueAction & { kind: 'mutate' }) {
    const job = await this.bind(taskId)
    // A resumed queue may already have advanced its root by the time its ACK is
    // recovered. Rebuild the original payload from the committed snapshot; the
    // repository still verifies operation ID + revision + exact payload.
    const resumed = operation.operation.kind === 'resume' ? await this.service.findCommitted(job.capability, operationId) : null
    const result = operation.operation.kind === 'resume'
      ? await this.service.transition(job.capability, expectedRevision, operationId, { kind: 'confirm-resume',
        anchor: resumed ? resumed.state.resumeAnchor ?? null : (await this.gateway.context(job.scope)).predecessor })
      : await this.service.mutate(job.capability, expectedRevision, operationId, operation.operation)
    if (operation.operation.kind === 'discard-unknown') { delete job.error; delete job.reconcile }
    this.observe(job, result.state)
    this.publish(result.state.scope, result.state.revision); this.wake(job); return result
  }
  /** Normal background checks never retry an unknown request. The user's exact absent retry keeps its frozen key/body. */
  reconcile(taskId: string, retryIfAbsent = false): Promise<SessionQueueRead> { return this.owned(() => this.reconcileOnce(taskId, retryIfAbsent), taskId) }
  private async reconcileOnce(taskId: string, retryIfAbsent: boolean): Promise<SessionQueueRead> {
    const job = await this.bind(taskId)
    while (job.busy) await job.busy
    if (this.closing) throw new NextTurnQueueError('AUTHORITY', 'Queue dispatcher is closing')
    if (this.running >= 2) throw new NextTurnQueueError('CAPACITY', '队列正在核对其他任务，请稍后重试')
    this.running++
    const operation = this.run(job, retryIfAbsent)
    job.busy = operation
    try { await operation } finally { this.running--; if (job.busy === operation) job.busy = undefined }
    return this.readOnce(taskId)
  }
  wakeAll(): void {
    const jobs = [...this.jobs.values()].filter(job => job.active)
    if (!jobs.length) { this.wakeCursor = 0; return }
    let scanned = 0, cursor = this.wakeCursor % jobs.length
    while (scanned < jobs.length && this.running < 2) {
      this.wake(jobs[cursor]); cursor = (cursor + 1) % jobs.length; scanned++
    }
    this.wakeCursor = cursor
  }
  private wake(job: Job): void {
    if (this.closing || !job.active || job.busy || this.running >= 2) return
    if (job.reconcile?.status === 'exhausted') return
    if (job.reconcile?.status === 'checking' && job.reconcile.nextCheckAt !== undefined && Date.now() < job.reconcile.nextCheckAt) return
    this.running++
    const operation = this.run(job, false)
    job.busy = operation
    operation.finally(() => { this.running--; if (job.busy === operation) job.busy = undefined }).catch(() => {})
  }
  private async run(job: Job, retryIfAbsent: boolean, recoveryId?: string): Promise<void> {
    if (this.closing) return
    try {
      let state = (await this.service.read(job.capability)).state
      this.observe(job, state)
      const update = async (operation: import('../shared/next-turn-queue').NextTurnQueueOwnerMutation) => {
        const result = await this.service.transition(job.capability, state.revision, randomUUID(), operation)
        state = result.state; this.observe(job, state); this.publish(state.scope, state.revision)
      }
      const releaseRejected = async (error: unknown, claim: Parameters<QueueDispatchGateway['receipt']>[1]) => {
        if (!(error instanceof ContinuationRejectedError) || !claim.envelope.recovery) return
        const exact = await this.gateway.receipt(job.scope, claim).catch(() => null)
        if (exact?.status !== 'absent') return
        await update({ kind: 'reject-recovery', id: claim.id, requestKey: claim.frozen.requestKey })
        throw error
      }
      let entry = state.entries.find(item => ['dispatching', 'admission-unknown', 'accepted'].includes(item.phase))
      if (entry && entry.phase !== 'pending' && entry.phase !== 'terminal') {
        let exact = await this.gateway.receipt(job.scope, entry)
        let submittedAt: number | undefined
        if (exact.status === 'absent') {
          if (entry.phase === 'accepted') throw new NextTurnQueueError('AUTHORITY', 'Accepted admission disappeared; automatic sending is paused')
          if (!retryIfAbsent || recoveryId !== undefined && entry.id !== recoveryId) {
            if (entry.phase !== 'admission-unknown') await update({ kind: 'admission-unknown', id: entry.id, reason: '接纳回执尚未确认；核对后可重试', at: Date.now() })
            if (recoveryId && entry.id !== recoveryId) job.error = '另一条消息的接纳状态尚未确认，请先核对后再恢复任务'
            if (!retryIfAbsent && recoveryId === undefined && job.reconcile?.entryId === entry.id && job.reconcile.status === 'checking') {
              const attempts = job.reconcile.attempts + 1
              if (attempts >= AUTO_RECONCILE_DELAYS_MS.length) {
                job.reconcile = { entryId: entry.id, status: 'exhausted', attempts, maxAttempts: AUTO_RECONCILE_DELAYS_MS.length }
                this.observe(job, state)
              } else {
                job.reconcile = { entryId: entry.id, status: 'checking', attempts, maxAttempts: AUTO_RECONCILE_DELAYS_MS.length, nextCheckAt: Date.now() + AUTO_RECONCILE_DELAYS_MS[attempts] }
              }
              this.publish(state.scope, state.revision)
            }
            return
          }
          // No preparation, new key, or changed predecessor occurs on an exact absent retry.
          submittedAt = Date.now()
          try {
            await this.gateway.submit(job.scope, assertFrozenQueueRequest(job.scope, entry.frozen), this.controller.signal, entry.envelope)
            exact = await this.gateway.receipt(job.scope, entry)
          } catch (error) {
            await update({ kind: 'admission-unknown', id: entry.id, submittedAt,
              reason: error instanceof Error ? error.message.slice(0, 1024) : '接纳回执未知', at: Date.now() })
            await releaseRejected(error, entry)
            throw error
          }
          if (exact.status === 'absent') {
            await update({ kind: 'admission-unknown', id: entry.id, submittedAt, reason: '重试后仍未取得接纳回执；未继续发送', at: Date.now() })
            job.reconcile = { entryId: entry.id, status: 'exhausted', attempts: AUTO_RECONCILE_DELAYS_MS.length, maxAttempts: AUTO_RECONCILE_DELAYS_MS.length }
            this.observe(job, state)
            this.publish(state.scope, state.revision)
            throw new NextTurnQueueError('AUTHORITY', '重试后仍未取得接纳回执；未继续发送')
          }
        }
        if (entry.phase !== 'accepted') await update({ kind: 'accepted', id: entry.id, receipt: exact.receipt, submittedAt,
          ...(exact.root.startedAt === undefined ? {} : { startedAt: exact.root.startedAt }), at: Date.now() })
        else if (exact.root.startedAt !== undefined && entry.startedAt !== exact.root.startedAt)
          await update({ kind: 'confirmed-start', id: entry.id, startedAt: exact.root.startedAt, at: Date.now() })
        if (exact.root.status === 'running' || exact.root.status === 'waiting') { delete job.error; return }
        await update({ kind: 'terminal', id: entry.id, outcome: exact.root.status, at: Date.now() })
        if (entry.envelope.recovery) { delete job.error; return }
      }
      if (this.closing) return
      entry = state.entries.find(item => item.phase === 'pending' && item.envelope.recovery)
      if (!entry && (state.paused || state.recoveryBarrier || recoveryId)) return
      entry ??= state.entries.find(item => item.phase === 'pending')
      if (!entry || entry.phase !== 'pending') { delete job.error; return }
      const context = await this.gateway.context(job.scope)
      if (!context.root) throw new NextTurnQueueError('AUTHORITY', '先启动任务的首轮，再排下一轮消息')
      const obsolete = state.entries.filter(item => item.phase === 'pending' && item.envelope.recovery &&
        (item.envelope.recovery.runId !== context.root!.runId || item.envelope.recovery.attemptId !== context.root!.attemptId))
      for (const stale of obsolete) await update({ kind: 'abandon-recovery', id: stale.id, entryRevision: stale.revision, at: Date.now() })
      if (obsolete.length) {
        job.error = '任务已进入新一轮，旧恢复请求未执行；请在当前任务上继续'
        if (recoveryId && obsolete.some(item => item.id === recoveryId)) return
        entry = state.entries.find(item => item.phase === 'pending' && item.envelope.recovery)
        if (!entry) return
      }
      if (entry.envelope.recovery && (context.root.runId !== entry.envelope.recovery.runId || context.root.attemptId !== entry.envelope.recovery.attemptId ||
        context.root.version !== entry.envelope.recovery.version || context.root.turnId !== entry.envelope.recovery.turnId ||
        !['cancelled', 'failed', 'interrupted', ...(entry.envelope.recovery.childRunId ? ['succeeded'] : [])].includes(context.root.status)))
        throw new NextTurnQueueError('AUTHORITY', '待恢复的任务已变化，请同步当前任务后重试')
      if (context.root.status === 'running' || context.root.status === 'waiting') { delete job.error; return }
      if (!entry.envelope.recovery && context.root.status !== 'succeeded' && (!state.resumeAnchor || canonicalAdmissionJson(state.resumeAnchor) !== canonicalAdmissionJson(context.predecessor))) {
        const result = await this.service.mutate(job.capability, state.revision, randomUUID(), { kind: 'pause', reason: '上一轮未成功，确认后恢复队列' })
        this.observe(job, result.state)
        this.publish(result.state.scope, result.state.revision); return
      }
      const merged = state.sendMode === 'serial' || entry.envelope.recovery ? null
        : mergePendingEntries(state.entries.filter(item => item.phase === 'pending'))
      const body = await this.gateway.prepare(job.scope, merged ?? entry.envelope, context)
      if (this.closing) return
      const frozen = freezeQueueRequest(job.scope, body, merged ? entry.revision + 1 : entry.revision, context.predecessor)
      await update({ kind: 'claim', ...(merged ? { envelope: merged } : {}), id: entry.id, entryRevision: entry.revision, frozen, at: Date.now() })
      const claimed = state.entries.find(item => item.id === entry?.id)
      if (!claimed || claimed.phase !== 'dispatching') throw new NextTurnQueueError('CONFLICT', 'Dispatch claim was not committed')
      let submittedAt: number | undefined
      try {
        submittedAt = Date.now()
        await this.gateway.submit(job.scope, assertFrozenQueueRequest(job.scope, frozen), this.controller.signal, claimed.envelope)
        const exact = await this.gateway.receipt(job.scope, claimed)
        if (exact.status !== 'accepted') throw new NextTurnQueueError('AUTHORITY', '接纳回执尚未确认；核对后可重试')
        await update({ kind: 'accepted', id: entry.id, receipt: exact.receipt, submittedAt,
          ...(exact.root.startedAt === undefined ? {} : { startedAt: exact.root.startedAt }), at: Date.now() })
        if (exact.root.status !== 'running' && exact.root.status !== 'waiting') await update({ kind: 'terminal', id: entry.id, outcome: exact.root.status, at: Date.now() })
        delete job.error
      } catch (error) {
        await releaseRejected(error, claimed)
        const reason = error instanceof Error ? error.message.slice(0, 1024) : '接纳回执未知'
        // Only a new claim that did not reach POST can be edited again. An older
        // uncertain attempt still owns its exact wire body even when retry preparation fails.
        const guarded = claimed.envelope.imageEditBase || claimed.envelope.mediaTurnOverrides || claimed.envelope.directMedia ||
          claimed.envelope.recovery?.mediaTurnOverridesVersion || claimed.envelope.recovery?.directMediaVersion || claimed.envelope.attachments.some(file => file.material)
        await update({ kind: error instanceof QueueDispatchNotSentError && guarded ? 'not-submitted' : 'admission-unknown',
          id: entry.id, reason, ...(error instanceof QueueDispatchNotSentError && guarded ? {} : { submittedAt }), at: Date.now() })
        throw error
      }
    } catch (error) {
      job.error = error instanceof Error ? error.message : 'Queue dispatch failed'
      try { const state = (await this.service.read(job.capability)).state; this.observe(job, state); this.publish(state.scope, state.revision) }
      catch { job.active = false /* Rebind after reconnection; an obsolete authority must not occupy the polling budget. */ }
    }
  }
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true; this.controller.abort(); this.gateway.close?.()
    this.closePromise = (async () => {
      await Promise.allSettled([...this.operations])
      await Promise.allSettled([...this.binding.values()])
      await this.eviction
      await Promise.allSettled([...this.jobs.values()].flatMap(job => job.busy ? [job.busy] : []))
      await this.service.close()
      for (const job of this.jobs.values()) this.service.release(job.capability)
      this.jobs.clear()
      this.retainedTasks.clear()
    })()
    return this.closePromise
  }
  diagnostics() { return { dispatches: this.running, preparations: this.enqueues, ownedOperations: this.operations.size, bindings: this.jobs.size, capabilities: this.service.diagnostics().bindings,
    evictions: this.evictions, retainedTasks: this.retainedTasks.size, evicting: !!this.eviction, closing: this.closing } }
}
