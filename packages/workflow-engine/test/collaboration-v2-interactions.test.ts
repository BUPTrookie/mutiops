import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskBriefSchema, type TaskBrief } from '@multiops/contracts';
import {
  CollaborationStore,
  TaskWorkspaceManager,
  isCollaborationSqliteAvailable,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { CollaborationV2Adapter } from '../src/collaboration-v2-adapter.js';

/**
 * 阶段3 acceptance: resumable control flow on the durable mailbox.
 *
 * A Student that needs input must not settle as a normal success: the turn closes, the
 * attempt/assignment park in `waiting_reply` (or behind a `human_assistance` gate), and the
 * same attempt resumes only once the answer is durable. Every rule below is asserted against
 * a real `CollaborationStore`, i.e. through delivery CAS, command receipts and epoch fences.
 */

const tempDirs: string[] = [];
const openStores: CollaborationStore[] = [];

type Layout = ReturnType<TaskWorkspaceManager['getLayout']>;

function makeBrief(branchId: string): TaskBrief {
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
  });
}

async function setup(stageRevision = 1): Promise<{
  layout: Layout;
  store: CollaborationStore;
  adapter: CollaborationV2Adapter;
  activities: Array<{ runId: string; operation: string }>;
}> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-collab-v3-'));
  tempDirs.push(baseDir);
  const manager = new TaskWorkspaceManager(baseDir);
  const layout = manager.getLayout('task-stage3-v2');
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
  return { layout, store, adapter, activities };
}

/** Same persistent database, brand new store handle + adapter (a daemon restart). */
function restart(layout: Layout, stageRevision = 1): CollaborationV2Adapter {
  const reopened = new CollaborationStore(layout);
  openStores.push(reopened);
  return new CollaborationV2Adapter({ store: reopened, stageRevision });
}

async function planWave(
  adapter: CollaborationV2Adapter,
  branchIds: readonly string[],
  round = 1,
) {
  return adapter.planWave({
    stepId: `stage2.r1.round${round}`,
    requestId: `stage2|wave|task-stage3-v2|stage2.r1.round${round}`,
    slots: branchIds.map((branchId) => ({ slot: branchId, brief: makeBrief(branchId) })),
  });
}

async function messageCount(store: CollaborationStore, runId: string): Promise<number> {
  return (await store.listMessages(runId, { limit: 500 })).messages.length;
}

/** Park one Student dispatch on a question, exactly like the subagent runner does. */
async function askQuestion(
  adapter: CollaborationV2Adapter,
  branchId: string,
  question: string,
  target: 'leader' | 'human' = 'leader',
) {
  const wave = await planWave(adapter, [branchId]);
  const slot = wave.slots[0]!;
  const turn = await adapter.beginTurn({ slot });
  const receipt = await adapter.submitQuestion!(turn, {
    turn,
    question: {
      question,
      target,
      options: ['option-a', 'option-b'],
      context: `blocked while deciding ${question}`,
    },
    report: {
      status: 'blocked',
      changeSummary: 'partial edit kept in the worktree',
      leaderReport: `Need a decision: ${question}`,
      filesChanged: ['op_kernel/partial.cpp'],
      openIssues: [question],
      needsInput: true,
    },
    textReport: 'raw student output before blocking',
    reportSummary: {
      parseStatus: 'structured',
      leaderReport: `Need a decision: ${question}`,
      changeSummary: 'partial edit kept in the worktree',
      filesChanged: ['op_kernel/partial.cpp'],
      openIssues: [question],
    },
    artifacts: [
      {
        kind: 'student_report',
        name: `student-report-r1-${branchId}`,
        content: JSON.stringify({ question }),
        mimeType: 'application/json',
      },
    ],
  });
  return { slot, turn, receipt };
}

describe('stage3 v2 interactions (question/reply, human gate, persistent steering)', () => {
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
    'parks a needs_input turn as waiting_reply instead of settling it as success',
    async () => {
      const { store, adapter, activities } = await setup();
      const { runId } = await adapter.ensureRun();
      const { slot, receipt } = await askQuestion(adapter, 'arch-0', 'which dtype?');

      expect(receipt.committed).toBe(true);
      expect(receipt.replayed).toBe(false);
      expect(receipt.target).toBe('leader');
      expect(receipt.gateId).toBeUndefined();
      expect(receipt.state).toBe('waiting_reply');
      expect(receipt.dispatchId).toBe(slot.dispatchId);
      expect(receipt.assignmentId).toBe(slot.assignmentId);
      expect(receipt.branchId).toBe('arch-0');
      expect(activities.map((entry) => entry.operation)).toContain('submitQuestion');

      // The attempt parks non-terminally and keeps its session/branch identity.
      const attempt = await store.getDispatchAttempt(slot.dispatchId);
      expect(attempt?.executionState).toBe('waiting_reply');
      expect(attempt?.liveness).toBe('idle');
      expect(attempt?.sessionId).toBe(slot.sessionId);
      expect(attempt?.branchId).toBe('arch-0');
      const assignments = await store.listAssignments(runId);
      expect(assignments[0]?.status).toBe('waiting_reply');

      // No success settlement: neither `report` nor `worker_done` exists yet.
      const messages = (await store.listMessages(runId, { limit: 500 })).messages;
      expect(messages.some((message) => message.kind === 'worker_done')).toBe(false);
      expect(messages.some((message) => message.kind === 'report')).toBe(false);
      const question = messages.find((message) => message.kind === 'question');
      expect(question).toBeDefined();
      expect(question!.messageId).toBe(receipt.questionMessageId);
      expect(question!.threadId).toBe(receipt.questionMessageId);
      expect(question!.typedPayload?.schemaId).toBe('student_question');
      expect(question!.dispatchId).toBe(slot.dispatchId);
      expect(question!.assignmentId).toBe(slot.assignmentId);
      expect(question!.from.role).toBe('stage2_subagent');
      // The partial report survives as metadata + artifact on the question message.
      expect((question!.metadata?.['report'] as Record<string, unknown>)['needsInput']).toBe(true);
      expect(question!.metadata?.['outcome']).toBe('needs_input');
      expect(question!.artifactRefs).toHaveLength(1);
      const onDisk = await fs.readFile(
        path.join(store.artifactRoot, messages[0]!.artifactRefs[0]!.name),
        'utf8',
      ).catch(() => undefined);
      expect(onDisk === undefined || onDisk.includes('which dtype?')).toBe(true);

      // The dispatch claim is consumed (the Student produced its question) and the harness
      // turn closes, so the same session can be reopened when the answer lands.
      const dispatchMessage = messages.find((message) => message.kind === 'dispatch');
      expect(
        (await store.listDeliveries(runId, { messageId: dispatchMessage!.messageId })).deliveries[0]
          ?.status,
      ).toBe('acked');
      const turnRow = await store.getTurn(receipt.turnId);
      expect(turnRow?.status).toBe('completed');
      expect(turnRow?.consumptionResult).toBe(`question:${receipt.questionMessageId}`);
      // The wave stays resumable: replaying the policy step never re-dispatches the slot.
      const replayedWave = await planWave(adapter, ['arch-0']);
      expect(replayedWave.slots[0]!.dispatchId).toBe(slot.dispatchId);
      expect(replayedWave.slots[0]!.settled).toBe(false);
      expect(replayedWave.slots[0]!.state).toBe('waiting_reply');
      // The events log records the park (daemon catch-up reads it after reconnect).
      const events = await store.listEvents(runId, { limit: 200 });
      expect(events.events.map((event) => event.type)).toContain('dispatch.waiting');
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'reads never acknowledge: a pending question stays claimable across restarts',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const { receipt } = await askQuestion(adapter, 'arch-0', 'which tile shape?');

      const first = await adapter.readPendingInteractions!({ role: 'leader' });
      expect(first).toHaveLength(1);
      expect(first[0]!.kind).toBe('question');
      expect(first[0]!.state).toBe('pending');
      expect(first[0]!.question?.question).toBe('which tile shape?');
      expect(first[0]!.question?.options).toEqual(['option-a', 'option-b']);
      expect(first[0]!.dispatchId).toBe(receipt.dispatchId);
      expect(first[0]!.artifacts).toHaveLength(1);
      const statusBefore = (await store.listDeliveries(runId, { messageId: receipt.questionMessageId }))
        .deliveries[0]?.status;
      expect(statusBefore).toBe('pending');

      // Pure observation, twice, then a second connection: still pending.
      expect(await adapter.readPendingInteractions!({ role: 'leader' })).toHaveLength(1);
      const second = restart(layout);
      const afterRestart = await second.readPendingInteractions!({ role: 'leader' });
      expect(afterRestart.map((entry) => entry.messageId)).toEqual([receipt.questionMessageId]);
      expect(afterRestart[0]!.state).toBe('pending');
      expect(
        (await store.listDeliveries(runId, { messageId: receipt.questionMessageId })).deliveries[0]
          ?.status,
      ).toBe('pending');
      // The Student inbox holds nothing yet, so a resume would not see a phantom answer.
      expect(await second.readPendingInteractions!({ role: 'student', branchId: 'arch-0' })).toEqual(
        [],
      );
      // The cursor lets a live poller read only what arrived after its last turn.
      expect(await adapter.readPendingInteractions!({ role: 'leader', afterSeq: 999_999 })).toEqual(
        [],
      );
      // Closed items are opt-in only.
      expect(await adapter.readPendingInteractions!({ role: 'leader', includeClosed: true })).toHaveLength(
        1,
      );
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'question → leader answer → the same attempt resumes and reports again',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const { slot, receipt } = await askQuestion(adapter, 'arch-0', 'which dtype?');

      const claim = await adapter.claimInteraction!({
        kind: 'question',
        messageId: receipt.questionMessageId,
        dispatchId: slot.dispatchId,
      });
      expect(claim.status).toBe('claimed');
      expect(claim.claimed).toBe(true);
      expect(claim.interaction?.state).toBe('claimed');
      // A second claim of an owned interaction never succeeds (no double answer authoring).
      const raced = await adapter.claimInteraction!({
        kind: 'question',
        messageId: receipt.questionMessageId,
      });
      expect(raced.status).toBe('already_claimed');
      expect(raced.claimed).toBe(false);
      expect(raced.deliveryId).toBe(claim.deliveryId);
      // The dispatch fence rejects a message bound to another dispatch.
      const mismatch = await adapter.claimInteraction!({
        kind: 'question',
        messageId: receipt.questionMessageId,
        dispatchId: 'dsp-nonexistent',
      });
      expect(mismatch.status).toBe('rejected');
      expect(await adapter.claimInteraction!({ kind: 'question', messageId: 'msg-nope' })).toMatchObject(
        { status: 'not_found' },
      );

      const answer = await adapter.deliverAnswerToDispatch!({
        questionMessageId: receipt.questionMessageId,
        dispatchId: slot.dispatchId,
        answer: 'Use fp32 accumulate with bf16 storage; keep the UB tiling from option-a.',
        answeredBy: 'leader',
      });
      expect(answer.questionAcked).toBe(true);
      expect(answer.replayed).toBe(false);
      expect(answer.branchId).toBe('arch-0');
      expect(answer.dispatchId).toBe(slot.dispatchId);
      // The answer is durable but the Student is not resumed implicitly.
      expect(answer.state).toBe('waiting_reply');
      expect(answer.resumed).toBe(false);
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe(
        'waiting_reply',
      );
      const questionDeliveries = (
        await store.listDeliveries(runId, { messageId: receipt.questionMessageId })
      ).deliveries;
      expect(questionDeliveries[0]?.status).toBe('acked');
      const replyMessage = await store.getMessage(runId, answer.replyMessageId);
      expect(replyMessage?.kind).toBe('reply');
      expect(replyMessage?.replyToId).toBe(receipt.questionMessageId);
      expect(replyMessage?.threadId).toBe(receipt.questionMessageId);
      expect(replyMessage?.typedPayload?.schemaId).toBe('question_answer');
      expect(replyMessage?.dispatchId).toBe(slot.dispatchId);
      expect((await store.getMessage(runId, answer.questionMessageId))).toBeDefined();

      // Replaying the answer (same question) returns the original reply, never a second one.
      const messagesBefore = await messageCount(store, runId);
      const replay = await adapter.deliverAnswerToDispatch!({
        questionMessageId: receipt.questionMessageId,
        answer: 'totally different text on a replayed call',
        answeredBy: 'leader',
      });
      expect(replay.replyMessageId).toBe(answer.replyMessageId);
      expect(replay.replayed).toBe(true);
      expect(await messageCount(store, runId)).toBe(messagesBefore);
      expect((await store.getMessage(runId, answer.replyMessageId))?.body).not.toContain(
        'totally different text',
      );
      await expect(
        adapter.deliverAnswerToDispatch!({
          questionMessageId: replyMessage!.messageId,
          answer: 'answering a reply is not a question',
          answeredBy: 'leader',
        }),
      ).rejects.toThrow(/expected a question/);

      // Resume: the same attempt/session claims the answer as turn input and reports again.
      const wave = await adapter.collectWave({ stepId: 'stage2.r1.round1' });
      const resumable = wave.slots.find((entry) => entry.dispatchId === slot.dispatchId);
      expect(resumable?.settled).toBe(false);
      expect(resumable?.state).toBe('waiting_reply');
      const resumed = await adapter.beginTurn({
        slot: resumable!,
        providerSessionId: 'prov-resume',
      });
      expect(resumed.dispatchId).toBe(slot.dispatchId);
      expect(resumed.sessionId).toBe(slot.sessionId);
      expect(resumed.claimedMessages?.map((entry) => entry.messageId)).toEqual([
        answer.replyMessageId,
      ]);
      expect(resumed.claimedMessages?.[0]?.answer?.answer).toContain('fp32 accumulate');
      expect(resumed.claimedMessages?.[0]?.answer?.questionMessageId).toBe(
        receipt.questionMessageId,
      );
      // Opening the turn lifted the park.
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('running');

      const committed = await adapter.completeTurn(resumed, {
        outcome: 'completed',
        continuation: 2,
        report: {
          status: 'completed',
          changeSummary: 'implemented with fp32 accumulate',
          leaderReport: 'Applied the answer; accuracy passed.',
          filesChanged: ['op_kernel/rmsnorm_kernel.cpp'],
          openIssues: [],
        },
        reportSummary: {
          parseStatus: 'structured',
          leaderReport: 'Applied the answer; accuracy passed.',
          changeSummary: 'implemented with fp32 accumulate',
          filesChanged: ['op_kernel/rmsnorm_kernel.cpp'],
          openIssues: [],
        },
        artifacts: [
          {
            kind: 'student_report',
            name: 'student-report-r1-arch-0',
            content: JSON.stringify({ report: 'after answer' }),
            mimeType: 'application/json',
          },
        ],
      });
      expect(committed.committed).toBe(true);
      expect(committed.state).toBe('completed');
      expect(committed.reportMessageId).not.toBe(receipt.questionMessageId);
      // The answer was consumed by this turn: its delivery is acknowledged exactly once.
      expect(
        (await store.listDeliveries(runId, { messageId: answer.replyMessageId })).deliveries[0]
          ?.status,
      ).toBe('acked');
      const messages = (await store.listMessages(runId, { limit: 500 })).messages;
      expect(messages.filter((message) => message.kind === 'report')).toHaveLength(1);
      expect(messages.filter((message) => message.kind === 'worker_done')).toHaveLength(1);
      expect(messages.filter((message) => message.kind === 'question')).toHaveLength(1);
      // The resumed report/worker_done ids are distinct from the first-continuation ids.
      const reportRow = messages.find((message) => message.kind === 'report');
      expect(reportRow?.metadata?.['continuation']).toBe(2);
      expect(await store.getMessage(runId, receipt.questionMessageId)).toBeDefined();
      const verdict = await adapter.recordValidation({
        dispatchId: slot.dispatchId,
        slot: slot.slot,
        verdict: 'accepted',
        reason: 'promoted after answer',
        continuation: 2,
      });
      expect(verdict.messageId).toBeTruthy();
      await expect(
        adapter.recordValidation({
          dispatchId: slot.dispatchId,
          verdict: 'accepted',
          reason: 'duplicate',
          continuation: 2,
        }),
      ).resolves.toEqual({ messageId: verdict.messageId });

      // A restart replays the finished conversation instead of re-parking anything.
      const second = restart(layout);
      const afterRestart = await second.collectWave({ stepId: 'stage2.r1.round1' });
      expect(afterRestart.slots[0]!.settled).toBe(true);
      expect(afterRestart.slots[0]!.state).toBe('completed');
      expect(await second.readPendingInteractions!({ role: 'leader' })).toEqual([]);
      const reports = await second.readReports();
      expect(reports).toHaveLength(1);
      expect(reports[0]!.report?.leaderReport).toContain('Applied the answer');
      await expect(second.beginTurn({ slot: afterRestart.slots[0]! })).rejects.toThrow(/already/);
      const rePark = await second.submitQuestion!(resumed, {
        turn: resumed,
        question: { question: 'late question on a settled dispatch', target: 'leader' },
      });
      expect(rePark.committed).toBe(false);
      expect(rePark.error).toMatch(/already completed/);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'a turn interrupted after claiming the answer re-queues it, then a close terminates it',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const { slot, receipt } = await askQuestion(adapter, 'arch-0', 'compile flag?');
      const answer = await adapter.deliverAnswerToDispatch!({
        questionMessageId: receipt.questionMessageId,
        answer: 'use --ftz=0',
        answeredBy: 'leader',
      });

      const wave = await adapter.collectWave({ stepId: 'stage2.r1.round1' });
      const turn = await adapter.beginTurn({ slot: wave.slots[0]! });
      expect(turn.claimedDeliveryIds).toHaveLength(1);
      // The harness died before producing a report: the answer must not be lost.
      const aborted = await adapter.completeTurn(turn, {
        outcome: 'cancelled',
        textReport: 'interrupted before any edit',
      });
      expect(aborted.state).toBe('cancelled');
      expect(
        (await store.listDeliveries(runId, { messageId: answer.replyMessageId })).deliveries[0]
          ?.status,
      ).toBe('pending');
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe('cancelled');

      // Steering a previous incarnation claimed but never settled is also terminated: the
      // close must not leave a claim dangling that the Inbox would report as live work.
      const stranded = await adapter.postSteering!({
        instruction: 'switch to the bf16 accumulator',
        targetRole: 'student',
        branchId: 'arch-0',
        dispatchId: slot.dispatchId,
      });
      const strandedClaims = await adapter.claimSteering!({
        targetRole: 'student',
        branchId: 'arch-0',
        dispatchId: slot.dispatchId,
      });
      expect(strandedClaims.map((entry) => entry.messageId)).toContain(stranded.messageId);
      expect((await store.getDelivery(strandedClaims[0]!.deliveryId))?.status).toBe('claimed');

      // A settled dispatch cannot be resumed any more, so the outstanding answer is
      // terminated explicitly instead of lingering as work nobody will pick up.
      const closed = await adapter.closeParkedDispatch!({
        dispatchId: slot.dispatchId,
        outcome: 'cancelled',
        reason: 'wave closed by the leader',
      });
      expect(closed.committed).toBe(true);
      expect(closed.replayed).toBe(true);
      expect(closed.state).toBe('cancelled');
      expect(closed.closedDeliveryIds).toContain(
        (await store.listDeliveries(runId, { messageId: answer.replyMessageId })).deliveries[0]
          ?.deliveryId,
      );
      expect(
        (await store.listDeliveries(runId, { messageId: answer.replyMessageId })).deliveries[0]
          ?.status,
      ).toBe('cancelled');
      expect(closed.closedDeliveryIds).toContain(strandedClaims[0]!.deliveryId);
      expect((await store.getDelivery(strandedClaims[0]!.deliveryId))?.status).toBe('cancelled');

      // A fresh incarnation sees a clean conversation: the question is answered, the answer
      // is cancelled and the dispatch is terminal, so nothing is replayable.
      const second = restart(layout);
      expect(await second.readPendingInteractions!({ role: 'leader' })).toEqual([]);
      expect(await second.readPendingInteractions!({ role: 'student', branchId: 'arch-0' })).toEqual(
        [],
      );
      const replayWave = await second.collectWave({ stepId: 'stage2.r1.round1' });
      expect(replayWave.slots[0]!.settled).toBe(true);
      const unknownDispatch = await second
        .closeParkedDispatch!({ dispatchId: 'dsp-missing', outcome: 'failed' })
        .catch((err: unknown) => err);
      expect(unknownDispatch).toBeInstanceOf(Error);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'a human-targeted question opens a durable gate resolved exactly once',
    async () => {
      const { store, layout, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const { slot, receipt } = await askQuestion(
        adapter,
        'arch-0',
        'may I delete the frozen reference path?',
        'human',
      );
      expect(receipt.target).toBe('human');
      expect(receipt.gateId).toBeTruthy();
      expect(receipt.state).toBe('waiting_gate');
      expect((await store.getDispatchAttempt(slot.dispatchId))?.executionState).toBe(
        'waiting_gate',
      );
      expect((await store.listAssignments(runId))[0]?.status).toBe('waiting_gate');

      const gates = await adapter.readHumanGates!({ status: 'pending' });
      expect(gates).toHaveLength(1);
      expect(gates[0]!.gateId).toBe(receipt.gateId);
      expect(gates[0]!.assistanceRequestId).toBe(receipt.gateId);
      expect(gates[0]!.kind).toBe('human_assistance');
      expect(gates[0]!.dispatchId).toBe(slot.dispatchId);
      expect(gates[0]!.branchId).toBe('arch-0');
      expect(gates[0]!.sourceMessageId).toBe(receipt.questionMessageId);
      expect(gates[0]!.options).toEqual(['option-a', 'option-b']);
      // The gate is also visible as an interaction for the Inbox/restart path.
      const interactions = await adapter.readPendingInteractions!({ kinds: ['gate'] });
      expect(interactions.map((entry) => entry.gateId)).toEqual([receipt.gateId]);
      expect(interactions[0]!.state).toBe('pending');
      // Re-submitting the same question replays the gate instead of opening a second one.
      const replayGate = await adapter.createHumanGate!({
        assistanceRequestId: receipt.gateId!,
        reason: 'may I delete the frozen reference path?',
        dispatchId: slot.dispatchId,
        branchId: 'arch-0',
      });
      expect(replayGate.gateId).toBe(receipt.gateId);
      expect(await adapter.readHumanGates!({ status: 'pending' })).toHaveLength(1);

      const won = await adapter.resolveHumanGate!({
        gateId: receipt.gateId!,
        decision: 'resume',
        responder: 'human',
        instruction: 'yes, but re-create it under the branch first',
        message: 'resume with the override',
      });
      expect(won.won).toBe(true);
      expect(won.status).toBe('resolved');
      expect(won.replyMessageId).toBeTruthy();
      expect(won.dispatchId).toBe(slot.dispatchId);
      // Only the CAS winner produced the durable reply that resumes the parked Student.
      const reply = await store.getMessage(runId, won.replyMessageId!);
      expect(reply?.kind).toBe('reply');
      expect(reply?.typedPayload?.schemaId).toBe('human_gate_resolution');
      expect(reply?.replyToId).toBe(receipt.questionMessageId);
      expect((reply?.typedPayload?.payload as Record<string, unknown>)['decision']).toBe('resume');
      expect(reply?.dispatchId).toBe(slot.dispatchId);
      const messagesAfterWin = await messageCount(store, runId);

      // A second, differently-keyed resolution reports the winning decision and acts once.
      const lost = await adapter.resolveHumanGate!({
        gateId: receipt.gateId!,
        decision: 'abort',
        responder: 'human',
        requestId: 'human-click-2',
      });
      expect(lost.won).toBe(false);
      expect(lost.status).toBe('already_resolved');
      expect(lost.replayed).toBe(true);
      expect(lost.decision).toBe('resume');
      expect(await messageCount(store, runId)).toBe(messagesAfterWin);
      // The same request id replays the original receipt.
      const replay = await adapter.resolveHumanGate!({
        gateId: receipt.gateId!,
        decision: 'resume',
        responder: 'human',
        instruction: 'yes, but re-create it under the branch first',
        message: 'resume with the override',
      });
      expect(replay.replayed).toBe(true);
      expect(replay.replyMessageId).toBe(won.replyMessageId);
      expect(await messageCount(store, runId)).toBe(messagesAfterWin);
      // A stale CAS fence is reported as already resolved, never applied twice.
      const stale = await adapter
        .resolveHumanGate!({
          gateId: receipt.gateId!,
          decision: 'resume',
          responder: 'human',
          expectedVersion: 1,
          requestId: 'human-click-3',
        })
        .catch((err: unknown) => err);
      if (stale instanceof Error) expect(String(stale)).toMatch(/version|already/i);
      expect(await adapter.readHumanGates!({ status: 'pending' })).toEqual([]);

      // The question in the human inbox is closed by the resolution.
      expect(
        (await store.listDeliveries(runId, { messageId: receipt.questionMessageId })).deliveries[0]
          ?.status,
      ).toBe('acked');

      // Restart: the resolved gate and the answer delivery survive.
      const second = restart(layout);
      const resolved = await second.readHumanGates!({ status: 'resolved' });
      expect(resolved).toHaveLength(1);
      expect(resolved[0]!.decision).toBe('resume');
      expect(resolved[0]!.responder).toBe('human');
      expect(resolved[0]!.replyMessageId).toBe(won.replyMessageId);
      const studentInbox = await second.readPendingInteractions!({
        kinds: ['reply'],
        role: 'student',
        branchId: 'arch-0',
      });
      expect(studentInbox.map((entry) => entry.messageId)).toEqual([won.replyMessageId]);
      expect(studentInbox[0]!.resolution?.decision).toBe('resume');
      // No role sees the gate as pending any more.
      expect(await second.readPendingInteractions!({ kinds: ['gate'] })).toEqual([]);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'gate abort is durable for the Leader; override_instruction posts steering',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const aborted = await askQuestion(
        adapter,
        'arch-0',
        'is it safe to drop the fallback path?',
        'human',
      );
      const abortReceipt = await adapter.resolveHumanGate!({
        gateId: aborted.receipt.gateId!,
        decision: 'abort',
        responder: 'human',
        message: 'stop this branch, the approach is wrong',
      });
      expect(abortReceipt.won).toBe(true);
      // A stop order is recorded for the Leader, never injected as a Student instruction.
      expect(abortReceipt.replyMessageId).toBeTruthy();
      const abortMessage = await store.getMessage(runId, abortReceipt.replyMessageId!);
      expect(abortMessage?.kind).toBe('status');
      expect(abortMessage?.dispatchId).toBe(aborted.slot.dispatchId);
      expect((abortMessage?.typedPayload?.payload as Record<string, unknown>)['decision']).toBe(
        'abort',
      );
      // The dispatch stays parked until the strategy settles it explicitly after the abort.
      expect((await store.getDispatchAttempt(aborted.slot.dispatchId))?.executionState).toBe(
        'waiting_gate',
      );
      expect(await adapter.readHumanGates!({ status: 'pending' })).toEqual([]);
      const closed = await adapter.closeParkedDispatch!({
        dispatchId: aborted.slot.dispatchId,
        outcome: 'cancelled',
        reason: 'human aborted the branch',
      });
      expect(closed.state).toBe('cancelled');
      expect((await store.getAssignment(aborted.receipt.assignmentId))?.status).toBe('cancelled');
      // The human question in the inbox was closed by the abort as well.
      expect(
        (await store.listDeliveries(runId, { messageId: aborted.receipt.questionMessageId }))
          .deliveries[0]?.status,
      ).toBe('cancelled');

      const override = await askQuestion(adapter, 'arch-1', 'which reduction order?', 'human');
      const resolved = await adapter.resolveHumanGate!({
        gateId: override.receipt.gateId!,
        decision: 'override_instruction',
        responder: 'human',
        instruction: 'use a two-pass reduction and stop fusing the epilogue',
      });
      expect(resolved.won).toBe(true);
      const steered = await adapter.claimSteering!({ targetRole: 'leader' });
      expect(steered).toHaveLength(1);
      expect(steered[0]!.instruction).toContain('two-pass reduction');
      expect(steered[0]!.gateId).toBe(override.receipt.gateId);
      // The one-off instruction is also durable context for the Student it came from.
      const branchInbox = await adapter.readPendingInteractions!({
        kinds: ['reply'],
        role: 'student',
        branchId: 'arch-1',
      });
      expect(branchInbox.map((entry) => entry.messageId)).toEqual([resolved.replyMessageId]);
      expect(
        await adapter.releaseSteering!({ deliveryIds: [steered[0]!.deliveryId], status: 'acked' }),
      ).toBe(1);
      expect(await adapter.claimSteering!({ targetRole: 'leader' })).toEqual([]);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'steering is delivered to one exact branch and never broadcast to siblings',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0', 'arch-1', 'arch-2']);
      const turns = new Map<string, string>();
      for (const slot of wave.slots) {
        const turn = await adapter.beginTurn({ slot });
        turns.set(slot.branchId, turn.turnId);
      }

      await expect(
        adapter.postSteering!({ instruction: 'broadcast attempt', targetRole: 'student' }),
      ).rejects.toThrow(/branchId/);
      await expect(
        adapter.postSteering!({
          instruction: 'ghost branch',
          targetRole: 'student',
          branchId: 'nope',
        }),
      ).rejects.toThrow(/no Student session for branch/);
      await expect(adapter.postSteering!({ instruction: '   ' })).rejects.toThrow(/non-empty/);

      const toBranch = await adapter.postSteering!({
        instruction: 'only arch-1: keep the fp16 accumulator',
        targetRole: 'student',
        branchId: 'arch-1',
        dispatchId: wave.slots[1]!.dispatchId,
      });
      expect(toBranch.recipientKey).toBe(`session:${wave.slots[1]!.sessionId}`);
      expect(toBranch.state).toBe('pending');
      expect(toBranch.branchId).toBe('arch-1');
      expect(toBranch.dispatchId).toBe(wave.slots[1]!.dispatchId);
      const steeringMessage = await store.getMessage(runId, toBranch.messageId);
      expect(steeringMessage?.kind).toBe('steering');
      expect(steeringMessage?.from.role).toBe('user');
      expect(steeringMessage?.typedPayload?.schemaId).toBe('human_steering');
      // A dispatch that belongs to another branch is refused, never mis-bound.
      await expect(
        adapter.postSteering!({
          instruction: 'mismatched dispatch',
          targetRole: 'student',
          branchId: 'arch-2',
          dispatchId: wave.slots[1]!.dispatchId,
        }),
      ).rejects.toThrow(/belongs to branch/);

      // The other branches cannot claim it, so it can never be injected twice or wrongly.
      expect(await adapter.claimSteering!({ targetRole: 'student', branchId: 'arch-0' })).toEqual(
        [],
      );
      expect(await adapter.claimSteering!({ targetRole: 'student', branchId: 'arch-2' })).toEqual(
        [],
      );
      await expect(adapter.claimSteering!({ targetRole: 'student' })).rejects.toThrow(/branchId/);

      const mine = await adapter.claimSteering!({
        targetRole: 'student',
        branchId: 'arch-1',
        dispatchId: wave.slots[1]!.dispatchId,
      });
      expect(mine).toHaveLength(1);
      expect(mine[0]!.instruction).toContain('fp16 accumulator');
      expect(mine[0]!.messageId).toBe(toBranch.messageId);
      // Claimed is owned: a second claim returns nothing until it is settled.
      expect(await adapter.claimSteering!({ targetRole: 'student', branchId: 'arch-1' })).toEqual(
        [],
      );
      expect((await store.getDelivery(mine[0]!.deliveryId))?.status).toBe('claimed');

      // arch-1 finishes its turn: the steering is acknowledged with the report and the
      // sibling dispatches are untouched by any of this.
      const reported = await adapter.completeTurn(
        {
          turnId: turns.get('arch-1')!,
          dispatchId: wave.slots[1]!.dispatchId,
          sessionId: wave.slots[1]!.sessionId,
          claimedDeliveryIds: [mine[0]!.deliveryId],
          reused: false,
        },
        { outcome: 'completed', textReport: 'applied the steering' },
      );
      expect(reported.state).toBe('completed');
      // A claim made outside the harness turn is owned by the caller: `completeTurn` settles
      // only what *that turn* claimed, so an explicit claim must be explicitly released.
      // (Steering the Student picks up through `beginTurn` is acked with its report instead.)
      expect((await store.getDelivery(mine[0]!.deliveryId))?.status).toBe('claimed');
      expect(
        await adapter.releaseSteering!({
          deliveryIds: [mine[0]!.deliveryId],
          status: 'acked',
          reason: 'stage3.injected',
        }),
      ).toBe(1);
      expect((await store.getDelivery(mine[0]!.deliveryId))?.status).toBe('acked');
      const afterWave = await adapter.collectWave({ stepId: 'stage2.r1.round1' });
      expect(afterWave.slots.map((entry) => entry.state)).toEqual([
        'running',
        'completed',
        'running',
      ]);
      expect(afterWave.slots.map((entry) => entry.settled)).toEqual([false, true, false]);

      // No branch ⇒ Leader logical session (never a Student), so a Leader-side note can
      // never be mis-delivered to a Student.
      const leaderNote = await adapter.postSteering!({
        instruction: 'prefer the cheaper candidate in the next round',
      });
      expect(leaderNote.targetRole).toBe('leader');
      const asStudent = await adapter.claimSteering!({
        targetRole: 'student',
        branchId: 'arch-0',
      });
      expect(asStudent).toEqual([]);
      const leaderClaims = await adapter.claimSteering!({ targetRole: 'leader' });
      expect(leaderClaims.map((entry) => entry.messageId)).toEqual([leaderNote.messageId]);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'steering survives a crash: claimed is not re-sent and requeues only on request',
    async () => {
      const { layout, adapter } = await setup();
      const wave = await planWave(adapter, ['arch-0']);
      await adapter.beginTurn({ slot: wave.slots[0]! });
      const posted = await adapter.postSteering!({
        instruction: 'pin the workspace before the second kernel launch',
        targetRole: 'student',
        branchId: 'arch-0',
        requestId: 'stage2|steering|test-crash',
      });
      expect(posted.replayed).toBe(false);

      const claimed = await adapter.claimSteering!({ targetRole: 'student', branchId: 'arch-0' });
      expect(claimed).toHaveLength(1);
      // The process dies with the claim outstanding.
      const second = restart(layout);
      expect(await second.claimSteering!({ targetRole: 'student', branchId: 'arch-0' })).toEqual(
        [],
      );
      const outstanding = await second.readPendingInteractions!({ kinds: ['steering'] });
      expect(outstanding).toHaveLength(1);
      expect(outstanding[0]!.state).toBe('claimed');
      // The same request id replays the original note (no duplicate steering message).
      const replay = await second.postSteering!({
        instruction: 'pin the workspace before the second kernel launch',
        targetRole: 'student',
        branchId: 'arch-0',
        requestId: 'stage2|steering|test-crash',
      });
      expect(replay.messageId).toBe(posted.messageId);
      expect(replay.replayed).toBe(true);
      // Different content under the same request id is a conflict, never a silent replay.
      await expect(
        second.postSteering!({
          instruction: 'different content, reused request id',
          targetRole: 'student',
          branchId: 'arch-0',
          requestId: 'stage2|steering|test-crash',
        }),
      ).rejects.toThrow(/same requestId conflict/);

      // The owner can hand it back when it provably never reached the prompt.
      expect(
        await second.releaseSteering!({
          deliveryIds: [claimed[0]!.deliveryId],
          status: 'pending',
          reason: 'harness never started',
        }),
      ).toBe(1);
      const again = await second.claimSteering!({ targetRole: 'student', branchId: 'arch-0' });
      expect(again.map((entry) => entry.messageId)).toEqual([posted.messageId]);
      // Freezing an unprovable consumption never re-delivers it either.
      expect(
        await second.releaseSteering!({
          deliveryIds: [again[0]!.deliveryId],
          status: 'unknown',
          reason: 'harness outcome unknown',
        }),
      ).toBe(1);
      expect(await second.claimSteering!({ targetRole: 'student', branchId: 'arch-0' })).toEqual(
        [],
      );
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'one parked question leaves the sibling waves and their reports intact',
    async () => {
      const { store, adapter } = await setup();
      const { runId } = await adapter.ensureRun();
      const wave = await planWave(adapter, ['arch-0', 'arch-1', 'arch-2']);

      const blockedTurn = await adapter.beginTurn({ slot: wave.slots[0]! });
      const parked = await adapter.submitQuestion!(blockedTurn, {
        turn: blockedTurn,
        question: { question: 'is the halo padding allowed?', target: 'leader' },
        report: { status: 'blocked', changeSummary: 'needs a decision', leaderReport: 'blocked' },
      });
      expect(parked.committed).toBe(true);

      for (const slot of [wave.slots[1]!, wave.slots[2]!]) {
        const turn = await adapter.beginTurn({ slot });
        const done = await adapter.completeTurn(turn, {
          outcome: 'completed',
          report: {
            status: 'completed',
            changeSummary: `done ${slot.branchId}`,
            leaderReport: `report ${slot.branchId}`,
          },
        });
        expect(done.committed).toBe(true);
        expect(done.state).toBe('completed');
      }

      const collected = await adapter.collectWave({ stepId: 'stage2.r1.round1' });
      expect(collected.slots.map((entry) => entry.state)).toEqual([
        'waiting_reply',
        'completed',
        'completed',
      ]);
      expect(collected.slots.map((entry) => entry.settled)).toEqual([false, true, true]);
      const reports = await adapter.readReports();
      expect(reports.map((entry) => entry.slot).sort()).toEqual(['arch-1', 'arch-2']);
      // The parked branch has no report yet; its question is the only Leader-visible item.
      expect(reports.some((entry) => entry.slot === 'arch-0')).toBe(false);
      const leaderInbox = await adapter.readPendingInteractions!({ role: 'leader' });
      expect(leaderInbox.map((entry) => entry.branchId)).toEqual(['arch-0']);
      expect((await store.getRun(runId))?.status).toBe('active');

      // Answering one branch resumes only that branch.
      const answer = await adapter.deliverAnswerToDispatch!({
        questionMessageId: parked.questionMessageId,
        answer: 'halo padding is allowed',
        answeredBy: 'leader',
      });
      expect(answer.dispatchId).toBe(wave.slots[0]!.dispatchId);
      expect((await store.getDispatchAttempt(wave.slots[1]!.dispatchId))?.executionState).toBe(
        'completed',
      );
      expect((await store.getDispatchAttempt(wave.slots[2]!.dispatchId))?.executionState).toBe(
        'completed',
      );
      // A settled dispatch refuses a late answer instead of reopening it.
      await expect(
        adapter.deliverAnswerToDispatch!({
          questionMessageId: parked.questionMessageId,
          dispatchId: wave.slots[1]!.dispatchId,
          answer: 'wrong dispatch',
          answeredBy: 'leader',
        }),
      ).rejects.toThrow(/belongs to dispatch|already|expected a question/);
    },
  );

  it.skipIf(!isCollaborationSqliteAvailable())(
    'resuming without an answer keeps the park and a second question gets its own ids',
    async () => {
      const { store, adapter } = await setup();
      await adapter.ensureRun();
      const { slot, receipt } = await askQuestion(adapter, 'arch-0', 'first question');
      expect(receipt.state).toBe('waiting_reply');

      // A restart that replays the wave must not resurrect a second dispatch attempt.
      const replay = await planWave(adapter, ['arch-0']);
      expect(replay.slots[0]!.dispatchId).toBe(slot.dispatchId);
      expect(await store.listDispatchAttempts(replay.runId, {})).toHaveLength(1);
      const attempts = await store.listDispatchAttempts(replay.runId, {
        assignmentId: slot.assignmentId,
      });
      expect(attempts.map((entry) => entry.attemptNo)).toEqual([1]);

      // A second question on the same parked attempt is scoped by its continuation ordinal.
      const resumed = await adapter.beginTurn({ slot: replay.slots[0]! });
      const secondQuestion = await adapter.submitQuestion!(resumed, {
        turn: resumed,
        continuation: 2,
        question: { question: 'still blocked: which layout?', target: 'leader' },
      });
      expect(secondQuestion.committed).toBe(true);
      expect(secondQuestion.questionMessageId).not.toBe(receipt.questionMessageId);
      expect(secondQuestion.state).toBe('waiting_reply');
      const leaderInbox = await adapter.readPendingInteractions!({ role: 'leader' });
      expect(leaderInbox.map((entry) => entry.messageId)).toEqual([
        receipt.questionMessageId,
        secondQuestion.questionMessageId,
      ]);
      expect(leaderInbox.map((entry) => entry.state)).toEqual(['pending', 'pending']);
    },
  );
});
