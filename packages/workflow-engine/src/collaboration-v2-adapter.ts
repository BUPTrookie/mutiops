import crypto from 'node:crypto';
import path from 'node:path';
import {
  HumanGateResolutionPayloadSchema,
  HumanSteeringPayloadSchema,
  QuestionAnswerPayloadSchema,
  RunSummarySchema,
  StudentQuestionPayloadSchema,
  StudentReportSummarySchema,
  StudentStructuredReportSchema,
  TaskBriefSchema,
  deriveCollaborationRecipientKey,
  isTerminalDispatchState,
  type CollaborationArtifact,
  type CollaborationArtifactRef,
  type CollaborationAssignment,
  type CollaborationDelivery,
  type CollaborationDispatchAttempt,
  type CollaborationGate,
  type CollaborationMessage,
  type CollaborationRun,
  type CollaborationSenderInput,
  type CollaborationTypedPayload,
  type TaskBrief,
} from '@multiops/contracts';
import {
  CollaborationConflictError,
  CollaborationNotFoundError,
  type CollaborationStore,
  type SendMessageResult,
} from '@multiops/workspace-manager';
import type {
  Stage2CollabAnswerInput,
  Stage2CollabAnswerReceipt,
  Stage2CollabBeginTurnInput,
  Stage2CollabClaimInteractionInput,
  Stage2CollabClaimOutcome,
  Stage2CollabClaimSteeringInput,
  Stage2CollabClaimedMessage,
  Stage2CollabClaimedSteering,
  Stage2CollabClaimStatus,
  Stage2CollabCloseParkedInput,
  Stage2CollabCloseReceipt,
  Stage2CollabCollectWaveInput,
  Stage2CollabDispatchState,
  Stage2CollabFailTurnInput,
  Stage2CollabHumanGateEntry,
  Stage2CollabHumanGateInput,
  Stage2CollabInteractionEntry,
  Stage2CollabInteractionKind,
  Stage2CollabInteractionState,
  Stage2CollabPendingInteractionsInput,
  Stage2CollabPlanWaveInput,
  Stage2CollabPlannedSlot,
  Stage2CollabQuestionInput,
  Stage2CollabQuestionReceipt,
  Stage2CollabReadGatesInput,
  Stage2CollabReadReportsInput,
  Stage2CollabReleaseInteractionInput,
  Stage2CollabReleaseSteeringInput,
  Stage2CollabReportEntry,
  Stage2CollabResolveGateInput,
  Stage2CollabResolveGateReceipt,
  Stage2CollabSlotPlan,
  Stage2CollabSteeringInput,
  Stage2CollabSteeringReceipt,
  Stage2CollabTurn,
  Stage2CollabTurnOutcome,
  Stage2CollabV2ArtifactInput,
  Stage2CollabV2ArtifactRef,
  Stage2CollabValidationInput,
  Stage2CollabWave,
  Stage2CollabWorkerDoneReceipt,
  Stage2CollaborationV2Port,
} from '@multiops/stage2-spi';

/**
 * Host-side adapter that exposes the durable collaboration store (阶段1) as the
 * strategy-facing `collaborationV2` port (阶段2).
 *
 * Invariants enforced here so strategy packages stay storage-agnostic:
 * - Every identifier is derived from policy identity (task/stage/step/slot/attempt),
 *   so replaying a wave returns the original assignment, dispatch, message and
 *   delivery ids instead of creating a second dispatch.
 * - A Student harness may only start on a slot whose dispatch message and delivery
 *   are already committed (`planWave` is the single write point).
 * - The claim delivery is acknowledged only after the Student report is durable.
 *   When report persistence fails the attempt and delivery settle as `unknown`,
 *   so no attempt dangles and nothing is blindly re-dispatched.
 * - Validation is host-authored and recorded as an artifact plus a `verdict`
 *   message; it never mutates the business semantics of the strategy.
 */

const TERMINAL_DISPATCH_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'unknown',
]);

const LEADER_ROLE = 'stage2_leader';
const STUDENT_ROLE = 'stage2_subagent';
const DEFAULT_ACTOR = 'stage2-engine';
const HUMAN_USER_ID = 'human';
const DISPATCH_ARTIFACT_KIND = 'leader_dispatch';
const REPORT_ARTIFACT_KIND = 'student_report';
const VALIDATION_ARTIFACT_KIND = 'validation_result';
/** Maximum `stepId#N` variants probed when a settled slot is re-planned with new content. */
const MAX_STEP_VARIANTS = 8;
/** Maximum report/question/verdict ordinals probed for resumed attempts. */
const MAX_CONTINUATIONS = 8;
const MESSAGE_PAGE_LIMIT = 500;
const MESSAGE_PAGE_MAX = 100;
const INTERACTION_PAGE_LIMIT = 200;

export interface CollaborationV2AdapterOptions {
  /** Durable store owned by the host (daemon collaboration service or test harness). */
  store: CollaborationStore;
  /** Stage revision scoping the collaboration run (`taskId` comes from the store). */
  stageRevision: number;
  /** Provider label recorded on the logical Leader session. */
  leaderProvider?: string;
  /** Provider label recorded on the logical Student sessions. */
  studentProvider?: string;
  /** Working directory advertised on the logical sessions. */
  workingDir?: string;
  /** Command-receipt actor (idempotency namespace). */
  actor?: string;
  /** Best-effort host hook so engine-written events reach live subscribers. */
  onActivity?: (info: { runId: string; operation: string }) => void | Promise<void>;
  /** Best-effort diagnostics; never used for control flow. */
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

interface CommittedArtifact {
  stored: CollaborationArtifact;
  ref: Stage2CollabV2ArtifactRef;
}

interface MessageCommit {
  message: CollaborationMessage;
  deliveries: Array<{ deliveryId: string; status: string }>;
  replayed: boolean;
}

function isTerminalDispatch(attempt: CollaborationDispatchAttempt): boolean {
  return TERMINAL_DISPATCH_STATES.has(attempt.executionState);
}

function mapDispatchState(
  state: CollaborationDispatchAttempt['executionState'],
): Stage2CollabDispatchState {
  switch (state) {
    case 'planned':
      return 'planned';
    case 'waiting_reply':
    case 'waiting_gate':
      return state;
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'unknown':
      return state;
    default:
      return 'running';
  }
}

/** Non-terminal parks keep the attempt identity so the same Student turn can resume. */
function isParkedDispatch(state: CollaborationDispatchAttempt['executionState']): boolean {
  return state === 'waiting_reply' || state === 'waiting_gate';
}

function safeSegment(value: string, fallback = 'slot'): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 48)
    .replace(/[-.]+$/, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

function digest(parts: readonly string[], length = 20): string {
  return crypto
    .createHash('sha256')
    .update(parts.join('\u0000'), 'utf8')
    .digest('hex')
    .slice(0, length);
}

/**
 * Deterministic dispatch document rendered from persisted brief fields only, so a
 * replay of the same brief yields byte-identical artifact content.
 */
function renderDispatchDocument(brief: TaskBrief, extras: readonly Stage2CollabV2ArtifactInput[]): string {
  const lines: string[] = [
    `# Leader dispatch — ${brief.briefId}`,
    '',
    `- branch: \`${brief.branchId}\``,
    `- loopKind: ${brief.loopKind}`,
    `- objective: ${brief.objective}`,
    `- maxLocalEvalBudget: ${brief.maxLocalEvalBudget}`,
    '',
    '## Direct Dispatch from Leader',
    '',
    brief.leaderMessage ?? '(none)',
    '',
    '## Leader Design Document',
    '',
    brief.designDocument ?? '(none)',
    '',
    '## Constraints',
    '',
    ...(brief.constraints.length > 0 ? brief.constraints.map((item) => `- ${item}`) : ['- (none)']),
  ];
  for (const extra of extras.filter((artifact) => artifact.kind !== DISPATCH_ARTIFACT_KIND)) {
    lines.push('', `## ${extra.kind}: ${extra.name}`, '', extra.content);
  }
  return `${lines.join('\n')}\n`;
}

function assignmentStatusFor(
  state: Stage2CollabDispatchState,
): CollaborationAssignment['status'] {
  switch (state) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'unknown':
      return 'failed';
    case 'running':
      return 'running';
    case 'waiting_reply':
    case 'waiting_gate':
      return state;
    default:
      return 'dispatched';
  }
}

function toMessageRef(artifact: CollaborationArtifact): CollaborationArtifactRef {
  return {
    artifactId: artifact.artifactId,
    kind: artifact.kind,
    name: artifact.name,
    mime: artifact.mime,
    bytes: artifact.bytes,
    sha256: artifact.sha256,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Clamp the caller-supplied continuation ordinal into the probe window. */
function continuationOf(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 1) return 1;
  return Math.min(Math.trunc(value), MAX_CONTINUATIONS);
}

function trimText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** True when a Student question is bound to a durable human gate (not the Leader inbox). */
function questionIsHumanGateBound(message: CollaborationMessage): boolean {
  const metadata = asRecord(message.metadata);
  if (typeof metadata?.['gateId'] === 'string' && metadata['gateId'].length > 0) {
    return true;
  }
  const payload = message.typedPayload;
  if (payload !== undefined && payload.schemaId === 'student_question') {
    const parsed = StudentQuestionPayloadSchema.safeParse(payload.payload);
    if (parsed.success && parsed.data.target === 'human') return true;
  }
  return false;
}

export class CollaborationV2Adapter implements Stage2CollaborationV2Port {
  readonly version = 2 as const;

  private readonly store: CollaborationStore;
  private readonly stageRevision: number;
  private readonly leaderProvider: string;
  private readonly studentProvider: string;
  private readonly workingDir?: string;
  private readonly actor: string;
  private readonly onActivity?: (info: { runId: string; operation: string }) => void | Promise<void>;
  private readonly warn?: (message: string, meta?: Record<string, unknown>) => void;

  private cachedRun?: { runId: string; epoch: number };
  private leaderSessionId?: string;
  /**
   * Dispatches whose Student harness ran but whose report could not be persisted (store
   * closed/unavailable). They must never be re-executed, so the ids are remembered until
   * a healthy store can fence them as `unknown`.
   */
  private readonly unresolvedTurns = new Map<string, string>();

  constructor(options: CollaborationV2AdapterOptions) {
    this.store = options.store;
    this.stageRevision = options.stageRevision;
    this.leaderProvider = options.leaderProvider ?? 'stage2-host';
    this.studentProvider = options.studentProvider ?? 'stage2-host';
    this.workingDir = options.workingDir;
    this.actor = options.actor ?? DEFAULT_ACTOR;
    this.onActivity = options.onActivity;
    this.warn = options.warn;
  }

  // -------------------------------------------------------------------------
  // run / logical session identity
  // -------------------------------------------------------------------------

  private idFor(prefix: string, logical: string): string {
    return `${prefix}-${digest([this.store.taskId, String(this.stageRevision), logical])}`;
  }

  private studentSessionId(branchId: string): string {
    return this.idFor('sess', `student:${branchId}`);
  }

  async ensureRun(): Promise<{ runId: string; epoch: number }> {
    const result = await this.store.ensureRun({
      taskId: this.store.taskId,
      stageRevision: this.stageRevision,
    });
    this.cachedRun = { runId: result.run.runId, epoch: result.run.epoch };
    await this.ensureLeaderSession(result.run);
    this.notify(result.run.runId, 'ensureRun');
    return { runId: result.run.runId, epoch: result.run.epoch };
  }

  private async requireRun(): Promise<CollaborationRun> {
    if (this.cachedRun === undefined) {
      await this.ensureRun();
    }
    const cached = this.cachedRun;
    if (cached === undefined) {
      throw new Error('collaboration v2 run could not be resolved');
    }
    const run = await this.store.getRun(cached.runId);
    if (run === undefined) {
      throw new Error(`collaboration v2 run "${cached.runId}" disappeared`);
    }
    this.cachedRun = { runId: run.runId, epoch: run.epoch };
    return run;
  }

  private async requireRunForRead(): Promise<CollaborationRun | undefined> {
    if (this.cachedRun !== undefined) {
      return this.store.getRun(this.cachedRun.runId);
    }
    return this.store.getRunByStageRevision(this.stageRevision);
  }

  private async ensureLeaderSession(run: CollaborationRun): Promise<string> {
    if (this.leaderSessionId !== undefined) return this.leaderSessionId;
    const sessionId = this.idFor('sess', 'leader');
    const session = await this.store.ensureAgentSession({
      runId: run.runId,
      sessionId,
      role: LEADER_ROLE,
      provider: this.leaderProvider,
      supportsResume: true,
      ...(this.workingDir !== undefined ? { workingDir: this.workingDir } : {}),
    });
    this.leaderSessionId = session.sessionId;
    return session.sessionId;
  }

  private async ensureStudentSession(
    run: CollaborationRun,
    branchId: string,
    providerSessionId?: string,
  ): Promise<string> {
    const sessionId = this.studentSessionId(branchId);
    const session = await this.store.ensureAgentSession({
      runId: run.runId,
      sessionId,
      role: STUDENT_ROLE,
      branchId,
      provider: this.studentProvider,
      ...(providerSessionId !== undefined ? { providerSessionId } : {}),
      supportsResume: true,
      ...(this.workingDir !== undefined ? { workingDir: this.workingDir } : {}),
    });
    return session.sessionId;
  }

  private notify(runId: string, operation: string): void {
    if (this.onActivity === undefined) return;
    try {
      const outcome = this.onActivity({ runId, operation });
      if (outcome instanceof Promise) {
        outcome.catch((err: unknown) => this.logWarn('activity notify failed', { operation, err }));
      }
    } catch (err) {
      this.logWarn('activity notify failed', { operation, err });
    }
  }

  private logWarn(message: string, meta?: Record<string, unknown>): void {
    this.warn?.(message, meta);
  }

  // -------------------------------------------------------------------------
  // artifacts
  // -------------------------------------------------------------------------

  private artifactRef(artifact: CollaborationArtifact, messageId?: string): Stage2CollabV2ArtifactRef {
    return {
      artifactId: artifact.artifactId,
      kind: artifact.kind,
      name: artifact.name,
      path: path.resolve(this.store.artifactRoot, ...artifact.relativePath.split(/[\\/]+/)),
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      mimeType: artifact.mime,
      createdAt: artifact.createdAt,
      ...(messageId !== undefined ? { messageId } : {}),
    };
  }

  private async saveArtifact(
    run: CollaborationRun,
    input: Stage2CollabV2ArtifactInput,
    refs: { assignmentId?: string; dispatchId?: string },
  ): Promise<CommittedArtifact> {
    const kind = safeSegment(input.kind, 'artifact');
    let lastError: unknown;
    // A resumed attempt re-reports on the same dispatch, so an identically named
    // artifact legitimately holds new content: keep the first blob and add a variant
    // instead of failing the whole commit.
    for (let variant = 0; variant < MAX_STEP_VARIANTS; variant += 1) {
      const name = variant === 0 ? input.name : `${input.name}#${variant + 1}`;
      const artifactId = this.idFor('art', `${refs.dispatchId ?? 'run'}|${kind}|${name}`);
      try {
        const artifact = await this.store.saveArtifact({
          runId: run.runId,
          artifactId,
          ...(refs.assignmentId !== undefined ? { assignmentId: refs.assignmentId } : {}),
          ...(refs.dispatchId !== undefined ? { dispatchId: refs.dispatchId } : {}),
          kind,
          name: name.slice(0, 255),
          ...(input.mimeType !== undefined ? { mime: input.mimeType } : {}),
          content: input.content,
        });
        return { stored: artifact, ref: this.artifactRef(artifact) };
      } catch (err) {
        lastError = err;
        if (!(err instanceof CollaborationConflictError)) throw err;
      }
    }
    throw lastError ?? new Error('collaboration v2 artifact could not be stored');
  }

  private async artifactRefsForMessage(
    run: CollaborationRun,
    message: CollaborationMessage,
  ): Promise<Stage2CollabV2ArtifactRef[]> {
    const refs: Stage2CollabV2ArtifactRef[] = [];
    for (const ref of message.artifactRefs) {
      const artifact = await this.store.getArtifact(run.runId, ref.artifactId).catch(() => undefined);
      if (artifact !== undefined) refs.push(this.artifactRef(artifact, message.messageId));
    }
    return refs;
  }

  // -------------------------------------------------------------------------
  // planWave
  // -------------------------------------------------------------------------

  async planWave(input: Stage2CollabPlanWaveInput): Promise<Stage2CollabWave> {
    const run = await this.requireRun();
    const slots: Stage2CollabPlannedSlot[] = [];
    for (let index = 0; index < input.slots.length; index += 1) {
      const plan = input.slots[index];
      if (plan === undefined) continue;
      slots.push(await this.planSlot(run, input.stepId, input.requestId, plan, index));
    }
    this.notify(run.runId, 'planWave');
    return { stepId: input.stepId, requestId: input.requestId, runId: run.runId, slots };
  }

  private async planSlot(
    run: CollaborationRun,
    baseStepId: string,
    waveRequestId: string,
    plan: Stage2CollabSlotPlan,
    planIndex: number,
  ): Promise<Stage2CollabPlannedSlot> {
    const brief = TaskBriefSchema.parse(plan.brief) as TaskBrief;
    const slot = safeSegment(plan.slot, brief.branchId);
    const { assignment, stepId } = await this.resolveAssignment(
      run,
      baseStepId,
      slot,
      planIndex,
      brief,
    );
    const attempts = await this.store.listDispatchAttempts(run.runId, {
      assignmentId: assignment.assignmentId,
    });
    const reusable =
      attempts.find((attempt) => !isTerminalDispatch(attempt)) ?? attempts[attempts.length - 1];

    if (reusable !== undefined) {
      const recovered = await this.resolveUnresolved(run, reusable.dispatchId);
      return this.replayDispatch(run, assignment, recovered ?? reusable, slot, {
        stepId,
        waveRequestId,
        brief,
        plan,
      });
    }

    const studentSessionId = await this.ensureStudentSession(run, brief.branchId);
    const attemptNo = (attempts[attempts.length - 1]?.attemptNo ?? 0) + 1;
    const attempt = await this.store.createDispatchAttempt({
      runId: run.runId,
      dispatchId: this.idFor('dsp', `${assignment.assignmentId}|${attemptNo}`),
      assignmentId: assignment.assignmentId,
      branchId: brief.branchId,
      role: STUDENT_ROLE,
      sessionId: studentSessionId,
      ownerEpoch: run.epoch,
      ...(attempts.length > 0
        ? { retryOf: attempts[attempts.length - 1]?.dispatchId }
        : {}),
    });
    await this.store.bindSessionDispatch({
      sessionId: studentSessionId,
      dispatchId: attempt.dispatchId,
    });
    const committed = await this.commitDispatch(run, {
      stepId,
      waveRequestId,
      slot,
      attempt,
      assignment,
      brief,
      plan,
    });
    this.notify(run.runId, 'planWave.created');
    return {
      slot,
      branchId: attempt.branchId,
      assignmentId: assignment.assignmentId,
      dispatchId: attempt.dispatchId,
      attemptNo: attempt.attemptNo,
      sessionId: attempt.sessionId,
      messageId: committed.message.messageId,
      ...(committed.deliveries[0] !== undefined
        ? { deliveryId: committed.deliveries[0].deliveryId }
        : {}),
      brief: this.briefFromMessage(committed.message) ?? assignment.brief,
      artifacts: committed.artifacts.map((entry) => entry.ref),
      replayed: committed.replayed,
      state: mapDispatchState(attempt.executionState),
      settled: isTerminalDispatch(attempt),
    };
  }

  /**
   * Return the original batch when a dispatch was already committed for this slot.
   * Falls back to finishing an interrupted commit (attempt created, message lost)
   * so a crash never leaves a dispatch that can never be executed.
   */
  private async replayDispatch(
    run: CollaborationRun,
    assignment: CollaborationAssignment,
    attempt: CollaborationDispatchAttempt,
    slot: string,
    args: { stepId: string; waveRequestId: string; brief: TaskBrief; plan: Stage2CollabSlotPlan },
  ): Promise<Stage2CollabPlannedSlot> {
    const messageId = this.idFor('msg', `${attempt.dispatchId}|dispatch`);
    const persisted = await this.store.getMessage(run.runId, messageId);

    if (persisted === undefined && !isTerminalDispatch(attempt)) {
      // Crash between attempt creation and dispatch commit: finish the original
      // dispatch instead of creating a second one.
      const committed = await this.commitDispatch(run, {
        stepId: args.stepId,
        waveRequestId: args.waveRequestId,
        slot,
        attempt,
        assignment,
        brief: args.brief,
        plan: args.plan,
      });
      return {
        slot,
        branchId: attempt.branchId,
        assignmentId: assignment.assignmentId,
        dispatchId: attempt.dispatchId,
        attemptNo: attempt.attemptNo,
        sessionId: attempt.sessionId,
        messageId: committed.message.messageId,
        ...(committed.deliveries[0] !== undefined
          ? { deliveryId: committed.deliveries[0].deliveryId }
          : {}),
        brief: this.briefFromMessage(committed.message) ?? assignment.brief,
        artifacts: committed.artifacts.map((entry) => entry.ref),
        replayed: true,
        state: mapDispatchState(attempt.executionState),
        settled: isTerminalDispatch(attempt),
      };
    }

    const current = await this.reconcileAttempt(run, attempt, persisted);
    const deliveries =
      persisted === undefined
        ? []
        : (await this.store.listDeliveries(run.runId, { messageId: persisted.messageId }))
            .deliveries;
    return {
      slot,
      branchId: current.branchId,
      assignmentId: assignment.assignmentId,
      dispatchId: current.dispatchId,
      attemptNo: current.attemptNo,
      sessionId: current.sessionId,
      messageId: persisted?.messageId ?? '',
      ...(deliveries[0] !== undefined ? { deliveryId: deliveries[0].deliveryId } : {}),
      brief: (persisted !== undefined ? this.briefFromMessage(persisted) : undefined) ??
        assignment.brief,
      artifacts: persisted !== undefined ? await this.artifactRefsForMessage(run, persisted) : [],
      replayed: true,
      state: mapDispatchState(current.executionState),
      settled: isTerminalDispatch(current),
    };
  }

  /**
   * Crash recovery for a dispatch that already produced a durable report: settle the
   * attempt from the persisted outcome and close any turn/delivery left dangling, so
   * a restart can never re-execute a finished Student turn.
   */
  private async reconcileAttempt(
    run: CollaborationRun,
    attempt: CollaborationDispatchAttempt,
    dispatchMessage: CollaborationMessage | undefined,
  ): Promise<CollaborationDispatchAttempt> {
    const durable = await this.findReportMessage(run.runId, attempt.dispatchId);
    const report = durable === undefined ? undefined : durable;
    let current = attempt;
    if (!isTerminalDispatch(current) && report !== undefined) {
      const recorded = asRecord(report.metadata)?.['outcome'];
      const outcome: 'completed' | 'failed' | 'cancelled' | 'unknown' =
        recorded === 'completed' || recorded === 'failed' || recorded === 'cancelled'
          ? recorded
          : 'unknown';
      const settled = await this.settleAttempt(run, current.dispatchId, outcome);
      current = settled ?? current;
    }
    if (!isTerminalDispatch(current)) return current;

    // The dispatch reached a terminal state: close dangling turns/deliveries.
    const turns = await this.store.listTurns(run.runId).catch(() => []);
    for (const turn of turns) {
      if (turn.dispatchId !== current.dispatchId || turn.status !== 'open') continue;
      try {
        await this.store.finishTurn({
          turnId: turn.turnId,
          status: report !== undefined ? 'completed' : 'unknown',
          consumptionResult:
            report !== undefined ? 'reconciled from durable report' : 'reconciled without report',
          ...(turn.inputDeliveryIds.length > 0
            ? {
                deliveryUpdates: turn.inputDeliveryIds.map((deliveryId) =>
                  report !== undefined
                    ? {
                        deliveryId,
                        status: 'acked' as const,
                        result: { turnId: turn.turnId, reconciled: true },
                      }
                    : {
                        deliveryId,
                        status: 'unknown' as const,
                        reason: 'reconciled_without_report',
                      },
                ),
              }
            : {}),
        });
      } catch (err) {
        this.logWarn('reconcile turn failed', { turnId: turn.turnId, err });
      }
    }
    if (dispatchMessage !== undefined) {
      const deliveries = (
        await this.store.listDeliveries(run.runId, { messageId: dispatchMessage.messageId })
      ).deliveries;
      for (const delivery of deliveries) {
        try {
          if (delivery.status === 'pending' && report !== undefined) {
            // The Student reported but its claim was lost with the previous process.
            await this.store.updateDeliveryStatus({
              deliveryId: delivery.deliveryId,
              status: 'claimed',
              reason: 'reconciled_by_host',
            });
          }
          if (report !== undefined && delivery.status !== 'acked') {
            await this.store.updateDeliveryStatus({
              deliveryId: delivery.deliveryId,
              status: 'acked',
              reason: 'reconciled_from_durable_report',
              result: { dispatchId: current.dispatchId, reconciled: true },
            });
          } else if (report === undefined && delivery.status === 'pending') {
            // Nothing was ever claimed and the attempt is finished: the dispatch was
            // not consumed, so cancel it instead of leaving it pending forever.
            await this.store.updateDeliveryStatus({
              deliveryId: delivery.deliveryId,
              status: 'cancelled',
              reason: `dispatch_${current.executionState}_without_report`,
            });
          } else if (report === undefined && delivery.status === 'claimed') {
            await this.store.updateDeliveryStatus({
              deliveryId: delivery.deliveryId,
              status: 'unknown',
              reason: 'dispatch_settled_without_report',
            });
          }
        } catch (err) {
          this.logWarn('reconcile delivery failed', { deliveryId: delivery.deliveryId, err });
        }
      }
    }
    return current;
  }

  /**
   * Idempotent assignment resolution. Identical replays return the original
   * assignment; a genuine re-plan of an already settled slot with different brief
   * content gets a `stepId#N` variant so plan order/branch identity stay stable.
   */
  private async resolveAssignment(
    run: CollaborationRun,
    baseStepId: string,
    slot: string,
    planIndex: number,
    brief: TaskBrief,
  ): Promise<{ assignment: CollaborationAssignment; stepId: string }> {
    let lastError: unknown;
    for (let variant = 0; variant < MAX_STEP_VARIANTS; variant += 1) {
      const stepId = variant === 0 ? baseStepId : `${baseStepId}#${variant + 1}`;
      try {
        const result = await this.store.recordAssignment({
          runId: run.runId,
          assignmentId: this.idFor('asgn', `${stepId}|${slot}`),
          strategyStepId: stepId,
          slot,
          planIndex,
          brief,
          branchId: brief.branchId,
          status: 'dispatched',
        });
        return { assignment: result.assignment, stepId };
      } catch (err) {
        lastError = err;
        if (!(err instanceof CollaborationConflictError)) throw err;
        const existing = (await this.store.listAssignments(run.runId)).find(
          (candidate) => candidate.strategyStepId === stepId && candidate.slot === slot,
        );
        if (existing === undefined) throw err;
        const attempts = await this.store.listDispatchAttempts(run.runId, {
          assignmentId: existing.assignmentId,
        });
        const open = attempts.find((attempt) => !isTerminalDispatch(attempt));
        const settled = attempts[attempts.length - 1];
        if (open !== undefined || settled === undefined) {
          // Live dispatch (or a conflict we cannot explain): the Student already
          // received the original brief, so keep it authoritative.
          return { assignment: existing, stepId };
        }
        continue;
      }
    }
    throw new Error(
      `collaboration v2 could not plan step "${baseStepId}" slot "${slot}": ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  private async commitDispatch(
    run: CollaborationRun,
    args: {
      stepId: string;
      waveRequestId: string;
      slot: string;
      attempt: CollaborationDispatchAttempt;
      assignment: CollaborationAssignment;
      brief: TaskBrief;
      plan: Stage2CollabSlotPlan;
    },
  ): Promise<MessageCommit & { artifacts: CommittedArtifact[] }> {
    const extras = args.plan.artifacts ?? [];
    const provided = extras.find((artifact) => artifact.kind === DISPATCH_ARTIFACT_KIND);
    const document = provided?.content ?? renderDispatchDocument(args.brief, extras);
    const artifacts: CommittedArtifact[] = [
      await this.saveArtifact(
        run,
        {
          kind: DISPATCH_ARTIFACT_KIND,
          name: provided?.name ?? `leader-dispatch-${args.slot}-a${args.attempt.attemptNo}.md`,
          content: document,
          mimeType: 'text/markdown',
        },
        { assignmentId: args.assignment.assignmentId, dispatchId: args.attempt.dispatchId },
      ),
    ];
    for (const extra of extras.filter((artifact) => artifact.kind !== DISPATCH_ARTIFACT_KIND)) {
      artifacts.push(
        await this.saveArtifact(run, extra, {
          assignmentId: args.assignment.assignmentId,
          dispatchId: args.attempt.dispatchId,
        }),
      );
    }
    const messageId = this.idFor('msg', `${args.attempt.dispatchId}|dispatch`);
    const existing = await this.store.getMessage(run.runId, messageId);
    if (existing !== undefined) {
      const deliveries = (await this.store.listDeliveries(run.runId, { messageId })).deliveries;
      return { message: existing, deliveries, replayed: true, artifacts };
    }
    const typedPayload: CollaborationTypedPayload = {
      schemaId: 'task_brief',
      payload: args.brief,
    };
    const result: SendMessageResult = await this.store.sendMessage({
      runId: run.runId,
      actor: this.actor,
      operation: 'stage2.dispatch',
      requestId: `${args.waveRequestId}|${args.stepId}|${args.slot}|a${args.attempt.attemptNo}|dispatch`,
      expectedStageRevision: run.stageRevision,
      message: {
        messageId,
        from: {
          role: LEADER_ROLE,
          sessionId: await this.ensureLeaderSession(run),
          verifiedBy: 'host',
        },
        to: {
          kind: 'student',
          branchId: args.assignment.branchId,
          sessionId: args.attempt.sessionId,
        },
        kind: 'dispatch',
        assignmentId: args.assignment.assignmentId,
        dispatchId: args.attempt.dispatchId,
        branchId: args.assignment.branchId,
        subject: `Stage 2 dispatch ${args.slot} (attempt ${args.attempt.attemptNo})`,
        body: document,
        typedPayload,
        artifactRefs: artifacts.map((entry) => toMessageRef(entry.stored)),
        metadata: {
          policyStepId: args.stepId,
          slot: args.slot,
          planIndex: args.assignment.planIndex,
          attemptNo: args.attempt.attemptNo,
          waveRequestId: args.waveRequestId,
        },
      },
    });
    return {
      message: result.message,
      deliveries: result.deliveries,
      replayed: result.replayed,
      artifacts,
    };
  }

  private briefFromMessage(message: CollaborationMessage): TaskBrief | undefined {
    const payload = message.typedPayload;
    if (payload !== undefined && payload.schemaId === 'task_brief') {
      return payload.payload as TaskBrief;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // collectWave
  // -------------------------------------------------------------------------

  async collectWave(input: Stage2CollabCollectWaveInput): Promise<Stage2CollabWave> {
    const run = await this.requireRunForRead();
    if (run === undefined) {
      return { stepId: input.stepId, requestId: '', runId: '', slots: [] };
    }
    const assignments = (await this.store.listAssignments(run.runId)).filter(
      (assignment) =>
        assignment.strategyStepId === input.stepId ||
        assignment.strategyStepId.startsWith(`${input.stepId}#`),
    );
    assignments.sort((left, right) => left.planIndex - right.planIndex);
    const slots: Stage2CollabPlannedSlot[] = [];
    for (const assignment of assignments) {
      const attempts = await this.store.listDispatchAttempts(run.runId, {
        assignmentId: assignment.assignmentId,
      });
      const attempt = attempts[attempts.length - 1];
      if (attempt === undefined) {
        slots.push({
          slot: assignment.slot,
          branchId: assignment.branchId,
          assignmentId: assignment.assignmentId,
          dispatchId: '',
          attemptNo: 0,
          sessionId: '',
          messageId: '',
          brief: assignment.brief,
          artifacts: [],
          replayed: true,
          state: 'planned',
          settled: false,
        });
        continue;
      }
      const messageId = this.idFor('msg', `${attempt.dispatchId}|dispatch`);
      const message = await this.store.getMessage(run.runId, messageId);
      const deliveries =
        message === undefined
          ? []
          : (await this.store.listDeliveries(run.runId, { messageId })).deliveries;
      slots.push({
        slot: assignment.slot,
        branchId: attempt.branchId,
        assignmentId: assignment.assignmentId,
        dispatchId: attempt.dispatchId,
        attemptNo: attempt.attemptNo,
        sessionId: attempt.sessionId,
        messageId: message?.messageId ?? '',
        ...(deliveries[0] !== undefined ? { deliveryId: deliveries[0].deliveryId } : {}),
        brief: (message !== undefined ? this.briefFromMessage(message) : undefined) ?? assignment.brief,
        artifacts: message !== undefined ? await this.artifactRefsForMessage(run, message) : [],
        replayed: true,
        state: mapDispatchState(attempt.executionState),
        settled: isTerminalDispatch(attempt),
      });
    }
    return { stepId: input.stepId, requestId: '', runId: run.runId, slots };
  }

  // -------------------------------------------------------------------------
  // turns
  // -------------------------------------------------------------------------

  async beginTurn(input: Stage2CollabBeginTurnInput): Promise<Stage2CollabTurn> {
    const run = await this.requireRun();
    const slot = input.slot;
    const recovered = await this.resolveUnresolved(run, slot.dispatchId);
    const attempt = recovered ?? (await this.store.getDispatchAttempt(slot.dispatchId));
    if (attempt === undefined) {
      throw new Error(`collaboration v2 dispatch "${slot.dispatchId}" not found`);
    }
    if (isTerminalDispatch(attempt)) {
      throw new Error(
        `collaboration v2 dispatch "${slot.dispatchId}" already ${attempt.executionState}; refusing to start a harness`,
      );
    }
    await this.ensureStudentSession(run, attempt.branchId, input.providerSessionId);
    await this.store.bindSessionDispatch({
      sessionId: attempt.sessionId,
      dispatchId: attempt.dispatchId,
    });
    try {
      await this.store.startDispatch({ dispatchId: attempt.dispatchId, ownerEpoch: run.epoch });
    } catch (err) {
      if (!(err instanceof CollaborationConflictError)) throw err;
      // Already running in this epoch → replay-safe.
    }
    const inputSummary = input.description ?? `stage2 student turn for ${slot.slot}`;
    const turnId = input.turnId ?? this.idFor('turn', attempt.dispatchId);
    try {
      const result = await this.store.beginTurn({
        runId: run.runId,
        sessionId: attempt.sessionId,
        dispatchId: attempt.dispatchId,
        turnId,
        inputSummary,
      });
      this.notify(run.runId, 'beginTurn');
      return {
        turnId: result.turn.turnId,
        dispatchId: attempt.dispatchId,
        sessionId: attempt.sessionId,
        claimedDeliveryIds: result.deliveries.map((delivery) => delivery.deliveryId),
        claimedMessages: await this.claimedMessages(
          run.runId,
          result.deliveries.map((delivery) => delivery.deliveryId),
        ),
        reused: false,
      };
    } catch (err) {
      if (!(err instanceof CollaborationConflictError)) throw err;
      const reused = await this.recoverOpenTurn(run.runId, attempt, turnId, inputSummary);
      if (reused !== undefined) return reused;
      throw err;
    }
  }

  /**
   * Recovery for a turn left open by an interrupted incarnation: reuse it when it
   * belongs to this dispatch, otherwise close it as `unknown` (its outcome cannot
   * be proven) and open the new turn.
   */
  private async recoverOpenTurn(
    runId: string,
    attempt: CollaborationDispatchAttempt,
    turnId: string,
    inputSummary: string,
  ): Promise<Stage2CollabTurn | undefined> {
    const turns = await this.store.listTurns(runId);
    const open = turns.filter(
      (turn) => turn.sessionId === attempt.sessionId && turn.status === 'open',
    );
    for (const turn of open) {
      if (turn.dispatchId === attempt.dispatchId) {
        return {
          turnId: turn.turnId,
          dispatchId: attempt.dispatchId,
          sessionId: attempt.sessionId,
          claimedDeliveryIds: turn.inputDeliveryIds,
          claimedMessages: await this.claimedMessages(runId, turn.inputDeliveryIds),
          reused: true,
        };
      }
      try {
        await this.store.finishTurn({
          turnId: turn.turnId,
          status: 'unknown',
          consumptionResult: 'superseded by stage2 redispatch',
        });
      } catch (finishErr) {
        this.logWarn('stale turn close failed', { turnId: turn.turnId, err: finishErr });
      }
    }
    try {
      const retried = await this.store.beginTurn({
        runId,
        sessionId: attempt.sessionId,
        dispatchId: attempt.dispatchId,
        turnId,
        inputSummary,
      });
      return {
        turnId: retried.turn.turnId,
        dispatchId: attempt.dispatchId,
        sessionId: attempt.sessionId,
        claimedDeliveryIds: retried.deliveries.map((delivery) => delivery.deliveryId),
        claimedMessages: await this.claimedMessages(
          runId,
          retried.deliveries.map((delivery) => delivery.deliveryId),
        ),
        reused: false,
      };
    } catch (err) {
      if (!(err instanceof CollaborationConflictError)) return undefined;
      // The deterministic id is taken by an already finished turn → ledger a new one.
      const fresh = await this.store.beginTurn({
        runId,
        sessionId: attempt.sessionId,
        dispatchId: attempt.dispatchId,
        inputSummary,
      });
      return {
        turnId: fresh.turn.turnId,
        dispatchId: attempt.dispatchId,
        sessionId: attempt.sessionId,
        claimedDeliveryIds: fresh.deliveries.map((delivery) => delivery.deliveryId),
        claimedMessages: await this.claimedMessages(
          runId,
          fresh.deliveries.map((delivery) => delivery.deliveryId),
        ),
        reused: false,
      };
    }
  }

  /**
   * Describe the deliveries a claim bundled into this turn so the strategy can inject
   * durable Leader/human answers and steering exactly once. Read-only: the owning turn
   * still decides the acknowledgement when it settles.
   */
  private async claimedMessages(
    runId: string,
    deliveryIds: string[],
  ): Promise<Stage2CollabClaimedMessage[]> {
    const claimed: Stage2CollabClaimedMessage[] = [];
    for (const deliveryId of deliveryIds) {
      const delivery = await this.store.getDelivery(deliveryId).catch(() => undefined);
      if (delivery === undefined) continue;
      const message = await this.store.getMessage(runId, delivery.messageId).catch(() => undefined);
      if (message === undefined) continue;
      const entry = this.messageInteraction(message, delivery);
      claimed.push({
        deliveryId: delivery.deliveryId,
        messageId: message.messageId,
        kind: message.kind,
        subject: message.subject,
        body: message.body,
        ...(message.branchId !== undefined ? { branchId: message.branchId } : {}),
        ...(message.dispatchId !== undefined ? { dispatchId: message.dispatchId } : {}),
        fromRole: message.from.role,
        seq: message.seq,
        ...(entry.steering !== undefined ? { steering: entry.steering } : {}),
        ...(entry.answer !== undefined ? { answer: entry.answer } : {}),
        ...(message.metadata !== undefined ? { metadata: message.metadata } : {}),
      });
    }
    return claimed;
  }

  private async claimedDeliveries(turn: Stage2CollabTurn): Promise<string[]> {
    if (turn.claimedDeliveryIds.length > 0) return turn.claimedDeliveryIds;
    const stored = await this.store.getTurn(turn.turnId).catch(() => undefined);
    return stored?.inputDeliveryIds ?? [];
  }

  private async settleAttempt(
    run: CollaborationRun,
    dispatchId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'unknown',
  ): Promise<CollaborationDispatchAttempt | undefined> {
    const attempt = await this.store.getDispatchAttempt(dispatchId);
    if (attempt === undefined) return undefined;
    if (isTerminalDispatch(attempt)) return attempt;
    try {
      const settled = await this.store.settleDispatch({
        dispatchId,
        ownerEpoch: run.epoch,
        executionState: outcome,
      });
      await this.store
        .updateAssignmentStatus({
          assignmentId: attempt.assignmentId,
          status: assignmentStatusFor(mapDispatchState(settled.executionState)),
        })
        .catch(() => undefined);
      return settled;
    } catch (err) {
      if (err instanceof CollaborationConflictError) {
        return this.store.getDispatchAttempt(dispatchId);
      }
      this.logWarn('dispatch settle failed', { dispatchId, err });
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // turn settlement (report + worker_done)
  // -------------------------------------------------------------------------

  async completeTurn(
    turn: Stage2CollabTurn,
    input: Stage2CollabTurnOutcome,
  ): Promise<Stage2CollabWorkerDoneReceipt> {
    const artifacts: CommittedArtifact[] = [];
    const continuation = continuationOf(input.continuation);
    const reportKey = this.scopedKey(turn.dispatchId, 'report', continuation);
    let run: CollaborationRun;
    let attempt: CollaborationDispatchAttempt;
    let claimed: string[];
    try {
      run = await this.requireRun();
      const resolved = await this.store.getDispatchAttempt(turn.dispatchId);
      if (resolved === undefined) {
        throw new Error(`collaboration v2 dispatch "${turn.dispatchId}" not found`);
      }
      attempt = resolved;
      claimed = await this.claimedDeliveries(turn);
    } catch (err) {
      // The store is unreachable (closed, busy, or the run vanished) before the outcome
      // can be written. The harness already ran, so its result can no longer be proven:
      // degrade explicitly instead of throwing through the strategy, and remember the
      // dispatch so a later call on a healthy store fences it as `unknown`.
      return this.degradeUnreachable(turn, artifacts, err);
    }
    try {
      for (const artifact of input.artifacts ?? []) {
        artifacts.push(
          await this.saveArtifact(
            run,
            artifact.kind === REPORT_ARTIFACT_KIND || artifact.kind === 'student_report'
              ? { ...artifact, kind: REPORT_ARTIFACT_KIND }
              : artifact,
            {
              assignmentId: attempt.assignmentId,
              dispatchId: attempt.dispatchId,
            },
          ),
        );
      }
      const leaderSessionId = await this.ensureLeaderSession(run);
      const studentSender = {
        role: STUDENT_ROLE,
        sessionId: attempt.sessionId,
        dispatchId: attempt.dispatchId,
        branchId: attempt.branchId,
        verifiedBy: 'host' as const,
      };
      const structured =
        input.report !== undefined
          ? (StudentStructuredReportSchema.parse(input.report) as Record<string, unknown>)
          : undefined;
      const reportText = input.textReport ?? '';
      const reportBody =
        (structured?.['leaderReport'] as string | undefined) ??
        (reportText.length > 0 ? reportText : '(student produced no report text)');
      const summaryParse =
        input.reportSummary !== undefined
          ? StudentReportSummarySchema.safeParse(input.reportSummary)
          : undefined;
      const reportMessageId = this.idFor('msg', reportKey);
      const report = await this.store.sendMessage({
        runId: run.runId,
        actor: this.actor,
        operation: 'stage2.report',
        requestId: `stage2|report|${attempt.dispatchId}${continuation > 1 ? `|c${continuation}` : ''}`,
        expectedStageRevision: run.stageRevision,
        message: {
          messageId: reportMessageId,
          from: studentSender,
          to: { kind: 'leader', sessionId: leaderSessionId },
          kind: 'report',
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
          branchId: attempt.branchId,
          subject: `Student report ${attempt.branchId} (attempt ${attempt.attemptNo})`,
          body: reportBody,
          ...(structured !== undefined
            ? {
                typedPayload: {
                  schemaId: 'student_structured_report',
                  payload: structured,
                } as CollaborationTypedPayload,
              }
            : {}),
          artifactRefs: artifacts.map((entry) => toMessageRef(entry.stored)),
          metadata: {
            outcome: input.outcome,
            attemptNo: attempt.attemptNo,
            continuation,
            ...(reportText.length > 0 ? { textReport: reportText.slice(0, 8000) } : {}),
            ...(summaryParse !== undefined && summaryParse.success
              ? { summary: summaryParse.data }
              : {}),
            ...(input.error !== undefined ? { error: input.error } : {}),
            ...(input.metadata ?? {}),
          },
        },
      });
      const workerDoneMessageId = this.idFor('msg', this.scopedKey(attempt.dispatchId, 'worker_done', continuation));
      const workerDone = await this.store.sendMessage({
        runId: run.runId,
        actor: this.actor,
        operation: 'stage2.worker_done',
        requestId: `stage2|worker_done|${attempt.dispatchId}${continuation > 1 ? `|c${continuation}` : ''}`,
        expectedStageRevision: run.stageRevision,
        message: {
          messageId: workerDoneMessageId,
          from: studentSender,
          to: { kind: 'leader', sessionId: leaderSessionId },
          kind: 'worker_done',
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
          branchId: attempt.branchId,
          threadId: report.message.messageId,
          subject: `worker_done ${attempt.branchId} → ${input.outcome}`,
          body: reportBody,
          artifactRefs: [],
          metadata: {
            outcome: input.outcome,
            attemptNo: attempt.attemptNo,
            continuation,
            reportMessageId: report.message.messageId,
            ...(input.error !== undefined ? { error: input.error } : {}),
          },
        },
      });
      for (const entry of artifacts) {
        entry.ref.messageId = report.message.messageId;
      }
      const settled = await this.settleAttempt(run, attempt.dispatchId, input.outcome);
      // Delivery settlement follows the *technical* outcome, never the business verdict:
      //   completed → acked      (the dispatch was consumed and reported on)
      //   failed    → failed     (harness error; the leader decides whether to retry)
      //   cancelled → cancelled  (aborted before consumption; must not be re-queued)
      //   unknown   → unknown    (execution cannot be disproven → never blindly resend)
      const deliveryStatus =
        input.outcome === 'completed'
          ? ('acked' as const)
          : input.outcome === 'cancelled'
            ? ('cancelled' as const)
            : input.outcome === 'unknown'
              ? ('unknown' as const)
              : ('failed' as const);
      const turnStatus =
        input.outcome === 'completed'
          ? ('completed' as const)
          : input.outcome === 'cancelled'
            ? ('aborted' as const)
            : input.outcome === 'unknown'
              ? ('unknown' as const)
              : ('failed' as const);
      try {
        await this.store.finishTurn({
          turnId: turn.turnId,
          status: turnStatus,
          consumptionResult: `worker_done:${input.outcome}`,
          outputRefs: artifacts.map((entry) => entry.stored.artifactId),
          ...(claimed.length > 0
            ? {
                deliveryUpdates: await this.settlementUpdates(run.runId, turn, claimed, {
                  dispatchStatus: deliveryStatus,
                  outcome: input.outcome,
                  reportMessageId: report.message.messageId,
                  workerDoneMessageId: workerDone.message.messageId,
                }),
              }
            : {}),
        });
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) throw err;
      }
      this.unresolvedTurns.delete(attempt.dispatchId);
      this.notify(run.runId, 'recordWorkerDone');
      return {
        dispatchId: attempt.dispatchId,
        state: mapDispatchState(settled?.executionState ?? input.outcome),
        turnId: turn.turnId,
        reportMessageId: report.message.messageId,
        workerDoneMessageId: workerDone.message.messageId,
        artifacts: artifacts.map((entry) => entry.ref),
        committed: true,
        deliveryUnacked: input.outcome !== 'completed',
      };
    } catch (err) {
      // The harness already ran but its report could not be committed: the outcome
      // cannot be proven from this call, so reconcile against whatever the store
      // already persisted (report → acked, nothing → unknown) instead of guessing.
      const message = err instanceof Error ? err.message : String(err);
      this.logWarn('worker report commit failed', { dispatchId: attempt.dispatchId, err });
      const { settled, committed } = await this.reconcileDegradedCommit(run, attempt);
      if (!committed && (settled === undefined || !isTerminalDispatch(settled))) {
        // Still not provable and the store refused the fence: keep the marker so the
        // next healthy call on this dispatch fences it, instead of re-executing it.
        this.unresolvedTurns.set(attempt.dispatchId, message);
      }
      this.notify(run.runId, 'recordWorkerDone:failed');
      const reportMessageId = this.idFor('msg', reportKey);
      return {
        dispatchId: attempt.dispatchId,
        state: mapDispatchState(settled?.executionState ?? 'unknown'),
        turnId: turn.turnId,
        ...(committed
          ? {
              reportMessageId,
              workerDoneMessageId: this.idFor(
                'msg',
                this.scopedKey(attempt.dispatchId, 'worker_done', continuation),
              ),
            }
          : {}),
        artifacts: artifacts.map((entry) => entry.ref),
        committed,
        deliveryUnacked: !committed,
        error: message,
      };
    }
  }

  /**
   * Degraded receipt for a store that cannot be reached at all (closed mid-shutdown,
   * unavailable, or the run row disappeared). Nothing may escape to the strategy: the
   * caller gets an explicit `committed:false` + `state:'unknown'` control result and the
   * dispatch is remembered so a healthy store can fence it later.
   */
  private async degradeUnreachable(
    turn: Stage2CollabTurn,
    artifacts: CommittedArtifact[],
    err: unknown,
  ): Promise<Stage2CollabWorkerDoneReceipt> {
    const message = err instanceof Error ? err.message : String(err);
    this.logWarn('worker report commit failed (collaboration store unreachable)', {
      dispatchId: turn.dispatchId,
      err,
    });
    this.unresolvedTurns.set(turn.dispatchId, message);
    const runId = this.cachedRun?.runId;
    if (runId !== undefined) this.notify(runId, 'recordWorkerDone:unreachable');
    return {
      dispatchId: turn.dispatchId,
      state: 'unknown',
      turnId: turn.turnId,
      artifacts: artifacts.map((entry) => entry.ref),
      committed: false,
      deliveryUnacked: true,
      error: message,
    };
  }

  /**
   * Reconcile a failed report commit against the durable state. Every read is guarded:
   * the store may have become unreachable *while* we were committing, and a recovery
   * helper must never throw a second error out of `completeTurn`.
   */
  private async reconcileDegradedCommit(
    run: CollaborationRun,
    attempt: CollaborationDispatchAttempt,
  ): Promise<{ settled: CollaborationDispatchAttempt | undefined; committed: boolean }> {
    let settled = attempt;
    try {
      const dispatchMessage = await this.store.getMessage(
        run.runId,
        this.idFor('msg', `${attempt.dispatchId}|dispatch`),
      );
      settled = await this.reconcileAttempt(run, attempt, dispatchMessage);
      const committed = (await this.findReportMessage(run.runId, attempt.dispatchId)) !== undefined;
      if (!committed && !isTerminalDispatch(settled)) {
        // The worker produced something we can no longer prove: fence the attempt as
        // `unknown` (delivery → unknown, turn → unknown) so no attempt dangles and a
        // restart replays a settled dispatch instead of running the Student twice.
        const fenced = await this.settleAttempt(run, attempt.dispatchId, 'unknown');
        settled =
          (await this.reconcileAttempt(run, fenced ?? settled, dispatchMessage)) ?? fenced ?? settled;
      }
      return { settled, committed };
    } catch (reconcileErr) {
      this.logWarn('reconcile after failed commit failed', {
        dispatchId: attempt.dispatchId,
        err: reconcileErr,
      });
      return { settled, committed: false };
    }
  }

  /**
   * Deterministic per-dispatch ledger key. Resumed attempts (after a question was
   * answered) report again on the same dispatch, so their ids are ordinal-scoped while
   * the first report keeps the historical unsuffixed key.
   */
  private scopedKey(dispatchId: string, kind: string, continuation = 1): string {
    const ordinal = continuationOf(continuation);
    return ordinal === 1 ? `${dispatchId}|${kind}` : `${dispatchId}|${kind}|c${ordinal}`;
  }

  /** Newest durable Student report of a dispatch, including resumed continuations. */
  private async findReportMessage(
    runId: string,
    dispatchId: string,
  ): Promise<CollaborationMessage | undefined> {
    let latest: CollaborationMessage | undefined;
    for (let ordinal = 1; ordinal <= MAX_CONTINUATIONS; ordinal += 1) {
      const message = await this.store
        .getMessage(runId, this.idFor('msg', this.scopedKey(dispatchId, 'report', ordinal)))
        .catch(() => undefined);
      if (message === undefined) break;
      latest = message;
    }
    return latest;
  }

  /**
   * Per-delivery settlement for a finished Student turn.
   *
   * The dispatch claim follows the technical outcome (existing 阶段2 semantics), while
   * inbound interactions (Leader/human answers, steering) follow *consumption*:
   *   completed → acked (the harness ran and reported, so the content was used)
   *   cancelled → pending (provably not executed: re-queued for the next turn)
   *   failed/unknown → unknown (cannot be proven: frozen, never silently re-sent)
   */
  private async settlementUpdates(
    runId: string,
    turn: Stage2CollabTurn,
    claimed: string[],
    args: {
      dispatchStatus: 'acked' | 'failed' | 'cancelled' | 'unknown';
      outcome: Stage2CollabTurnOutcome['outcome'];
      reportMessageId: string;
      workerDoneMessageId: string;
    },
  ): Promise<Array<{ deliveryId: string; status: 'acked' | 'pending' | 'unknown' | 'failed' | 'cancelled'; result?: unknown; reason?: string }>> {
    const result = {
      turnId: turn.turnId,
      reportMessageId: args.reportMessageId,
      workerDoneMessageId: args.workerDoneMessageId,
      outcome: args.outcome,
    };
    const updates: Array<{
      deliveryId: string;
      status: 'acked' | 'pending' | 'unknown' | 'failed' | 'cancelled';
      result?: unknown;
      reason?: string;
    }> = [];
    for (const deliveryId of claimed) {
      const delivery = await this.store.getDelivery(deliveryId).catch(() => undefined);
      const message =
        delivery === undefined
          ? undefined
          : await this.store.getMessage(runId, delivery.messageId).catch(() => undefined);
      const inbound =
        message !== undefined &&
        message.kind !== 'dispatch' &&
        delivery?.recipientKey === `session:${turn.sessionId}`;
      if (!inbound) {
        updates.push({ deliveryId, status: args.dispatchStatus, result });
        continue;
      }
      const status =
        args.outcome === 'completed'
          ? ('acked' as const)
          : args.outcome === 'cancelled'
            ? ('pending' as const)
            : ('unknown' as const);
      updates.push({
        deliveryId,
        status,
        ...(status === 'pending'
          ? { reason: `student_${args.outcome}_requeued_for_resume` }
          : { reason: `student_${args.outcome}` }),
        result,
      });
    }
    return updates;
  }


  /**
   * Fence dispatches whose harness ran but whose commit was lost while the store was
   * unreachable. Returns the (now terminal) attempt, or undefined when there is nothing
   * pending for this dispatch.
   */
  private async resolveUnresolved(
    run: CollaborationRun,
    dispatchId: string,
  ): Promise<CollaborationDispatchAttempt | undefined> {
    if (!this.unresolvedTurns.has(dispatchId)) return undefined;
    const attempt = await this.store.getDispatchAttempt(dispatchId).catch(() => undefined);
    if (attempt === undefined) {
      this.unresolvedTurns.delete(dispatchId);
      return undefined;
    }
    if (isTerminalDispatch(attempt)) {
      this.unresolvedTurns.delete(dispatchId);
      return attempt;
    }
    const fenced = await this.settleAttempt(run, dispatchId, 'unknown');
    const dispatchMessage = await this.store
      .getMessage(run.runId, this.idFor('msg', `${dispatchId}|dispatch`))
      .catch(() => undefined);
    const settled = await this.reconcileAttempt(
      run,
      fenced ?? attempt,
      dispatchMessage,
    );
    if (settled !== undefined && isTerminalDispatch(settled)) {
      this.unresolvedTurns.delete(dispatchId);
    }
    return settled ?? fenced ?? attempt;
  }


  /**
   * Records a technical failure for a claimed turn: the attempt is settled, the open
   * turn is closed and the dispatch delivery is moved out of `claimed`, so a restart
   * never sees a dangling attempt.
   */
  async failTurn(
    turn: Stage2CollabTurn,
    input?: Stage2CollabFailTurnInput,
  ): Promise<Stage2CollabWorkerDoneReceipt> {
    const outcome = input?.outcome ?? 'failed';
    const reason = input?.reason ?? 'student turn aborted';
    return this.completeTurn(turn, {
      outcome,
      error: { code: 'stage2_turn_failed', message: reason, retryable: outcome === 'cancelled' },
      ...(input?.result !== undefined ? { metadata: input.result } : {}),
    });
  }

  /**
   * Alias kept for the dispatch-oriented wording of the design report: identical to
   * `completeTurn`, because `worker_done` and the report message are committed together.
   */
  async recordWorkerDone(
    turn: Stage2CollabTurn,
    input: Stage2CollabTurnOutcome,
  ): Promise<Stage2CollabWorkerDoneReceipt> {
    return this.completeTurn(turn, input);
  }

  // -------------------------------------------------------------------------
  // validation
  // -------------------------------------------------------------------------

  async recordValidation(input: Stage2CollabValidationInput): Promise<{ messageId: string }> {
    const run = await this.requireRun();
    const attempt = await this.store.getDispatchAttempt(input.dispatchId);
    if (attempt === undefined) {
      throw new Error(`collaboration v2 dispatch "${input.dispatchId}" not found`);
    }
    const slot = safeSegment(input.slot ?? attempt.branchId, attempt.branchId);
    const payload = {
      verdict: input.verdict,
      slot,
      dispatchId: attempt.dispatchId,
      attemptNo: attempt.attemptNo,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.runSummary !== undefined ? { runSummary: input.runSummary } : {}),
      ...(input.metadata ?? {}),
    };
    const artifacts: CommittedArtifact[] = [
      await this.saveArtifact(
        run,
        {
          kind: VALIDATION_ARTIFACT_KIND,
          name: `validation-${slot}-a${attempt.attemptNo}.json`,
          content: JSON.stringify(payload, null, 2),
          mimeType: 'application/json',
        },
        { assignmentId: attempt.assignmentId, dispatchId: attempt.dispatchId },
      ),
    ];
    for (const extra of input.artifacts ?? []) {
      artifacts.push(
        await this.saveArtifact(run, extra, {
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
        }),
      );
    }
    const leaderSessionId = await this.ensureLeaderSession(run);
    const ordinal = continuationOf(input.continuation);
    const messageId = this.idFor('msg', this.scopedKey(attempt.dispatchId, 'verdict', ordinal));
    const existing = await this.store.getMessage(run.runId, messageId);
    if (existing !== undefined) {
      return { messageId: existing.messageId };
    }
    const typedRunSummary =
      input.runSummary !== undefined && RunSummarySchema.safeParse(input.runSummary).success
        ? ({ schemaId: 'run_summary', payload: input.runSummary } as CollaborationTypedPayload)
        : undefined;
    const result = await this.store.sendMessage({
      runId: run.runId,
      actor: this.actor,
      operation: 'stage2.validation',
      requestId: `stage2|validation|${attempt.dispatchId}${ordinal > 1 ? `|c${ordinal}` : ''}`,
      expectedStageRevision: run.stageRevision,
      message: {
        messageId,
        from: { role: LEADER_ROLE, sessionId: leaderSessionId, verifiedBy: 'host' },
        to: { kind: 'leader', sessionId: leaderSessionId },
        kind: 'verdict',
        assignmentId: attempt.assignmentId,
        dispatchId: attempt.dispatchId,
        branchId: attempt.branchId,
        subject: `validation ${input.verdict} for ${slot}`,
        body: input.reason ?? `host validation verdict: ${input.verdict}`,
        ...(typedRunSummary !== undefined ? { typedPayload: typedRunSummary } : {}),
        artifactRefs: artifacts.map((entry) => toMessageRef(entry.stored)),
        metadata: { verdict: input.verdict, slot, continuation: ordinal },
      },
    });
    for (const entry of artifacts) {
      entry.ref.messageId = result.message.messageId;
    }
    this.notify(run.runId, 'recordValidation');
    return { messageId: result.message.messageId };
  }

  // -------------------------------------------------------------------------
  // reports
  // -------------------------------------------------------------------------

  async readReports(input?: Stage2CollabReadReportsInput): Promise<Stage2CollabReportEntry[]> {
    const run = await this.requireRunForRead();
    if (run === undefined) return [];
    const assignments = await this.store.listAssignments(run.runId);
    const byAssignment = new Map(
      assignments.map((assignment) => [assignment.assignmentId, assignment] as const),
    );
    const entries = new Map<string, Stage2CollabReportEntry>();
    let afterSeq = 0;
    for (let page = 0; page < MESSAGE_PAGE_MAX; page += 1) {
      const result = await this.store.listMessages(run.runId, {
        afterSeq,
        limit: MESSAGE_PAGE_LIMIT,
      });
      for (const message of result.messages) {
        if (input?.afterSeq !== undefined && message.seq <= input.afterSeq) continue;
        if (
          message.kind !== 'report' &&
          message.kind !== 'worker_done' &&
          message.kind !== 'verdict'
        ) {
          continue;
        }
        const dispatchId = message.dispatchId;
        if (dispatchId === undefined) continue;
        const assignment =
          message.assignmentId !== undefined ? byAssignment.get(message.assignmentId) : undefined;
        if (assignment === undefined) continue;
        if (
          input?.stepId !== undefined &&
          assignment.strategyStepId !== input.stepId &&
          !assignment.strategyStepId.startsWith(`${input.stepId}#`)
        ) {
          continue;
        }
        if (input?.slot !== undefined && assignment.slot !== input.slot) continue;
        const entry: Stage2CollabReportEntry =
          entries.get(dispatchId) ??
          (() => {
            const created: Stage2CollabReportEntry = {
              slot: assignment.slot,
              dispatchId,
              attemptNo: 1,
              messageId: message.messageId,
              createdAt: message.createdAt,
              artifacts: [],
            };
            entries.set(dispatchId, created);
            return created;
          })();
        for (const artifact of await this.artifactRefsForMessage(run, message)) {
          if (!entry.artifacts.some((item) => item.artifactId === artifact.artifactId)) {
            entry.artifacts.push(artifact);
          }
        }
        const metadata = asRecord(message.metadata);
        const outcome = metadata?.['outcome'];
        if (typeof outcome === 'string') {
          entry.outcome = outcome as Stage2CollabReportEntry['outcome'];
        }
        if (message.kind === 'report') {
          entry.messageId = message.messageId;
          entry.createdAt = message.createdAt;
          const payload = message.typedPayload;
          if (payload !== undefined && payload.schemaId === 'student_structured_report') {
            entry.report = payload.payload as Stage2CollabReportEntry['report'];
          }
          if (typeof metadata?.['textReport'] === 'string') {
            entry.textReport = metadata['textReport'];
          }
          const summary = StudentReportSummarySchema.safeParse(metadata?.['summary']);
          if (summary.success) entry.summary = summary.data;
        } else if (message.kind === 'verdict') {
          const payload = message.typedPayload;
          if (payload !== undefined && payload.schemaId === 'run_summary') {
            entry.runSummary = payload.payload as Stage2CollabReportEntry['runSummary'];
          }
        }
      }
      afterSeq = result.nextSeq;
      if (!result.hasMore) break;
    }
    const attemptNos = new Map<string, number>();
    for (const dispatchId of entries.keys()) {
      const attempt = await this.store.getDispatchAttempt(dispatchId).catch(() => undefined);
      if (attempt !== undefined) attemptNos.set(dispatchId, attempt.attemptNo);
    }
    const ordered = [...entries.values()];
    for (const entry of ordered) {
      entry.attemptNo = attemptNos.get(entry.dispatchId) ?? entry.attemptNo;
    }
    return ordered.sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
      return left.dispatchId < right.dispatchId ? -1 : 1;
    });
  }

  // -------------------------------------------------------------------------
  // 阶段3: resumable interactions (questions / human gates / persistent steering)
  // -------------------------------------------------------------------------

  private studentSenderInput(attempt: CollaborationDispatchAttempt): CollaborationSenderInput {
    return {
      role: STUDENT_ROLE,
      sessionId: attempt.sessionId,
      dispatchId: attempt.dispatchId,
      branchId: attempt.branchId,
      verifiedBy: 'host',
    };
  }

  private humanSenderInput(): CollaborationSenderInput {
    return { role: 'user', userId: HUMAN_USER_ID, verifiedBy: 'host' };
  }

  /** Delivery status → interaction state (storage vocabulary kept inside the adapter). */
  private interactionState(
    status: CollaborationDelivery['status'],
  ): Stage2CollabInteractionState {
    switch (status) {
      case 'pending':
        return 'pending';
      case 'claimed':
        return 'claimed';
      case 'acked':
        return 'acked';
      case 'cancelled':
        return 'cancelled';
      case 'failed':
        return 'failed';
      default:
        return 'unknown';
    }
  }

  private gateInteractionState(status: CollaborationGate['status']): Stage2CollabInteractionState {
    if (status === 'pending') return 'pending';
    if (status === 'resolved') return 'resolved';
    if (status === 'cancelled') return 'cancelled';
    return 'expired';
  }

  /** Project one durable message onto the strategy-facing interaction shape. */
  private messageInteraction(
    message: CollaborationMessage,
    delivery?: CollaborationDelivery,
  ): Omit<Stage2CollabInteractionEntry, 'kind' | 'state' | 'artifacts'> & {
    kind: Stage2CollabInteractionKind | undefined;
  } {
    const kind: Stage2CollabInteractionKind | undefined =
      message.kind === 'question'
        ? 'question'
        : message.kind === 'reply'
          ? 'reply'
          : message.kind === 'steering'
            ? 'steering'
            : message.kind === 'escalation'
              ? 'question'
              : undefined;
    const metadata = asRecord(message.metadata) ?? {};
    const payload = message.typedPayload;
    const base = {
      seq: message.seq,
      createdAt: message.createdAt,
      fromRole: message.from.role,
      messageId: message.messageId,
      threadId: message.threadId,
      ...(message.replyToId !== undefined ? { replyToMessageId: message.replyToId } : {}),
      ...(message.branchId !== undefined ? { branchId: message.branchId } : {}),
      ...(message.dispatchId !== undefined ? { dispatchId: message.dispatchId } : {}),
      ...(message.assignmentId !== undefined ? { assignmentId: message.assignmentId } : {}),
      ...(message.subject !== undefined ? { subject: message.subject } : {}),
      body: message.body,
      ...(delivery !== undefined
        ? {
            deliveryId: delivery.deliveryId,
            turnId: delivery.turnId,
            recipientKey: delivery.recipientKey,
          }
        : {}),
      metadata,
    };
    if (payload !== undefined && payload.schemaId === 'student_question') {
      const parsed = StudentQuestionPayloadSchema.safeParse(payload.payload);
      if (parsed.success) return { ...base, kind, question: parsed.data };
    }
    if (payload !== undefined && payload.schemaId === 'question_answer') {
      const parsed = QuestionAnswerPayloadSchema.safeParse(payload.payload);
      if (parsed.success) return { ...base, kind, answer: parsed.data };
    }
    if (payload !== undefined && payload.schemaId === 'human_steering') {
      const parsed = HumanSteeringPayloadSchema.safeParse(payload.payload);
      if (parsed.success) return { ...base, kind, steering: parsed.data };
    }
    if (payload !== undefined && payload.schemaId === 'human_gate_resolution') {
      const parsed = HumanGateResolutionPayloadSchema.safeParse(payload.payload);
      if (parsed.success) {
        const answer = QuestionAnswerPayloadSchema.safeParse(metadata['answer']);
        return {
          ...base,
          kind,
          resolution: parsed.data,
          ...(answer.success ? { answer: answer.data } : {}),
          ...(answer.success || metadata['answer'] === undefined
            ? {}
            : {
                answer: {
                  questionMessageId: message.replyToId ?? message.messageId,
                  answer:
                    typeof metadata['answerText'] === 'string'
                      ? metadata['answerText']
                      : (parsed.data.instruction ?? parsed.data.decision),
                  answeredBy: 'human' as const,
                  gateId: parsed.data.gateId,
                  decision: parsed.data.decision,
                },
              }),
        };
      }
    }
    // Legacy/text-shaped rows: recover what the durable body already states.
    const steering =
      typeof metadata['instruction'] === 'string' ? metadata['instruction'] : undefined;
    if (kind === 'steering' && steering !== undefined) {
      const parsed = HumanSteeringPayloadSchema.safeParse({
        instruction: steering,
        targetRole: metadata['targetRole'] === 'student' ? 'student' : 'leader',
        ...(typeof metadata['branchId'] === 'string' ? { branchId: metadata['branchId'] } : {}),
        ...(typeof metadata['dispatchId'] === 'string'
          ? { dispatchId: metadata['dispatchId'] }
          : {}),
        ...(typeof metadata['legacyMessageId'] === 'string'
          ? { legacyMessageId: metadata['legacyMessageId'] }
          : {}),
        ...(typeof metadata['gateId'] === 'string' ? { gateId: metadata['gateId'] } : {}),
      });
      if (parsed.success) return { ...base, kind, steering: parsed.data };
    }
    return { ...base, kind };
  }

  /**
   * The durable message that carries a gate's resolution (the Student reply, or the
   * Leader status note for an abort). Read-only: used to report the winning resolution to
   * callers that arrive after the CAS was won.
   */
  private async findGateResolutionMessage(
    runId: string,
    gate: CollaborationGate,
  ): Promise<CollaborationMessage | undefined> {
    for (const kind of ['reply', 'status'] as const) {
      const page = await this.store
        .listMessages(runId, { kind, limit: 200 })
        .catch(() => undefined);
      if (page === undefined) continue;
      const hit = page.messages.find((message) => {
        const metadata = asRecord(message.metadata) ?? {};
        if (metadata['gateId'] !== gate.gateId) return false;
        return (
          message.typedPayload?.schemaId === 'human_gate_resolution' ||
          metadata['assistanceRequestId'] === gate.gateId
        );
      });
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  private async gateEntry(
    runId: string,
    gate: CollaborationGate,
  ): Promise<Stage2CollabHumanGateEntry> {
    const resolution = gate.resolution;
    let replyMessageId: string | undefined;
    if (gate.status !== 'pending') {
      replyMessageId = (await this.findGateResolutionMessage(runId, gate))?.messageId;
    }
    const source =
      gate.sourceMessageId !== undefined
        ? await this.store.getMessage(runId, gate.sourceMessageId).catch(() => undefined)
        : undefined;
    return {
      gateId: gate.gateId,
      kind: gate.kind,
      status: gate.status,
      version: gate.version,
      createdAt: gate.createdAt,
      ...(gate.resolvedAt !== undefined ? { resolvedAt: gate.resolvedAt } : {}),
      ...(resolution?.decision !== undefined ? { decision: resolution.decision } : {}),
      ...(resolution?.responder !== undefined ? { responder: resolution.responder } : {}),
      ...(resolution?.instruction !== undefined
        ? { instruction: resolution.instruction }
        : {}),
      ...(resolution?.message !== undefined ? { message: resolution.message } : {}),
      options: gate.options,
      ...(source?.branchId !== undefined ? { branchId: source.branchId } : {}),
      ...(source?.dispatchId !== undefined ? { dispatchId: source.dispatchId } : {}),
      ...(source?.assignmentId !== undefined ? { assignmentId: source.assignmentId } : {}),
      ...(gate.sourceMessageId !== undefined ? { sourceMessageId: gate.sourceMessageId } : {}),
      assistanceRequestId: gate.gateId,
      ...(replyMessageId !== undefined ? { replyMessageId } : {}),
    };
  }

  /** Inbox recipient keys a strategy role can read (never a cross-branch broadcast). */
  private async recipientKeys(
    run: CollaborationRun,
    role: 'leader' | 'student' | 'human',
    branchId?: string,
    dispatchId?: string,
  ): Promise<string[]> {
    if (role === 'human') return [`user:${HUMAN_USER_ID}`];
    if (role === 'leader') {
      const leaderSessionId = await this.ensureLeaderSession(run);
      return [`session:${leaderSessionId}`, 'role:stage2_leader'];
    }
    const keys: string[] = [];
    if (branchId !== undefined) {
      const sessionId = this.studentSessionId(branchId);
      keys.push(`session:${sessionId}`);
      keys.push(`branch:${branchId}`);
    }
    if (dispatchId !== undefined) {
      keys.push(`dispatch:${dispatchId}`);
      if (branchId === undefined) {
        const attempt = await this.store.getDispatchAttempt(dispatchId).catch(() => undefined);
        if (attempt !== undefined) {
          keys.push(`session:${attempt.sessionId}`);
          keys.push(`branch:${attempt.branchId}`);
        }
      }
    }
    if (keys.length === 0) {
      // Student inbox without an addressed branch: every live student session inbox of
      // this run is still scoped per dispatch/branch, so enumerate the sessions.
      const sessions = await this.store.listAgentSessions(run.runId).catch(() => []);
      for (const session of sessions) {
        if (session.role === STUDENT_ROLE) keys.push(`session:${session.sessionId}`);
      }
    }
    return [...new Set(keys)];
  }

  async submitQuestion(
    turn: Stage2CollabTurn,
    input: Stage2CollabQuestionInput,
  ): Promise<Stage2CollabQuestionReceipt> {
    const fallback: Stage2CollabQuestionReceipt = {
      dispatchId: turn.dispatchId,
      assignmentId: '',
      branchId: '',
      questionMessageId: '',
      threadId: '',
      target: input.question.target === 'human' ? 'human' : 'leader',
      turnId: turn.turnId,
      state: 'unknown',
      committed: false,
      replayed: false,
    };
    let run: CollaborationRun;
    let attempt: CollaborationDispatchAttempt;
    try {
      run = await this.requireRun();
      const resolved = await this.store.getDispatchAttempt(turn.dispatchId);
      if (resolved === undefined) {
        return { ...fallback, error: `dispatch "${turn.dispatchId}" not found` };
      }
      if (isTerminalDispatch(resolved)) {
        return {
          ...fallback,
          assignmentId: resolved.assignmentId,
          branchId: resolved.branchId,
          state: mapDispatchState(resolved.executionState),
          error: `dispatch already ${resolved.executionState}`,
        };
      }
      attempt = resolved;
    } catch (err) {
      return { ...fallback, error: err instanceof Error ? err.message : String(err) };
    }
    const question = StudentQuestionPayloadSchema.parse(input.question);
    const target = question.target === 'human' ? 'human' : 'leader';
    const continuation = continuationOf(input.continuation);
    const claimed = await this.claimedDeliveries(turn);
    try {
      const artifacts: CommittedArtifact[] = [];
      for (const artifact of input.artifacts ?? []) {
        artifacts.push(
          await this.saveArtifact(
            run,
            artifact.kind === REPORT_ARTIFACT_KIND || artifact.kind === 'student_report'
              ? { ...artifact, kind: REPORT_ARTIFACT_KIND }
              : artifact,
            { assignmentId: attempt.assignmentId, dispatchId: attempt.dispatchId },
          ),
        );
      }
      const leaderSessionId = await this.ensureLeaderSession(run);
      const structured =
        input.report !== undefined
          ? (StudentStructuredReportSchema.parse(input.report) as Record<string, unknown>)
          : undefined;
      const summaryParse =
        input.reportSummary !== undefined
          ? StudentReportSummarySchema.safeParse(input.reportSummary)
          : undefined;
      const questionKey = this.scopedKey(attempt.dispatchId, 'question', continuation);
      const questionMessageId = this.idFor('msg', questionKey);
      const body = [
        `Question from ${attempt.branchId} (attempt ${attempt.attemptNo}):`,
        '',
        question.question,
        ...(question.context !== undefined ? ['', `Context: ${question.context}`] : []),
        ...(question.options !== undefined && question.options.length > 0
          ? ['', 'Suggested options:', ...question.options.map((option) => `- ${option}`)]
          : []),
        ...(question.suggestedNextStep !== undefined
          ? ['', `Student's recommended next step: ${question.suggestedNextStep}`]
          : []),
      ].join('\n');
      const gateId = target === 'human' ? questionMessageId.replace(/^msg-/, 'gate-') : undefined;
      const to =
        target === 'human'
          ? ({ kind: 'user', userId: HUMAN_USER_ID } as const)
          : ({ kind: 'leader', sessionId: leaderSessionId } as const);
      const sent = await this.store.sendMessage({
        runId: run.runId,
        actor: this.actor,
        operation: 'stage2.question',
        requestId: `stage2|question|${attempt.dispatchId}${continuation > 1 ? `|c${continuation}` : ''}`,
        expectedStageRevision: run.stageRevision,
        message: {
          messageId: questionMessageId,
          from: this.studentSenderInput(attempt),
          to,
          kind: 'question',
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
          branchId: attempt.branchId,
          subject: `Student question (${attempt.branchId} a${attempt.attemptNo})`,
          body,
          typedPayload: {
            schemaId: 'student_question',
            payload: question,
          } as CollaborationTypedPayload,
          artifactRefs: artifacts.map((entry) => toMessageRef(entry.stored)),
          metadata: {
            outcome: 'needs_input',
            target,
            attemptNo: attempt.attemptNo,
            continuation,
            ...(gateId !== undefined ? { gateId } : {}),
            ...(structured !== undefined ? { report: structured } : {}),
            ...(summaryParse !== undefined && summaryParse.success
              ? { summary: summaryParse.data }
              : {}),
            ...(input.textReport !== undefined
              ? { textReport: trimText(input.textReport, 8000) }
              : {}),
            ...(input.metadata ?? {}),
          },
        },
      });
      for (const entry of artifacts) {
        entry.ref.messageId = sent.message.messageId;
      }
      if (target === 'human' && gateId !== undefined) {
        await this.createHumanGateInternal(run, {
          assistanceRequestId: gateId,
          reason: trimText(question.question, 2000),
          suggestedActions: question.options,
          contextSummary: question.context,
          branchId: attempt.branchId,
          dispatchId: attempt.dispatchId,
          sourceMessageId: sent.message.messageId,
        });
      }
      // Park the attempt/assignment (non-terminal): the worktree and session identity
      // stay owned by this attempt so the resume continues the same logical turn.
      const parked = await this.store.waitForInteraction({
        dispatchId: attempt.dispatchId,
        ownerEpoch: run.epoch,
        executionState: target === 'human' ? 'waiting_gate' : 'waiting_reply',
        reason: trimText(question.question, 400),
      });
      await this.store
        .updateAssignmentStatus({
          assignmentId: attempt.assignmentId,
          status: target === 'human' ? 'waiting_gate' : 'waiting_reply',
        })
        .catch(() => undefined);
      // The dispatch claim was consumed (the Student produced its question), so the
      // turn closes as completed; inbound answers/steering were consumed by the harness.
      const deliveries = await this.claimedMessages(run.runId, claimed);
      try {
        await this.store.finishTurn({
          turnId: turn.turnId,
          status: 'completed',
          consumptionResult: `question:${sent.message.messageId}`,
          outputRefs: artifacts.map((entry) => entry.stored.artifactId),
          ...(deliveries.length > 0
            ? {
                deliveryUpdates: deliveries.map((item) => ({
                  deliveryId: item.deliveryId,
                  status: 'acked' as const,
                  reason: 'question_parked',
                  result: { turnId: turn.turnId, questionMessageId: sent.message.messageId },
                })),
              }
            : {}),
        });
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) throw err;
      }
      this.unresolvedTurns.delete(attempt.dispatchId);
      this.notify(run.runId, target === 'human' ? 'humanGate.opened' : 'submitQuestion');
      const delivery = sent.deliveries[0];
      return {
        dispatchId: attempt.dispatchId,
        assignmentId: attempt.assignmentId,
        branchId: attempt.branchId,
        questionMessageId: sent.message.messageId,
        threadId: sent.message.threadId,
        target,
        ...(delivery !== undefined ? { deliveryId: delivery.deliveryId } : {}),
        ...(gateId !== undefined ? { gateId } : {}),
        turnId: turn.turnId,
        state: mapDispatchState(parked.executionState),
        committed: true,
        replayed: sent.replayed,
      };
    } catch (err) {
      // Never park on a half-written interaction: report the failure so the caller can
      // settle the turn as a normal report instead.
      const message = err instanceof Error ? err.message : String(err);
      this.logWarn('question commit failed', { dispatchId: attempt.dispatchId, err });
      this.notify(run.runId, 'submitQuestion:failed');
      return {
        ...fallback,
        assignmentId: attempt.assignmentId,
        branchId: attempt.branchId,
        state: 'unknown',
        error: message,
      };
    }
  }

  async readPendingInteractions(
    input?: Stage2CollabPendingInteractionsInput,
  ): Promise<Stage2CollabInteractionEntry[]> {
    const run = await this.requireRunForRead();
    if (run === undefined) return [];
    const kinds = new Set<Stage2CollabInteractionKind>(
      input?.kinds ?? ['question', 'reply', 'steering', 'gate'],
    );
    const wantedKinds = new Set<string>();
    if (kinds.has('question')) wantedKinds.add('question');
    if (kinds.has('question')) wantedKinds.add('escalation');
    if (kinds.has('reply')) wantedKinds.add('reply');
    if (kinds.has('steering')) wantedKinds.add('steering');
    const limit = Math.max(1, Math.min(input?.limit ?? INTERACTION_PAGE_LIMIT, 500));
    const entries: Stage2CollabInteractionEntry[] = [];

    if (wantedKinds.size > 0) {
      const roles: Array<'leader' | 'student' | 'human'> =
        input?.role !== undefined
          ? [input.role]
          : kinds.has('gate')
            ? ['leader', 'student', 'human']
            : ['leader', 'student'];
      for (const role of roles) {
        const keys = await this.recipientKeys(run, role, input?.branchId, input?.dispatchId);
        for (const recipientKey of keys) {
          const result = await this.store
            .listDeliveries(run.runId, { recipientKey, limit })
            .catch(() => undefined);
          if (result === undefined) continue;
          for (const delivery of result.deliveries) {
            if (input?.includeClosed !== true && delivery.status === 'cancelled') continue;
            const message = await this.store
              .getMessage(run.runId, delivery.messageId)
              .catch(() => undefined);
            if (message === undefined || !wantedKinds.has(message.kind)) continue;
            if (input?.afterSeq !== undefined && message.seq <= input.afterSeq) continue;
            if (
              input?.dispatchId !== undefined &&
              message.dispatchId !== undefined &&
              message.dispatchId !== input.dispatchId
            ) {
              continue;
            }
            if (
              input?.branchId !== undefined &&
              message.branchId !== undefined &&
              message.branchId !== input.branchId
            ) {
              continue;
            }
            const projected = this.messageInteraction(message, delivery);
            entries.push({
              ...(projected as Stage2CollabInteractionEntry),
              kind: projected.kind ?? 'question',
              state: this.interactionState(delivery.status),
              artifacts: await this.artifactRefsForMessage(run, message),
            });
          }
        }
      }
    }

    if (kinds.has('gate')) {
      const gates = await this.store
        .listGates(run.runId, input?.includeClosed !== true ? { status: 'pending' } : {})
        .catch(() => []);
      for (const gate of gates) {
        const entry = await this.gateEntry(run.runId, gate);
        if (
          input?.dispatchId !== undefined &&
          entry.dispatchId !== undefined &&
          entry.dispatchId !== input.dispatchId
        ) {
          continue;
        }
        if (
          input?.branchId !== undefined &&
          entry.branchId !== undefined &&
          entry.branchId !== input.branchId
        ) {
          continue;
        }
        if (input?.role === 'leader' || input?.role === 'student') continue;
        const source =
          gate.sourceMessageId !== undefined
            ? await this.store
                .getMessage(run.runId, gate.sourceMessageId)
                .catch(() => undefined)
            : undefined;
        entries.push({
          kind: 'gate',
          state: this.gateInteractionState(gate.status),
          seq: source?.seq ?? 0,
          createdAt: gate.createdAt,
          fromRole: source?.from.role ?? STUDENT_ROLE,
          gateId: gate.gateId,
          body: source?.body ?? gate.options.join('\n'),
          threadId: source?.threadId ?? gate.gateId,
          ...(source?.messageId !== undefined ? { messageId: source.messageId } : {}),
          ...(entry.branchId !== undefined ? { branchId: entry.branchId } : {}),
          ...(entry.dispatchId !== undefined ? { dispatchId: entry.dispatchId } : {}),
          ...(entry.assignmentId !== undefined ? { assignmentId: entry.assignmentId } : {}),
          gate: entry,
          artifacts: source !== undefined ? await this.artifactRefsForMessage(run, source) : [],
          metadata: { assistanceRequestId: gate.gateId },
        });
      }
    }

    const filtered = entries.filter((entry) => {
      if (input?.includeClosed === true) return true;
      return entry.state === 'pending' || entry.state === 'claimed';
    });
    const unique = new Map<string, Stage2CollabInteractionEntry>();
    for (const entry of filtered) {
      unique.set(`${entry.kind}:${entry.messageId ?? entry.gateId ?? entry.seq}`, entry);
    }
    return [...unique.values()].sort((left, right) => {
      if (left.seq !== right.seq) return left.seq - right.seq;
      return left.createdAt < right.createdAt ? -1 : 1;
    });
  }

  /** Locate the delivery of a message for one inbox (never mutates anything). */
  private async findInteractionDelivery(
    run: CollaborationRun,
    input: { kind: 'question' | 'reply' | 'steering'; messageId?: string; deliveryId?: string },
    recipientKeys: string[],
  ): Promise<{ delivery?: CollaborationDelivery; message?: CollaborationMessage; error?: string }> {
    if (input.deliveryId !== undefined) {
      const delivery = await this.store.getDelivery(input.deliveryId);
      if (delivery === undefined) return { error: `delivery "${input.deliveryId}" not found` };
      const message = await this.store.getMessage(run.runId, delivery.messageId);
      if (message === undefined) return { error: `message of delivery not found` };
      return { delivery, message };
    }
    if (input.messageId === undefined) {
      return { error: 'claimInteraction requires deliveryId or messageId' };
    }
    const message = await this.store.getMessage(run.runId, input.messageId);
    if (message === undefined) return { error: `message "${input.messageId}" not found` };
    if (message.kind !== input.kind && !(input.kind === 'question' && message.kind === 'escalation')) {
      return { error: `message "${input.messageId}" is ${message.kind}, expected ${input.kind}` };
    }
    const deliveries = (await this.store.listDeliveries(run.runId, { messageId: message.messageId }))
      .deliveries;
    const scoped = deliveries.filter(
      (delivery) => recipientKeys.length === 0 || recipientKeys.includes(delivery.recipientKey),
    );
    const chosen =
      scoped.find((delivery) => delivery.status === 'pending') ??
      scoped.find((delivery) => delivery.status === 'claimed') ??
      scoped[0] ??
      deliveries[0];
    if (chosen === undefined) return { message, error: 'message has no delivery' };
    return { delivery: chosen, message };
  }

  async claimInteraction(input: Stage2CollabClaimInteractionInput): Promise<Stage2CollabClaimOutcome> {
    const run = await this.requireRun();
    const recipientKeys =
      input.kind === 'question'
        ? await this.recipientKeys(run, 'leader')
        : await this.recipientKeys(run, 'student');
    const found = await this.findInteractionDelivery(run, input, recipientKeys);
    if (found.delivery === undefined || found.message === undefined) {
      return {
        status: 'not_found',
        claimed: false,
        error: found.error ?? 'interaction not found',
      };
    }
    if (
      input.dispatchId !== undefined &&
      found.message.dispatchId !== undefined &&
      found.message.dispatchId !== input.dispatchId
    ) {
      return {
        status: 'rejected',
        claimed: false,
        error: `message is bound to dispatch "${found.message.dispatchId}", not "${input.dispatchId}"`,
      };
    }
    const entry = await this.toInteractionEntry(run, found.message, found.delivery);
    if (found.delivery.status === 'claimed') {
      return { status: 'already_claimed', claimed: false, interaction: entry, deliveryId: found.delivery.deliveryId };
    }
    if (found.delivery.status !== 'pending') {
      return { status: 'already_closed', claimed: false, interaction: entry, deliveryId: found.delivery.deliveryId };
    }
    try {
      const updated = await this.store.updateDeliveryStatus({
        deliveryId: found.delivery.deliveryId,
        status: 'claimed',
        expectedStatus: 'pending',
        reason: input.reason ?? 'stage2.claim',
      });
      this.notify(run.runId, 'claimInteraction');
      return {
        status: 'claimed',
        claimed: true,
        interaction: await this.toInteractionEntry(run, found.message, updated),
        deliveryId: updated.deliveryId,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof CollaborationConflictError) {
        return { status: 'already_claimed', claimed: false, error: message, deliveryId: found.delivery.deliveryId };
      }
      return { status: 'rejected', claimed: false, error: message, deliveryId: found.delivery.deliveryId };
    }
  }

  async releaseInteraction(input: Stage2CollabReleaseInteractionInput): Promise<Stage2CollabClaimOutcome> {
    const run = await this.requireRun();
    const delivery = await this.store.getDelivery(input.deliveryId);
    if (delivery === undefined) {
      return { status: 'not_found', claimed: false, error: `delivery "${input.deliveryId}" not found` };
    }
    if (delivery.status === input.status) {
      return { status: 'already_closed', claimed: false, deliveryId: delivery.deliveryId };
    }
    if (delivery.status === 'pending' && input.status !== 'cancelled') {
      // Nothing to release: an unclaimed delivery is still available to its owner.
      return { status: 'already_closed', claimed: false, deliveryId: delivery.deliveryId };
    }
    try {
      const updated = await this.store.updateDeliveryStatus({
        deliveryId: delivery.deliveryId,
        status: input.status,
        expectedStatus: delivery.status,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.result !== undefined ? { result: input.result } : {}),
      });
      const message = await this.store.getMessage(run.runId, delivery.messageId);
      this.notify(run.runId, 'releaseInteraction');
      return {
        status: 'released',
        claimed: false,
        deliveryId: updated.deliveryId,
        ...(message !== undefined ? { interaction: await this.toInteractionEntry(run, message, updated) } : {}),
      };
    } catch (err) {
      return {
        status: 'rejected',
        claimed: false,
        deliveryId: delivery.deliveryId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async toInteractionEntry(
    run: CollaborationRun,
    message: CollaborationMessage,
    delivery: CollaborationDelivery,
  ): Promise<Stage2CollabInteractionEntry> {
    const projected = this.messageInteraction(message, delivery);
    return {
      ...(projected as Stage2CollabInteractionEntry),
      kind: projected.kind ?? 'question',
      state: this.interactionState(delivery.status),
      artifacts: await this.artifactRefsForMessage(run, message),
    };
  }

  async deliverAnswerToDispatch(input: Stage2CollabAnswerInput): Promise<Stage2CollabAnswerReceipt> {
    const run = await this.requireRun();
    const question = await this.store.getMessage(run.runId, input.questionMessageId);
    if (question === undefined) {
      throw new CollaborationNotFoundError(`question message "${input.questionMessageId}" not found`);
    }
    if (question.kind !== 'question' && question.kind !== 'escalation') {
      throw new CollaborationConflictError(
        `message "${input.questionMessageId}" is ${question.kind}, expected a question`,
      );
    }
    const dispatchId = question.dispatchId ?? input.dispatchId;
    if (dispatchId === undefined) {
      throw new CollaborationConflictError(`question "${input.questionMessageId}" has no dispatch`);
    }
    if (input.dispatchId !== undefined && question.dispatchId !== undefined && input.dispatchId !== question.dispatchId) {
      throw new CollaborationConflictError(
        `question belongs to dispatch "${question.dispatchId}", not "${input.dispatchId}"`,
      );
    }
    const attempt = await this.store.getDispatchAttempt(dispatchId);
    if (attempt === undefined) {
      throw new CollaborationNotFoundError(`dispatch "${dispatchId}" not found`);
    }
    if (isTerminalDispatch(attempt)) {
      throw new CollaborationConflictError(
        `dispatch "${dispatchId}" is already ${attempt.executionState}; answer cannot be delivered`,
      );
    }
    const leaderSessionId = await this.ensureLeaderSession(run);
    const answerText = trimText(input.answer, 16000);
    const replyMessageId = this.idFor('msg', `${input.questionMessageId}|answer`);
    const answeredBy = input.answeredBy;
    const typedAnswer = {
      questionMessageId: input.questionMessageId,
      answer: answerText,
      answeredBy,
      ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
      ...(input.decision !== undefined ? { decision: trimText(input.decision, 120) } : {}),
      ...(input.selectedAction !== undefined
        ? { selectedAction: trimText(input.selectedAction, 600) }
        : {}),
      questionDigest: digest([trimText(question.body, 4000)], 24),
    };
    const artifacts: CommittedArtifact[] = [];
    for (const artifact of input.artifacts ?? []) {
      artifacts.push(
        await this.saveArtifact(run, artifact, {
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
        }),
      );
    }
    const already = await this.store.getMessage(run.runId, replyMessageId);
    let sentMessage: CollaborationMessage;
    let replyDelivery: CollaborationDelivery | undefined = already
      ? (await this.store.listDeliveries(run.runId, { messageId: already.messageId })).deliveries[0]
      : undefined;
    if (already !== undefined) {
      sentMessage = already;
    } else {
      const sent = await this.store.sendMessage({
        runId: run.runId,
        actor: this.actor,
        operation: 'stage2.answer',
        requestId: input.requestId ?? `stage2|answer|${input.questionMessageId}`,
        expectedStageRevision: run.stageRevision,
        message: {
          messageId: replyMessageId,
          from:
            answeredBy === 'human'
              ? this.humanSenderInput()
              : { role: LEADER_ROLE, sessionId: leaderSessionId, verifiedBy: 'host' },
          to: { kind: 'student', branchId: attempt.branchId, sessionId: attempt.sessionId },
          kind: 'reply',
          assignmentId: attempt.assignmentId,
          dispatchId: attempt.dispatchId,
          branchId: attempt.branchId,
          replyToId: input.questionMessageId,
          subject: `Answer to ${attempt.branchId} question`,
          body: answerText,
          typedPayload: {
            schemaId: 'question_answer',
            payload: typedAnswer,
          } as CollaborationTypedPayload,
          artifactRefs: artifacts.map((entry) => toMessageRef(entry.stored)),
          metadata: {
            questionMessageId: input.questionMessageId,
            answeredBy,
            attemptNo: attempt.attemptNo,
            ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
            ...(input.decision !== undefined ? { decision: input.decision } : {}),
            ...(input.metadata ?? {}),
          },
        },
      });
      sentMessage = sent.message;
      replyDelivery = sent.deliveries[0];
    }
    const replyMessage = sentMessage;
    // Acknowledge the question only once the answer is durable (crash between the two
    // commits replays the same reply id and closes the question again).
    let questionAcked = false;
    let questionDeliveryId: string | undefined;
    const questionDeliveries = (
      await this.store.listDeliveries(run.runId, { messageId: input.questionMessageId })
    ).deliveries;
    const inboxKeys = new Set(
      await this.recipientKeys(
        run,
        answeredBy === 'human' ? 'human' : 'leader',
        undefined,
        undefined,
      ),
    );
    if (answeredBy === 'human' && !questionIsHumanGateBound(question)) {
      // A human answering a Leader-targeted question closes it in the Leader inbox too,
      // so the strategy resumes the parked dispatch instead of re-asking the Leader.
      for (const key of await this.recipientKeys(run, 'leader')) inboxKeys.add(key);
    }
    for (const delivery of questionDeliveries) {
      if (!inboxKeys.has(delivery.recipientKey)) continue;
      questionDeliveryId ??= delivery.deliveryId;
      if (delivery.status === 'acked') {
        questionAcked = true;
        continue;
      }
      try {
        let current = delivery;
        if (current.status === 'pending') {
          current = await this.store.updateDeliveryStatus({
            deliveryId: current.deliveryId,
            status: 'claimed',
            expectedStatus: 'pending',
            reason: 'answer_authored',
          });
        }
        if (current.status === 'claimed') {
          await this.store.updateDeliveryStatus({
            deliveryId: current.deliveryId,
            status: 'acked',
            expectedStatus: 'claimed',
            reason: 'answered',
            result: { replyMessageId: replyMessage.messageId },
          });
          questionAcked = true;
        }
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) throw err;
        questionAcked = true;
      }
    }
    this.notify(run.runId, 'deliverAnswerToDispatch');
    const fresh = await this.store.getDispatchAttempt(dispatchId);
    return {
      dispatchId,
      branchId: attempt.branchId,
      questionMessageId: input.questionMessageId,
      replyMessageId: replyMessage.messageId,
      ...(replyDelivery !== undefined ? { deliveryId: replyDelivery.deliveryId } : {}),
      ...(questionDeliveryId !== undefined ? { questionDeliveryId } : {}),
      questionAcked,
      resumed: fresh !== undefined && !isParkedDispatch(fresh.executionState),
      state: mapDispatchState(fresh?.executionState ?? attempt.executionState),
      replayed: already !== undefined,
    };
  }

  private async createHumanGateInternal(
    run: CollaborationRun,
    input: Stage2CollabHumanGateInput & { sourceMessageId?: string },
  ): Promise<Stage2CollabHumanGateEntry> {
    const existing = await this.store.getGate(input.assistanceRequestId).catch(() => undefined);
    if (existing !== undefined) return this.gateEntry(run.runId, existing);
    const attempt =
      input.dispatchId !== undefined
        ? await this.store.getDispatchAttempt(input.dispatchId).catch(() => undefined)
        : undefined;
    const target =
      attempt !== undefined
        ? ({
            kind: 'student',
            branchId: attempt.branchId,
            sessionId: attempt.sessionId,
          } as const)
        : input.branchId !== undefined
          ? ({ kind: 'student', branchId: input.branchId } as const)
          : ({ kind: 'user', userId: HUMAN_USER_ID } as const);
    const gate = await this.store.createGate({
      runId: run.runId,
      gateId: input.assistanceRequestId,
      kind: 'human_assistance',
      target: { kind: 'user', userId: HUMAN_USER_ID },
      ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
      scopeKind: attempt !== undefined ? 'dispatch' : input.branchId !== undefined ? 'branch' : 'run',
      ...(attempt !== undefined
        ? { scopeId: attempt.dispatchId }
        : input.branchId !== undefined
          ? { scopeId: input.branchId }
          : {}),
      allowedResponders: ['human', 'user', 'host', LEADER_ROLE],
      options: (input.suggestedActions ?? []).map((option) => trimText(option, 600)),
    });
    void target;
    return this.gateEntry(run.runId, gate);
  }

  async createHumanGate(input: Stage2CollabHumanGateInput): Promise<Stage2CollabHumanGateEntry> {
    const run = await this.requireRun();
    const gateId = input.assistanceRequestId;
    if (typeof gateId !== 'string' || gateId.trim().length === 0) {
      throw new CollaborationConflictError('createHumanGate requires assistanceRequestId');
    }
    const gate = await this.createHumanGateInternal(run, { ...input, assistanceRequestId: gateId });
    this.notify(run.runId, 'createHumanGate');
    return gate;
  }

  async readHumanGates(input?: Stage2CollabReadGatesInput): Promise<Stage2CollabHumanGateEntry[]> {
    const run = await this.requireRunForRead();
    if (run === undefined) return [];
    const gates = await this.store
      .listGates(run.runId, input?.status !== undefined ? { status: input.status } : {})
      .catch(() => []);
    const entries: Stage2CollabHumanGateEntry[] = [];
    for (const gate of gates) {
      const entry = await this.gateEntry(run.runId, gate);
      if (input?.dispatchId !== undefined && entry.dispatchId !== input.dispatchId) continue;
      if (input?.branchId !== undefined && entry.branchId !== input.branchId) continue;
      entries.push(entry);
    }
    return entries;
  }

  async resolveHumanGate(input: Stage2CollabResolveGateInput): Promise<Stage2CollabResolveGateReceipt> {
    const run = await this.requireRun();
    const gate = await this.store.getGate(input.gateId);
    if (gate === undefined) {
      throw new CollaborationNotFoundError(`human gate "${input.gateId}" not found`);
    }
    const responder = input.responder ?? 'human';
    const source =
      gate.sourceMessageId !== undefined
        ? await this.store.getMessage(run.runId, gate.sourceMessageId).catch(() => undefined)
        : undefined;
    const dispatchId =
      source?.dispatchId ?? (gate.scopeKind === 'dispatch' ? gate.scopeId : undefined);
    const attempt = dispatchId ? await this.store.getDispatchAttempt(dispatchId).catch(() => undefined) : undefined;

    if (gate.status !== 'pending') {
      // Somebody already won the CAS: replay their decision instead of acting twice.
      const resolution = gate.resolution;
      const winnerReply = await this.findGateResolutionMessage(run.runId, gate);
      return {
        gateId: gate.gateId,
        decision: resolution?.decision ?? input.decision,
        responder: resolution?.responder ?? responder,
        version: gate.version,
        status: 'already_resolved',
        won: false,
        ...(winnerReply !== undefined ? { replyMessageId: winnerReply.messageId } : {}),
        ...(attempt !== undefined ? { dispatchId: attempt.dispatchId } : {}),
        resumed: attempt !== undefined && !isParkedDispatch(attempt.executionState),
        replayed: true,
      };
    }

    const decisionText =
      input.decision === 'override_instruction'
        ? (input.instruction ?? input.message ?? 'Human override without instruction text')
        : (input.message ?? `Human decision: ${input.decision}`);
    const resolutionPayload = {
      gateId: gate.gateId,
      decision: input.decision,
      responder,
      ...(input.instruction !== undefined ? { instruction: trimText(input.instruction, 16000) } : {}),
      ...(input.selectedAction !== undefined
        ? { selectedAction: trimText(input.selectedAction, 600) }
        : {}),
      assistanceRequestId: gate.gateId,
      respondedAt: new Date().toISOString(),
    };
    // An abort is a stop order, not an instruction for the Student to continue with: it is
    // recorded for the Leader (see below) instead of being injected into the parked session.
    const deliver =
      input.deliver !== false &&
      input.decision !== 'abort' &&
      attempt !== undefined &&
      !isTerminalDispatch(attempt);
    const replyInput =
      deliver && attempt !== undefined
        ? {
            actor: this.actor,
            operation: 'stage2.gate_reply',
            requestId: `stage2|gate_reply|${gate.gateId}`,
            from: this.humanSenderInput(),
            to: {
              kind: 'student' as const,
              branchId: attempt.branchId,
              sessionId: attempt.sessionId,
            },
            kind: 'reply' as const,
            subject: `Human ${input.decision} (${gate.gateId})`,
            body: trimText(decisionText, 16000),
            typedPayload: {
              schemaId: 'human_gate_resolution',
              payload: resolutionPayload,
            } as CollaborationTypedPayload,
            metadata: {
              gateId: gate.gateId,
              decision: input.decision,
              responder,
              assistanceRequestId: gate.gateId,
              answer: {
                questionMessageId: source?.messageId ?? gate.gateId,
                answer: trimText(decisionText, 16000),
                answeredBy: 'human' as const,
                gateId: gate.gateId,
                decision: input.decision,
                ...(input.selectedAction !== undefined ? { selectedAction: input.selectedAction } : {}),
              },
            },
          }
        : false;

    let result;
    try {
      result = await this.store.resolveGate({
        gateId: gate.gateId,
        runId: run.runId,
        expectedVersion: input.expectedVersion ?? gate.version,
        responder,
        decision: input.decision,
        ...(input.message !== undefined ? { message: trimText(input.message, 4000) } : {}),
        ...(input.instruction !== undefined
          ? { instruction: trimText(input.instruction, 16000) }
          : {}),
        reply: replyInput,
        actor: this.actor,
        operation: 'stage2.resolve_gate',
        requestId: input.requestId ?? `stage2|resolve_gate|${gate.gateId}|${input.decision}`,
      });
    } catch (err) {
      if (!(err instanceof CollaborationConflictError)) throw err;
      // Lost the CAS (or the version moved): report the winning decision, never re-apply.
      const current = await this.store.getGate(gate.gateId);
      if (current === undefined || current.status === 'pending') throw err;
      return {
        gateId: current.gateId,
        decision: current.resolution?.decision ?? input.decision,
        responder: current.resolution?.responder ?? responder,
        version: current.version,
        status: 'already_resolved',
        won: false,
        ...(attempt !== undefined ? { dispatchId: attempt.dispatchId } : {}),
        resumed: attempt !== undefined && !isParkedDispatch(attempt.executionState),
        replayed: true,
      };
    }

    const updated = result.gate;
    let replyMessageId = result.reply?.message.messageId;
    // Close the question delivery addressed to the human inbox: the gate is resolved.
    if (source !== undefined) {
      const humanKeys = new Set(await this.recipientKeys(run, 'human'));
      const deliveries = (await this.store.listDeliveries(run.runId, { messageId: source.messageId }))
        .deliveries;
      for (const delivery of deliveries) {
        if (!humanKeys.has(delivery.recipientKey)) continue;
        try {
          let current = delivery;
          if (current.status === 'pending') {
            current = await this.store.updateDeliveryStatus({
              deliveryId: current.deliveryId,
              status: 'claimed',
              expectedStatus: 'pending',
              reason: 'gate_resolved',
            });
          }
          if (current.status === 'claimed') {
            await this.store.updateDeliveryStatus({
              deliveryId: current.deliveryId,
              status: input.decision === 'abort' ? 'cancelled' : 'acked',
              expectedStatus: 'claimed',
              reason: `gate_${input.decision}`,
              result: { gateId: gate.gateId, decision: input.decision },
            });
          }
        } catch (err) {
          if (!(err instanceof CollaborationConflictError)) this.logWarn('gate delivery close failed', { err });
        }
      }
    }
    // An abort leaves the dispatch parked: the strategy settles it as a terminal state,
    // so a restart can still tell the human said "stop" before anything was finalized.
    if (input.decision === 'abort' && attempt !== undefined && !isTerminalDispatch(attempt)) {
      if (replyMessageId === undefined) {
        // No student-bound reply was generated: record the decision as a status message so
        // the abort remains durable and visible to the Leader.
        const statusMessage = await this.store
          .sendMessage({
            runId: run.runId,
            actor: this.actor,
            operation: 'stage2.gate_abort',
            requestId: `stage2|gate_abort|${gate.gateId}`,
            expectedStageRevision: run.stageRevision,
            message: {
              from: this.humanSenderInput(),
              to: { kind: 'leader', sessionId: await this.ensureLeaderSession(run) },
              kind: 'status',
              assignmentId: attempt.assignmentId,
              dispatchId: attempt.dispatchId,
              branchId: attempt.branchId,
              subject: `Human aborted ${gate.gateId}`,
              body: trimText(decisionText, 16000),
              typedPayload: {
                schemaId: 'human_gate_resolution',
                payload: resolutionPayload,
              } as CollaborationTypedPayload,
              metadata: { gateId: gate.gateId, decision: 'abort' },
            },
          })
          .catch(() => undefined);
        replyMessageId = statusMessage?.message.messageId;
      }
    }
    if (input.decision === 'override_instruction') {
      // The one-off instruction is also durable Leader context for the next round.
      await this.postSteering({
        instruction: trimText(decisionText, 16000),
        targetRole: 'leader',
        ...(attempt !== undefined
          ? { branchId: attempt.branchId, dispatchId: attempt.dispatchId }
          : {}),
        gateId: gate.gateId,
        requestId: `stage2|steering|gate|${gate.gateId}`,
      }).catch((err: unknown) => this.logWarn('gate steering post failed', { err }));
    }
    this.notify(run.runId, 'resolveHumanGate');
    const fresh = attempt !== undefined ? await this.store.getDispatchAttempt(attempt.dispatchId) : undefined;
    return {
      gateId: updated.gateId,
      decision: updated.resolution?.decision ?? input.decision,
      responder: updated.resolution?.responder ?? responder,
      version: updated.version,
      status: 'resolved',
      won: true,
      ...(replyMessageId !== undefined ? { replyMessageId } : {}),
      ...(fresh !== undefined ? { dispatchId: fresh.dispatchId } : {}),
      resumed: fresh !== undefined && !isParkedDispatch(fresh.executionState),
      replayed: result.replayed,
    };
  }

  /**
   * Terminate a parked dispatch (human abort, budget stop, revision/cancel close).
   *
   * The dispatch identity is preserved (attempt/report ids stay readable), the attempt and
   * assignment move to a terminal state, and every interaction still addressed to it is
   * closed *explicitly* — an abandoned dispatch must never leave a pending answer, steering
   * note or human gate behind that a restart would treat as work to resume.
   */
  async closeParkedDispatch(
    input: Stage2CollabCloseParkedInput,
  ): Promise<Stage2CollabCloseReceipt> {
    const run = await this.requireRun();
    const attempt = await this.store.getDispatchAttempt(input.dispatchId);
    if (attempt === undefined) {
      throw new CollaborationNotFoundError(`dispatch "${input.dispatchId}" not found`);
    }
    const outcome = input.outcome ?? 'cancelled';
    const reason = trimText(input.reason ?? 'dispatch closed by the host', 400);
    const closedDeliveryIds: string[] = [];
    const closedGateIds: string[] = [];
    let turnId: string | undefined;

    // 1) an open harness turn of this dispatch is aborted (never re-queued for delivery).
    const turns = await this.store.listTurns(run.runId).catch(() => []);
    const openTurn = turns.find(
      (entry) => entry.dispatchId === attempt.dispatchId && entry.status === 'open',
    );
    if (openTurn !== undefined) {
      const owned = openTurn.inputDeliveryIds.length > 0
        ? (
            await Promise.all(
              openTurn.inputDeliveryIds.map((deliveryId) =>
                this.store.getDelivery(deliveryId).catch(() => undefined),
              ),
            )
          ).filter((delivery): delivery is CollaborationDelivery => delivery !== undefined)
        : [];
      try {
        await this.store.finishTurn({
          turnId: openTurn.turnId,
          status: 'aborted',
          consumptionResult: `dispatch_closed:${outcome}`,
          ...(owned.length > 0
            ? {
                deliveryUpdates: owned.map((delivery) => ({
                  deliveryId: delivery.deliveryId,
                  status: 'cancelled' as const,
                  reason: `dispatch closed (${outcome}): ${reason}`,
                })),
              }
            : {}),
        });
        turnId = openTurn.turnId;
        closedDeliveryIds.push(...owned.map((delivery) => delivery.deliveryId));
      } catch (err) {
        this.logWarn('closeParkedDispatch turn abort failed', { turnId: openTurn.turnId, err });
      }
    }

    // 2) settle the attempt/assignment (idempotent when a previous incarnation did it).
    let settled = attempt;
    let replayed = isTerminalDispatch(attempt);
    if (!replayed) {
      try {
        settled = await this.store.settleDispatch({
          dispatchId: attempt.dispatchId,
          ownerEpoch: run.epoch,
          executionState: outcome,
        });
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) {
          return {
            dispatchId: attempt.dispatchId,
            assignmentId: attempt.assignmentId,
            branchId: attempt.branchId,
            state: mapDispatchState(attempt.executionState),
            closedDeliveryIds,
            closedGateIds,
            committed: false,
            replayed: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        const current = await this.store
          .getDispatchAttempt(attempt.dispatchId)
          .catch(() => undefined);
        settled = current ?? attempt;
        replayed = true;
      }
      await this.store
        .updateAssignmentStatus({
          assignmentId: attempt.assignmentId,
          status: assignmentStatusFor(mapDispatchState(settled.executionState)),
        })
        .catch(() => undefined);
    }

    // 3) sweep the interaction inboxes of this dispatch (never the dispatch claim itself).
    const sweepKinds = new Set(['reply', 'steering', 'question', 'escalation', 'status']);
    const inboxes = [
      `session:${attempt.sessionId}`,
      `dispatch:${attempt.dispatchId}`,
      `branch:${attempt.branchId}`,
    ];
    for (const recipientKey of inboxes) {
      // Both states terminate: a steering note an earlier incarnation claimed but never
      // settled (crash between claim and report) must not dangle as "work in progress"
      // once the dispatch itself is closed.
      for (const status of ['pending', 'claimed'] as const) {
        const inbox = await this.store
          .listDeliveries(run.runId, { recipientKey, status, limit: 200 })
          .catch(() => undefined);
        if (inbox === undefined) continue;
        for (const delivery of inbox.deliveries) {
          const message = await this.store
            .getMessage(run.runId, delivery.messageId)
            .catch(() => undefined);
          if (message === undefined || !sweepKinds.has(message.kind)) continue;
          // Never touch an interaction that belongs to a different dispatch of the same
          // branch (a previous round's parked question, for instance).
          if (message.dispatchId !== undefined && message.dispatchId !== attempt.dispatchId) {
            continue;
          }
          try {
            await this.store.updateDeliveryStatus({
              deliveryId: delivery.deliveryId,
              status: 'cancelled',
              expectedStatus: status,
              reason: `dispatch closed (${outcome}): ${reason}`,
              result: { dispatchId: attempt.dispatchId, outcome },
            });
            closedDeliveryIds.push(delivery.deliveryId);
          } catch (err) {
            if (!(err instanceof CollaborationConflictError)) {
              this.logWarn('closeParkedDispatch sweep failed', { deliveryId: delivery.deliveryId, err });
            }
          }
        }
      }
    }

    // 4) terminate gates that exist only to unblock this dispatch.
    const gates = await this.store.listGates(run.runId, { status: 'pending' }).catch(() => []);
    for (const gate of gates) {
      const source =
        gate.sourceMessageId !== undefined
          ? await this.store
              .getMessage(run.runId, gate.sourceMessageId)
              .catch(() => undefined)
          : undefined;
      const bound =
        gate.scopeKind === 'dispatch'
          ? gate.scopeId === attempt.dispatchId
          : source?.dispatchId === attempt.dispatchId;
      if (!bound) continue;
      try {
        await this.store.resolveGate({
          gateId: gate.gateId,
          runId: run.runId,
          expectedVersion: gate.version,
          responder: 'host',
          decision: 'cancelled',
          message: reason,
          reply: false,
          actor: this.actor,
          operation: 'stage2.close_gate',
          requestId: `stage2|gate_cancel|${gate.gateId}`,
        });
        closedGateIds.push(gate.gateId);
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) {
          this.logWarn('closeParkedDispatch gate cancel failed', { gateId: gate.gateId, err });
        }
      }
    }

    this.notify(run.runId, 'closeParkedDispatch');
    return {
      dispatchId: attempt.dispatchId,
      assignmentId: attempt.assignmentId,
      branchId: attempt.branchId,
      state: mapDispatchState(settled.executionState),
      ...(turnId !== undefined ? { turnId } : {}),
      closedDeliveryIds,
      closedGateIds,
      committed: isTerminalDispatch(settled),
      replayed,
    };
  }

  async postSteering(input: Stage2CollabSteeringInput): Promise<Stage2CollabSteeringReceipt> {
    const run = await this.requireRun();
    const targetRole = input.targetRole ?? 'leader';
    const instruction = trimText(input.instruction, 16000).trim();
    if (instruction.length === 0) {
      throw new CollaborationConflictError('postSteering requires a non-empty instruction');
    }
    const requestId =
      input.requestId ??
      (input.legacyMessageId !== undefined
        ? `stage2|steering|${input.legacyMessageId}`
        : `stage2|steering|${crypto.randomUUID()}`);
    const messageId = this.idFor('msg', requestId);
    const existing = await this.store.getMessage(run.runId, messageId);
    if (existing !== undefined) {
      // Same request id: replay the original note, but never silently swallow a caller
      // that reused the id for different content (that would lose a human instruction).
      if (existing.body !== instruction) {
        throw new CollaborationConflictError(
          `steering request "${requestId}" already exists with different content (same requestId conflict)`,
        );
      }
      const deliveries = (await this.store.listDeliveries(run.runId, { messageId })).deliveries;
      return {
        messageId,
        ...(deliveries[0] !== undefined ? { deliveryId: deliveries[0].deliveryId } : {}),
        recipientKey: deliveries[0]?.recipientKey ?? deriveCollaborationRecipientKey(existing.to),
        targetRole: existing.to.kind === 'student' ? 'student' : 'leader',
        ...(existing.branchId !== undefined ? { branchId: existing.branchId } : {}),
        ...(existing.dispatchId !== undefined ? { dispatchId: existing.dispatchId } : {}),
        state: this.interactionState(deliveries[0]?.status ?? 'pending'),
        replayed: true,
      };
    }

    type SteeringTarget =
      | { kind: 'leader'; sessionId?: string }
      | { kind: 'student'; branchId: string; sessionId?: string };
    let to: SteeringTarget;
    let branchId: string | undefined;
    let dispatchId: string | undefined;
    if (targetRole === 'student') {
      if (input.branchId === undefined) {
        throw new CollaborationConflictError(
          'postSteering to a Student requires an explicit branchId (never broadcast)',
        );
      }
      branchId = input.branchId;
      const sessionId = this.studentSessionId(branchId);
      const session = await this.store.getAgentSession(sessionId).catch(() => undefined);
      if (session === undefined) {
        throw new CollaborationNotFoundError(
          `no Student session for branch "${branchId}"; steering was not delivered`,
        );
      }
      if (input.dispatchId !== undefined) {
        const attempt = await this.store.getDispatchAttempt(input.dispatchId);
        if (attempt === undefined) {
          throw new CollaborationNotFoundError(`dispatch "${input.dispatchId}" not found`);
        }
        if (attempt.branchId !== branchId) {
          throw new CollaborationConflictError(
            `dispatch "${input.dispatchId}" belongs to branch "${attempt.branchId}", not "${branchId}"`,
          );
        }
        dispatchId = attempt.dispatchId;
      } else {
        const attempt = await this.store
          .listDispatchAttempts(run.runId, { branchId })
          .then((attempts) => attempts.filter((item) => !isTerminalDispatch(item)).at(-1))
          .catch(() => undefined);
        if (attempt !== undefined) dispatchId = attempt.dispatchId;
      }
      to = { kind: 'student', branchId, sessionId };
    } else {
      // Leader-directed steering lands on the Leader logical session. When the human was
      // talking about a specific branch/dispatch (or a gate that came from one) the note
      // stays attributed to it, so the Leader can never receive an unattributable
      // instruction and a restart can still explain why it was posted.
      to = { kind: 'leader', sessionId: await this.ensureLeaderSession(run) };
      if (input.dispatchId !== undefined) {
        const attempt = await this.store.getDispatchAttempt(input.dispatchId);
        if (attempt === undefined) {
          throw new CollaborationNotFoundError(`dispatch "${input.dispatchId}" not found`);
        }
        if (input.branchId !== undefined && attempt.branchId !== input.branchId) {
          throw new CollaborationConflictError(
            `dispatch "${input.dispatchId}" belongs to branch "${attempt.branchId}", not "${input.branchId}"`,
          );
        }
        branchId = attempt.branchId;
        dispatchId = attempt.dispatchId;
      } else if (input.branchId !== undefined) {
        branchId = input.branchId;
      }
    }

    const payload = {
      instruction,
      targetRole,
      ...(branchId !== undefined ? { branchId } : {}),
      ...(dispatchId !== undefined ? { dispatchId } : {}),
      ...(input.legacyMessageId !== undefined ? { legacyMessageId: input.legacyMessageId } : {}),
      ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
      ...(input.annotations !== undefined ? { annotations: input.annotations } : {}),
    };
    const sent = await this.store.sendMessage({
      runId: run.runId,
      actor: this.actor,
      operation: 'stage2.steering',
      requestId,
      expectedStageRevision: run.stageRevision,
      message: {
        messageId,
        from: this.humanSenderInput(),
        to,
        kind: 'steering',
        ...(dispatchId !== undefined ? { dispatchId } : {}),
        ...(branchId !== undefined ? { branchId } : {}),
        subject: 'Human steering',
        body: instruction,
        typedPayload: { schemaId: 'human_steering', payload } as CollaborationTypedPayload,
        metadata: {
          targetRole,
          ...(branchId !== undefined ? { branchId } : {}),
          ...(dispatchId !== undefined ? { dispatchId } : {}),
          ...(input.legacyMessageId !== undefined ? { legacyMessageId: input.legacyMessageId } : {}),
          ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
          ...(input.annotations !== undefined ? { annotations: input.annotations } : {}),
        },
      },
    });
    this.notify(run.runId, 'postSteering');
    const delivery = sent.deliveries[0];
    return {
      messageId: sent.message.messageId,
      ...(delivery !== undefined ? { deliveryId: delivery.deliveryId } : {}),
      recipientKey: delivery?.recipientKey ?? deriveCollaborationRecipientKey(to),
      targetRole,
      ...(branchId !== undefined ? { branchId } : {}),
      ...(dispatchId !== undefined ? { dispatchId } : {}),
      state: this.interactionState(delivery?.status ?? 'pending'),
      replayed: sent.replayed,
    };
  }

  async claimSteering(input: Stage2CollabClaimSteeringInput): Promise<Stage2CollabClaimedSteering[]> {
    const run = await this.requireRun();
    if (input.targetRole === 'student' && input.branchId === undefined && input.dispatchId === undefined) {
      throw new CollaborationConflictError(
        'claimSteering for a Student requires an explicit branchId or dispatchId',
      );
    }
    const keys = await this.recipientKeys(
      run,
      input.targetRole,
      input.branchId,
      input.dispatchId,
    );
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const claimed: Stage2CollabClaimedSteering[] = [];
    for (const recipientKey of keys) {
      const result = await this.store
        .listDeliveries(run.runId, { recipientKey, status: 'pending', limit })
        .catch(() => undefined);
      if (result === undefined) continue;
      for (const delivery of result.deliveries) {
        const message = await this.store
          .getMessage(run.runId, delivery.messageId)
          .catch(() => undefined);
        if (message === undefined || message.kind !== 'steering') continue;
        const projected = this.messageInteraction(message, delivery);
        if (
          input.branchId !== undefined &&
          message.branchId !== undefined &&
          message.branchId !== input.branchId
        ) {
          continue;
        }
        if (
          input.dispatchId !== undefined &&
          message.dispatchId !== undefined &&
          message.dispatchId !== input.dispatchId
        ) {
          continue;
        }
        try {
          const updated = await this.store.updateDeliveryStatus({
            deliveryId: delivery.deliveryId,
            status: 'claimed',
            expectedStatus: 'pending',
            reason: input.reason ?? 'stage2.steering_claim',
          });
          const instruction =
            projected.steering?.instruction ?? trimText(message.body, 16000);
          claimed.push({
            deliveryId: updated.deliveryId,
            messageId: message.messageId,
            instruction,
            ...(message.branchId !== undefined ? { branchId: message.branchId } : {}),
            ...(message.dispatchId !== undefined ? { dispatchId: message.dispatchId } : {}),
            ...(projected.steering?.gateId !== undefined
              ? { gateId: projected.steering.gateId }
              : {}),
            ...(projected.steering?.legacyMessageId !== undefined
              ? { legacyMessageId: projected.steering.legacyMessageId }
              : {}),
            seq: message.seq,
            createdAt: message.createdAt,
          });
        } catch (err) {
          if (!(err instanceof CollaborationConflictError)) {
            this.logWarn('steering claim failed', { deliveryId: delivery.deliveryId, err });
          }
        }
        if (claimed.length >= limit) break;
      }
      if (claimed.length >= limit) break;
    }
    if (claimed.length > 0) this.notify(run.runId, 'claimSteering');
    return claimed;
  }

  async releaseSteering(input: Stage2CollabReleaseSteeringInput): Promise<number> {
    const run = await this.requireRun();
    let released = 0;
    for (const deliveryId of input.deliveryIds) {
      const delivery = await this.store.getDelivery(deliveryId).catch(() => undefined);
      if (delivery === undefined || delivery.status !== 'claimed') continue;
      try {
        await this.store.updateDeliveryStatus({
          deliveryId,
          status: input.status,
          expectedStatus: 'claimed',
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        released += 1;
      } catch (err) {
        if (!(err instanceof CollaborationConflictError)) {
          this.logWarn('steering release failed', { deliveryId, err });
        }
      }
    }
    if (released > 0) this.notify(run.runId, 'releaseSteering');
    return released;
  }
}

/** Factory used by the host context factory (capability-gated). */
export function createCollaborationV2Adapter(
  options: CollaborationV2AdapterOptions,
): Stage2CollaborationV2Port {
  return new CollaborationV2Adapter(options);
}
