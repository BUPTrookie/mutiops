import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskCheckpointSchema, type OutboxEntry, type WorkflowEventEnvelope } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { projectTaskJournal } from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('task journal projection', () => {
  it('is deterministic for the same persisted events and does not write into delivery', async () => {
    const taskDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-journal-'));
    dirs.push(taskDir);
    const checkpoint = TaskCheckpointSchema.parse({
      schemaVersion: '1.0',
      taskId: 'task-journal-1',
      lastSeq: 3,
      stageRevision: 1,
      state: 'S7_DELIVERED',
      budgetUsage: { evalsUsed: 3, wallClockElapsedMs: 1000, branchesCreated: 1 },
      evalLedgerBaseUsed: 0,
      reworkAttempt: 1,
      updatedAt: '2026-01-01T00:00:03.000Z',
    });
    const events: WorkflowEventEnvelope[] = [
      {
        seq: 1,
        timestamp: '2026-01-01T00:00:01.000Z',
        taskId: 'task-journal-1',
        stageRevision: 0,
        type: 'stage2.domain',
        payload: { kind: 'candidate.committed', branchId: 'arch-0', candidateId: 'cand-1', candidateRef: 'refs/cand-1' },
      },
      {
        seq: 2,
        timestamp: '2026-01-01T00:00:02.000Z',
        taskId: 'task-journal-1',
        stageRevision: 1,
        type: 'stage3.gate_result',
        payload: { passed: true, attempt: 1, candidateRef: 'refs/cand-1' },
      },
    ] as WorkflowEventEnvelope[];
    const outbox: OutboxEntry[] = [
      {
        entryId: 'eval-op-1',
        taskId: 'task-journal-1',
        stageRevision: 1,
        actionType: 'eval.execute',
        replayClass: 'PROCESS_BOUND',
        status: 'completed',
        payload: { operationId: 'op-1', kind: 'verify', startedAt: '2026-01-01T00:00:01.000Z' },
        createdAt: '2026-01-01T00:00:01.000Z',
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
    ];

    const first = await projectTaskJournal({
      taskDir,
      taskId: 'task-journal-1',
      operatorName: 'VectorAdd',
      events,
      outbox,
      checkpoint,
    });
    const content1 = await fs.readFile(first.journalPath, 'utf8');
    const second = await projectTaskJournal({
      taskDir,
      taskId: 'task-journal-1',
      operatorName: 'VectorAdd',
      events,
      outbox,
      checkpoint,
    });
    expect(await fs.readFile(second.journalPath, 'utf8')).toBe(content1);
    expect(content1).toContain('S7_DELIVERED');
    expect(content1).toContain('cand-1');
    expect(content1).toContain('op-1');
    expect(content1).not.toContain('verification_report.json');
  });
});
