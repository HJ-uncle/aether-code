import type { ImageEditBase, ImageRequestRequirement } from './model-kind'
import type { DirectMediaRequest } from './direct-media-contract'
import type { MediaTurnOverrides } from './media-turn-overrides-contract'
import type { MaterialReceipt } from './project-material-contract'

/** Foundation contracts only: no IPC, model invocation or engine admission is installed. */
export interface NextTurnQueueScope {
  source: { mode: 'embedded' | 'remote'; endpoint: string; accountId: string | null }
  tenantId: string
  namespace: { id: string; generation: string }
  /** Code is retained only to identify and reject retired journals without rewriting them. */
  owner: 'work' | 'code'
  taskId: string
}

export type QueueResourceSelection =
  { kind: 'inherit' } | { kind: 'none' } | { kind: 'override'; ids: string[] }
export type QueueModelSelection =
  // Only new image selections record their output requirement; old journals keep their original identity and digest.
  | ({ kind: 'explicit'; modelId: string } & ImageRequestRequirement)
  | { kind: 'client-default' | 'engine-default'; observedModelId?: string }
export type QueueMemorySelection =
  { kind: 'inherit' } | { kind: 'override'; scope: 'off' | 'session' | 'global'; version: string }
export interface QueueMention {
  source: 'file' | 'dir' | 'code' | 'terminal' | 'agent' | 'browser' | 'conversation' | 'toolkit' | 'skill' | 'mcp' | 'kb'
  origin?: 'workspace' | 'attachment' | 'artifact'
  attachmentId?: string
  displayText: string
  textOffset: number
  path?: string
  content?: string
  startLine?: number
  endLine?: number
  startColumn?: number
  endColumn?: number
}
export interface QueueAttachmentReceipt {
  /** Enqueue-time card snapshot, never looked up again during dispatch or replay. */
  material?: MaterialReceipt
  sourceImage?: import('./final-result').ImageAssetLocator
  sourceAttachment?: import('./final-result').ImageSourceAttachment
  attachmentId?: string
  referenceLabel?: string
  kind: 'local-workspace' | 'local-scratch' | 'remote-session'
  scope: NextTurnQueueScope
  path: string
  name: string
  mime: string
  bytes: number
  receiptId: string
  sha256: string
}
export interface QueueContinuationTarget { runId: string; attemptId: string; version: number; turnId: string; childRunId?: string; model?: string }
export interface QueueAdmissionReceipt { runId: string; turnId: string; userMessageId: string; assistantMessageId: string; attemptId?: string }
export interface NextTurnQueueEnvelope {
  /** Main-owned continuation identity; retained even after the linked run finishes. */
  recovery?: { runId: string; attemptId?: string; version?: number; turnId?: string; childRunId?: string; model?: string; mediaTurnOverridesVersion?: 1; directMediaVersion?: 1 }
  /** Main-owned enqueue identity; no provider or credential fields are stored. */
  submissionDigest?: string
  draft: { text: string; revision: number; mentions: QueueMention[] }
  model: QueueModelSelection
  workspace: { kind: 'local-workspace' | 'local-scratch' | 'remote-session'; identity: string }
  agent: {
    primaryAgentId: string | null
    collaborators: import('./subagent').AgentCollaborator[]
  }
  resources: {
    skills: QueueResourceSelection
    mcpServers: QueueResourceSelection
    knowledgeBases: QueueResourceSelection
    /** Absent in older envelopes means inherit; none is an explicit removal. */
    toolkits?: QueueResourceSelection
  }
  thinking: { kind: 'inherit' | 'off' | 'on' } | { kind: 'effort'; effort: 'low' | 'medium' | 'high' }
  memory: QueueMemorySelection
  security: { policy: 'engine-session'; observedVersion?: string }
  subagentModel?: string
  utilityModel?: string
  imageGenerationModelRef?: string
  videoGenerationModelRef?: string
  audioTtsModelRef?: string
  audioTranscriptionModelRef?: string
  audioMusicModelRef?: string
  mediaTurnOverrides?: MediaTurnOverrides
  /** V1 frozen identity and parameters; engine support is still separately negotiated. */
  directMedia?: DirectMediaRequest
  imageEditBase?: ImageEditBase
  attachments: QueueAttachmentReceipt[]
}
export interface FrozenQueueSubmission {
  requestKey: string
  bodyDigest: string
  entryRevision: number
  anchor: { runId: string; attemptId: string; version: number } | null
  /** Final serialized wire request, including admission; retry never re-runs preparation. */
  wireBody?: string
}
interface QueueEntryBase {
  id: string
  revision: number
  createdAt: number
  updatedAt: number
  envelope: NextTurnQueueEnvelope
}
interface QueueSubmitted {
  /** Actual gateway submission attempt, distinct from engine execution start. */
  submittedAt?: number
}
export type NextTurnQueueEntry =
  | (QueueEntryBase & { phase: 'pending' })
  | (QueueEntryBase & QueueSubmitted & {
      phase: 'dispatching' | 'admission-unknown'
      frozen: FrozenQueueSubmission
      reason?: string
    })
  | (QueueEntryBase & QueueSubmitted & {
      phase: 'accepted' | 'terminal'
      frozen: FrozenQueueSubmission
      receipt: QueueAdmissionReceipt
      /** Exact engine receipt evidence, independent of admission and final outcome. */
      startedAt?: number
      outcome?: 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
    })

export interface NextTurnQueueState {
  schemaVersion: 1
  scope: NextTurnQueueScope
  revision: number
  sendMode?: 'merge' | 'serial'
  paused: boolean
  pauseReason?: string
  resumeAnchor?: FrozenQueueSubmission['anchor']
  /** A task restart does not authorize draining unrelated pending messages. */
  recoveryBarrier?: string
  entries: NextTurnQueueEntry[]
  removed: { id: string; entryRevision: number; removedAt: number }[]
}
export type NextTurnQueueUserMutation =
  | { kind: 'set-send-mode'; mode: 'merge' | 'serial' }
  | { kind: 'replace-pending'; entries: { id: string; entryRevision: number }[]; replacements: { id: string; envelope: NextTurnQueueEnvelope }[]; at: number }
  | { kind: 'enqueue'; id: string; envelope: NextTurnQueueEnvelope; at: number }
  | { kind: 'edit'; id: string; entryRevision: number; envelope: NextTurnQueueEnvelope; at: number }
  | { kind: 'move'; id: string; beforeId: string | null }
  | { kind: 'remove'; id: string; entryRevision: number; at: number }
  | { kind: 'discard-unknown'; id: string; entryRevision: number; at: number }
  | { kind: 'clear-pending'; at: number }
  | { kind: 'pause'; reason: string }
  | { kind: 'resume' }
export type NextTurnQueueMutation =
  NextTurnQueueUserMutation | NextTurnQueueOwnerMutation
export type NextTurnQueueOwnerMutation =
  | { kind: 'enqueue-recovery'; id: string; envelope: NextTurnQueueEnvelope; at: number }
  | { kind: 'reject-recovery'; id: string; requestKey: string }
  | { kind: 'abandon-recovery'; id: string; entryRevision: number; at: number }
  | { kind: 'confirm-resume'; anchor: FrozenQueueSubmission['anchor'] }
  | { kind: 'recover-interrupted-submissions'; at: number }
  | { kind: 'claim'; envelope?: NextTurnQueueEnvelope; id: string; entryRevision: number; frozen: FrozenQueueSubmission; at: number }
  | { kind: 'not-submitted'; id: string; reason: string; at: number }
  | { kind: 'admission-unknown'; id: string; reason: string; submittedAt?: number; at: number }
  | { kind: 'accepted'; id: string; receipt: QueueAdmissionReceipt; submittedAt?: number; startedAt?: number; at: number }
  | { kind: 'confirmed-start'; id: string; startedAt: number; at: number }
  | { kind: 'terminal'; id: string; outcome: 'succeeded' | 'failed' | 'cancelled' | 'interrupted'; at: number }

export interface NextTurnQueueLimits {
  maxEntries: number
  maxRemoved: number
  maxTextBytes: number
  maxStateBytes: number
  maxMentions: number
  maxAttachments: number
  maxAttachmentBytes: number
  maxRevisions: number
  maxJournalBytes: number
  maxAuxiliaryFiles: number
  maxAuxiliaryBytes: number
}
export const DEFAULT_NEXT_TURN_QUEUE_LIMITS: Readonly<NextTurnQueueLimits> = Object.freeze({
  maxEntries: 100,
  maxRemoved: 2000,
  maxTextBytes: 1024 * 1024,
  maxStateBytes: 4 * 1024 * 1024,
  maxMentions: 100,
  maxAttachments: 32,
  maxAttachmentBytes: 100 * 1024 * 1024,
  maxRevisions: 5000,
  maxJournalBytes: 128 * 1024 * 1024,
  maxAuxiliaryFiles: 128,
  maxAuxiliaryBytes: 16 * 1024 * 1024
})
export interface QueueCommitReceipt {
  bucketKey: string
  revision: number
  operationId: string
  committedAt: number
  snapshotDigest: string
}
export interface QueueCommitResult {
  state: NextTurnQueueState
  receipt: QueueCommitReceipt
  replayed: boolean
  /** A directory sync may be unsupported on Windows; never equate this with a power-loss guarantee. */
  durabilityWarnings: string[]
}
export class NextTurnQueueError extends Error {
  constructor(
    readonly code:
      'INVALID' | 'SCOPE' | 'CAS' | 'CAPACITY' | 'CORRUPT' | 'IO' | 'AUTHORITY' | 'CONFLICT',
    message: string,
    readonly evidencePath?: string
  ) {
    super(message)
    this.name = 'NextTurnQueueError'
  }
}
