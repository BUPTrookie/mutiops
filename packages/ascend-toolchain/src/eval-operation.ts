import { randomUUID } from 'node:crypto';
import type { BudgetTracker } from './budget.js';
import type { NpuDeviceLease, NpuDeviceLeaseManager } from './npu-lease.js';

export type EvalOperationKind =
  | 'verify'
  | 'profile'
  | 'clean_build'
  | 'verify_fidelity'
  | 'mcp_verify'
  | 'mcp_profile';

export interface EvalOperationRecord {
  operationId: string;
  kind: EvalOperationKind;
  ownerTag: string;
}

export interface EvalOperationLedger {
  started(record: EvalOperationRecord): Promise<void>;
  settled(
    record: EvalOperationRecord,
    status: 'completed' | 'failed' | 'cancelled',
    reason?: string,
  ): Promise<void>;
  /** True when this exact operation already has a durable started row. */
  hasStarted?(operationId: string): Promise<boolean>;
}

export interface ChargedOperationOptions<T> {
  operationId: string;
  kind: EvalOperationKind;
  ownerTag: string;
  budget: BudgetTracker;
  leaseManager: NpuDeviceLeaseManager;
  evalLedger?: EvalOperationLedger;
  signal?: AbortSignal;
  /** Called after durable `started` succeeds and the reservation is charged. */
  onStarted?: () => void;
  /** Called when an admission is released without executing. */
  onCancelled?: () => void;
  fn: (lease: NpuDeviceLease) => Promise<T>;
}

/** Globally unique id for a genuinely new chargeable execution. */
export function newEvalOperationId(kind: EvalOperationKind, ownerTag: string): string {
  return `${kind}:${ownerTag}:${randomUUID()}`;
}

/**
 * The single admission entry shared by host tools and branch MCP tools:
 * reserve → acquire lease → durable `started` → charge → run, always releasing the
 * reservation and lease. A replay of an already-started operation never re-runs it.
 */
export async function runChargedOperation<T>(
  options: ChargedOperationOptions<T>,
): Promise<T> {
  const { operationId, kind, ownerTag, budget, leaseManager, evalLedger, signal, fn } = options;
  if (evalLedger?.hasStarted !== undefined && (await evalLedger.hasStarted(operationId))) {
    throw new Error(`eval operation ${operationId} already started; refusing to replay`);
  }
  const reservation = budget.reserve(operationId, 1);
  let lease: Awaited<ReturnType<NpuDeviceLeaseManager['acquire']>> | undefined;
  let started = false;
  let status: 'completed' | 'failed' | 'cancelled' = 'failed';
  let failure: unknown;
  try {
    lease = await leaseManager.acquire(ownerTag, signal);
    await evalLedger?.started({ operationId, kind, ownerTag });
    reservation.start();
    started = true;
    options.onStarted?.();
    const result = await fn(lease);
    status = 'completed';
    return result;
  } catch (err) {
    failure = err;
    status = started ? 'failed' : 'cancelled';
    if (!started) {
      options.onCancelled?.();
    }
    throw err;
  } finally {
    reservation.settle();
    lease?.release();
    await evalLedger
      ?.settled(
        { operationId, kind, ownerTag },
        status,
        failure instanceof Error ? failure.message : undefined,
      )
      .catch(() => undefined);
  }
}
