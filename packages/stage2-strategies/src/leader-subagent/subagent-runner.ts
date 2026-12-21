import {
  RunSummarySchema,
  StudentReportSummarySchema,
  StudentStructuredReportSchema,
  studentReportRequestsInput,
  type CandidateMetrics,
  type FailureClass,
  type FidelityRung,
  type FidelityRungStats,
  type RagSnippet,
  type RejectionDiagnostic,
  type RunSummary,
  type RunSummaryAntiPattern,
  type StudentReportSummary,
  type StudentStructuredReport,
  type TaskBrief,
  type TriageAction,
} from '@multiops/contracts';
import {
  isInjectableHttpMcpUrl,
  type AgentSessionHandle,
  type BuildResult,
  type BranchWorkspaceHandle,
  type CandidateSnapshot,
  type HumanSteeringMessage,
  type ScopedMcpEndpoint,
  type Stage2CollabClaimedMessage,
  type Stage2CollabClaimedSteering,
  type Stage2CollabDispatchState,
  type Stage2CollabPlannedSlot,
  type Stage2CollabQuestionReceipt,
  type Stage2CollabTurn,
  type Stage2CollabV2ArtifactInput,
  type Stage2CollabWorkerDoneReceipt,
  type Stage2CollabWorkerOutcome,
  type Stage2HostContext,
} from '@multiops/stage2-spi';
import { detectConstantOutputError, extractPackageProgress } from '../forge-ascend/dag.js';
import {
  PackageProgressSchema,
  type DeadEndDirection,
  type PackageProgress,
} from '../forge-ascend/types.js';
import {
  buildCandidateMetrics,
  runHarnessTurn,
  summarizeBuildFailure,
  summarizeVerifyFailure,
  type StoredCandidateRecord,
} from '../shared/host-helpers.js';
import { createEmptyRungStats, runMultiFidelityEvaluation } from '../shared/multi-fidelity.js';
import {
  buildFailureAntiPattern,
  classifyFailure,
  decideTriageAction,
  formatTriageFeedback,
  isToolFailure,
} from '../shared/triage.js';
import type { LeaderSubagentConfig } from './config.js';
import type { RoundHistoryEntry } from './leader-policy.js';
import {
  buildSubagentStaticBrief,
  buildSubagentTurnPrompt,
  historyToAscendTrace,
} from './prompts.js';
import { recordKernelAntiPattern } from './rag-context-builder.js';

export interface RunSubagentBriefOptions {
  round: number;
  branchWorkspace: BranchWorkspaceHandle;
  bestCandidateOnBranch?: StoredCandidateRecord;
  firstLatencyOnBranchUs?: number;
  pendingSteering: readonly HumanSteeringMessage[];
  reworkDiagnostic?: Readonly<RejectionDiagnostic>;
  lastFeedback?: string;
  triageFeedback?: string;
  resumeSessionId?: string;
  consecutiveDebugRetries?: number;
  canOuterRefactor?: boolean;
  deadEndDirections?: readonly DeadEndDirection[];
  antiPatterns?: readonly RagSnippet[];
  crossoverHints?: readonly string[];
  workspaceFiles?: readonly string[];
  rungStats?: FidelityRungStats;
  recentHistory?: readonly RoundHistoryEntry[];
  onSessionStarted?: (session: AgentSessionHandle) => void;
  onSessionEnded?: () => void;
  isAborted?: () => boolean;
  /**
   * Durable dispatch the harness call answers to (v2 mailbox only). When present the
   * runner opens a turn on it, and the Student report is committed through the host
   * mailbox instead of the legacy JSONL artifacts.
   */
  dispatch?: Stage2CollabPlannedSlot;
  /** Policy step the dispatch belongs to (telemetry/rendering only). */
  stepId?: string;
  /**
   * 1-based report ordinal on the durable dispatch. A turn that resumed after its
   * question was answered reports again on the *same* dispatch, so ids must be scoped.
   */
  continuation?: number;
  /**
   * Interactions this turn claimed out of the durable mailbox (Leader/human answers to a
   * previous question, persistent human steering). Rendered into the Student prompt; the
   * mailbox acknowledges them only when the turn reports back.
   */
  inbound?: readonly Stage2CollabClaimedMessage[];
  /**
   * Persistent steering this caller already claimed for exactly this branch/dispatch.
   * Rendered into the prompt and settled (`acked` / `unknown`) by this runner, because only
   * it can tell whether the harness ever consumed the injection.
   */
  claimedSteering?: readonly Stage2CollabClaimedSteering[];
}

/**
 * A Student turn that parked its dispatch on a question instead of finishing it
 * (阶段3 resumable interactions).
 */
export interface SubagentQuestionPark {
  questionMessageId: string;
  dispatchId: string;
  assignmentId: string;
  branchId: string;
  target: 'leader' | 'human';
  question: string;
  suggestedNextStep?: string;
  gateId?: string;
  deliveryId?: string;
  turnId: string;
  /** `waiting_reply` (Leader answers) or `waiting_gate` (human answers). */
  state: Stage2CollabDispatchState;
  continuation: number;
  providerSessionId?: string;
}

export interface RunSubagentBriefResult {
  summary: RunSummary;
  promotedSnapshot?: CandidateSnapshot;
  metrics?: CandidateMetrics;
  /** Raw profile latency/eligibility for wave-ordered baseline fixing. */
  profileLatencyUs?: number;
  profileValid?: boolean;
  interrupted: boolean;
  providerSessionId?: string;
  resumeRejected?: boolean;
  failureClass?: FailureClass;
  triageAction?: TriageAction;
  triageFeedback?: string;
  achievedRung?: FidelityRung;
  deadEndRecorded?: DeadEndDirection;
  studentReport?: StudentReportSummary;
  /** Durable dispatch id the report was committed under (v2 mailbox only). */
  collabDispatchId?: string;
  collabAttemptNo?: number;
  /**
   * Set when the durable report could not be committed: the dispatch outcome is
   * unprovable, so the caller must surface a degrade decision instead of a success.
   */
  collabDegrade?: { error: string; state: string };
  /**
   * Set when the Student parked the dispatch on a question: no host evaluation, commit,
   * rollback, anti-pattern or dead-end ran, and the dispatch is waiting for an answer.
   */
  questionPark?: SubagentQuestionPark;
  fatalFailure?: {
    errorCode: string;
    retryable: boolean;
    message: string;
  };
}

function extractConciseChangeSummary(
  structuredOutput: unknown,
  outputText: string,
  fallbackObjective: string,
): string {
  if (structuredOutput && typeof structuredOutput === 'object') {
    const rec = structuredOutput as Record<string, unknown>;
    if (typeof rec.changeSummary === 'string' && rec.changeSummary.trim().length > 0) {
      return rec.changeSummary.trim().slice(0, 280);
    }
    if (typeof rec.summary === 'string' && rec.summary.trim().length > 0) {
      return rec.summary.trim().slice(0, 280);
    }
  }
  const trimmed = outputText.trim();
  if (trimmed.length > 0) {
    return trimmed.slice(0, 280);
  }
  return fallbackObjective.slice(0, 280);
}

function resolvePackageProgress(
  structuredOutput: unknown,
  outputText: string,
): PackageProgress | undefined {
  if (structuredOutput && typeof structuredOutput === 'object') {
    const parsed = PackageProgressSchema.safeParse(
      (structuredOutput as Record<string, unknown>).packageProgress,
    );
    if (parsed.success && parsed.data.k <= parsed.data.n) {
      return parsed.data;
    }
  }
  return extractPackageProgress(outputText);
}

const STUDENT_REPORT_FIELDS = [
  'status',
  'changeSummary',
  'leaderReport',
  'filesChanged',
  'designDecisions',
  'verificationNotes',
  'openIssues',
  'nextStep',
] as const;

function looksLikeStudentReport(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return STUDENT_REPORT_FIELDS.some((key) => rec[key] !== undefined);
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractLastJsonObject(text: string): Record<string, unknown> | undefined {
  let searchEnd = text.length;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const start = text.lastIndexOf('{', searchEnd - 1);
    if (start < 0) {
      return undefined;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParseJsonObject(text.slice(start, i + 1));
          if (parsed) {
            return parsed;
          }
          break;
        }
      }
    }
    searchEnd = start;
  }
  return undefined;
}

function parseStudentStructuredReport(
  structuredOutput: unknown,
  outputText: string,
): StudentStructuredReport | undefined {
  const candidates: unknown[] = [];
  if (looksLikeStudentReport(structuredOutput)) {
    candidates.push(structuredOutput);
  }
  const direct = tryParseJsonObject(outputText);
  if (direct) {
    candidates.push(direct);
  }
  const fenceMatches = [...outputText.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const parsed = tryParseJsonObject(fenceMatches[i]?.[1] ?? '');
    if (parsed) {
      candidates.push(parsed);
    }
  }
  if (candidates.length === 0 || !direct) {
    const lastObject = extractLastJsonObject(outputText);
    if (lastObject) {
      candidates.push(lastObject);
    }
  }
  for (const candidate of candidates) {
    if (!looksLikeStudentReport(candidate)) {
      continue;
    }
    const parsed = StudentStructuredReportSchema.safeParse(candidate);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function captureStudentReport(params: {
  ctx: Stage2HostContext;
  brief: TaskBrief;
  dispatchId: string;
  round: number;
  /** True when the durable mailbox owns the report (skip legacy JSONL writes). */
  viaV2: boolean;
  execResult: {
    status: string;
    errorCode?: string;
    errorMessage?: string;
    structuredOutput?: unknown;
    outputText: string;
  };
}): Promise<{
  report?: StudentStructuredReport;
  summary: StudentReportSummary;
  artifact: Stage2CollabV2ArtifactInput;
}> {
  const { ctx, brief, dispatchId, round, execResult, viaV2 } = params;
  const structured = parseStudentStructuredReport(execResult.structuredOutput, execResult.outputText);
  const parseStatus: StudentReportSummary['parseStatus'] = structured ? 'structured' : 'text_fallback';
  const rawOutput = execResult.outputText ?? '';
  const changeSummary = (
    normalizeOptionalString(structured?.changeSummary) ??
    normalizeOptionalString(structured?.leaderReport) ??
    trimText(rawOutput, 280) ??
    `Student turn finished with status ${execResult.status}.`
  ).slice(0, 1000);
  const leaderReport = (
    normalizeOptionalString(structured?.leaderReport) ??
    normalizeOptionalString(structured?.changeSummary) ??
    trimText(rawOutput, 1200) ??
    (execResult.status === 'failed' || execResult.status === 'timeout'
      ? `Student harness ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'no output returned'}`
      : `Student turn finished with status ${execResult.status}; no structured report was returned.`)
  ).slice(0, 1600);
  const status =
    normalizeOptionalString(structured?.status) ??
    (execResult.status === 'completed' ? undefined : execResult.status);
  const filesChanged = normalizeStringArray(structured?.filesChanged);
  const openIssues = normalizeStringArray(structured?.openIssues);
  const nextStep = normalizeOptionalString(structured?.nextStep);

  const artifactPayload = {
    schemaVersion: '1.0',
    taskId: ctx.taskId,
    stageRevision: ctx.stageRevision,
    briefId: brief.briefId,
    dispatchId,
    round,
    branchId: brief.branchId,
    workerRole: 'stage2_subagent',
    parseStatus,
    harnessStatus: execResult.status,
    report: structured ?? null,
    rawOutput,
    capturedAt: new Date().toISOString(),
  };

  const reportArtifact: Stage2CollabV2ArtifactInput = {
    kind: 'student_report',
    name: `student-report-r${round}-${brief.branchId}`,
    content: JSON.stringify(artifactPayload, null, 2),
    mimeType: 'application/json',
  };

  let artifact: { artifactId?: string; path?: string } = {};
  if (!viaV2 && ctx.collaboration) {
    try {
      const saved = await ctx.collaboration.saveArtifact({
        kind: 'student_report',
        name: `student-report-r${round}-${brief.branchId}`,
        content: JSON.stringify(artifactPayload, null, 2),
        extension: '.json',
        metadata: {
          briefId: brief.briefId,
          dispatchId,
          round,
          branchId: brief.branchId,
          parseStatus,
          harnessStatus: execResult.status,
        },
      });
      artifact = { artifactId: saved.artifactId, path: saved.path };
    } catch {
      artifact = {};
    }
  }

  let messageId: string | undefined;
  if (!viaV2 && ctx.collaboration) {
    try {
      const message = await ctx.collaboration.postMessage({
        fromRole: 'stage2_subagent',
        toRole: 'stage2_leader',
        kind: 'report',
        branchId: brief.branchId,
        subject: `Student report — round ${round} (${status ?? 'reported'})`,
        body: [
          leaderReport,
          '',
          `- Artifact: ${artifact.path ?? 'unavailable'}`,
          `- Files Changed: ${filesChanged.length > 0 ? filesChanged.join(', ') : 'none reported'}`,
          `- Open Issues: ${openIssues.length > 0 ? openIssues.join('; ') : 'none'}`,
          ...(nextStep ? [`- Next Step: ${nextStep}`] : []),
        ].join('\n'),
        metadata: {
          channel: 'stage2_direct',
          briefId: brief.briefId,
          dispatchId,
          round,
          parseStatus,
          harnessStatus: execResult.status,
          ...(artifact.artifactId ? { artifactId: artifact.artifactId } : {}),
          ...(artifact.path ? { artifactPath: artifact.path } : {}),
          ...(status ? { status } : {}),
          filesChanged,
          openIssues,
          ...(nextStep ? { nextStep } : {}),
        },
      });
      messageId = message.messageId;
    } catch {
      messageId = undefined;
    }
  }

  const summary = StudentReportSummarySchema.parse({
    parseStatus,
    ...(artifact.artifactId ? { artifactId: artifact.artifactId } : {}),
    ...(artifact.path ? { artifactPath: artifact.path } : {}),
    ...(messageId ? { messageId } : {}),
    ...(status ? { status } : {}),
    leaderReport,
    changeSummary,
    filesChanged,
    openIssues,
    ...(nextStep ? { nextStep } : {}),
  });

  return structured
    ? { report: structured, summary, artifact: reportArtifact }
    : { summary, artifact: reportArtifact };
}

function trimText(text: string, maxLen: number): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed.slice(0, maxLen);
}

/**
 * Hybrid-mode Subagent execution runner:
 * 1. Issues a branch-scoped MCP relay (revoked deterministically in `finally`).
 * 2. Executes the `stage2_subagent` harness inside the isolated branch worktree
 *    (supporting DRDebug `resumeSessionId` + `triageFeedback`, dead-ends, anti-patterns, and crossover hints).
 * 3. Runs KernelBrain multi-fidelity evaluation (`rung0_compile` -> `rung1_smoke` -> `rung2_full_verify` -> `rung3_profile`)
 *    when `enableMultiFidelity !== false`, or single-fidelity when `false`.
 * 4. Runs DRDebug failure classification & triage (`debug_resume` preserves worktree edits; exhausted retries
 *    rollback, record dead-end, and persist anti-patterns for all failure classes including `compile_error`).
 */
function toolErrorSummary(params: {
  brief: TaskBrief;
  dispatchId: string;
  phase: 'build' | 'verify' | 'profile';
  reason: string;
  achievedRung?: FidelityRung;
  evalsConsumed: number;
  rawLogRef: string;
}): RunSummary {
  return RunSummarySchema.parse({
    briefId: params.brief.briefId,
    dispatchId: params.dispatchId,
    branchId: params.brief.branchId,
    outcome: 'tool_error',
    changeSummary: `Host tool failure during ${params.phase}: ${params.reason}. Current candidate edits are preserved and host evaluation is pending.`,
    toolFailure: { phase: params.phase, reason: params.reason },
    ...(params.achievedRung !== undefined ? { achievedRung: params.achievedRung } : {}),
    evalsConsumed: params.evalsConsumed,
    rawLogRef: params.rawLogRef,
  });
}

/** What one Student turn produced, so the caller can commit it to the mailbox. */
interface StudentTurnCapture {
  summary?: StudentReportSummary;
  structured?: StudentStructuredReport;
  artifact?: Stage2CollabV2ArtifactInput;
  rawOutput?: string;
  harnessStatus?: string;
}

/**
 * Hook the durable-mapper uses to intercept a Student turn between the harness report and
 * the authoritative host evaluation: returning a result means the dispatch was parked on a
 * question and no evaluation, promotion, rollback or dead-end may happen.
 */
interface StudentTurnHooks {
  maybePark: (context: {
    dispatchId: string;
    evalsConsumed: number;
    providerSessionId?: string;
  }) => Promise<RunSubagentBriefResult | undefined>;
}

export async function runSubagentBrief(
  ctx: Stage2HostContext,
  brief: TaskBrief,
  config: LeaderSubagentConfig,
  options: RunSubagentBriefOptions,
): Promise<RunSubagentBriefResult> {
  const capture: StudentTurnCapture = {};
  const port = ctx.collaborationV2;
  const slot = options.dispatch;
  if (port === undefined || slot === undefined || slot.dispatchId.length === 0) {
    const result = await runSubagentBriefInternal(ctx, brief, config, options, capture);
    return capture.summary ? { ...result, studentReport: capture.summary } : result;
  }
  if (slot.settled) {
    // Defensive: a recovered dispatch is already settled in the durable mailbox.
    // Re-running the harness would duplicate worker work, so refuse instead.
    throw new Error(
      `collaboration v2 dispatch ${slot.dispatchId} is already ${slot.state}; harness not started`,
    );
  }

  const claimedSteering = options.claimedSteering ?? [];
  const releaseSteering = async (
    status: 'acked' | 'pending' | 'unknown' | 'failed',
    reason: string,
  ): Promise<void> => {
    if (claimedSteering.length === 0 || port.releaseSteering === undefined) return;
    await port
      .releaseSteering({
        deliveryIds: claimedSteering.map((entry) => entry.deliveryId),
        status,
        reason,
      })
      .catch(() => undefined);
  };

  let turn: Stage2CollabTurn;
  try {
    turn = await port.beginTurn({
      slot,
      ...(options.resumeSessionId !== undefined
        ? { providerSessionId: options.resumeSessionId }
        : {}),
      description: `stage2 student round ${options.round} on ${brief.branchId}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Nothing was injected: the claims go straight back to their mailboxes.
    await releaseSteering('pending', 'dispatch claim failed; steering was never injected');
    return {
      summary: RunSummarySchema.parse({
        briefId: brief.briefId,
        dispatchId: slot.dispatchId,
        branchId: brief.branchId,
        outcome: 'tool_error',
        changeSummary: `Durable dispatch could not be claimed: ${message}`.slice(0, 1000),
        toolFailure: { phase: 'build', reason: `dispatch claim failed: ${message}`.slice(0, 400) },
        evalsConsumed: 0,
        rawLogRef: `stage2/dispatches/${slot.dispatchId}.log`,
      }),
      interrupted: false,
      fatalFailure: {
        errorCode: 'COLLABORATION_DISPATCH_CLAIM_FAILED',
        retryable: true,
        message,
      },
    };
  }

  // The turn owns whatever `beginTurn` claimed (dispatch brief, Leader/human answers,
  // steering), so those are the messages this prompt may inject exactly once.
  const claimedInbound: Stage2CollabClaimedMessage[] = [
    ...(options.inbound ?? []),
    ...(turn.claimedMessages ?? []).filter(
      (message) =>
        !(options.inbound ?? []).some((existing) => existing.deliveryId === message.deliveryId),
    ),
  ];
  const turnOptions: RunSubagentBriefOptions = { ...options, inbound: claimedInbound };

  let parkFailure: string | undefined;
  const maybePark = async (context: {
    dispatchId: string;
    evalsConsumed: number;
    providerSessionId?: string;
  }): Promise<RunSubagentBriefResult | undefined> => {
    const structured = capture.structured;
    if (structured === undefined) return undefined;
    const question = studentReportRequestsInput(structured);
    if (question === undefined) return undefined;
    const continuation = options.continuation ?? 1;
    let receipt: Stage2CollabQuestionReceipt | undefined;
    let failure: string | undefined;
    try {
      receipt = await port.submitQuestion?.(turn, {
        turn,
        question,
        report: structured,
        ...(capture.rawOutput !== undefined ? { textReport: capture.rawOutput } : {}),
        ...(capture.summary !== undefined ? { reportSummary: capture.summary } : {}),
        ...(capture.artifact !== undefined ? { artifacts: [capture.artifact] } : {}),
        continuation,
        metadata: {
          round: options.round,
          stepId: options.stepId ?? '',
          legacyDispatchId: context.dispatchId,
          providerSessionId: context.providerSessionId,
        },
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (receipt === undefined || !receipt.committed) {
      // The question never became durable: keep the existing completion path, but the
      // caller must see that the park was lost instead of a clean success.
      parkFailure = receipt?.error ?? failure ?? 'question commit failed';
      return undefined;
    }
    return parkedResult(ctx, brief, options, slot, receipt, question, context, capture);
  };

  let result: RunSubagentBriefResult;
  try {
    result = await runSubagentBriefInternal(ctx, brief, config, turnOptions, capture, {
      maybePark,
    });
  } catch (err) {
    // The dispatch delivery is already claimed: an escaping exception must still land a
    // technical terminal state, otherwise the attempt/turn/delivery dangle forever and a
    // restart cannot tell whether the Student ever wrote to the worktree.
    const message = err instanceof Error ? err.message : String(err);
    const aborted = ctx.abortSignal.aborted || options.isAborted?.() === true;
    await port
      .failTurn(turn, {
        outcome: aborted ? 'cancelled' : 'failed',
        reason: `Student turn threw: ${message}`.slice(0, 500),
        result: {
          round: options.round,
          stepId: options.stepId ?? '',
          thrown: true,
          legacyDispatchId: `disp-${ctx.taskId}-r${ctx.stageRevision}-${options.round}-${brief.branchId}`,
        },
      })
      .catch(() => undefined);
    await releaseSteering('unknown', 'Student turn threw after injection');
    throw err;
  }

  if (result.questionPark !== undefined) {
    // The turn was closed by `submitQuestion` and the steering was injected into the prompt
    // of the turn that produced the question, so the claims are consumed, not pending.
    await releaseSteering('acked', 'steering consumed by the parked question turn');
    return result;
  }

  const settled = await settleStudentTurn(
    ctx,
    port,
    turn,
    slot,
    brief,
    options,
    result,
    capture,
    parkFailure,
  );
  await releaseSteering(
    settled.collabDegrade === undefined ? 'acked' : 'unknown',
    settled.collabDegrade === undefined
      ? 'steering injected and the report settled the turn'
      : `report commit unprovable: ${settled.collabDegrade.error}`,
  );
  return settled;
}

/**
 * Builds the caller-visible result of a parked Student turn. Host evaluation deliberately
 * did not run: the dispatch stays `waiting_reply` / `waiting_gate` until an answer lands.
 */
function parkedResult(
  ctx: Stage2HostContext,
  brief: TaskBrief,
  options: RunSubagentBriefOptions,
  slot: Stage2CollabPlannedSlot,
  receipt: Stage2CollabQuestionReceipt,
  question: NonNullable<ReturnType<typeof studentReportRequestsInput>>,
  context: { dispatchId: string; evalsConsumed: number; providerSessionId?: string },
  capture: StudentTurnCapture,
): RunSubagentBriefResult {
  const summary = RunSummarySchema.parse({
    briefId: brief.briefId,
    dispatchId: context.dispatchId,
    branchId: brief.branchId,
    outcome: 'budget_reached',
    changeSummary:
      `Student parked round ${options.round} on a ${receipt.target}-target question ` +
      `(${receipt.questionMessageId}); host evaluation is deferred until the answer is delivered. ` +
      (question.question.slice(0, 400)),
    evalsConsumed: context.evalsConsumed,
    rawLogRef: `stage2/dispatches/${context.dispatchId}.log`,
  });
  return {
    summary,
    interrupted: false,
    collabDispatchId: receipt.dispatchId,
    collabAttemptNo: slot.attemptNo,
    ...(capture.summary !== undefined ? { studentReport: capture.summary } : {}),
    ...(context.providerSessionId !== undefined
      ? { providerSessionId: context.providerSessionId }
      : {}),
    questionPark: {
      questionMessageId: receipt.questionMessageId,
      dispatchId: receipt.dispatchId,
      assignmentId: receipt.assignmentId,
      branchId: receipt.branchId,
      target: receipt.target,
      question: question.question,
      ...(question.suggestedNextStep !== undefined
        ? { suggestedNextStep: question.suggestedNextStep }
        : {}),
      ...(receipt.gateId !== undefined ? { gateId: receipt.gateId } : {}),
      ...(receipt.deliveryId !== undefined ? { deliveryId: receipt.deliveryId } : {}),
      turnId: receipt.turnId,
      state: receipt.state,
      continuation: options.continuation ?? 1,
      ...(context.providerSessionId !== undefined
        ? { providerSessionId: context.providerSessionId }
        : {}),
    },
  };
}

/**
 * Commits the Student report to the durable mailbox and records the authoritative
 * host verdict, then patches the legacy summary ids so the existing Leader/UI path
 * keeps working. A commit failure is surfaced as `collabDegrade` (never a silent
 * success) because the dispatch outcome can then no longer be proven.
 */
async function settleStudentTurn(
  ctx: Stage2HostContext,
  port: NonNullable<Stage2HostContext['collaborationV2']>,
  turn: Stage2CollabTurn,
  slot: Stage2CollabPlannedSlot,
  brief: TaskBrief,
  options: RunSubagentBriefOptions,
  result: RunSubagentBriefResult,
  capture: StudentTurnCapture,
  parkFailure?: string,
): Promise<RunSubagentBriefResult> {
  const aborted = result.interrupted || ctx.abortSignal.aborted || options.isAborted?.();
  const outcome: Stage2CollabWorkerOutcome = aborted
    ? 'cancelled'
    : result.fatalFailure !== undefined
      ? 'failed'
      : 'completed';
  const continuation = options.continuation ?? 1;
  const artifacts: Stage2CollabV2ArtifactInput[] = [];
  if (capture.artifact !== undefined) {
    artifacts.push(mergeRunSummaryIntoArtifact(capture.artifact, result));
  }
  const reportMetadata = {
    round: options.round,
    stepId: options.stepId ?? '',
    legacyDispatchId: result.summary.dispatchId,
    candidateRef: result.promotedSnapshot?.candidateRef ?? result.summary.candidateRef,
    triageAction: result.triageAction,
    failureClass: result.failureClass,
    achievedRung: result.achievedRung,
    providerSessionId: result.providerSessionId,
    runOutcome: result.summary.outcome,
  };

  let receipt: Stage2CollabWorkerDoneReceipt;
  try {
    receipt = await port.completeTurn(turn, {
      outcome,
      ...(capture.structured !== undefined ? { report: capture.structured } : {}),
      ...(capture.rawOutput !== undefined ? { textReport: capture.rawOutput } : {}),
      ...(capture.summary !== undefined ? { reportSummary: capture.summary } : {}),
      artifacts,
      continuation,
      ...(outcome === 'completed'
        ? {}
        : {
            error: {
              code: result.fatalFailure?.errorCode ?? (aborted ? 'interrupted' : 'worker_unknown'),
              message:
                result.fatalFailure?.message ??
                (aborted ? 'Student turn interrupted' : 'Student turn outcome unknown'),
              retryable: result.fatalFailure?.retryable ?? false,
            },
          }),
      metadata: reportMetadata,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...result,
      collabDispatchId: slot.dispatchId,
      collabAttemptNo: slot.attemptNo,
      ...(capture.summary !== undefined ? { studentReport: capture.summary } : {}),
      collabDegrade: { error: message, state: 'unknown' },
    };
  }

  const verdict: 'accepted' | 'rejected' | 'inconclusive' =
    outcome !== 'completed'
      ? 'inconclusive'
      : result.promotedSnapshot !== undefined
        ? 'accepted'
        : result.summary.outcome === 'tool_error'
          ? 'inconclusive'
          : 'rejected';
  await port
    .recordValidation({
      dispatchId: slot.dispatchId,
      slot: slot.slot,
      verdict,
      reason:
        verdict === 'accepted'
          ? `Host validation promoted ${result.promotedSnapshot?.candidateRef ?? 'candidate'}.`
          : result.summary.changeSummary,
      runSummary: result.summary,
      continuation,
      metadata: { round: options.round, outcome, collabState: receipt.state },
    })
    .catch(() => undefined);

  const reportArtifact = receipt.artifacts.find((entry) => entry.kind === 'student_report');
  const studentReport =
    capture.summary === undefined
      ? undefined
      : StudentReportSummarySchema.parse({
          ...capture.summary,
          ...(reportArtifact !== undefined
            ? { artifactId: reportArtifact.artifactId, artifactPath: reportArtifact.path }
            : {}),
          ...(receipt.reportMessageId !== undefined ? { messageId: receipt.reportMessageId } : {}),
        });

  return {
    ...result,
    ...(studentReport !== undefined ? { studentReport } : {}),
    collabDispatchId: slot.dispatchId,
    collabAttemptNo: slot.attemptNo,
    ...(receipt.committed
      ? {}
      : { collabDegrade: { error: receipt.error ?? 'report commit failed', state: receipt.state } }),
    ...(parkFailure !== undefined
      ? {
          collabDegrade: {
            error: `question park failed, settled as a normal report: ${parkFailure}`,
            state: receipt.state,
          },
        }
      : {}),
  };
}

/** The durable report must carry the authoritative host result, which is only known
 *  after multi-fidelity evaluation, so it is folded into the captured payload here. */
function mergeRunSummaryIntoArtifact(
  artifact: Stage2CollabV2ArtifactInput,
  result: RunSubagentBriefResult,
): Stage2CollabV2ArtifactInput {
  let parsed: Record<string, unknown> | undefined;
  try {
    const raw = JSON.parse(artifact.content) as unknown;
    parsed = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) return artifact;
  return {
    ...artifact,
    content: JSON.stringify(
      {
        ...parsed,
        runSummary: result.summary,
        promoted: result.promotedSnapshot !== undefined,
        reportedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  };
}

async function runSubagentBriefInternal(
  ctx: Stage2HostContext,
  brief: TaskBrief,
  config: LeaderSubagentConfig,
  options: RunSubagentBriefOptions,
  capture: StudentTurnCapture,
  hooks?: StudentTurnHooks,
): Promise<RunSubagentBriefResult> {
  const dispatchId = `disp-${ctx.taskId}-r${ctx.stageRevision}-${options.round}-${brief.branchId}`;
  const slot = options.dispatch;
  const viaV2 = ctx.collaborationV2 !== undefined && slot !== undefined && slot.dispatchId.length > 0;
  const subagentHarness = ctx.harnesses.resolveForRole('stage2_subagent');
  const rungStats = options.rungStats ?? createEmptyRungStats();
  const consecutiveRetries = options.consecutiveDebugRetries ?? 0;
  const maxDebugRetries = config.maxDebugRetries ?? 2;

  const harnessCapabilities = subagentHarness.getCapabilities();
  let issuedMcpRelay: ScopedMcpEndpoint | undefined;
  if (harnessCapabilities.supportsMcpInjection) {
    try {
      issuedMcpRelay = await ctx.toolchain.issueBranchMcpRelay(brief.branchId, {
        maxEvalQuota: brief.maxLocalEvalBudget,
        allowRag: config.enableRag && ctx.rag.enabled,
      });
    } catch {
      issuedMcpRelay = undefined;
    }
  }
  const injectableMcpRelay = issuedMcpRelay;
  const hasInjectableMcp =
    issuedMcpRelay !== undefined && isInjectableHttpMcpUrl(issuedMcpRelay.url);

  const priorTrace = options.recentHistory ? historyToAscendTrace(options.recentHistory) : [];
  const priorConstantOutputFlag = detectConstantOutputError(priorTrace, 3);
  const supportsResume = harnessCapabilities.supportsSessionResume;
  const resumeSessionId =
    supportsResume && options.resumeSessionId ? options.resumeSessionId : undefined;

  let turnResult;
  try {
    turnResult = await runHarnessTurn(
      subagentHarness,
      {
        dispatchId,
        role: 'stage2_subagent',
        workingDirectory: options.branchWorkspace.worktreePath,
        readOnlyPaths: [ctx.frozenDirReadOnlyPath],
        permissionMode: 'workspace_write',
        resumeSessionId,
        staticBriefMarkdown: buildSubagentStaticBrief(ctx, brief),
        perTurnPrompt: buildSubagentTurnPrompt(brief, {
          round: options.round,
          worktreePath: options.branchWorkspace.worktreePath,
          operatorName: ctx.frozenContract.operatorName,
          workspaceFiles: options.workspaceFiles,
          reworkDiagnostic: options.reworkDiagnostic,
          pendingSteering: options.pendingSteering,
          lastFeedback: options.lastFeedback,
          triageFeedback: options.triageFeedback,
          deadEndDirections: options.deadEndDirections,
          antiPatterns: options.antiPatterns,
          crossoverHints: options.crossoverHints,
          constantOutputWarning: priorConstantOutputFlag,
          hasInjectableMcp,
          ...(options.inbound !== undefined ? { claimedInbound: options.inbound } : {}),
          ...(options.claimedSteering !== undefined
            ? { durableSteering: options.claimedSteering }
            : {}),
          ...(viaV2 && slot !== undefined
            ? {
                dispatchRef: {
                  dispatchId: slot.dispatchId,
                  attemptNo: slot.attemptNo,
                  messageId: slot.messageId,
                  deliveryId: slot.deliveryId,
                  stepId: options.stepId,
                },
              }
            : {}),
        }),
        ...(injectableMcpRelay ? { mcpEndpoints: [injectableMcpRelay] } : {}),
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: options.onSessionStarted,
        onSessionEnded: options.onSessionEnded,
        isAborted: options.isAborted,
      },
    );
  } finally {
    if (issuedMcpRelay) {
      try {
        await issuedMcpRelay.revoke();
      } catch {
        // MCP relay teardown must never fail the Student turn.
      }
    }
  }

  const { execResult, events } = turnResult;
  // Only charged verify/profile operations count as evals; build/rag/log tools do not.
  const mcpEvalsConsumed = injectableMcpRelay?.evalsConsumed ?? 0;
  const sessionStartedId = events.find((e) => e.type === 'session.started')?.providerSessionId;
  const rawSessionId = execResult.providerSessionId ?? sessionStartedId;
  const activeSessionId = execResult.resumeRejected ? undefined : rawSessionId;

  const capturedReport = await captureStudentReport({
    ctx,
    brief,
    dispatchId,
    round: options.round,
    viaV2,
    execResult,
  });
  capture.summary = capturedReport.summary;
  capture.artifact = capturedReport.artifact;
  capture.rawOutput = execResult.outputText ?? '';
  capture.harnessStatus = execResult.status;
  if (capturedReport.report !== undefined) {
    capture.structured = capturedReport.report;
  }

  const structuredForSummary = capturedReport.report ?? execResult.structuredOutput;
  const packageProgress = resolvePackageProgress(structuredForSummary, execResult.outputText);
  const changeSummary = extractConciseChangeSummary(
    structuredForSummary,
    execResult.outputText,
    brief.objective,
  );

  if (execResult.status === 'interrupted' || options.isAborted?.() || ctx.abortSignal.aborted) {
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      changeSummary: `Interrupted during round ${options.round}: ${changeSummary}`,
      evalsConsumed: mcpEvalsConsumed,
      rawLogRef: `stage2/dispatches/${dispatchId}.log`,
    });
    return {
      summary,
      interrupted: true,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
    };
  }

  if (execResult.status === 'failed' || execResult.status === 'timeout') {
    if (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED') {
      return {
        summary: RunSummarySchema.parse({
          briefId: brief.briefId,
          dispatchId,
          branchId: brief.branchId,
          outcome: 'build_failed',
          changeSummary: execResult.errorMessage ?? 'Subagent fatal failure',
          evalsConsumed: mcpEvalsConsumed,
          rawLogRef: `stage2/dispatches/${dispatchId}.log`,
        }),
        interrupted: false,
        fatalFailure: {
          errorCode: execResult.errorCode,
          retryable: false,
          message: execResult.errorMessage ?? 'Subagent fatal execution failure',
        },
      };
    }

    const failureClass: FailureClass =
      classifyFailure({
        subagentStatus: execResult.status,
        errorCode: execResult.errorCode,
      }) ?? 'compile_error';
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
      });
    }

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      tags: [brief.loopKind, `subagent_${execResult.status}`],
    });
    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'build_failed',
      changeSummary: `Subagent ${execResult.status}: ${execResult.errorMessage ?? changeSummary}`,
      failureClass,
      triageAction,
      evalsConsumed: mcpEvalsConsumed,
      rawLogRef: `stage2/dispatches/${dispatchId}.log`,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      deadEndRecorded,
    };
  }

  // 阶段3: a `needs_input` report parks the dispatch on its question *before* any host
  // evaluation happens, so the worktree and the session stay owned by this attempt.
  if (hooks !== undefined) {
    const parked = await hooks.maybePark({
      dispatchId,
      evalsConsumed: mcpEvalsConsumed,
      ...(activeSessionId !== undefined ? { providerSessionId: activeSessionId } : {}),
    });
    if (parked !== undefined) {
      return parked;
    }
  }

  // KernelBrain multi-fidelity evaluation funnel (or single-fidelity ablation when disabled)
  const evalResult = await runMultiFidelityEvaluation(ctx, brief.branchId, {
    enableMultiFidelity: config.enableMultiFidelity !== false,
    rungStats,
  });
  let totalEvalsConsumed = mcpEvalsConsumed + evalResult.evalsConsumed;

  if (evalResult.stage === 'build_failed') {
    const buildRes = evalResult.buildRes;
    if (isToolFailure(buildRes)) {
      const summary = toolErrorSummary({
        brief,
        dispatchId,
        phase: 'build',
        reason: buildRes.toolFailure?.reason ?? 'host build tooling failure',
        achievedRung: evalResult.achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: buildRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return { summary, interrupted: false, achievedRung: evalResult.achievedRung };
    }
    const buildSummary = summarizeBuildFailure(buildRes);
    const failureClass = classifyFailure({ build: buildRes }) ?? 'compile_error';
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (triageAction === 'debug_resume') {
      const triageFeedback = formatTriageFeedback({
        failureClass,
        build: buildRes,
        consecutiveDebugRetries: consecutiveRetries + 1,
        maxDebugRetries,
      });

      const summary = RunSummarySchema.parse({
        briefId: brief.briefId,
        dispatchId,
        branchId: brief.branchId,
        outcome: 'build_failed',
        changeSummary: `${changeSummary} (DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries}: ${buildSummary})`,
        failureClass,
        triageAction,
        achievedRung: evalResult.achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: buildRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return {
        summary,
        interrupted: false,
        providerSessionId: activeSessionId,
        resumeRejected: execResult.resumeRejected,
        failureClass,
        triageAction,
        triageFeedback,
        achievedRung: evalResult.achievedRung,
      };
    }

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: `Host build failed: ${buildSummary}`,
      });
    }

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      build: buildRes,
      tags: [brief.loopKind, 'build_failed'],
    });
    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: `Build failed (${failureClass}): ${buildSummary}`,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'build_failed',
      changeSummary: `${changeSummary} (Build failed: ${buildSummary})`,
      antiPatternLearned: {
        symptom: antiPatternDraft.symptom,
        attemptedChange: antiPatternDraft.attemptedChange,
        rootCause: antiPatternDraft.rootCause,
        failureClass,
        remediation: antiPatternDraft.remediation,
      },
      failureClass,
      triageAction,
      achievedRung: evalResult.achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: buildRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      achievedRung: evalResult.achievedRung,
      deadEndRecorded,
    };
  }

  if (evalResult.stage === 'budget_before_verify') {
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      changeSummary: `Budget reached before verify on ${brief.branchId}: ${changeSummary}`,
      achievedRung: evalResult.achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: evalResult.buildRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, achievedRung: evalResult.achievedRung };
  }

  if (evalResult.stage === 'verify_failed') {
    const { buildRes, verifyRes, achievedRung } = evalResult;
    if (isToolFailure(verifyRes)) {
      const summary = toolErrorSummary({
        brief,
        dispatchId,
        phase: 'verify',
        reason: verifyRes.toolFailure?.reason ?? 'host verification tooling failure',
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: verifyRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return { summary, interrupted: false, achievedRung };
    }
    const compileFailure =
      verifyRes.failureSource !== 'tool' &&
      (verifyRes.failurePhase === 'compile' || verifyRes.failurePhase === 'build') &&
      (verifyRes.compileDiagnostics?.length ?? 0) > 0;
    const compileBuild: BuildResult | undefined = compileFailure
      ? {
          ok: false,
          durationMs: verifyRes.durationMs,
          exitCode: verifyRes.failureExitCode ?? 1,
          diagnostics: verifyRes.compileDiagnostics ?? [],
          rawLogRef: verifyRes.rawLogRef,
          failureSource: 'candidate',
        }
      : undefined;
    const buildForTriage = compileBuild ?? buildRes;
    const verifyForTriage = compileBuild !== undefined ? undefined : verifyRes;
    const failure = compileBuild
      ? {
          symptom: summarizeBuildFailure(compileBuild),
          rootCause: 'Trusted runner candidate compilation failed',
        }
      : summarizeVerifyFailure(verifyRes);
    const failureClass =
      classifyFailure({ build: buildForTriage, verify: verifyForTriage }) ??
      (compileFailure ? 'compile_error' : 'systematic_accuracy');
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (triageAction === 'debug_resume') {
      const triageFeedback = formatTriageFeedback({
        failureClass,
        build: buildForTriage,
        ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
        consecutiveDebugRetries: consecutiveRetries + 1,
        maxDebugRetries,
      });

      const summary = RunSummarySchema.parse({
        briefId: brief.briefId,
        dispatchId,
        branchId: brief.branchId,
        outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
        changeSummary: compileFailure
          ? `${changeSummary} (Build failed: ${failure.symptom}; DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries})`
          : `${changeSummary} (DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries} at ${achievedRung})`,
        ...(!compileFailure
          ? {
              metrics: {
                accuracyPassed: verifyRes.accuracy.passed,
                sanitizerZeroError: verifyRes.sanitizer.zeroError,
              },
            }
          : {}),
        failureClass,
        triageAction,
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: verifyRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return {
        summary,
        interrupted: false,
        providerSessionId: activeSessionId,
        resumeRejected: execResult.resumeRejected,
        failureClass,
        triageAction,
        triageFeedback,
        achievedRung,
      };
    }

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: failure.symptom,
      });
    }

    const currentFingerprint = compileFailure
      ? `build_failed:${failure.symptom}`
      : `reverted_accuracy_fail:${failure.symptom}`;
    const constantOutputTriggered = !compileFailure && detectConstantOutputError(
      [
        ...priorTrace,
        {
          round: options.round,
          branchId: brief.branchId,
          decisionIds: [brief.loopKind],
          verdict: 'REVERT',
          failureSignature: 'reverted_accuracy_fail',
          errorFingerprint: currentFingerprint,
        },
      ],
      3,
    );

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      build: buildForTriage,
      ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
      tags: compileFailure
        ? [brief.loopKind, 'compile_failed']
        : constantOutputTriggered
          ? [brief.loopKind, 'accuracy_or_sanitizer_fail', 'constant_output_flag']
          : [brief.loopKind, 'accuracy_or_sanitizer_fail'],
    });
    if (constantOutputTriggered) {
      antiPatternDraft.rootCause = `constant_output_flag (3 consecutive identical errors): ${antiPatternDraft.rootCause}`;
    }

    const antiPattern: RunSummaryAntiPattern = {
      symptom: antiPatternDraft.symptom,
      attemptedChange: antiPatternDraft.attemptedChange,
      rootCause: antiPatternDraft.rootCause,
      failureClass,
      remediation: antiPatternDraft.remediation,
    };

    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const finalChangeSummary = compileFailure
      ? `${changeSummary} (Build failed: ${failure.symptom})`
      : constantOutputTriggered
        ? `${changeSummary} [constant_output_flag]`
        : changeSummary;

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: failure.symptom,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
      changeSummary: finalChangeSummary,
      ...(!compileFailure
        ? {
            metrics: {
              accuracyPassed: verifyRes.accuracy.passed,
              sanitizerZeroError: verifyRes.sanitizer.zeroError,
            },
          }
        : {}),
      antiPatternLearned: antiPattern,
      failureClass,
      triageAction,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: verifyRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      achievedRung,
      deadEndRecorded,
    };
  }

  if (evalResult.stage === 'budget_before_profile') {
    const { verifyRes, achievedRung } = evalResult;
    let snapshot: CandidateSnapshot | undefined;
    const fallbackMetrics: CandidateMetrics = {
      accuracyPassed: true,
      sanitizerZeroError: true,
    };
    if (!options.bestCandidateOnBranch || brief.loopKind === 'rework_fix') {
      snapshot = await ctx.workspace.commitCandidate(brief.branchId, {
        summary: changeSummary,
        metrics: fallbackMetrics,
        tags: [brief.loopKind, 'unprofiled'],
      });
      await ctx.state.emitEvent({
        kind: 'candidate.committed',
        branchId: snapshot.branchId,
        candidateId: snapshot.candidateId,
        candidateRef: snapshot.candidateRef,
        metrics: fallbackMetrics,
      });
    }

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      candidateRef: snapshot?.candidateRef,
      changeSummary,
      metrics: fallbackMetrics,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: verifyRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      promotedSnapshot: snapshot,
      metrics: fallbackMetrics,
      interrupted: false,
      providerSessionId: activeSessionId,
      achievedRung,
    };
  }

  if (evalResult.stage !== 'completed') {
    throw new Error(`Unexpected multi-fidelity stage: ${evalResult.stage}`);
  }

  const { buildRes, verifyRes, profileRes, achievedRung } = evalResult;

  if (isToolFailure(profileRes)) {
    const summary = toolErrorSummary({
      brief,
      dispatchId,
      phase: 'profile',
      reason: profileRes.toolFailure?.reason ?? 'host profiling tooling failure',
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, achievedRung };
  }

  if (!profileRes.ok) {
    const failureClass: FailureClass | undefined =
      profileRes.failurePhase === 'compile' || profileRes.failurePhase === 'build'
        ? 'compile_error'
        : undefined;
    const reason =
      profileRes.toolFailure?.reason ??
      profileRes.rawLogRef ??
      'host profiling failed; candidate not sampled';
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'reverted_accuracy_fail',
      changeSummary: `Profile failed${profileRes.failurePhase ? ` (${profileRes.failurePhase})` : ''}: ${reason}. Candidate edits are preserved; no sampling or promotion was performed.`,
      ...(failureClass !== undefined ? { failureClass } : {}),
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, failureClass, achievedRung };
  }

  await ctx.state.emitEvent({
    kind: 'profiling.collected',
    branchId: brief.branchId,
    summary: profileRes.bottleneck,
    roofline: profileRes.roofline,
  });

  const firstLat = options.firstLatencyOnBranchUs ?? profileRes.medianLatencyUs;
  const metrics = buildCandidateMetrics(verifyRes, profileRes, firstLat);
  // Ratios are intentionally deferred until the wave merge fixes the denominator.
  delete metrics.speedupVsBase;
  delete metrics.gainVsFirst;
  const prevBestUs = options.bestCandidateOnBranch?.metrics.medianLatencyUs;
  const shouldPromote =
    !options.bestCandidateOnBranch ||
    prevBestUs === undefined ||
    brief.loopKind === 'rework_fix' ||
    profileRes.medianLatencyUs < prevBestUs;

  if (shouldPromote) {
    const snapshot = await ctx.workspace.commitCandidate(brief.branchId, {
      summary: changeSummary,
      metrics,
      tags: [brief.loopKind],
    });

    await ctx.state.emitEvent({
      kind: 'candidate.committed',
      branchId: snapshot.branchId,
      candidateId: snapshot.candidateId,
      candidateRef: snapshot.candidateRef,
      metrics,
    });

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'promoted',
      candidateRef: snapshot.candidateRef,
      changeSummary,
      metrics: {
        accuracyPassed: metrics.accuracyPassed,
        sanitizerZeroError: metrics.sanitizerZeroError,
        medianLatencyUs: metrics.medianLatencyUs,
        speedupVsBase: metrics.speedupVsBase,
        gainVsFirst: metrics.gainVsFirst,
        etaHw: metrics.etaHw,
      },
      profilingFeatures: profileRes.bottleneck,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      promotedSnapshot: snapshot,
      metrics,
      profileLatencyUs: profileRes.medianLatencyUs,
      profileValid:
        profileRes.ok &&
        profileRes.toolFailure === undefined &&
        Number.isFinite(profileRes.medianLatencyUs) &&
        profileRes.medianLatencyUs > 0,
      interrupted: false,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
      achievedRung,
    };
  }

  // Companion package intermediate step (part k of n with k < n): exempt from latency-regression rollback.
  if (packageProgress && packageProgress.k < packageProgress.n && options.bestCandidateOnBranch) {
    const exemptSummaryText = `[companion exemption part ${packageProgress.k} of ${packageProgress.n}] ${changeSummary}`;
    const intermediateSnap = await ctx.workspace.commitCandidate(brief.branchId, {
      summary: exemptSummaryText,
      metrics,
      tags: [brief.loopKind, 'companion-intermediate'],
    });

    await ctx.state.emitEvent({
      kind: 'candidate.committed',
      branchId: intermediateSnap.branchId,
      candidateId: intermediateSnap.candidateId,
      candidateRef: intermediateSnap.candidateRef,
      metrics,
    });

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'promoted',
      candidateRef: intermediateSnap.candidateRef,
      changeSummary: exemptSummaryText,
      metrics: {
        accuracyPassed: metrics.accuracyPassed,
        sanitizerZeroError: metrics.sanitizerZeroError,
        medianLatencyUs: metrics.medianLatencyUs,
        speedupVsBase: metrics.speedupVsBase,
        gainVsFirst: metrics.gainVsFirst,
        etaHw: metrics.etaHw,
      },
      profilingFeatures: profileRes.bottleneck,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      metrics,
      profileLatencyUs: profileRes.medianLatencyUs,
      profileValid:
        profileRes.ok &&
        profileRes.toolFailure === undefined &&
        Number.isFinite(profileRes.medianLatencyUs) &&
        profileRes.medianLatencyUs > 0,
      interrupted: false,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
      achievedRung,
    };
  }

  // Performance regression or no improvement over branch best: rollback and record anti-pattern.
  const failureClass: FailureClass =
    classifyFailure({
      build: buildRes,
      verify: verifyRes,
      profile: profileRes,
      previousBestUs: prevBestUs,
    }) ?? 'perf_regression';
  const triageAction = decideTriageAction({
    failureClass,
    consecutiveDebugRetries: consecutiveRetries,
    maxDebugRetries,
    enableFailureTriage: config.enableFailureTriage,
    hasResumeSession: Boolean(activeSessionId) && supportsResume,
    canOuterRefactor: options.canOuterRefactor,
  });

  const rollbackReason = `Performance regression on ${brief.branchId}: ${profileRes.medianLatencyUs}us vs best ${prevBestUs}us (bottleneck=${profileRes.bottleneck.primaryBottleneck})`;
  await ctx.workspace.rollbackBranch(brief.branchId, options.bestCandidateOnBranch!.candidateRef);
  await ctx.state.emitEvent({
    kind: 'branch.rolled_back',
    branchId: brief.branchId,
    toCandidateRef: options.bestCandidateOnBranch!.candidateRef,
    reason: rollbackReason,
  });

  const antiPatternDraft = buildFailureAntiPattern({
    taskId: ctx.taskId,
    branchId: brief.branchId,
    operatorCategory: ctx.frozenContract.operatorCategory,
    bottleneckType: profileRes.bottleneck.primaryBottleneck,
    failureClass,
    attemptedChange: changeSummary,
    build: buildRes,
    verify: verifyRes,
    profile: profileRes,
    previousBestUs: prevBestUs,
    tags: [brief.loopKind, profileRes.bottleneck.primaryBottleneck, 'perf_regression'],
  });
  antiPatternDraft.symptom = rollbackReason;

  const antiPattern: RunSummaryAntiPattern = {
    symptom: rollbackReason,
    attemptedChange: changeSummary,
    rootCause: antiPatternDraft.rootCause,
    failureClass,
    remediation: antiPatternDraft.remediation,
  };

  await recordKernelAntiPattern(ctx, config, antiPatternDraft);

  const deadEndRecorded: DeadEndDirection = {
    locus: brief.branchId,
    direction: changeSummary,
    reason: rollbackReason,
    round: options.round,
  };

  const summary = RunSummarySchema.parse({
    briefId: brief.briefId,
    dispatchId,
    branchId: brief.branchId,
    outcome: 'reverted_perf_regression',
    changeSummary,
    metrics: {
      accuracyPassed: metrics.accuracyPassed,
      sanitizerZeroError: metrics.sanitizerZeroError,
      medianLatencyUs: metrics.medianLatencyUs,
      speedupVsBase: metrics.speedupVsBase,
      gainVsFirst: metrics.gainVsFirst,
      etaHw: metrics.etaHw,
    },
    profilingFeatures: profileRes.bottleneck,
    antiPatternLearned: antiPattern,
    failureClass,
    triageAction,
    achievedRung,
    evalsConsumed: totalEvalsConsumed,
    rawLogRef: profileRes.rawLogRef,
  });

  await ctx.state.emitEvent({
    kind: 'dispatch.completed',
    dispatchId,
    branchId: brief.branchId,
    summary,
  });

  return {
    summary,
    metrics,
    interrupted: false,
    failureClass,
    triageAction,
    achievedRung,
    deadEndRecorded,
  };
}
