import type { OutboxEntry, TaskCheckpoint } from '@multiops/contracts';
import type {
  EvalOperationLedger,
  EvalOperationRecord,
} from '@multiops/ascend-toolchain';
import type { TaskWorkspaceManager } from '@multiops/workspace-manager';
import { buildOutboxEntry, projectLatestOutboxEntries, settleOutboxEntry } from './state-machine.js';

export const EVAL_EXECUTE_ACTION = 'eval.execute';

interface EvalPayload {
  operationId: string;
  kind: string;
  ownerTag: string;
  startedAt: string;
  settledAt?: string;
}

/**
 * Append-only `eval.execute` ledger in the existing outbox. A started operation is durable
 * before the runner runs and is charged exactly once even if the process dies afterwards.
 */
export class EvalOutboxLedger implements EvalOperationLedger {
  private readonly startedEntries = new Map<string, OutboxEntry>();
  private readonly tasks = new Map<string, Promise<void>>();

  constructor(
    private readonly workspaceManager: TaskWorkspaceManager,
    private readonly taskId: string,
    private readonly stageRevision: number,
  ) {}

  private entryId(operationId: string): string {
    return `eval-${operationId}`;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tasks.get(this.taskId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.tasks.set(
      this.taskId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  async claimStarted(record: EvalOperationRecord): Promise<boolean> {
    return this.serialize(async () => {
      const entryId = this.entryId(record.operationId);
      if (this.startedEntries.has(entryId)) {
        return false;
      }
      const existing = projectLatestOutboxEntries(
        await this.workspaceManager.readOutbox(this.taskId),
      ).find((entry) => entry.entryId === entryId);
      if (existing !== undefined) {
        this.startedEntries.set(entryId, existing);
        return false;
      }
      const entry = buildOutboxEntry({
        entryId,
        taskId: this.taskId,
        stageRevision: this.stageRevision,
        actionType: EVAL_EXECUTE_ACTION,
        replayClass: 'PROCESS_BOUND',
        status: 'in_flight',
        payload: {
          operationId: record.operationId,
          kind: record.kind,
          ownerTag: record.ownerTag,
          startedAt: new Date().toISOString(),
        } satisfies EvalPayload,
      });
      await this.workspaceManager.appendOutbox(this.taskId, entry);
      this.startedEntries.set(entryId, entry);
      return true;
    });
  }

  async hasStarted(operationId: string): Promise<boolean> {
    const entryId = this.entryId(operationId);
    if (this.startedEntries.has(entryId)) {
      return true;
    }
    const entries = projectLatestOutboxEntries(await this.workspaceManager.readOutbox(this.taskId));
    return entries.some(
      (entry) =>
        entry.entryId === entryId &&
        typeof (entry.payload as Partial<EvalPayload>).startedAt === 'string',
    );
  }

  started(record: EvalOperationRecord): Promise<void> {
    return this.serialize(async () => {
      const entryId = this.entryId(record.operationId);
      if (this.startedEntries.has(entryId)) {
        return;
      }
      const existing = projectLatestOutboxEntries(
        await this.workspaceManager.readOutbox(this.taskId),
      ).find((entry) => entry.entryId === entryId);
      if (existing !== undefined) {
        this.startedEntries.set(entryId, existing);
        return;
      }
      const entry = buildOutboxEntry({
        entryId,
        taskId: this.taskId,
        stageRevision: this.stageRevision,
        actionType: EVAL_EXECUTE_ACTION,
        replayClass: 'PROCESS_BOUND',
        status: 'in_flight',
        payload: {
          operationId: record.operationId,
          kind: record.kind,
          ownerTag: record.ownerTag,
          startedAt: new Date().toISOString(),
        } satisfies EvalPayload,
      });
      await this.workspaceManager.appendOutbox(this.taskId, entry);
      this.startedEntries.set(entryId, entry);
    });
  }

  settled(
    record: EvalOperationRecord,
    status: 'completed' | 'failed' | 'cancelled',
    reason?: string,
  ): Promise<void> {
    return this.serialize(async () => {
      if (status === 'cancelled') {
        return;
      }
      const entryId = this.entryId(record.operationId);
      const entry =
        this.startedEntries.get(entryId) ??
        projectLatestOutboxEntries(await this.workspaceManager.readOutbox(this.taskId)).find(
          (candidate) => candidate.entryId === entryId,
        );
      if (entry === undefined) {
        return;
      }
      const payload = entry.payload as EvalPayload;
      await this.workspaceManager.appendOutbox(
        this.taskId,
        settleOutboxEntry(
          {
            ...entry,
            payload: { ...payload, settledAt: new Date().toISOString() },
          },
          status === 'completed' ? 'completed' : 'failed',
          reason,
        ),
      );
    });
  }
}

/** Distinct operations that reached their durable `started` point. */
export function startedEvalOperationIds(entries: readonly OutboxEntry[]): string[] {
  const ids = new Set<string>();
  for (const entry of projectLatestOutboxEntries(entries)) {
    if (entry.actionType !== EVAL_EXECUTE_ACTION) {
      continue;
    }
    const payload = entry.payload as Partial<EvalPayload>;
    if (
      typeof payload.operationId === 'string' &&
      typeof payload.startedAt === 'string' &&
      payload.startedAt.length > 0
    ) {
      ids.add(payload.operationId);
    }
  }
  return [...ids].sort();
}

/**
 * Recover the hard ledger as `base + distinct started operations`. Checkpoint counters are
 * never added on top, so repeated recovery is idempotent.
 */
export function reconcileEvalUsage(
  checkpoint: Pick<TaskCheckpoint, 'budgetUsage' | 'evalLedgerBaseUsed'>,
  entries: readonly OutboxEntry[],
): { baseUsed: number; evalsUsed: number; startedOperationIds: string[] } {
  const baseUsed = checkpoint.evalLedgerBaseUsed ?? checkpoint.budgetUsage.evalsUsed;
  const startedOperationIds = startedEvalOperationIds(entries);
  return {
    baseUsed,
    evalsUsed: baseUsed + startedOperationIds.length,
    startedOperationIds,
  };
}

/** Settle any started-but-unsettled eval ledger entries as aborted_on_recovery. */
export async function reconcileEvalOutbox(
  workspaceManager: TaskWorkspaceManager,
  taskId: string,
): Promise<OutboxEntry[]> {
  const entries = await workspaceManager.readOutbox(taskId);
  const latest = projectLatestOutboxEntries(entries);
  const settled: OutboxEntry[] = [];
  for (const entry of latest) {
    if (
      entry.actionType === EVAL_EXECUTE_ACTION &&
      (entry.status === 'in_flight' || entry.status === 'pending')
    ) {
      const updated = settleOutboxEntry(
        entry,
        'failed',
        'aborted_on_recovery: eval.execute started but not settled',
      );
      await workspaceManager.appendOutbox(taskId, updated);
      settled.push(updated);
    }
  }
  return settled;
}
