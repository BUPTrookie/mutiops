import {
  BudgetLimitSchema,
  type BudgetLimit,
  type BudgetSnapshot,
} from '@multiops/contracts';

export type BudgetExhaustedReason = 'evals' | 'wall_clock' | 'branches';

/**
 * Legacy error type retained for wire/enum compatibility with frozen 1.0 contracts.
 * The host no longer raises budget-ceiling errors; ceilings are advisory telemetry only.
 */
export class BudgetExhaustedError extends Error {
  readonly reason: BudgetExhaustedReason;
  readonly snapshot: BudgetSnapshot;

  constructor(reason: BudgetExhaustedReason, snapshot: BudgetSnapshot, message?: string) {
    super(
      message ??
        `Budget exhausted (${reason}): evals=${snapshot.usedEvals}/${snapshot.totalEvals}, ` +
          `wallClockMs=${snapshot.elapsedWallClockMs}/${snapshot.maxWallClockMs}, ` +
          `branches=${snapshot.branchesCreated}/${snapshot.maxBranchesK}`,
    );
    this.name = 'BudgetExhaustedError';
    this.reason = reason;
    this.snapshot = snapshot;
  }
}

export interface BudgetTrackerOptions {
  now?: () => number;
  armWallClockTimer?: boolean;
}

/** One chargeable operation: reserved on admission, charged only once the runner starts. */
export interface BudgetReservation {
  readonly operationId: string;
  readonly count: number;
  readonly started: boolean;
  /** Persist `started`, then move the reserved amount into the used ledger. */
  start(): void;
  /** Release an admission that never started. No-op after `start()`. */
  cancel(): void;
  /** Final cleanup; releases the reservation if it never started. */
  settle(): void;
}

interface HoldEntry {
  count: number;
}

/**
 * Passive usage tracker for evaluations, wall-clock time, and branches.
 * Limits from `budgetLimit` are reported in snapshots for telemetry/display only and
 * never stop work: no timers are armed, no signals abort, and no ceiling throws.
 */
export class BudgetTracker {
  private readonly limit: BudgetLimit;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private readonly abortController = new AbortController();
  private readonly wallClockAbortController = new AbortController();
  private readonly branches = new Set<string>();

  private usedEvals = 0;
  private reservedEvals = 0;
  private readonly holds = new Map<string, HoldEntry>();

  constructor(limit: BudgetLimit, options: BudgetTrackerOptions = {}) {
    this.limit = BudgetLimitSchema.parse(limit);
    this.now = options.now ?? Date.now;
    this.startedAtMs = this.now();
  }

  /** Legacy signal accessor; never aborts because budgets are advisory. */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /** Legacy wall-clock signal accessor; never aborts because budgets are advisory. */
  get wallClockSignal(): AbortSignal {
    return this.wallClockAbortController.signal;
  }

  /** Record `count` consumed evaluations. */
  consumeEval(count = 1, _reason?: string): BudgetSnapshot {
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`consumeEval requires a positive integer count, got ${count}`);
    }
    this.usedEvals += count;
    return this.buildSnapshot();
  }

  /**
   * Register an architecture branch ID for usage accounting.
   * Re-registering an already known `branchId` is idempotent.
   */
  registerBranch(branchId: string): BudgetSnapshot {
    if (!branchId || branchId.trim().length === 0) {
      throw new Error('registerBranch requires a non-empty branchId');
    }
    this.branches.add(branchId);
    return this.buildSnapshot();
  }

  /** Advisory compatibility: branch creation is never blocked by host budget. */
  hasBranchBudget(_branchId?: string): boolean {
    return true;
  }

  /** Advisory compatibility: evaluation admission is never blocked by host budget. */
  hasEvalBudget(needed = 1): boolean {
    if (!Number.isInteger(needed) || needed < 0) {
      throw new RangeError(`hasEvalBudget requires non-negative integer needed, got ${needed}`);
    }
    return true;
  }

  /** Billable capacity remaining after started work, in-memory reservations and holds. */
  getAvailableEvals(): number {
    return Math.max(
      0,
      this.limit.maxEvals - this.usedEvals - this.reservedEvals - this.getHeldEvals(),
    );
  }

  /** Track an evaluation admission for usage accounting without enforcing ceilings. */
  reserve(operationId: string, count = 1): BudgetReservation {
    if (operationId.trim().length === 0) {
      throw new Error('reserve requires a non-empty operationId');
    }
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`reserve requires a positive integer count, got ${count}`);
    }
    this.reservedEvals += count;
    let started = false;
    let settled = false;
    const reservation: BudgetReservation = {
      operationId,
      count,
      get started() {
        return started;
      },
      start: () => {
        if (started || settled) {
          return;
        }
        started = true;
        this.reservedEvals = Math.max(0, this.reservedEvals - count);
        this.usedEvals += count;
      },
      cancel: () => {
        if (started || settled) {
          return;
        }
        settled = true;
        this.reservedEvals = Math.max(0, this.reservedEvals - count);
      },
      settle: () => {
        if (settled) {
          return;
        }
        settled = true;
        if (!started) {
          this.reservedEvals = Math.max(0, this.reservedEvals - count);
        }
      },
    };
    return reservation;
  }

  /** Hold quota for a later stage (for example the Stage 3 clean-build reservation). */
  holdEval(owner: string, count = 1): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`holdEval requires a non-negative integer count, got ${count}`);
    }
    if (count === 0) {
      this.holds.delete(owner);
      return;
    }
    this.holds.set(owner, { count });
  }

  releaseHold(owner: string): void {
    this.holds.delete(owner);
  }

  getHeldEvals(): number {
    let total = 0;
    for (const hold of this.holds.values()) {
      total += hold.count;
    }
    return total;
  }

  /**
   * Return an immutable snapshot of current budget usage and advisory limits.
   */
  getSnapshot(): BudgetSnapshot {
    return this.buildSnapshot();
  }

  /** Compatibility no-op; passive tracker owns no timer resources. */
  dispose(): void {
    // intentionally empty
  }

  private buildSnapshot(): BudgetSnapshot {
    const elapsedWallClockMs = Math.max(0, this.now() - this.startedAtMs);
    const remainingWallClockMs = Math.max(0, this.limit.maxWallClockMs - elapsedWallClockMs);
    const remainingEvals = Math.max(0, this.limit.maxEvals - this.usedEvals);
    const branchesCreated = this.branches.size;
    const remainingBranchesK = Math.max(0, this.limit.maxBranchesK - branchesCreated);

    return {
      totalEvals: this.limit.maxEvals,
      usedEvals: this.usedEvals,
      remainingEvals,
      maxWallClockMs: this.limit.maxWallClockMs,
      elapsedWallClockMs,
      remainingWallClockMs,
      maxBranchesK: this.limit.maxBranchesK,
      branchesCreated,
      remainingBranchesK,
      exhausted: false,
    };
  }
}
