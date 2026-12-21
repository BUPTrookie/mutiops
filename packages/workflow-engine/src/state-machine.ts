import crypto from 'node:crypto';
import {
  canTransition,
  OutboxEntrySchema,
  TaskCheckpointSchema,
  type BestCandidatePointer,
  type BudgetUsage,
  type OutboxEntry,
  type OutboxReplayClass,
  type OutboxStatus,
  type RejectionDiagnostic,
  type TaskCheckpoint,
  type TaskLifecycleState,
} from '@multiops/contracts';

/**
 * Thrown when attempting a workflow lifecycle transition not permitted by `LEGAL_STATE_TRANSITIONS`.
 */
export class InvalidStateTransitionError extends Error {
  readonly fromState: TaskLifecycleState;
  readonly toState: TaskLifecycleState;
  readonly taskId?: string;

  constructor(fromState: TaskLifecycleState, toState: TaskLifecycleState, taskId?: string) {
    super(
      `Illegal workflow state transition${taskId ? ` for task "${taskId}"` : ''}: ${fromState} -> ${toState}`,
    );
    this.name = 'InvalidStateTransitionError';
    this.fromState = fromState;
    this.toState = toState;
    this.taskId = taskId;
  }
}

/**
 * Optional field updates applied atomically during `transitionState`.
 */
export interface CheckpointTransitionPatch {
  lastSeq?: number;
  interruptedFromState?: TaskLifecycleState;
  clearInterruptedFromState?: boolean;
  frozenManifestSha256?: string;
  clearFrozenManifestSha256?: boolean;
  bestCandidate?: BestCandidatePointer;
  clearBestCandidate?: boolean;
  budgetUsage?: BudgetUsage;
  evalLedgerBaseUsed?: number;
  committedRagVerdicts?: TaskCheckpoint['committedRagVerdicts'];
  reworkAttempt?: number;
  latestRejection?: RejectionDiagnostic;
  clearLatestRejection?: boolean;
  stage2OpaqueState?: unknown;
  clearStage2OpaqueState?: boolean;
  incrementStageRevision?: boolean;
  updatedAt?: string;
}

const REVISION_INCREMENT_STATES = new Set<TaskLifecycleState>([
  'S3_SELF_ITERATING',
  'S5_REJECTED_REWORK',
]);

/**
 * Pure deterministic workflow FSM transition function.
 * Enforces `canTransition`, updates `stageRevision` on entering `S3_SELF_ITERATING` or
 * `S5_REJECTED_REWORK`, records `interruptedFromState` on entering `S4_INTERRUPTED`,
 * and returns a Zod-validated immutable `TaskCheckpoint`.
 */
export function transitionState(
  checkpoint: TaskCheckpoint,
  nextState: TaskLifecycleState,
  patch: CheckpointTransitionPatch = {},
): TaskCheckpoint {
  if (!canTransition(checkpoint.state, nextState)) {
    throw new InvalidStateTransitionError(checkpoint.state, nextState, checkpoint.taskId);
  }

  const nextStageRevision =
    patch.incrementStageRevision || REVISION_INCREMENT_STATES.has(nextState)
      ? checkpoint.stageRevision + 1
      : checkpoint.stageRevision;

  let nextInterruptedFrom: TaskLifecycleState | undefined;
  if (nextState === 'S4_INTERRUPTED') {
    nextInterruptedFrom = patch.interruptedFromState ?? checkpoint.state;
  } else if (patch.clearInterruptedFromState || checkpoint.state === 'S4_INTERRUPTED') {
    nextInterruptedFrom = undefined;
  } else {
    nextInterruptedFrom = patch.interruptedFromState ?? checkpoint.interruptedFromState;
  }

  const nextLatestRejection = patch.clearLatestRejection
    ? undefined
    : patch.latestRejection ?? checkpoint.latestRejection;

  const nextStage2OpaqueState = patch.clearStage2OpaqueState
    ? undefined
    : patch.stage2OpaqueState !== undefined
      ? patch.stage2OpaqueState
      : checkpoint.stage2OpaqueState;

  const nextFrozenManifestSha256 = patch.clearFrozenManifestSha256
    ? undefined
    : patch.frozenManifestSha256 ?? checkpoint.frozenManifestSha256;
  const nextBestCandidate = patch.clearBestCandidate
    ? undefined
    : patch.bestCandidate ?? checkpoint.bestCandidate;

  const candidate: TaskCheckpoint = {
    schemaVersion: '1.0',
    taskId: checkpoint.taskId,
    lastSeq: patch.lastSeq ?? checkpoint.lastSeq,
    stageRevision: nextStageRevision,
    state: nextState,
    ...(nextInterruptedFrom !== undefined ? { interruptedFromState: nextInterruptedFrom } : {}),
    ...(nextFrozenManifestSha256 !== undefined
      ? { frozenManifestSha256: nextFrozenManifestSha256 }
      : {}),
    ...(nextBestCandidate !== undefined ? { bestCandidate: nextBestCandidate } : {}),
    budgetUsage: patch.budgetUsage ?? checkpoint.budgetUsage,
    ...(patch.evalLedgerBaseUsed !== undefined || checkpoint.evalLedgerBaseUsed !== undefined
      ? { evalLedgerBaseUsed: patch.evalLedgerBaseUsed ?? checkpoint.evalLedgerBaseUsed }
      : {}),
    ...(patch.committedRagVerdicts !== undefined || checkpoint.committedRagVerdicts !== undefined
      ? { committedRagVerdicts: patch.committedRagVerdicts ?? checkpoint.committedRagVerdicts }
      : {}),
    reworkAttempt: patch.reworkAttempt ?? checkpoint.reworkAttempt,
    ...(nextLatestRejection !== undefined ? { latestRejection: nextLatestRejection } : {}),
    ...(nextStage2OpaqueState !== undefined ? { stage2OpaqueState: nextStage2OpaqueState } : {}),
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
  };

  return TaskCheckpointSchema.parse(candidate);
}

/**
 * Input parameters for constructing a transactional Outbox intent record.
 */
export interface BuildOutboxEntryParams {
  taskId: string;
  stageRevision: number;
  actionType: string;
  replayClass: OutboxReplayClass;
  payload?: unknown;
  dispatchId?: string;
  status?: OutboxStatus;
  entryId?: string;
  createdAt?: string;
  updatedAt?: string;
  errorMessage?: string;
}

/**
 * Build and Zod-validate a transactional `OutboxEntry` distinguishing `REPLAY_SAFE`
 * (idempotent, safely re-executable on crash recovery) from `PROCESS_BOUND`
 * (tied to a live OS/agent process and settled on recovery).
 */
export function buildOutboxEntry(params: BuildOutboxEntryParams): OutboxEntry {
  const nowIso = params.createdAt ?? new Date().toISOString();
  return OutboxEntrySchema.parse({
    entryId: params.entryId ?? `obx-${crypto.randomUUID()}`,
    taskId: params.taskId,
    stageRevision: params.stageRevision,
    ...(params.dispatchId !== undefined ? { dispatchId: params.dispatchId } : {}),
    actionType: params.actionType,
    replayClass: params.replayClass,
    status: params.status ?? 'pending',
    payload: params.payload ?? {},
    createdAt: nowIso,
    updatedAt: params.updatedAt ?? nowIso,
    ...(params.errorMessage !== undefined ? { errorMessage: params.errorMessage } : {}),
  });
}

/**
 * Build a settlement update record for an existing `OutboxEntry` to be appended to `outbox.jsonl`.
 */
export function settleOutboxEntry(
  entry: OutboxEntry,
  status: OutboxStatus,
  errorMessage?: string,
  updatedAt = new Date().toISOString(),
): OutboxEntry {
  return OutboxEntrySchema.parse({
    ...entry,
    status,
    updatedAt,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  });
}

/**
 * Fold append-only `outbox.jsonl` entries by `entryId` to obtain the latest materialized state
 * of each transactional outbox entry in first-seen order.
 */
export function projectLatestOutboxEntries(entries: readonly OutboxEntry[]): OutboxEntry[] {
  const byId = new Map<string, OutboxEntry>();
  for (const entry of entries) {
    byId.set(entry.entryId, entry);
  }
  return Array.from(byId.values());
}

/**
 * Return projected `PROCESS_BOUND` entries still in `'pending'` or `'in_flight'` status.
 */
export function findUnsettledProcessBoundEntries(entries: readonly OutboxEntry[]): OutboxEntry[] {
  return projectLatestOutboxEntries(entries).filter(
    (entry) =>
      entry.replayClass === 'PROCESS_BOUND' &&
      (entry.status === 'pending' || entry.status === 'in_flight'),
  );
}
