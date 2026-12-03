import type { WorkflowEventEnvelope } from '@multiops/contracts';
import type { TaskWorkspaceManager } from '@multiops/workspace-manager';

export type WorkflowEventListener = (envelope: WorkflowEventEnvelope) => void;

interface SubscriptionEntry {
  taskId: string;
  listener: WorkflowEventListener;
  replaying: boolean;
  closed: boolean;
  lastDeliveredSeq: number;
  buffer: WorkflowEventEnvelope[];
}

/**
 * Incremental workflow event hub providing gap-free, duplicate-free projection
 * from `events.jsonl` replay (`seq > afterSeq`) seamlessly into live in-memory push.
 */
export class WorkflowEventHub {
  private readonly workspaceManager: TaskWorkspaceManager;
  private readonly subscriptionsByTask = new Map<string, Set<SubscriptionEntry>>();

  constructor(workspaceManager: TaskWorkspaceManager) {
    this.workspaceManager = workspaceManager;
  }

  /**
   * Broadcast a newly persisted `WorkflowEventEnvelope` to all active subscribers for its task.
   */
  publish(envelope: WorkflowEventEnvelope): void {
    const subs = this.subscriptionsByTask.get(envelope.taskId);
    if (!subs || subs.size === 0) {
      return;
    }

    for (const sub of Array.from(subs)) {
      if (sub.closed) {
        continue;
      }
      if (sub.replaying) {
        sub.buffer.push(envelope);
        continue;
      }
      if (envelope.seq > sub.lastDeliveredSeq) {
        sub.lastDeliveredSeq = envelope.seq;
        sub.listener(envelope);
      }
    }
  }

  /**
   * Subscribe to events for `taskId` with `seq > afterSeq`.
   * Replays persisted events from `events.jsonl` first, then drains buffered live events
   * deduplicated by `seq`, and switches seamlessly to live push.
   * Returns an idempotent unsubscribe function.
   */
  async subscribe(
    taskId: string,
    afterSeq: number,
    listener: WorkflowEventListener,
  ): Promise<() => void> {
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new RangeError(`afterSeq must be a non-negative integer, got ${afterSeq}`);
    }

    const sub: SubscriptionEntry = {
      taskId,
      listener,
      replaying: true,
      closed: false,
      lastDeliveredSeq: afterSeq,
      buffer: [],
    };

    let taskSubs = this.subscriptionsByTask.get(taskId);
    if (!taskSubs) {
      taskSubs = new Set();
      this.subscriptionsByTask.set(taskId, taskSubs);
    }
    taskSubs.add(sub);

    const unsubscribe = () => {
      if (sub.closed) {
        return;
      }
      sub.closed = true;
      sub.buffer.length = 0;
      const setForTask = this.subscriptionsByTask.get(taskId);
      if (setForTask) {
        setForTask.delete(sub);
        if (setForTask.size === 0) {
          this.subscriptionsByTask.delete(taskId);
        }
      }
    };

    try {
      const historical = await this.workspaceManager.readEvents(taskId, afterSeq);
      historical.sort((a, b) => a.seq - b.seq);

      for (const envelope of historical) {
        if (sub.closed) {
          return unsubscribe;
        }
        if (envelope.seq > sub.lastDeliveredSeq) {
          sub.lastDeliveredSeq = envelope.seq;
          sub.listener(envelope);
        }
      }

      // Drain any live events published while historical replay was awaiting disk I/O.
      while (sub.buffer.length > 0) {
        if (sub.closed) {
          return unsubscribe;
        }
        const batch = sub.buffer.splice(0, sub.buffer.length);
        batch.sort((a, b) => a.seq - b.seq);
        for (const envelope of batch) {
          if (sub.closed) {
            return unsubscribe;
          }
          if (envelope.seq > sub.lastDeliveredSeq) {
            sub.lastDeliveredSeq = envelope.seq;
            sub.listener(envelope);
          }
        }
      }

      sub.replaying = false;
      return unsubscribe;
    } catch (err) {
      unsubscribe();
      throw err;
    }
  }
}
