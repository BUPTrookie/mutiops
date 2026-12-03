import {
  BudgetLimitSchema,
  type BudgetLimit,
  type BudgetSnapshot,
} from '@multiops/contracts';

export type BudgetExhaustedReason = 'evals' | 'wall_clock' | 'branches';

/**
 * Error thrown whenever a task exceeds its hard evaluation, wall-clock, or branch budget ceiling B.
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
 * Deterministic host-enforced budget controller for evaluation counts, wall-clock time,
 * and architecture branches (B = {maxEvals, maxWallClockMs, maxBranchesK}).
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
  private exhaustedReason?: 'evals' | 'wall_clock';
  private wallClockTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(limit: BudgetLimit, options: BudgetTrackerOptions = {}) {
    this.limit = BudgetLimitSchema.parse(limit);
    this.now = options.now ?? Date.now;
    this.startedAtMs = this.now();

    if (options.armWallClockTimer !== false) {
      this.wallClockTimer = setTimeout(() => {
        this.checkWallClock();
      }, this.limit.maxWallClockMs);
      if (typeof this.wallClockTimer === 'object' && 'unref' in this.wallClockTimer) {
        this.wallClockTimer.unref();
      }
    }
  }

  /**
   * Aborts immediately once `usedEvals >= maxEvals` or wall-clock budget expires.
   */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /**
   * Aborts only when wall-clock budget expires or `dispose()` is called, allowing an
   * already-authorized final evaluation to complete without cancelling itself mid-flight.
   */
  get wallClockSignal(): AbortSignal {
    return this.wallClockAbortController.signal;
  }

  /**
   * Consume `count` evaluations from budget B.
   * Triggers abort and throws `BudgetExhaustedError` if already exhausted or if `count` exceeds remaining budget.
   * Also triggers `signal` abort immediately once `usedEvals >= maxEvals`.
   */
  consumeEval(count = 1, reason?: string): BudgetSnapshot {
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`consumeEval requires a positive integer count, got ${count}`);
    }

    this.checkWallClock();
    if (this.exhaustedReason === 'wall_clock') {
      const snapshot = this.buildSnapshot();
      throw new BudgetExhaustedError('wall_clock', snapshot);
    }

    if (this.usedEvals + count > this.limit.maxEvals) {
      this.markExhausted('evals', reason ?? 'Evaluation budget exceeded');
      const snapshot = this.buildSnapshot();
      throw new BudgetExhaustedError('evals', snapshot);
    }

    this.usedEvals += count;
    if (this.usedEvals >= this.limit.maxEvals) {
      this.markExhausted('evals', reason ?? 'Evaluation budget reached');
    }

    return this.buildSnapshot();
  }

  /**
   * Register an architecture branch ID, enforcing `maxBranchesK` for distinct branches.
   * Re-registering an already known `branchId` is idempotent.
   */
  registerBranch(branchId: string): BudgetSnapshot {
    if (!branchId || branchId.trim().length === 0) {
      throw new Error('registerBranch requires a non-empty branchId');
    }

    this.checkWallClock();
    if (!this.branches.has(branchId)) {
      if (this.branches.size >= this.limit.maxBranchesK) {
        const snapshot = this.buildSnapshot();
        throw new BudgetExhaustedError(
          'branches',
          snapshot,
          `Branch budget exceeded: cannot create '${branchId}' (${this.branches.size}/${this.limit.maxBranchesK})`,
        );
      }
      this.branches.add(branchId);
    }

    return this.buildSnapshot();
  }

  /**
   * Check whether a branch can be created (or is already registered) without exceeding `maxBranchesK`.
   */
  hasBranchBudget(branchId?: string): boolean {
    if (branchId !== undefined && this.branches.has(branchId)) {
      return true;
    }
    return this.branches.size < this.limit.maxBranchesK;
  }

  /**
   * Return true if wall-clock budget remains and at least `needed` evaluation units remain.
   */
  hasEvalBudget(needed = 1): boolean {
    if (!Number.isInteger(needed) || needed < 0) {
      throw new RangeError(`hasEvalBudget requires non-negative integer needed, got ${needed}`);
    }
    this.checkWallClock();
    if (this.exhaustedReason !== undefined) {
      return false;
    }
    return this.getAvailableEvals() >= needed;
  }

  /** Billable capacity remaining after started work, in-memory reservations and holds. */
  getAvailableEvals(): number {
    return Math.max(
      0,
      this.limit.maxEvals - this.usedEvals - this.reservedEvals - this.getHeldEvals(),
    );
  }

  /** Reserve quota so concurrent admissions cannot overcommit the hard ledger. */
  reserve(operationId: string, count = 1): BudgetReservation {
    if (operationId.trim().length === 0) {
      throw new Error('reserve requires a non-empty operationId');
    }
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`reserve requires a positive integer count, got ${count}`);
    }
    this.checkWallClock();
    if (this.exhaustedReason === 'wall_clock') {
      throw new BudgetExhaustedError('wall_clock', this.buildSnapshot());
    }
    if (this.getAvailableEvals() < count) {
      const snapshot = this.buildSnapshot();
      throw new BudgetExhaustedError('evals', snapshot, `Cannot admit ${operationId}: insufficient evals`);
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
        if (this.usedEvals >= this.limit.maxEvals) {
          // Exhaustion blocks new admissions only; the started operation must finish.
          this.exhaustedReason = 'evals';
        }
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
   * Return an immutable snapshot of current budget usage and remaining ceilings.
   */
  getSnapshot(): BudgetSnapshot {
    this.checkWallClock();
    return this.buildSnapshot();
  }

  /**
   * Release internal wall-clock timer resources.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.wallClockTimer !== undefined) {
      clearTimeout(this.wallClockTimer);
      this.wallClockTimer = undefined;
    }
  }

  private checkWallClock(): void {
    if (this.exhaustedReason === 'wall_clock') {
      return;
    }
    const elapsed = Math.max(0, this.now() - this.startedAtMs);
    if (elapsed >= this.limit.maxWallClockMs) {
      this.markExhausted('wall_clock', 'Wall-clock budget expired');
    }
  }

  private markExhausted(reason: 'evals' | 'wall_clock', detail: string): void {
    if (this.exhaustedReason === undefined) {
      this.exhaustedReason = reason;
    } else if (reason === 'wall_clock' && this.exhaustedReason !== 'wall_clock') {
      this.exhaustedReason = 'wall_clock';
    }

    const snapshot = this.buildSnapshot();
    const abortErr = new BudgetExhaustedError(reason, snapshot, detail);

    if (reason === 'wall_clock' && !this.wallClockAbortController.signal.aborted) {
      this.wallClockAbortController.abort(abortErr);
    }
    // Evaluation exhaustion only blocks new admissions; it must never cancel an
    // already-admitted in-flight operation (for example the final R2/profile step).
    if (reason === 'wall_clock' && !this.abortController.signal.aborted) {
      this.abortController.abort(abortErr);
    }
    if (this.wallClockTimer !== undefined) {
      clearTimeout(this.wallClockTimer);
      this.wallClockTimer = undefined;
    }
  }

  private buildSnapshot(): BudgetSnapshot {
    const elapsedWallClockMs = Math.max(0, this.now() - this.startedAtMs);
    const remainingWallClockMs = Math.max(0, this.limit.maxWallClockMs - elapsedWallClockMs);
    const remainingEvals = Math.max(0, this.limit.maxEvals - this.usedEvals);
    const branchesCreated = this.branches.size;
    const remainingBranchesK = Math.max(0, this.limit.maxBranchesK - branchesCreated);
    const exhausted = this.exhaustedReason !== undefined;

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
      exhausted,
      ...(this.exhaustedReason !== undefined ? { exhaustedReason: this.exhaustedReason } : {}),
    };
  }
}
