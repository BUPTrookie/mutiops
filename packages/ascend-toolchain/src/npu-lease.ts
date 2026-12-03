import { randomUUID } from 'node:crypto';

export interface NpuDeviceLease {
  readonly leaseId: string;
  readonly deviceId: number;
  readonly ownerTag: string;
  readonly acquiredAt: string;
  readonly acquiredAtMs: number;
  readonly env: { readonly ASCEND_RT_VISIBLE_DEVICES: string };
  readonly released: boolean;
  release(): void;
}

export interface NpuLeaseManagerOptions {
  deviceIds: readonly number[];
  now?: () => number;
}

export interface NpuLeaseActiveEntry {
  leaseId: string;
  deviceId: number;
  ownerTag: string;
  acquiredAt: string;
}

export interface NpuLeasePoolStatus {
  totalDevices: number;
  freeDeviceIds: number[];
  activeLeases: NpuLeaseActiveEntry[];
  waitingCount: number;
  waitingOwners: string[];
}

interface PendingWaiter {
  ownerTag: string;
  resolve: (lease: NpuDeviceLease) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
  settled: boolean;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const detail =
    typeof reason === 'string' && reason.length > 0
      ? reason
      : reason instanceof Error
        ? reason.message
        : 'Aborted while waiting for NPU device lease';
  const err = new Error(detail, reason !== undefined ? { cause: reason } : undefined);
  err.name = 'AbortError';
  return err;
}

/**
 * Exclusive FIFO lease scheduler for physical Ascend NPU devices.
 * Guarantees each device ID is held by at most one evaluation at a time and
 * injects `ASCEND_RT_VISIBLE_DEVICES` into the leased execution context.
 */
export class NpuDeviceLeaseManager {
  private readonly allDeviceIds: readonly number[];
  private readonly freeDeviceIds: number[];
  private readonly activeLeases = new Map<number, NpuLeaseActiveEntry>();
  private readonly waitQueue: PendingWaiter[] = [];
  private readonly now: () => number;

  constructor(options: NpuLeaseManagerOptions) {
    if (!Array.isArray(options.deviceIds) || options.deviceIds.length === 0) {
      throw new Error('NpuDeviceLeaseManager requires at least one physical device ID');
    }
    const seen = new Set<number>();
    for (const id of options.deviceIds) {
      if (!Number.isInteger(id) || id < 0) {
        throw new Error(`Invalid NPU device ID: ${id}`);
      }
      if (seen.has(id)) {
        throw new Error(`Duplicate NPU device ID: ${id}`);
      }
      seen.add(id);
    }
    this.allDeviceIds = [...options.deviceIds];
    this.freeDeviceIds = [...options.deviceIds];
    this.now = options.now ?? Date.now;
  }

  /**
   * Acquire an exclusive lease on a physical NPU device.
   * Queues in FIFO order when all devices are busy; supports AbortSignal cancellation while queued.
   */
  acquire(ownerTag: string, signal?: AbortSignal): Promise<NpuDeviceLease> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }

    const freeDeviceId = this.freeDeviceIds.shift();
    if (freeDeviceId !== undefined) {
      return Promise.resolve(this.createLease(freeDeviceId, ownerTag));
    }

    return new Promise<NpuDeviceLease>((resolve, reject) => {
      const waiter: PendingWaiter = {
        ownerTag,
        resolve,
        reject,
        cleanup: () => {},
        settled: false,
      };

      if (signal) {
        const onAbort = () => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          const idx = this.waitQueue.indexOf(waiter);
          if (idx !== -1) {
            this.waitQueue.splice(idx, 1);
          }
          waiter.cleanup();
          reject(createAbortError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.waitQueue.push(waiter);
    });
  }

  /**
   * Execute `fn` while holding an exclusive NPU device lease, guaranteeing release in `finally`.
   */
  async withLease<T>(
    ownerTag: string,
    fn: (lease: NpuDeviceLease) => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    const lease = await this.acquire(ownerTag, signal);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  /**
   * Return current pool occupancy, free devices, and queued waiter count.
   */
  getStatus(): NpuLeasePoolStatus {
    return {
      totalDevices: this.allDeviceIds.length,
      freeDeviceIds: [...this.freeDeviceIds],
      activeLeases: Array.from(this.activeLeases.values()).map((entry) => ({ ...entry })),
      waitingCount: this.waitQueue.length,
      waitingOwners: this.waitQueue.map((w) => w.ownerTag),
    };
  }

  private createLease(deviceId: number, ownerTag: string): NpuDeviceLease {
    const leaseId = `npu-lease-${randomUUID()}`;
    const acquiredAtMs = this.now();
    const acquiredAt = new Date(acquiredAtMs).toISOString();
    let isReleased = false;

    this.activeLeases.set(deviceId, {
      leaseId,
      deviceId,
      ownerTag,
      acquiredAt,
    });

    const release = () => {
      if (isReleased) {
        return;
      }
      isReleased = true;
      this.activeLeases.delete(deviceId);
      this.dispatchOrFree(deviceId);
    };

    return {
      leaseId,
      deviceId,
      ownerTag,
      acquiredAt,
      acquiredAtMs,
      env: { ASCEND_RT_VISIBLE_DEVICES: String(deviceId) },
      get released(): boolean {
        return isReleased;
      },
      release,
    };
  }

  private dispatchOrFree(deviceId: number): void {
    while (this.waitQueue.length > 0) {
      const nextWaiter = this.waitQueue.shift();
      if (!nextWaiter || nextWaiter.settled) {
        continue;
      }
      nextWaiter.settled = true;
      nextWaiter.cleanup();
      const nextLease = this.createLease(deviceId, nextWaiter.ownerTag);
      nextWaiter.resolve(nextLease);
      return;
    }

    this.freeDeviceIds.push(deviceId);
  }
}
