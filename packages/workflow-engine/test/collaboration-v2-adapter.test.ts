import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskBriefSchema, type TaskBrief } from '@multiops/contracts';
import {
  CollaborationStore,
  TaskWorkspaceManager,
  isCollaborationSqliteAvailable,
  type Stage2GitWorkspace,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCollaborationV2Adapter,
  CollaborationV2Adapter,
} from '../src/collaboration-v2-adapter.js';
import { createStage2HostContext } from '../src/host-context-factory.js';

/**
 * 阶段2 acceptance: the Leader→Student dispatch/report control flow must run through the
 * durable `CollaborationStore` (assignment + attempt + message + delivery + artifact),
 * not just beside it in the legacy JSONL mailbox. These tests use a real store so the
 * protocol rules (delivery transitions, epoch fencing, receipts) are exercised directly.
 */

const tempDirs: string[] = [];
const openStores: CollaborationStore[] = [];

function makeBrief(branchId: string, overrides: Partial<TaskBrief> = {}): TaskBrief {
  return TaskBriefSchema.parse({
    briefId: `brief-${branchId}`,
    branchId,
    loopKind: 'initial_impl',
    objective: `Implement ${branchId} kernel`,
    ragSnippets: [],
    constraints: ['Preserve frozen semantics'],
    maxLocalEvalBudget: 3,
    leaderMessage: `Direct dispatch for ${branchId}`,
    designDocument: `Design document for ${branchId}`,
    ...overrides,
  });
}

function dispatchDocument(slot: string, round: number): string {
  return [
    `# Stage 2 Leader Dispatch — Round ${round}`,
    '',
    `- Slot: ${slot}`,
    '',
    '## Direct Message to Student',
    'Implement the kernel and report back.',
  ].join('\n');
}

async function setup(stageRevision = 1): Promise<{
  baseDir: string;
  layout: ReturnType<TaskWorkspaceManager['getLayout']>;
  store: CollaborationStore;
  adapter: CollaborationV2Adapter;
  activities: Array<{ runId: string; operation: string }>;
}> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-collab-v2-'));
  tempDirs.push(baseDir);
  const manager = new TaskWorkspaceManager(baseDir);
  const layout = manager.getLayout('task-stage2-v2');
  const store = new CollaborationStore(layout);
  openStores.push(store);
  const activities: Array<{ runId: string; operation: string }> = [];
  const adapter = new CollaborationV2Adapter({
    store,
    stageRevision,
    leaderProvider: 'fake-leader',
    studentProvider: 'fake-student',
    workingDir: layout.taskDir,
    onActivity: (info) => {
      activities.push(info);
    },
  });
  return { baseDir, layout, store, adapter, activities };
}

/** Fresh store handle + adapter over the same files, i.e. a daemon restart. */
function restart(
  layout: ReturnType<TaskWorkspaceManager['getLayout']>,
  stageRevision = 1,
): CollaborationV2Adapter {
  const adapter = new CollaborationV2Adapter({
    store: openStoreHandle(layout),
    stageRevision,
  });
  return adapter;
}

/** Second connection onto the same persistent task database (restart/daemon share). */
function openStoreHandle(
  layout: ReturnType<TaskWorkspaceManager['getLayout']>,
): CollaborationStore {
  const reopened = new CollaborationStore(layout);
  openStores.push(reopened);
  return reopened;
}

async function planWave(adapter: CollaborationV2Adapter, branchIds: readonly string[], round = 1) {
  return adapter.planWave({
    stepId: `stage2.r1.round${round}`,
    requestId: `stage2|wave|task-stage2-v2|stage2.r1.round${round}`,
    slots: branchIds.map((branchId) => ({
      slot: branchId,
      brief: makeBrief(branchId),
      artifacts: [
        {
          kind: 'leader_dispatch',
          name: `leader-dispatch-r${round}-${branchId}`,
          content: dispatchDocument(branchId, round),
          mimeType: 'text/markdown',
        },
      ],
    })),
  });
}

async function messageCount(store: CollaborationStore, runId: string): Promise<number> {
  return (await store.listMessages(runId, { limit: 500 })).messages.length;
}

async function deliveryFor(store: CollaborationStore, runId: string, messageId: string) {
  return (await store.listDeliveries(runId, { messageId })).deliveries[0];
}

describe('stage2 collaboration v2 adapter (real CollaborationStore)', () => {
  afterEach(async () => {
    while (openStores.length > 0) {
      const store = openStores.pop();
      try {
        store?.close();
      } catch {
        // best effort
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it.skipIf(!isCollaborationSqliteAvailable())(
    'commits every planned slot as assignment + attempt + dispatch message + delivery + artifact',
    async () => {
      const { store, adapter, activities } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0', 'arch-1']);
      expect(wave.runId).toBe(runId);
      expect(wave.slots.map((slot) => slot.slot)).toEqual(['arch-0', 'arch-1']);

      const assignments = await store.listAssignments(runId);
      expect(assignments).toHaveLength(2);
      // Plan order is preserved for the wave baseline logic.
      expect(assignments.map((entry) => entry.planIndex)).toEqual([0, 1]);
      expect(assignments.map((entry) => entry.status)).toEqual(['dispatched', 'dispatched']);

      for (const [index, slot] of wave.slots.entries()) {
        expect(slot.replayed).toBe(false);
        expect(slot.settled).toBe(false);
        expect(slot.state).toBe('planned');
        expect(slot.attemptNo).toBe(1);
        const message = await store.getMessage(runId, slot.messageId);
        expect(message?.kind).toBe('dispatch');
        expect(message?.from.verifiedBy).toBe('host');
        expect(message?.from.role).toBe('stage2_leader');
        expect(message?.typedPayload?.schemaId).toBe('task_brief');
        expect(message?.assignmentId).toBe(slot.assignmentId);
        expect(message?.dispatchId).toBe(slot.dispatchId);
        const delivery = await deliveryFor(store, runId, slot.messageId);
        expect(delivery?.status).toBe('pending');
        expect(slot.deliveryId).toBe(delivery?.deliveryId);

        const artifact = slot.artifacts.find((entry) => entry.kind === 'leader_dispatch');
        expect(artifact).toBeDefined();
        const onDisk = await fs.readFile(artifact!.path, 'utf8');
        expect(onDisk).toContain('Stage 2 Leader Dispatch — Round 1');
        expect(artifact!.path.startsWith(store.artifactRoot)).toBe(true);
        expect(message?.artifactRefs.map((ref) => ref.artifactId)).toContain(artifact!.artifactId);

        // The brief read back from the message is the authoritative dispatch content.
        expect(slot.brief.briefId).toBe(makeBrief(['arch-0', 'arch-1'][index]!).briefId);
        expect(slot.brief.leaderMessage).toBeDefined();
      }
      expect(activities.map((entry) => entry.operation)).toContain('planWave.created');
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'replaying the same policy step returns the original batch and creates no duplicate dispatch',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const first = await planWave(adapter, ['arch-0', 'arch-1']);
      const messagesBefore = await messageCount(store, runId);

      const replay = await planWave(adapter, ['arch-0', 'arch-1']);
      expect(replay.slots.map((slot) => slot.dispatchId)).toEqual(
        first.slots.map((slot) => slot.dispatchId),
      );
      expect(replay.slots.map((slot) => slot.messageId)).toEqual(
        first.slots.map((slot) => slot.messageId),
      );
      expect(replay.slots.every((slot) => slot.replayed)).toBe(true);
      expect(await messageCount(store, runId)).toBe(messagesBefore);
      const assignments = await store.listAssignments(runId);
      expect(assignments).toHaveLength(2);
      for (const assignment of assignments) {
        expect(await store.listDispatchAttempts(runId, { assignmentId: assignment.assignmentId }))
          .toHaveLength(1);
      }

      // Changed brief content while the dispatch is live must stay idempotent too.
      const drifted = await adapter.planWave({
        stepId: `stage2.r1.round1`,
        requestId: 'stage2|wave|task-stage2-v2|stage2.r1.round1',
        slots: [
          {
            slot: 'arch-0',
            brief: makeBrief('arch-0', { objective: 'reworded by a replayed leader decision' }),
          },
        ],
      });
      expect(drifted.slots[0]!.dispatchId).toBe(first.slots[0]!.dispatchId);
      expect(drifted.slots[0]!.brief.objective).toBe('Implement arch-0 kernel');
      expect(await messageCount(store, runId)).toBe(messagesBefore);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'acks the dispatch delivery only after the Student report is durable',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;

      const turn = await adapter.beginTurn({ slot, providerSessionId: 'prov-1' });
      expect(turn.dispatchId).toBe(slot.dispatchId);
      expect(turn.claimedDeliveryIds).toEqual([slot.deliveryId]);
      expect((await deliveryFor(store, runId, slot.messageId))?.status).toBe('claimed');
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('running');
      // Reading history must never acknowledge anything.
      await adapter.readReports();
      await adapter.collectWave({ stepId: `stage2.r1.round1` });
      expect((await deliveryFor(store, runId, slot.messageId))?.status).toBe('claimed');

      const receipt = await adapter.completeTurn(turn, {
        outcome: 'completed',
        report: {
          status: 'completed',
          changeSummary: 'Kernel rewritten with UB tiling',
          leaderReport: 'Implemented UB tiling, accuracy passed.',
          filesChanged: ['op_kernel/rmsnorm_kernel.cpp'],
          openIssues: [],
          nextStep: 'profile on device',
        },
        textReport: 'raw student output',
        reportSummary: {
          parseStatus: 'structured',
          leaderReport: 'Implemented UB tiling, accuracy passed.',
          changeSummary: 'Kernel rewritten with UB tiling',
          filesChanged: ['op_kernel/rmsnorm_kernel.cpp'],
          openIssues: [],
        },
        artifacts: [
          {
            kind: 'student_report',
            name: 'student-report-r1-arch-0',
            content: JSON.stringify({ report: { changeSummary: 'Kernel rewritten with UB tiling' } }),
            mimeType: 'application/json',
          },
        ],
      });

      expect(receipt.committed).toBe(true);
      expect(receipt.state).toBe('completed');
      expect(receipt.deliveryUnacked).toBe(false);
      const delivery = await deliveryFor(store, runId, slot.messageId);
      expect(delivery?.status).toBe('acked');
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('completed');
      const assignments = await store.listAssignments(runId);
      expect(assignments[0]?.status).toBe('completed');
      const turnRow = await store.getTurn(turn.turnId);
      expect(turnRow?.status).toBe('completed');
      expect(turnRow?.consumptionResult).toBe('worker_done:completed');

      const report = await store.getMessage(runId, receipt.reportMessageId!);
      expect(report?.kind).toBe('report');
      expect(report?.typedPayload?.schemaId).toBe('student_structured_report');
      expect(report?.from.role).toBe('stage2_subagent');
      expect(report?.from.dispatchId).toBe(slot.dispatchId);
      const workerDone = await store.getMessage(runId, receipt.workerDoneMessageId!);
      expect(workerDone?.kind).toBe('worker_done');
      expect(workerDone?.threadId).toBe(receipt.reportMessageId);
      expect(workerDone?.metadata).toMatchObject({ outcome: 'completed' });
      // The report artifact is content-addressed in the store and referenced by the message.
      const reportArtifact = receipt.artifacts.find((entry) => entry.kind === 'student_report');
      expect(reportArtifact).toBeDefined();
      await expect(fs.readFile(reportArtifact!.path, 'utf8')).resolves.toContain('UB tiling');
      expect(report?.artifactRefs.map((ref) => ref.artifactId)).toContain(
        reportArtifact!.artifactId,
      );
      expect(reportArtifact!.messageId).toBe(receipt.reportMessageId);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'reports persisted Student reports (structured + text fallback) for the next Leader turn',
    async () => {
      const { adapter } = await setup();
      await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0', 'arch-1']);

      const structuredTurn = await adapter.beginTurn({ slot: wave.slots[0]! });
      await adapter.completeTurn(structuredTurn, {
        outcome: 'completed',
        report: {
          status: 'partial',
          changeSummary: 'structured change summary',
          leaderReport: 'structured leader report',
          filesChanged: ['a.cpp'],
          openIssues: ['latency'],
        },
        textReport: 'structured raw text',
        reportSummary: {
          parseStatus: 'structured',
          leaderReport: 'structured leader report',
          changeSummary: 'structured change summary',
          filesChanged: ['a.cpp'],
          openIssues: ['latency'],
        },
      });

      const fallbackTurn = await adapter.beginTurn({ slot: wave.slots[1]! });
      await adapter.recordWorkerDone(fallbackTurn, {
        outcome: 'completed',
        textReport: 'plain text report because structured parsing failed',
        reportSummary: {
          parseStatus: 'text_fallback',
          leaderReport: 'plain text report because structured parsing failed',
          changeSummary: 'text fallback summary',
          filesChanged: [],
          openIssues: [],
        },
      });

      const reports = await adapter.readReports();
      expect(reports).toHaveLength(2);
      const bySlot = new Map(reports.map((entry) => [entry.slot, entry]));
      expect(bySlot.get('arch-0')?.report?.status).toBe('partial');
      expect(bySlot.get('arch-0')?.summary?.parseStatus).toBe('structured');
      expect(bySlot.get('arch-0')?.outcome).toBe('completed');
      expect(bySlot.get('arch-0')?.attemptNo).toBe(1);
      expect(bySlot.get('arch-1')?.report).toBeUndefined();
      expect(bySlot.get('arch-1')?.textReport).toContain('structured parsing failed');
      expect(bySlot.get('arch-1')?.summary?.parseStatus).toBe('text_fallback');
      expect(bySlot.get('arch-1')?.messageId).toBeTruthy();

      // Filtering by wave step and slot keeps the Leader context focused.
      const single = await adapter.readReports({ slot: 'arch-1' });
      expect(single).toHaveLength(1);
      expect((await adapter.readReports({ stepId: 'stage2.r1.round1' })).length).toBe(2);
      expect(await adapter.readReports({ stepId: 'nope' })).toEqual([]);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'treats business failures as completed work and records host validation separately',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;
      const turn = await adapter.beginTurn({ slot });
      const receipt = await adapter.completeTurn(turn, {
        outcome: 'completed',
        report: {
          status: 'failed',
          changeSummary: 'regression found',
          leaderReport: 'Accuracy failed double golden',
          openIssues: ['accuracy'],
        },
      });
      // "Finished the agreed work but found a defect" is a successful worker outcome.
      expect(receipt.state).toBe('completed');
      expect((await deliveryFor(store, runId, slot.messageId))?.status).toBe('acked');

      const verdict = await adapter.recordValidation({
        dispatchId: slot.dispatchId,
        slot: slot.slot,
        verdict: 'rejected',
        reason: 'double golden mismatch',
        runSummary: {
          briefId: slot.brief.briefId,
          dispatchId: slot.dispatchId,
          branchId: slot.branchId,
          outcome: 'reverted_accuracy_fail',
          changeSummary: 'accuracy regression',
          evalsConsumed: 2,
          rawLogRef: 'stage2/dispatches/x.log',
        },
      });
      const message = await store.getMessage(runId, verdict.messageId);
      expect(message?.kind).toBe('verdict');
      expect(message?.from.role).toBe('stage2_leader');
      expect(message?.typedPayload?.schemaId).toBe('run_summary');
      const reports = await adapter.readReports();
      expect(reports.some((entry) => entry.runSummary?.outcome === 'reverted_accuracy_fail')).toBe(
        true,
      );
      // Validation does not reopen the settled dispatch.
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('completed');
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'records technical interruptions as failed/cancelled/unknown with no dangling attempt',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0', 'arch-1', 'arch-2', 'arch-3']);

      const failedTurn = await adapter.beginTurn({ slot: wave.slots[0]! });
      await adapter.failTurn(failedTurn, { outcome: 'failed', reason: 'harness crashed' });
      expect((await store.getDispatchAttempt(wave.slots[0]!.dispatchId))?.executionState).toBe(
        'failed',
      );
      expect((await deliveryFor(store, runId, wave.slots[0]!.messageId))?.status).toBe('failed');
      expect((await store.getTurn(failedTurn.turnId))?.status).toBe('failed');

      const cancelledTurn = await adapter.beginTurn({ slot: wave.slots[1]! });
      await adapter.completeTurn(cancelledTurn, { outcome: 'cancelled', textReport: 'aborted' });
      expect((await store.getDispatchAttempt(wave.slots[1]!.dispatchId))?.executionState).toBe(
        'cancelled',
      );
      // An aborted dispatch is cancelled, never silently re-queued to the Student.
      expect((await deliveryFor(store, runId, wave.slots[1]!.messageId))?.status).toBe('cancelled');
      expect((await store.getTurn(cancelledTurn.turnId))?.status).toBe('aborted');

      const unknownTurn = await adapter.beginTurn({ slot: wave.slots[2]! });
      await adapter.completeTurn(unknownTurn, { outcome: 'unknown' });
      expect((await store.getDispatchAttempt(wave.slots[2]!.dispatchId))?.executionState).toBe(
        'unknown',
      );
      expect((await deliveryFor(store, runId, wave.slots[2]!.messageId))?.status).toBe('unknown');

      // A turn left open by an interrupted process is closed by reconciliation, and the
      // settled dispatch refuses a second harness run instead of re-executing work.
      const danglingTurn = await adapter.beginTurn({ slot: wave.slots[3]! });
      const replayed = await planWave(adapter, ['arch-0', 'arch-1', 'arch-2', 'arch-3']);
      expect(replayed.slots.slice(0, 3).every((slot) => slot.settled)).toBe(true);
      expect(replayed.slots[3]!.settled).toBe(false);
      await expect(adapter.beginTurn({ slot: replayed.slots[0]! })).rejects.toThrow(
        /already (failed|completed)/,
      );
      // The dangling turn of slot arch-3 is reused, not duplicated.
      const reused = await adapter.beginTurn({ slot: replayed.slots[3]! });
      expect(reused.reused).toBe(true);
      expect(reused.turnId).toBe(danglingTurn.turnId);
      expect(await store.listTurns(runId)).toHaveLength(4);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'settles an interrupted report commit as unknown and degrades explicitly',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;
      const turn = await adapter.beginTurn({ slot });

      // Simulate a transport commit failure: the store is closed under the adapter.
      store.close();
      const receipt = await adapter.completeTurn(turn, {
        outcome: 'completed',
        report: { status: 'completed', leaderReport: 'done', changeSummary: 'done' },
      });
      expect(receipt.committed).toBe(false);
      expect(receipt.deliveryUnacked).toBe(true);
      expect(receipt.error).toBeTruthy();
      // A late completion must never throw through the strategy, and it may not pretend
      // the work succeeded: the control result is an explicit unknown/degrade with no
      // durable ids, so the caller surfaces a blocked dispatch instead of a report.
      expect(receipt.state).toBe('unknown');
      expect(receipt.reportMessageId).toBeUndefined();
      expect(receipt.workerDoneMessageId).toBeUndefined();
      expect(receipt.artifacts).toEqual([]);
      // Reads stay honest too: nothing was committed, and the failed dispatch is remembered
      // so it can never be re-executed as if it had succeeded.
      const reopened = openStoreHandle(layout);
      expect((await reopened.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('running');
      expect((await reopened.listMessages(runId, { limit: 500 })).messages).toHaveLength(1);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'fences a dispatch whose report commit failed so it is never re-executed',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;
      const turn = await adapter.beginTurn({ slot });

      // Persisted-state failure: the artifact/message write throws while the store works.
      const original = store.sendMessage.bind(store);
      let failing = true;
      store.sendMessage = (async (input: Parameters<CollaborationStore['sendMessage']>[0]) => {
        if (failing && input.operation === 'stage2.report') {
          throw new Error('injected persistence failure');
        }
        return original(input);
      }) as CollaborationStore['sendMessage'];

      const receipt = await adapter.completeTurn(turn, {
        outcome: 'completed',
        report: { status: 'completed', leaderReport: 'done', changeSummary: 'done' },
      });
      failing = false;
      expect(receipt.committed).toBe(false);
      expect(receipt.deliveryUnacked).toBe(true);
      expect(receipt.state).toBe('unknown');

      // No attempt dangles: the dispatch reached a technical terminal state and the
      // claimed delivery is `unknown` (never silently re-queued to the Student).
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('unknown');
      expect((await deliveryFor(store, runId, slot.messageId))?.status).toBe('unknown');
      expect((await store.getTurn(turn.turnId))?.status).toBe('unknown');

      const replayed = await planWave(adapter, ['arch-0']);
      expect(replayed.slots[0]!.settled).toBe(true);
      expect(replayed.slots[0]!.state).toBe('unknown');
      await expect(adapter.beginTurn({ slot: replayed.slots[0]! })).rejects.toThrow(/already/);
      expect((await store.listMessages(runId, { limit: 500 })).messages).toHaveLength(1);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'survives a restart: settled attempts are replayed, never re-executed',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;
      const turn = await adapter.beginTurn({ slot });
      await adapter.completeTurn(turn, {
        outcome: 'completed',
        report: { status: 'completed', leaderReport: 'done', changeSummary: 'done' },
      });

      // Same persistent task layout/database, brand new store handle + adapter.
      const second = restart(layout);
      const ensured = await second.ensureRun();
      expect(ensured.runId).toBe(runId);
      const afterRestart = await second.collectWave({ stepId: 'stage2.r1.round1' });
      expect(afterRestart.slots).toHaveLength(1);
      expect(afterRestart.slots[0]!.settled).toBe(true);
      expect(afterRestart.slots[0]!.dispatchId).toBe(slot.dispatchId);
      expect(afterRestart.slots[0]!.state).toBe('completed');
      // The recovered brief/document come from the persisted message, not memory.
      expect(afterRestart.slots[0]!.brief.objective).toBe('Implement arch-0 kernel');
      expect(afterRestart.slots[0]!.artifacts.some((a) => a.kind === 'leader_dispatch')).toBe(true);

      const replay = await planWave(second, ['arch-0']);
      expect(replay.slots[0]!.dispatchId).toBe(slot.dispatchId);
      expect(replay.slots[0]!.settled).toBe(true);
      expect((await store.listMessages(runId, { limit: 500 })).messages).toHaveLength(3);
      await expect(second.beginTurn({ slot: replay.slots[0]! })).rejects.toThrow(/already/);
      const reports = await second.readReports();
      expect(reports).toHaveLength(1);
      expect(reports[0]!.outcome).toBe('completed');
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'a restarted adapter fences a lost report commit instead of re-running the Student',
    async () => {
      const { layout, adapter } = await setup();
      const wave = await planWave(adapter, ['arch-0']);
      const slot = wave.slots[0]!;
      await adapter.beginTurn({ slot });

      // The process dies right after the harness produced its report: nothing landed.
      const second = restart(layout);
      const reopened = openStoreHandle(layout);
      const replay = await planWave(second, ['arch-0']);
      expect(replay.slots[0]!.dispatchId).toBe(slot.dispatchId);
      expect(await second.readReports()).toEqual([]);
      // The attempt is not silently re-dispatched: no second dispatch message exists and
      // the open turn of the crashed incarnation is reused instead of duplicated.
      const turn = await second.beginTurn({ slot: replay.slots[0]! });
      expect(turn.reused).toBe(true);
      expect(turn.turnId).not.toBe('');
      expect((await reopened.listMessages(replay.runId, { limit: 500 })).messages).toHaveLength(1);
      expect(await reopened.listTurns(replay.runId)).toHaveLength(1);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'a later round on the same branch creates a second attempt linked by retryOf',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const first = await planWave(adapter, ['arch-0'], 1);
      const turn = await adapter.beginTurn({ slot: first.slots[0]! });
      await adapter.completeTurn(turn, { outcome: 'completed', textReport: 'round 1 done' });

      const second = await planWave(adapter, ['arch-0'], 2);
      expect(second.slots[0]!.assignmentId).not.toBe(first.slots[0]!.assignmentId);
      expect(second.slots[0]!.attemptNo).toBe(1);
      expect(second.slots[0]!.settled).toBe(false);
      const attempts = await store.listDispatchAttempts(runId, {});
      expect(attempts).toHaveLength(2);
      const retry = attempts.find((entry) => entry.dispatchId === second.slots[0]!.dispatchId);
      expect(retry?.assignmentId).toBe(second.slots[0]!.assignmentId);
      // Different policy steps are different assignments; `retryOf` stays within one assignment.
      expect(retry?.retryOf).toBeUndefined();
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'exposes collaborationV2 only when a store is wired and keeps v1 otherwise',
    async () => {
      const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-host-v2-'));
      tempDirs.push(baseDir);
      const manager = new TaskWorkspaceManager(baseDir);
      const layout = manager.getLayout('task-host-gating');
      const store = new CollaborationStore(layout);
      openStores.push(store);

      const deps = {
        taskMeta: { taskId: 'task-host-gating', config: { roleBindings: [] } },
        stageRevision: 1,
        frozenContract: {
          contractId: 'c-1',
          operatorName: 'RmsNorm',
          dtype: 'fp32',
          shapeRules: [],
          tolerance: { atol: 1, rtol: 1 },
          semanticRef: 'ref',
          deliveryMode: { kind: 'budget_optimal' },
        },
        frozenDirPath: layout.frozenDir,
        workspaceManager: manager,
        gitWorkspace: {} as Stage2GitWorkspace,
        meteredToolchain: {} as never,
        ragEngine: {} as never,
        harnessRegistry: { resolveForRole: () => ({ presetId: 'fake' }) } as never,
        budgetTracker: { getSnapshot: () => ({}) } as never,
      };

      const v1 = createStage2HostContext({ ...deps, collaborationStore: undefined });
      expect(v1.collaborationV2).toBeUndefined();
      expect(v1.collaboration).toBeDefined();

      const disabled = createStage2HostContext({
        ...deps,
        collaborationStore: store,
        collaborationV2Enabled: false,
      });
      expect(disabled.collaborationV2).toBeUndefined();

      const v2 = createStage2HostContext({ ...deps, collaborationStore: store });
      expect(v2.collaborationV2?.version).toBe(2);
      const run = await v2.collaborationV2!.ensureRun();
      expect(run.runId).toBeTruthy();
      // The store owns the fencing token convention: a fresh run starts at epoch 0 and
      // every pause/resume bumps it (collaboration-store.test.ts pins both halves).
      expect(Number.isInteger(run.epoch)).toBe(true);
      expect(run.epoch).toBeGreaterThanOrEqual(0);
      const repeated = await v2.collaborationV2!.ensureRun();
      expect(repeated).toEqual(run);
      const wave = await v2.collaborationV2!.planWave({
        stepId: 'stage2.r1.round1',
        requestId: 'stage2|wave|task-host-gating|stage2.r1.round1',
        slots: [{ slot: 'arch-0', brief: makeBrief('arch-0') }],
      });
      expect(wave.slots[0]!.messageId).toBeTruthy();
      const persisted = await store.getMessage(run.runId, wave.slots[0]!.messageId);
      expect(persisted?.kind).toBe('dispatch');
    },
  );
});
