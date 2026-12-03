import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TaskCheckpointSchema,
  TaskMetaSchema,
} from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EvalOutboxLedger,
  projectLatestOutboxEntries,
  reconcileEvalOutbox,
  reconcileEvalUsage,
  startedEvalOperationIds,
} from '../src/index.js';
import { TaskWorkspaceManager } from '@multiops/workspace-manager';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-eval-ledger-'));
  roots.push(root);
  const manager = new TaskWorkspaceManager(root);
  const meta = TaskMetaSchema.parse({
    schemaVersion: '1.0',
    taskId: 'task-ledger-001',
    operatorName: 'VectorAdd',
    requirementPrompt: 'Add vectors',
    config: {
      roleBindings: [
        { role: 'stage1_design', instanceId: 'a', presetId: 'claude-code' },
      ],
      budgetLimit: { maxEvals: 5, maxWallClockMs: 60_000, maxBranchesK: 2 },
      deliveryMode: { kind: 'budget_optimal' },
    },
    environment: {
      osPlatform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22',
      cannVersion: '8.5.0',
      npuDeviceName: 'Ascend910B',
      pPeakOpsPerSec: 1,
      bPeakBytesPerSec: 1,
      isMockToolchain: true,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const checkpoint = TaskCheckpointSchema.parse({
    schemaVersion: '1.0',
    taskId: meta.taskId,
    lastSeq: 0,
    stageRevision: 0,
    state: 'S1_SPEC_DESIGNING',
    budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
    evalLedgerBaseUsed: 0,
    reworkAttempt: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await manager.createTaskWorkspace(meta, checkpoint);
  return { root, manager, checkpoint };
}

describe('eval.execute outbox ledger', () => {
  it('records one durable started row and settles it in place', async () => {
    const { manager, checkpoint } = await makeWorkspace();
    const ledger = new EvalOutboxLedger(manager, 'task-ledger-001', 0);
    await ledger.started({ operationId: 'op-verify-1', kind: 'verify', ownerTag: 'v' });
    await ledger.started({ operationId: 'op-verify-1', kind: 'verify', ownerTag: 'v' });
    await ledger.settled({ operationId: 'op-verify-1', kind: 'verify', ownerTag: 'v' }, 'completed');

    const entries = projectLatestOutboxEntries(await manager.readOutbox('task-ledger-001'));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryId).toBe('eval-op-verify-1');
    expect(entries[0]!.status).toBe('completed');
    expect((entries[0]!.payload as { operationId: string }).operationId).toBe('op-verify-1');

    const usage = reconcileEvalUsage(checkpoint, await manager.readOutbox('task-ledger-001'));
    expect(usage.baseUsed).toBe(0);
    expect(usage.evalsUsed).toBe(1);
    expect(usage.startedOperationIds).toEqual(['op-verify-1']);
  });

  it('recovers started-but-unsettled operations without replaying or double charging', async () => {
    const { manager, checkpoint } = await makeWorkspace();
    const ledger = new EvalOutboxLedger(manager, 'task-ledger-001', 0);
    await ledger.started({ operationId: 'op-a', kind: 'verify', ownerTag: 'v' });
    await ledger.started({ operationId: 'op-b', kind: 'profile', ownerTag: 'p' });

    const before = await manager.readOutbox('task-ledger-001');
    expect(startedEvalOperationIds(before)).toEqual(['op-a', 'op-b']);
    expect(before.filter((entry) => entry.status === 'in_flight')).toHaveLength(2);

    const settled = await reconcileEvalOutbox(manager, 'task-ledger-001');
    expect(settled).toHaveLength(2);
    expect(settled.every((entry) => entry.status === 'failed')).toBe(true);

    const after = projectLatestOutboxEntries(await manager.readOutbox('task-ledger-001'));
    expect(after.filter((entry) => entry.status === 'in_flight')).toHaveLength(0);
    const usage = reconcileEvalUsage(checkpoint, await manager.readOutbox('task-ledger-001'));
    expect(usage.evalsUsed).toBe(2);
    // A second reconciliation is idempotent and charges nothing extra.
    await reconcileEvalOutbox(manager, 'task-ledger-001');
    const again = reconcileEvalUsage(checkpoint, await manager.readOutbox('task-ledger-001'));
    expect(again.evalsUsed).toBe(2);
  });

  it('uses a frozen base for legacy checkpoints instead of adding checkpoint usage twice', async () => {
    const { manager, checkpoint } = await makeWorkspace();
    const ledger = new EvalOutboxLedger(manager, 'task-ledger-001', 0);
    await ledger.started({ operationId: 'op-legacy', kind: 'verify', ownerTag: 'v' });
    const legacy = {
      ...checkpoint,
      budgetUsage: { ...checkpoint.budgetUsage, evalsUsed: 4 },
    };
    // Legacy tasks freeze the pre-ledger usage as the base.
    const usage = reconcileEvalUsage(
      { ...legacy, evalLedgerBaseUsed: 4 },
      await manager.readOutbox('task-ledger-001'),
    );
    expect(usage.evalsUsed).toBe(5);
  });
});
