import { z } from 'zod';
import {
  HumanGateResolutionPayloadSchema,
  HumanSteeringPayloadSchema,
  QuestionAnswerPayloadSchema,
  RunSummarySchema,
  StudentQuestionPayloadSchema,
  StudentStructuredReportSchema,
  TaskBriefSchema,
} from './payloads.js';

/**
 * Collaboration v2 contracts (Orca-style host-managed persistent mailbox).
 *
 * These schemas describe the durable records managed by the host collaboration
 * service per Stage 2 run (`taskId` + `stageRevision`). Business payloads keep
 * reusing the existing v1 protocol schemas (`TaskBriefSchema`,
 * `StudentStructuredReportSchema`, `RunSummarySchema`, ...) through the typed
 * payload envelope so both layers remain composable.
 */

export const CollaborationRunStatusSchema = z.enum(['active', 'paused', 'closed']);
export type CollaborationRunStatus = z.infer<typeof CollaborationRunStatusSchema>;

export const CollaborationMessageKindSchema = z.enum([
  'brief',
  'dispatch',
  'report',
  'worker_done',
  'question',
  'reply',
  'escalation',
  'decision_gate',
  'verdict',
  'steering',
  'handoff',
  'status',
]);
export type CollaborationMessageKind = z.infer<typeof CollaborationMessageKindSchema>;

export const CollaborationMessageOriginSchema = z.enum(['v2', 'legacy_import']);
export type CollaborationMessageOrigin = z.infer<typeof CollaborationMessageOriginSchema>;

export const CollaborationDeliveryStatusSchema = z.enum([
  'pending',
  'claimed',
  'acked',
  'failed',
  'cancelled',
  'unknown',
]);
export type CollaborationDeliveryStatus = z.infer<typeof CollaborationDeliveryStatusSchema>;

export const CollaborationAssignmentStatusSchema = z.enum([
  'planned',
  'dispatched',
  'running',
  'waiting_reply',
  'waiting_gate',
  'completed',
  'failed',
  'cancelled',
]);
export type CollaborationAssignmentStatus = z.infer<typeof CollaborationAssignmentStatusSchema>;

export const CollaborationDispatchExecutionStateSchema = z.enum([
  'planned',
  'running',
  'waiting_reply',
  'waiting_gate',
  'worker_done',
  'validation_pending',
  'completed',
  'failed',
  'cancelled',
  'unknown',
]);
export type CollaborationDispatchExecutionState = z.infer<
  typeof CollaborationDispatchExecutionStateSchema
>;

export const CollaborationWorkerOutcomeSchema = z.enum([
  'completed',
  'failed',
  'cancelled',
  'aborted',
  'timed_out',
  'unknown',
]);
export type CollaborationWorkerOutcome = z.infer<typeof CollaborationWorkerOutcomeSchema>;

export const CollaborationDispatchLivenessSchema = z.enum([
  'unknown',
  'alive',
  'idle',
  'exited',
  'unreachable',
]);
export type CollaborationDispatchLiveness = z.infer<typeof CollaborationDispatchLivenessSchema>;

export const CollaborationSessionOwnershipSchema = z.enum(['host', 'user', 'released']);
export type CollaborationSessionOwnership = z.infer<typeof CollaborationSessionOwnershipSchema>;

export const CollaborationTurnStatusSchema = z.enum([
  'open',
  'completed',
  'failed',
  'aborted',
  'unknown',
]);
export type CollaborationTurnStatus = z.infer<typeof CollaborationTurnStatusSchema>;

export const CollaborationGateKindSchema = z.enum([
  'question',
  'decision_gate',
  'escalation',
  'human_assistance',
]);
export type CollaborationGateKind = z.infer<typeof CollaborationGateKindSchema>;

export const CollaborationGateScopeKindSchema = z.enum([
  'run',
  'assignment',
  'dispatch',
  'session',
  'branch',
]);
export type CollaborationGateScopeKind = z.infer<typeof CollaborationGateScopeKindSchema>;

export const CollaborationGateStatusSchema = z.enum([
  'pending',
  'resolved',
  'cancelled',
  'expired',
]);
export type CollaborationGateStatus = z.infer<typeof CollaborationGateStatusSchema>;

export const CollaborationArtifactKindSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Artifact kind must be a safe path segment');

export const CollaborationArtifactOriginSchema = z.enum(['v2', 'legacy_import']);
export type CollaborationArtifactOrigin = z.infer<typeof CollaborationArtifactOriginSchema>;

export const CollaborationSha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected lowercase hex SHA-256 digest');

export const CollaborationMimeSchema = z
  .string()
  .min(1)
  .max(127)
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/, 'Expected MIME type like text/markdown');

/**
 * Typed payload envelope. Business payloads reuse the existing v1 schemas;
 * the `generic` branch is bounded to a plain JSON object.
 */
export const CollaborationTypedPayloadSchema = z.discriminatedUnion('schemaId', [
  z.object({
    schemaId: z.literal('task_brief'),
    payload: TaskBriefSchema,
  }),
  z.object({
    schemaId: z.literal('student_structured_report'),
    payload: StudentStructuredReportSchema,
  }),
  z.object({
    schemaId: z.literal('run_summary'),
    payload: RunSummarySchema,
  }),
  z.object({
    schemaId: z.literal('student_question'),
    payload: StudentQuestionPayloadSchema,
  }),
  z.object({
    schemaId: z.literal('question_answer'),
    payload: QuestionAnswerPayloadSchema,
  }),
  z.object({
    schemaId: z.literal('human_steering'),
    payload: HumanSteeringPayloadSchema,
  }),
  z.object({
    schemaId: z.literal('human_gate_resolution'),
    payload: HumanGateResolutionPayloadSchema,
  }),
  z.object({
    schemaId: z.literal('generic'),
    payload: z.record(z.unknown()),
  }),
]);
export type CollaborationTypedPayload = z.infer<typeof CollaborationTypedPayloadSchema>;

/**
 * Host-verified sender identity. `verifiedBy: 'host'` marks identities assigned
 * by the host service; `'legacy_import'` marks projected v1 records.
 */
export const CollaborationSenderSchema = z
  .object({
    role: z.string().min(1),
    sessionId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
    branchId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    verifiedBy: z.enum(['host', 'legacy_import']).default('host'),
  })
  .superRefine((sender, ctx) => {
    if (sender.verifiedBy === 'legacy_import') {
      return;
    }
    if (sender.role === 'user') {
      if (!sender.userId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Host-verified user sender requires userId',
          path: ['userId'],
        });
      }
      if (sender.sessionId || sender.dispatchId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'User sender cannot carry sessionId or dispatchId',
        });
      }
      return;
    }
    if (!sender.sessionId && !sender.dispatchId && !sender.branchId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Host-verified agent sender requires sessionId, dispatchId or branchId',
      });
    }
  });
export type CollaborationSender = z.infer<typeof CollaborationSenderSchema>;
export type CollaborationSenderInput = z.input<typeof CollaborationSenderSchema>;

/**
 * Resolved routing target. First version addresses the run's Leader session,
 * a branch-scoped Student session, an exact Dispatch, the user or an explicit
 * legacy role mailbox.
 */
export const CollaborationTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('leader'),
    sessionId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('student'),
    branchId: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('dispatch'),
    dispatchId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('user'),
    userId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('role'),
    role: z.string().min(1),
  }),
]);
export type CollaborationTarget = z.infer<typeof CollaborationTargetSchema>;

/** Derive the stable recipient key used for delivery uniqueness and inbox cursors. */
export function deriveCollaborationRecipientKey(target: CollaborationTarget): string {
  switch (target.kind) {
    case 'leader':
      return target.sessionId ? `session:${target.sessionId}` : 'role:stage2_leader';
    case 'student':
      return target.sessionId ? `session:${target.sessionId}` : `branch:${target.branchId}`;
    case 'dispatch':
      return `dispatch:${target.dispatchId}`;
    case 'user':
      return `user:${target.userId}`;
    case 'role':
      return `role:${target.role}`;
  }
}

export const CollaborationRunSchema = z
  .object({
    runId: z.string().min(1),
    taskId: z.string().min(1),
    stageRevision: z.number().int().nonnegative(),
    epoch: z.number().int().nonnegative(),
    status: CollaborationRunStatusSchema,
    closedReason: z.string().min(1).optional(),
    closedAt: z.string().datetime().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((run, ctx) => {
    if (run.status === 'closed') {
      if (!run.closedReason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Closed collaboration run requires closedReason',
          path: ['closedReason'],
        });
      }
      if (!run.closedAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Closed collaboration run requires closedAt',
          path: ['closedAt'],
        });
      }
    } else if (run.closedReason || run.closedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Non-closed collaboration run cannot carry closedReason/closedAt',
      });
    }
  });
export type CollaborationRun = z.infer<typeof CollaborationRunSchema>;

export const CollaborationAssignmentSchema = z
  .object({
    assignmentId: z.string().min(1),
    runId: z.string().min(1),
    strategyStepId: z.string().min(1),
    slot: z.string().min(1),
    planIndex: z.number().int().nonnegative(),
    branchId: z.string().min(1),
    brief: TaskBriefSchema,
    status: CollaborationAssignmentStatusSchema,
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((assignment, ctx) => {
    if (assignment.brief.branchId !== assignment.branchId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Assignment branchId must match brief.branchId',
        path: ['branchId'],
      });
    }
  });
export type CollaborationAssignment = z.infer<typeof CollaborationAssignmentSchema>;

const TERMINAL_DISPATCH_STATES: readonly CollaborationDispatchExecutionState[] = [
  'completed',
  'failed',
  'cancelled',
  'unknown',
];

/** True when the dispatch execution state is terminal (settled). */
export function isTerminalDispatchState(state: CollaborationDispatchExecutionState): boolean {
  return TERMINAL_DISPATCH_STATES.includes(state);
}

export const CollaborationDispatchAttemptSchema = z
  .object({
    dispatchId: z.string().min(1),
    runId: z.string().min(1),
    assignmentId: z.string().min(1),
    attemptNo: z.number().int().positive(),
    retryOf: z.string().min(1).optional(),
    branchId: z.string().min(1),
    role: z.string().min(1),
    sessionId: z.string().min(1),
    ownerEpoch: z.number().int().nonnegative(),
    executionState: CollaborationDispatchExecutionStateSchema,
    workerOutcome: CollaborationWorkerOutcomeSchema.optional(),
    liveness: CollaborationDispatchLivenessSchema,
    worktreeRef: z.string().min(1).optional(),
    leaseOwner: z.string().min(1).optional(),
    leaseExpiresAt: z.string().datetime().optional(),
    lastHeartbeatAt: z.string().datetime().optional(),
    settledAt: z.string().datetime().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((attempt, ctx) => {
    const terminal = isTerminalDispatchState(attempt.executionState);
    if (terminal) {
      if (!attempt.workerOutcome) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Settled dispatch attempt requires workerOutcome',
          path: ['workerOutcome'],
        });
      }
      if (!attempt.settledAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Settled dispatch attempt requires settledAt',
          path: ['settledAt'],
        });
      }
    } else if (attempt.workerOutcome || attempt.settledAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Unsettled dispatch attempt cannot carry workerOutcome/settledAt',
      });
    }
  });
export type CollaborationDispatchAttempt = z.infer<typeof CollaborationDispatchAttemptSchema>;

export const CollaborationAgentSessionSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  role: z.string().min(1),
  branchId: z.string().min(1).optional(),
  provider: z.string().min(1),
  providerSessionId: z.string().min(1).nullable(),
  supportsResume: z.boolean(),
  workingDir: z.string().min(1).optional(),
  ownership: CollaborationSessionOwnershipSchema,
  ownershipEpoch: z.number().int().nonnegative(),
  activeDispatchId: z.string().min(1).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CollaborationAgentSession = z.infer<typeof CollaborationAgentSessionSchema>;

export const CollaborationSessionBindingSchema = z.object({
  bindingId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  dispatchId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  ownershipEpoch: z.number().int().nonnegative(),
  boundAt: z.string().datetime(),
  unboundAt: z.string().datetime().optional(),
});
export type CollaborationSessionBinding = z.infer<typeof CollaborationSessionBindingSchema>;

export const CollaborationArtifactRefSchema = z.object({
  artifactId: z.string().min(1),
  sha256: CollaborationSha256Schema,
  bytes: z.number().int().nonnegative(),
  mime: CollaborationMimeSchema,
  name: z.string().min(1),
  kind: CollaborationArtifactKindSchema,
});
export type CollaborationArtifactRef = z.infer<typeof CollaborationArtifactRefSchema>;

export const CollaborationMessageSchema = z
  .object({
    /** Collaboration contract version for the message envelope. */
    version: z.literal(2).default(2),
    messageId: z.string().min(1),
    seq: z.number().int().positive(),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    stageRevision: z.number().int().nonnegative(),
    origin: CollaborationMessageOriginSchema.default('v2'),
    historyOnly: z.boolean().default(false),
    from: CollaborationSenderSchema,
    to: CollaborationTargetSchema,
    kind: CollaborationMessageKindSchema,
    threadId: z.string().min(1),
    replyToId: z.string().min(1).optional(),
    assignmentId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
    branchId: z.string().min(1).optional(),
    subject: z.string().min(1),
    body: z.string(),
    typedPayload: CollaborationTypedPayloadSchema.optional(),
    artifactRefs: z.array(CollaborationArtifactRefSchema).default([]),
    metadata: z.record(z.unknown()).optional(),
    /** Original v1 `seq` preserved for legacy-imported records. */
    legacySeq: z.number().int().nonnegative().optional(),
    createdAt: z.string().datetime(),
  })
  .superRefine((message, ctx) => {
    // Legacy-imported v1 records never carried assignment/dispatch identifiers;
    // they are history-only projections and are exempt from v2 binding rules.
    if (message.origin === 'legacy_import') {
      if (!message.historyOnly) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Legacy-imported message must be marked historyOnly',
          path: ['historyOnly'],
        });
      }
      if (message.legacySeq === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Legacy-imported message must preserve legacySeq',
          path: ['legacySeq'],
        });
      }
      return;
    }
    const dispatchBound = ['brief', 'dispatch', 'report', 'worker_done'] as const;
    if ((dispatchBound as readonly string[]).includes(message.kind)) {
      for (const field of ['assignmentId', 'dispatchId', 'branchId'] as const) {
        if (!message[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${message.kind} message requires ${field}`,
            path: [field],
          });
        }
      }
    }
    const bindingKinds = ['question', 'steering', 'verdict'] as const;
    // 阶段3: run-scoped human steering is addressed to the Leader logical session and has no
    // branch/dispatch to bind to; Student-directed steering still must name a branch or
    // dispatch (the adapter refuses to broadcast it), so it can never float without a target.
    const leaderScopedSteering = message.kind === 'steering' && message.to.kind === 'leader';
    if (
      (bindingKinds as readonly string[]).includes(message.kind) &&
      !leaderScopedSteering &&
      !message.assignmentId &&
      !message.dispatchId &&
      !message.branchId
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${message.kind} message requires assignmentId, dispatchId or branchId`,
      });
    }
    if (message.kind === 'reply' && !message.replyToId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'reply message requires replyToId',
        path: ['replyToId'],
      });
    }
  });
export type CollaborationMessage = z.infer<typeof CollaborationMessageSchema>;

const TERMINAL_DELIVERY_STATUSES: readonly CollaborationDeliveryStatus[] = [
  'acked',
  'failed',
  'cancelled',
];

/** True when a delivery reached a terminal state and will not be consumed again. */
export function isTerminalDeliveryStatus(status: CollaborationDeliveryStatus): boolean {
  return TERMINAL_DELIVERY_STATUSES.includes(status);
}

export const CollaborationDeliverySchema = z
  .object({
    deliveryId: z.string().min(1),
    runId: z.string().min(1),
    messageId: z.string().min(1),
    seq: z.number().int().positive(),
    recipientKey: z.string().min(1),
    recipient: CollaborationTargetSchema,
    status: CollaborationDeliveryStatusSchema,
    turnId: z.string().min(1).optional(),
    claimedAt: z.string().datetime().optional(),
    ackedAt: z.string().datetime().optional(),
    failedAt: z.string().datetime().optional(),
    cancelledAt: z.string().datetime().optional(),
    result: z.unknown().optional(),
    reason: z.string().min(1).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((delivery, ctx) => {
    if (delivery.status === 'claimed' && !delivery.claimedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Claimed delivery requires claimedAt',
        path: ['claimedAt'],
      });
    }
    if (delivery.status === 'acked' && !delivery.ackedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Acked delivery requires ackedAt',
        path: ['ackedAt'],
      });
    }
    if (delivery.status === 'failed') {
      if (!delivery.failedAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Failed delivery requires failedAt',
          path: ['failedAt'],
        });
      }
      if (!delivery.reason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Failed delivery requires reason',
          path: ['reason'],
        });
      }
    }
    if (delivery.status === 'cancelled') {
      if (!delivery.cancelledAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Cancelled delivery requires cancelledAt',
          path: ['cancelledAt'],
        });
      }
      if (!delivery.reason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Cancelled delivery requires reason',
          path: ['reason'],
        });
      }
    }
    if (delivery.status === 'pending' && (delivery.claimedAt || delivery.ackedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Pending delivery cannot carry claimedAt/ackedAt',
      });
    }
  });
export type CollaborationDelivery = z.infer<typeof CollaborationDeliverySchema>;

export const CollaborationCommandReceiptSchema = z.object({
  receiptId: z.string().min(1),
  runId: z.string().min(1),
  actor: z.string().min(1),
  operation: z.string().min(1),
  requestId: z.string().min(1),
  requestHash: CollaborationSha256Schema,
  result: z.unknown(),
  relatedMessageId: z.string().min(1).optional(),
  relatedDeliveryIds: z.array(z.string().min(1)).default([]),
  relatedArtifactIds: z.array(z.string().min(1)).default([]),
  relatedGateId: z.string().min(1).optional(),
  relatedDispatchId: z.string().min(1).optional(),
  createdAt: z.string().datetime(),
});
export type CollaborationCommandReceipt = z.infer<typeof CollaborationCommandReceiptSchema>;

export const CollaborationTurnSchema = z
  .object({
    turnId: z.string().min(1),
    runId: z.string().min(1),
    sessionId: z.string().min(1),
    dispatchId: z.string().min(1).optional(),
    inputDeliveryIds: z.array(z.string().min(1)),
    inputSummary: z.string(),
    providerTurnId: z.string().min(1).nullable(),
    status: CollaborationTurnStatusSchema,
    outputRefs: z.array(z.string().min(1)).default([]),
    consumptionResult: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    finishedAt: z.string().datetime().optional(),
  })
  .superRefine((turn, ctx) => {
    if (turn.status !== 'open' && !turn.finishedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Closed turn requires finishedAt',
        path: ['finishedAt'],
      });
    }
  });
export type CollaborationTurn = z.infer<typeof CollaborationTurnSchema>;

export const CollaborationGateResolutionSchema = z.object({
  decision: z.string().min(1),
  responder: z.string().min(1),
  message: z.string().optional(),
  instruction: z.string().optional(),
  resolvedAt: z.string().datetime(),
});
export type CollaborationGateResolution = z.infer<typeof CollaborationGateResolutionSchema>;

export const CollaborationGateSchema = z
  .object({
    gateId: z.string().min(1),
    runId: z.string().min(1),
    taskId: z.string().min(1),
    stageRevision: z.number().int().nonnegative(),
    kind: CollaborationGateKindSchema,
    target: CollaborationTargetSchema,
    sourceMessageId: z.string().min(1).optional(),
    scopeKind: CollaborationGateScopeKindSchema,
    scopeId: z.string().min(1).optional(),
    allowedResponders: z.array(z.string().min(1)).default([]),
    status: CollaborationGateStatusSchema,
    statusReason: z.string().min(1).optional(),
    options: z.array(z.string().min(1)).default([]),
    resolution: CollaborationGateResolutionSchema.optional(),
    version: z.number().int().positive(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    resolvedAt: z.string().datetime().optional(),
  })
  .superRefine((gate, ctx) => {
    if (gate.status === 'resolved') {
      if (!gate.resolution) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Resolved gate requires resolution',
          path: ['resolution'],
        });
      }
      if (!gate.resolvedAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Resolved gate requires resolvedAt',
          path: ['resolvedAt'],
        });
      }
    } else if (gate.resolution) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Unresolved gate cannot carry resolution',
        path: ['resolution'],
      });
    }
    if (gate.status === 'cancelled' && !gate.statusReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cancelled gate requires statusReason',
        path: ['statusReason'],
      });
    }
  });
export type CollaborationGate = z.infer<typeof CollaborationGateSchema>;

export const CollaborationArtifactSchema = z.object({
  artifactId: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  stageRevision: z.number().int().nonnegative(),
  assignmentId: z.string().min(1).optional(),
  dispatchId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  candidateRef: z.string().min(1).optional(),
  kind: CollaborationArtifactKindSchema,
  name: z.string().min(1).max(255),
  mime: CollaborationMimeSchema,
  bytes: z.number().int().nonnegative(),
  sha256: CollaborationSha256Schema,
  relativePath: z.string().min(1),
  origin: CollaborationArtifactOriginSchema,
  legacyPath: z.string().min(1).optional(),
  createdAt: z.string().datetime(),
});
export type CollaborationArtifact = z.infer<typeof CollaborationArtifactSchema>;

export const CollaborationEventTypeSchema = z.enum([
  'run.created',
  'run.paused',
  'run.resumed',
  'run.closed',
  'assignment.recorded',
  'assignment.updated',
  'dispatch.created',
  'dispatch.updated',
  'dispatch.heartbeat',
  'dispatch.settled',
  'dispatch.waiting',
  'dispatch.resumed',
  'session.ensured',
  'session.bound',
  'session.ownership_changed',
  'message.appended',
  'message.legacy_imported',
  'delivery.updated',
  'gate.created',
  'gate.resolved',
  'gate.cancelled',
  'turn.started',
  'turn.finished',
  'artifact.saved',
  'receipt.recorded',
]);
export type CollaborationEventType = z.infer<typeof CollaborationEventTypeSchema>;

export const CollaborationEventSchema = z.object({
  streamSeq: z.number().int().positive(),
  runId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  type: CollaborationEventTypeSchema,
  payload: z.unknown(),
  createdAt: z.string().datetime(),
});
export type CollaborationEvent = z.infer<typeof CollaborationEventSchema>;

// ---------------------------------------------------------------------------
// Send / read / import request-response schemas (daemon RPC & Desktop Inbox)
// ---------------------------------------------------------------------------

export const CollaborationSendRequestSchema = z.object({
  runId: z.string().min(1),
  actor: z.string().min(1),
  requestId: z.string().min(1),
  operation: z.string().min(1).default('send'),
  expectedStageRevision: z.number().int().nonnegative().optional(),
  message: z.object({
    messageId: z.string().min(1).optional(),
    from: CollaborationSenderSchema,
    to: CollaborationTargetSchema,
    kind: CollaborationMessageKindSchema,
    threadId: z.string().min(1).optional(),
    replyToId: z.string().min(1).optional(),
    assignmentId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
    branchId: z.string().min(1).optional(),
    subject: z.string().min(1),
    body: z.string(),
    typedPayload: CollaborationTypedPayloadSchema.optional(),
    artifactRefs: z.array(CollaborationArtifactRefSchema).optional(),
    metadata: z.record(z.unknown()).optional(),
    createdAt: z.string().datetime().optional(),
  }),
});
export type CollaborationSendRequest = z.infer<typeof CollaborationSendRequestSchema>;

export const CollaborationSendResponseSchema = z.object({
  message: CollaborationMessageSchema,
  deliveries: z.array(CollaborationDeliverySchema),
  receipt: CollaborationCommandReceiptSchema,
  replayed: z.boolean(),
});
export type CollaborationSendResponse = z.infer<typeof CollaborationSendResponseSchema>;

export const CollaborationReadViewSchema = z.enum(['messages', 'deliveries', 'inbox', 'events']);
export type CollaborationReadView = z.infer<typeof CollaborationReadViewSchema>;

export const CollaborationReadRequestSchema = z.object({
  runId: z.string().min(1),
  view: CollaborationReadViewSchema.default('messages'),
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(500).optional(),
  kind: CollaborationMessageKindSchema.optional(),
  threadId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  dispatchId: z.string().min(1).optional(),
  assignmentId: z.string().min(1).optional(),
  origin: CollaborationMessageOriginSchema.optional(),
  includeLegacy: z.boolean().optional(),
  recipientKey: z.string().min(1).optional(),
  status: CollaborationDeliveryStatusSchema.optional(),
});
export type CollaborationReadRequest = z.infer<typeof CollaborationReadRequestSchema>;
export type CollaborationReadRequestInput = z.input<typeof CollaborationReadRequestSchema>;

export const CollaborationReadResponseSchema = z.object({
  runId: z.string().min(1),
  messages: z.array(CollaborationMessageSchema).default([]),
  deliveries: z.array(CollaborationDeliverySchema).default([]),
  events: z.array(CollaborationEventSchema).default([]),
  nextSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type CollaborationReadResponse = z.infer<typeof CollaborationReadResponseSchema>;

export const CollaborationLegacyImportRequestSchema = z.object({
  runId: z.string().min(1),
  legacyFilePath: z.string().min(1).optional(),
});
export type CollaborationLegacyImportRequest = z.infer<
  typeof CollaborationLegacyImportRequestSchema
>;

export const CollaborationLegacyImportResponseSchema = z.object({
  runId: z.string().min(1),
  total: z.number().int().nonnegative(),
  imported: z.number().int().nonnegative(),
  alreadyPresent: z.number().int().nonnegative(),
  skippedOtherRevision: z.number().int().nonnegative(),
  skippedInvalid: z.number().int().nonnegative(),
});
export type CollaborationLegacyImportResponse = z.infer<
  typeof CollaborationLegacyImportResponseSchema
>;

export const CollaborationReceiptQuerySchema = z.object({
  runId: z.string().min(1),
  actor: z.string().min(1),
  operation: z.string().min(1),
  requestId: z.string().min(1),
});
export type CollaborationReceiptQuery = z.infer<typeof CollaborationReceiptQuerySchema>;

export const CollaborationArtifactReadRequestSchema = z.object({
  runId: z.string().min(1),
  artifactId: z.string().min(1),
  assignmentId: z.string().min(1).optional(),
  dispatchId: z.string().min(1).optional(),
});
export type CollaborationArtifactReadRequest = z.infer<
  typeof CollaborationArtifactReadRequestSchema
>;
